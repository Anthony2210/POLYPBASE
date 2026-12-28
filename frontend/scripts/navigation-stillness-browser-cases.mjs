import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

const exact = { exact: true };
// Set to an existing temporary directory to keep synthetic screenshots and measurements.
const navigationEvidence = process.env.POLYPBASE_NAVIGATION_EVIDENCE;

async function checkSelectedProfile(profile, variant) {
  const { actual, expected } = await profile.evaluate((button, layout) => {
    const icon = button.firstElementChild;
    const badge = icon.firstElementChild;
    const name = document.getElementById(
      button.getAttribute('aria-describedby'),
    );
    const probe = document.createElement('span');
    probe.hidden = true;
    document.body.append(probe);
    function token(name) {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    }
    const expected = {
      fill: token('--color-line-soft'),
      badgeFill: token('--color-primary-soft'),
      badgeInk: token('--color-nav-selected-ink'),
      nameInk: name ? token('--color-ink') : null,
    };
    probe.remove();
    return {
      actual: {
        fill: getComputedStyle(layout === 'phone' ? icon : button)
          .backgroundColor,
        badgeFill: getComputedStyle(badge).backgroundColor,
        badgeInk: getComputedStyle(badge).color,
        nameInk: name ? getComputedStyle(name).color : null,
      },
      expected,
    };
  }, variant);
  assert.deepEqual(actual, expected);
}

async function checkFillAxis(button, icon, token, state) {
  // Read the painted pixels so this covers the whole fill, not just its CSS box.
  const png = await button.screenshot({ scale: 'css' });
  const [box, glyph] = await Promise.all([
    button.boundingBox(),
    icon.boundingBox(),
  ]);
  const { left, right } = await button.evaluate(
    async (element, { png, token }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const context = new OffscreenCanvas(image.width, image.height).getContext(
        '2d',
      );
      context.fillStyle = getComputedStyle(element)
        .getPropertyValue(token)
        .trim();
      context.fillRect(0, 0, 1, 1);
      const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      let left = image.width;
      let right = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (
          pixels[i] === red &&
          pixels[i + 1] === green &&
          pixels[i + 2] === blue
        ) {
          const x = (i / 4) % image.width;
          left = Math.min(left, x);
          right = Math.max(right, x + 1);
        }
      }
      return { left, right };
    },
    { png: png.toString('base64'), token },
  );
  assert.ok(right > left, `${state}: expected to see ${token} fill`);
  const fillLeft = Math.floor(box.x) + left;
  const fillRight = Math.floor(box.x) + right;
  const fillCenter = (fillLeft + fillRight) / 2;
  const iconCenter = glyph.x + glyph.width / 2;
  assert.ok(
    Math.abs(fillCenter - iconCenter) <= 0.5,
    `${state}: fill x=${fillLeft}–${fillRight}, center ${fillCenter}; icon center ${iconCenter}`,
  );
  return { fillLeft, fillRight, fillCenter, iconCenter };
}

async function checkSidebarScroll(nav, profile, height) {
  const beforeScroll = await profile.boundingBox();
  const scroller = nav.getByRole('group', { name: 'Gestion' }).locator('..');
  const scrollTop = await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  assert.ok(scrollTop > 0, 'Destinations must scroll on the short screen');
  assert.deepEqual(await profile.boundingBox(), beforeScroll);
  assert.ok(
    beforeScroll.y >= 0 && beforeScroll.y + beforeScroll.height <= height,
  );
  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
}

export function registerNavigationStillnessCases(openPage, getOrigin) {
  // Use the full administrator sidebar so all three groups are measured.
  for (const height of [900, 420]) {
    for (const [path, current] of [
      ['/', 'Suivi'],
      ['/profile', 'Profil'],
    ]) {
      test(`Desktop navigation stays still at 1440x${height} on ${current}`, async (t) => {
        const page = await openPage(t, 1440, 0, {
          height,
          reducedMotion: 'no-preference',
        });
        await page.goto(`${getOrigin()}${path}`);
        const nav = page.locator('[data-navigation="sidebar"]');
        const entry = (name) => nav.getByRole('button', { name, ...exact });
        await entry(current)
          .and(nav.locator('[aria-current="page"]'))
          .waitFor();
        await page.evaluate(() => document.fonts.ready);

        const profile = entry('Profil');
        const toggle = nav.getByRole('button', {
          name: /^(Réduire|Agrandir) le menu$/,
        });
        const targets = {
          logo: page.locator('.sidebar .brand-mark img'),
          ...Object.fromEntries(
            [
              'Suivi',
              'Vue d’ensemble',
              'Emplacements',
              'Étiquettes',
              'Exports',
              'Administration',
            ].map((name) => [name, entry(name).locator('svg')]),
          ),
          badge: profile.locator('span[aria-hidden="true"]'),
          toggle,
          'toggle icon': toggle.locator('svg'),
        };
        const positions = async () =>
          Object.fromEntries(
            await Promise.all(
              Object.entries(targets).map(async ([name, target]) => {
                const box = await target.boundingBox();
                assert.ok(box, `${name} must have a bounding box`);
                return [name, box];
              }),
            ),
          );
        const open = await positions();
        assert.ok(open.badge.y + open.badge.height <= open.toggle.y);
        const measured = { open };
        if (current === 'Profil')
          await checkSelectedProfile(profile, 'sidebar');
        else {
          const colors = await entry(current).evaluate((button) => {
            const actual = getComputedStyle(button).backgroundColor;
            button.style.color = 'var(--color-primary)';
            const primary = getComputedStyle(button).color;
            button.style.removeProperty('color');
            return { actual, primary };
          });
          assert.equal(
            colors.actual,
            colors.primary,
            'Suivi keeps its primary fill',
          );
        }
        if (height === 420) await checkSidebarScroll(nav, profile, height);
        if (navigationEvidence && height === 900 && current === 'Profil') {
          await page.waitForLoadState('networkidle');
          await page.screenshot({
            path: join(navigationEvidence, 'desktop-open.png'),
            animations: 'disabled',
          });
        }
        const differences = [];
        for (const [action, nextAction] of [
          ['Réduire le menu', 'Agrandir le menu'],
          ['Agrandir le menu', 'Réduire le menu'],
        ]) {
          await entry(action).click();
          await entry(nextAction).waitFor();
          const actual = await positions();
          const collapsed = nextAction === 'Agrandir le menu';
          measured[collapsed ? 'collapsed' : 'reopened'] = actual;
          if (collapsed) {
            if (height === 420) await checkSidebarScroll(nav, profile, height);
            await page.mouse.move(150, 0);
            if (navigationEvidence && height === 900) {
              await page.waitForLoadState('networkidle');
              const file =
                current === 'Profil'
                  ? 'desktop-collapsed.png'
                  : 'desktop-collapsed-suivi.png';
              await page.screenshot({
                path: join(navigationEvidence, file),
                animations: 'disabled',
              });
            }
            const selected = entry(current);
            const selectedIcon =
              current === 'Profil' ? targets.badge : targets.Suivi;
            const other = entry(current === 'Profil' ? 'Suivi' : 'Profil');
            const otherIcon =
              current === 'Profil' ? targets.Suivi : targets.badge;
            const selectedFill = await checkFillAxis(
              selected,
              selectedIcon,
              current === 'Profil' ? '--color-line-soft' : '--color-primary',
              `${current} selected`,
            );
            await selected.hover();
            const selectedHover = await checkFillAxis(
              selected,
              selectedIcon,
              current === 'Profil' ? '--color-line' : '--color-primary-hover',
              `${current} selected and hovered`,
            );
            await other.hover();
            const hover = await checkFillAxis(
              other,
              otherIcon,
              '--color-primary-faint',
              'Unselected hover',
            );
            measured.fills = { selectedFill, selectedHover, hover };
          }
          for (const [name, box] of Object.entries(actual)) {
            for (const key of ['x', 'y', 'width', 'height']) {
              if (Math.abs(box[key] - open[name][key]) > 0.5)
                differences.push(
                  `${action}: ${name}.${key} ${open[name][key]} → ${box[key]}`,
                );
            }
          }
        }
        if (navigationEvidence) {
          await writeFile(
            join(navigationEvidence, `${height}-${current}.json`),
            JSON.stringify(measured, null, 2),
          );
        }
        assert.deepEqual(
          differences,
          [],
          'Bounding boxes must stay within 0.5 px',
        );
      });
    }
  }

  for (const [device, variant, width, height] of [
    ['tablet', 'rail', 960, 600],
    ['phone', 'phone', 390, 844],
  ]) {
    test(`Navigation shows the current Profile on ${device}`, async (t) => {
      const page = await openPage(t, width, 0, { hasTouch: true, height });
      await page.goto(`${getOrigin()}/profile`);
      const nav = page.locator(`[data-navigation="${variant}"]`);
      const profile = nav
        .getByRole('button', { name: 'Profil', ...exact })
        .and(nav.locator('[aria-current="page"]'));
      await profile.waitFor();
      await checkSelectedProfile(profile, variant);
      if (navigationEvidence) {
        await page.waitForLoadState('networkidle');
        await page.screenshot({
          path: join(navigationEvidence, `${device}.png`),
          animations: 'disabled',
        });
      }
    });
  }
}
