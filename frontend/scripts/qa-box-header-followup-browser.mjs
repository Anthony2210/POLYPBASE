import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { setup } from './perf-sweep.mjs';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const backendPath = join(repo, 'backend');
const python = join(repo, '.venv', 'Scripts', 'python.exe');
const port = '18175';
const instant = '2026-11-18T12:00:00.000Z';
const base = new URL(`http://127.0.0.1:${port}`);
const activeCode = 'DEMO-VOL-0001';
const inactiveCode = 'CAN-1.001-LAB';
const fixture = {
  base,
  credentials: {
    admin: { email: 'demo_admin@example.test', password: 'polypbase-demo' },
    lab: { email: 'demo_lab@example.test', password: 'polypbase-demo' },
    viewer: { email: 'demo_viewer@example.test', password: 'polypbase-demo' },
  },
  orgSlug: 'aquarium-de-paris',
  boxCode: activeCode,
};
const groups = [
  { role: 'admin', touch: false, widths: [1440, 1024] },
  { role: 'admin', touch: true, widths: [768, 390, 360] },
  { role: 'viewer', touch: false, widths: [1440, 1024] },
  { role: 'viewer', touch: true, widths: [768, 390, 360] },
  { role: 'lab', touch: false, widths: [1440] },
  { role: 'lab', touch: true, widths: [768, 390] },
];
const expectedLayouts = new Map([
  [1440, 'desktop'],
  [1024, 'desktop'],
  [768, 'tablet'],
  [390, 'phone'],
  [360, 'phone'],
]);
const temp = await mkdtemp(join(tmpdir(), 'polypbase-box-header-qa-'));
const dist = join(temp, 'dist');
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) =>
    /^(systemroot|windir|path|temp|tmp|tmpdir|localappdata|userprofile|home)$/i.test(
      name,
    ),
  ),
);
const results = [];
let backend;
let backendExited;
let browser;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function checkView(page, role, width, code, boxPath, orgId) {
  await page.setViewportSize({
    width,
    height: width >= 1000 ? 1000 : width === 768 ? 600 : 844,
  });
  const responsePromise = page.waitForResponse((response) => {
    const path = new URL(response.url()).pathname;
    return (
      response.request().method() === 'GET' &&
      /^\/api\/boxes\/\d+\/$/.test(path)
    );
  });
  const path =
    code === activeCode ? boxPath : `/boxes/${encodeURIComponent(code)}`;
  await page.goto(new URL(path, base).href, { waitUntil: 'domcontentloaded' });
  const response = await responsePromise;
  assert(response.ok(), `${role} ${width}px ${code}: detail request failed`);
  const detail = await response.json();
  assert(detail.global_code === code, `${role} ${width}px: wrong box detail`);
  assert(
    detail.organization.id === orgId,
    `${role} ${width}px ${code}: detail has unexpected organization`,
  );
  await page.locator('.box-sheet-identity').waitFor();
  await page.waitForLoadState('networkidle');
  const header = page.locator('header[data-layout]');
  await header.waitFor();
  const layout = await header.getAttribute('data-layout');
  assert(
    layout === expectedLayouts.get(width),
    `${role} ${width}px ${code}: expected ${expectedLayouts.get(width)}, got ${layout}`,
  );
  const speciesLink = header.locator('a.entity-link.box-species-name');
  assert(
    (await speciesLink.getAttribute('href')) ===
      `/species/${detail.species.id}`,
    `${role} ${width}px ${code}: species link does not target the member page`,
  );
  const labels = await header.locator('dt').allTextContents();
  const expectedLabels =
    detail.status === 'inactive'
      ? ['Début du suivi', 'Fin du suivi']
      : [
          'Emplacement',
          'Jour de relevé',
          'Température (°C)',
          'Salinité (PSU)',
          'Début du suivi',
        ];
  // The note row is the only optional element, shown when the box has a note.
  if (detail.notes?.trim()) expectedLabels.push('Note');
  assert(
    JSON.stringify(labels) === JSON.stringify(expectedLabels),
    `${role} ${width}px ${code}: info labels ${JSON.stringify(labels)}`,
  );
  const editCapability = detail.can_edit_dna_validation === true;
  assert(
    editCapability === (role !== 'viewer'),
    `${role} ${width}px ${code}: unexpected DNA capability ${editCapability}`,
  );
  const badge = header.locator('.dna-validation-badge');
  const badgeTag = await badge.evaluate((element) => element.tagName);
  assert(
    badgeTag === (editCapability ? 'BUTTON' : 'SPAN'),
    `${role} ${width}px ${code}: DNA control rendered as ${badgeTag}`,
  );

  if (width === 390 && editCapability) {
    const target = await badge.evaluate((element) => ({
      width: element.offsetWidth,
      height: element.offsetHeight,
    }));
    assert(
      target.width >= 44 && target.height >= 44,
      `${role} ${code}: editable DNA target is ${target.width}×${target.height} CSS px, expected at least 44×44`,
    );
  }

  const actions =
    role === 'admin'
      ? await inspectActions(page, header, layout, detail.status)
      : [];
  if (detail.status === 'active') {
    const placement = await badge.evaluate((element) => {
      const row = element.closest('.box-code-line');
      const code = row.querySelector('h2').getBoundingClientRect();
      const icon = element.getBoundingClientRect();
      const gap = Number.parseFloat(getComputedStyle(row).columnGap);
      return {
        extraGap: icon.left - code.right - gap,
        centerOffset: (icon.top + icon.bottom - code.top - code.bottom) / 2,
      };
    });
    assert(
      placement.extraGap > 0 &&
        placement.centerOffset > 0 &&
        placement.centerOffset < placement.extraGap,
      `${role} ${width}px: expected a small downward nudge and extra code-to-DNA spacing: ${JSON.stringify(placement)}`,
    );
  }
  const metrics = await header.evaluate((element) => {
    const rect = (node) => {
      if (!node) return null;
      const { x, y, width, height } = node.getBoundingClientRect();
      return {
        x,
        y,
        width,
        height,
        bottom: y + height,
        centerY: y + height / 2,
      };
    };
    const fields = element.querySelector('.box-header-fields');
    const code = element.querySelector('.box-code-line h2');
    const codeLine = element.querySelector('.box-code-line');
    const species = element.querySelector('.box-species-name');
    const speciesLine = species?.parentElement;
    const more = element.querySelector(
      '.box-header-tools .row-action-menu-trigger',
    );
    const value = fields?.querySelector('dd');
    const label = fields?.querySelector('dt');
    const select = fields?.querySelector('select');
    const option = select?.options[1];
    const style = (node) => node && getComputedStyle(node);
    const fieldStyle = style(fields);
    const headerStyle = getComputedStyle(element);
    return {
      headerWidth: element.clientWidth,
      headerScrollWidth: element.scrollWidth,
      borderWidth: headerStyle.borderTopWidth,
      gradient: headerStyle.backgroundImage,
      padding: headerStyle.padding,
      gridDisplay: fieldStyle?.display,
      gridColumns: fieldStyle?.gridTemplateColumns,
      rowGap: fieldStyle?.rowGap,
      columnGap: fieldStyle?.columnGap,
      labelFontSize: style(label)?.fontSize,
      valueFontSize: style(value)?.fontSize,
      optionFontSize: style(option)?.fontSize,
      optionFontWeight: style(option)?.fontWeight,
      speciesFontStyle: style(species)?.fontStyle,
      speciesFontWeight: style(species)?.fontWeight,
      speciesColor: style(species)?.color,
      codeColor: style(code)?.color,
      speciesLineMargin: style(speciesLine)?.marginBlockStart,
      speciesLeftOffset: rect(species).x - rect(code).x,
      code: rect(code),
      codeLine: rect(codeLine),
      species: rect(species),
      more: rect(more),
      hasDaySelect: Boolean(select),
      fieldTextLines: Array.from(fields?.querySelectorAll('dt, dd') ?? []).map(
        (node) => {
          const visibleValue = node.querySelector('.box-planned-weekday-value');
          const textNode = visibleValue ?? node;
          const height = textNode.getBoundingClientRect().height;
          const lineHeight = Number.parseFloat(
            getComputedStyle(textNode).lineHeight,
          );
          return {
            text: textNode.textContent.trim(),
            lines: Math.round(height / lineHeight),
          };
        },
      ),
    };
  });
  assert(
    metrics.headerScrollWidth <= metrics.headerWidth,
    `${role} ${width}px ${code}: header overflows horizontally`,
  );
  if (metrics.hasDaySelect) {
    assert(
      Number.parseFloat(metrics.optionFontSize) < 16 &&
        Number(metrics.optionFontWeight) === 400,
      `${role} ${width}px: native day options are not smaller regular text (${metrics.optionFontSize}/${metrics.optionFontWeight})`,
    );
  }
  assert(
    metrics.borderWidth === '1px',
    `${role} ${width}px ${code}: border changed`,
  );
  assert(
    metrics.gradient !== 'none',
    `${role} ${width}px ${code}: status gradient is missing`,
  );
  assert(
    metrics.speciesFontStyle === 'italic' &&
      metrics.speciesFontWeight === '400' &&
      metrics.speciesColor !== metrics.codeColor,
    `${role} ${width}px: species is not grey, italic, and regular weight`,
  );
  const speciesGap = metrics.species.y - metrics.codeLine.bottom;
  assert(
    speciesGap >= 0 && speciesGap <= 5,
    `${role} ${width}px: species gap is ${speciesGap.toFixed(1)}px`,
  );
  assert(
    metrics.speciesLeftOffset >= 0 && metrics.speciesLeftOffset <= 4,
    `${role} ${width}px: species optical alignment offset is ${metrics.speciesLeftOffset.toFixed(1)}px`,
  );
  assert(
    metrics.speciesLineMargin === (width < 760 ? '0px' : '2px'),
    `${role} ${width}px: unexpected species line margin ${metrics.speciesLineMargin}`,
  );
  if (width <= 390 && detail.status !== 'inactive') {
    const columns = metrics.gridColumns.split(' ').map(parseFloat);
    assert(
      columns.length === 2 && Math.abs(columns[0] - columns[1]) <= 1,
      `${role} ${width}px: phone fields are not equal two-column tracks`,
    );
    assert(
      metrics.labelFontSize === '12px',
      `${role} ${width}px: phone labels are ${metrics.labelFontSize}, not 12px`,
    );
    assert(
      metrics.rowGap === '12px' && metrics.columnGap === '12px',
      `${role} ${width}px: inconsistent phone field gaps ${metrics.rowGap}/${metrics.columnGap}`,
    );
    assert(
      metrics.code.height <= 28,
      `${role} ${width}px: box code wraps or exceeds its line height`,
    );
    if (width === 360) {
      const wrapped = metrics.fieldTextLines.filter((field) => field.lines > 1);
      assert(
        wrapped.length === 0,
        `${role} 360px: header field text wraps: ${JSON.stringify(wrapped)}`,
      );
    }
    if (metrics.more) {
      assert(
        Math.abs(metrics.more.centerY - metrics.codeLine.centerY) <= 1,
        `${role} ${width}px: more menu is not centered on the code line`,
      );
    }
  }

  results.push({
    role,
    width,
    layout,
    status: detail.status,
    labels,
    canEditDna: editCapability,
    actions,
    ...(width <= 390 && detail.status !== 'inactive' ? { metrics } : {}),
  });
  return { header, detail, metrics };
}

async function inspectActions(page, header, layout, status) {
  const isPhone = layout === 'phone';
  if (isPhone) {
    await header.locator('.box-header-tools .row-action-menu-trigger').click();
    const items = await page.getByRole('menuitem').allTextContents();
    if (status === 'inactive') {
      assert(
        !items.some((item) => item.includes('Déplacer')),
        'inactive phone menu still includes Déplacer',
      );
      assert(
        items.some((item) => item.includes('Réactiver le suivi')),
        'inactive phone menu is missing Réactiver le suivi',
      );
    } else {
      assert(
        items.some((item) => item.includes('Déplacer')),
        'active phone menu is missing Déplacer',
      );
    }
    return items;
  }

  const moves = await header.getByRole('button', { name: 'Déplacer' }).count();
  const reactivate = await header
    .getByRole('button', { name: 'Réactiver le suivi' })
    .count();
  if (status === 'inactive') {
    assert(moves === 0, `${layout} inactive header still shows Déplacer`);
    assert(
      reactivate === 1,
      `${layout} inactive header lost Réactiver le suivi`,
    );
  } else {
    assert(moves === 1, `${layout} active header is missing Déplacer`);
  }
  return status === 'inactive' ? ['Réactiver le suivi'] : ['Déplacer'];
}

async function checkDnaDialog(page, header, role, layout) {
  const button = header.getByRole('button', {
    name: 'Validation ADN : non renseignée',
  });
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Ajouter une preuve ADN' });
  await dialog.waitFor();
  const input = dialog.getByRole('textbox');
  assert(
    (await input.getAttribute('type')) === 'url',
    `${role}/${layout}: DNA field is not URL`,
  );
  assert(
    (await input.inputValue()) === '',
    `${role}/${layout}: add dialog did not start empty`,
  );
  assert(
    (await page.evaluate(() =>
      document.activeElement?.getAttribute('type'),
    )) === 'url',
    `${role}/${layout}: focus did not move to the DNA URL field`,
  );
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  return true;
}

async function checkWeekdayRequests(page, header) {
  const select = header.locator('select[name="planned_weekday"]');
  const original = await select.inputValue();
  const next = original === '1' ? '2' : '1';
  const endpoint = /\/api\/boxes\/\d+\/planned-weekday\/$/;
  const requests = [];
  const recordRequest = (request) => {
    if (new URL(request.url()).pathname.startsWith('/api/')) {
      requests.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
  };
  page.on('request', recordRequest);
  try {
    for (const [value, reject] of [
      [next, false],
      [original, true],
    ]) {
      requests.length = 0;
      if (reject) {
        await page.route(endpoint, (route) => route.fulfill({ status: 500 }), {
          times: 1,
        });
      }
      const response = page.waitForResponse((response) =>
        endpoint.test(response.url()),
      );
      await select.selectOption(value);
      const result = await response;
      assert(result.ok() !== reject, 'unexpected weekday PATCH status');
      await header.locator('select[name="planned_weekday"]:enabled').waitFor();
      await page.waitForLoadState('networkidle');
      const path = new URL(result.url()).pathname;
      assert(
        requests.length === 1 && requests[0] === `PATCH ${path}`,
        `weekday save sent unexpected requests: ${requests.join(', ')}`,
      );
      assert(
        (await select.inputValue()) === next,
        'weekday save did not retain the last successful value',
      );
    }
  } finally {
    page.off('request', recordRequest);
  }
}

async function runGroup(group) {
  const context = await browser.newContext({
    viewport: { width: group.widths[0], height: 900 },
    hasTouch: group.touch,
    isMobile: group.touch,
    deviceScaleFactor: 1,
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    serviceWorkers: 'block',
  });
  try {
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === base.origin
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    const { boxPath, orgId } = await setup(page, fixture, group.role, ['box']);
    for (const width of group.widths) {
      for (const code of [activeCode, inactiveCode]) {
        const { header } = await checkView(
          page,
          group.role,
          width,
          code,
          boxPath,
          orgId,
        );
        const layout = expectedLayouts.get(width);
        const shouldTestDna =
          code === activeCode &&
          group.role !== 'viewer' &&
          ((group.role === 'lab' && [1440, 768, 390].includes(width)) ||
            (group.role === 'admin' && [1440, 768, 390].includes(width)));
        if (shouldTestDna) {
          const opened = await checkDnaDialog(page, header, group.role, layout);
          if (group.role === 'admin' && width === 1440) {
            await checkWeekdayRequests(page, header);
          }
          results.push({
            role: group.role,
            width,
            layout,
            dnaDialogOpened: opened,
          });
        }
      }
    }
  } finally {
    await context.close();
  }
}

try {
  await build({
    root: frontend,
    envDir: false,
    build: { outDir: dist, emptyOutDir: false },
    logLevel: 'warn',
  });
  backend = spawn(
    python,
    [
      join(frontend, 'scripts', 'visual-baseline-server.py'),
      dist,
      port,
      instant,
      backendPath,
    ],
    { cwd: repo, env, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  backendExited = new Promise((resolve) => {
    backend.once('exit', resolve);
  });
  const lines = createInterface({ input: backend.stdout });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Visual QA backend startup timed out')),
      60_000,
    );
    lines.on('line', (line) => {
      if (line === 'visual QA ready') {
        clearTimeout(timeout);
        resolve();
      }
    });
    backend.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    backendExited.then((code) => {
      clearTimeout(timeout);
      reject(new Error(`Visual QA backend exited before readiness: ${code}`));
    });
  });

  browser = await chromium.launch({ headless: true });
  for (const group of groups) await runGroup(group);
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        database: 'fresh in-memory SQLite; synthetic seed volume 2',
        widths: [1440, 1024, 768, 390, 360],
        roles: ['admin', 'lab_technician', 'viewer'],
        checks: results,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  if (backend?.exitCode === null) {
    backend.kill();
    await backendExited;
  }
  await rm(temp, { recursive: true, force: true });
}
