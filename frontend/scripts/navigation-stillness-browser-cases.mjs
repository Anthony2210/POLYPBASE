import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

const exact = { exact: true };
// Set to an existing temporary directory to keep synthetic screenshots and measurements.
const navigationEvidence = process.env.POLYPBASE_NAVIGATION_EVIDENCE;

async function checkProfileRing(
  profile,
  variant,
  selected,
  { hovered = false } = {},
) {
  const { actual, expected, outlineStyle, outlineWidth, outlineOffset } =
    await profile.evaluate(
      (button, { layout, selected, hovered }) => {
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
          fill: 'rgba(0, 0, 0, 0)',
          badgeFill: token('--color-primary-soft'),
          badgeInk: token('--color-nav-selected-ink'),
          nameInk: name
            ? token(selected ? '--color-primary' : '--color-ink')
            : null,
          ring: token(selected ? '--color-primary' : '--color-line-strong'),
          ...(hovered ? { hovered: true } : {}),
        };
        probe.remove();
        return {
          actual: {
            fill: getComputedStyle(layout === 'phone' ? icon : button)
              .backgroundColor,
            badgeFill: getComputedStyle(badge).backgroundColor,
            badgeInk: getComputedStyle(badge).color,
            nameInk: name ? getComputedStyle(name).color : null,
            ring: getComputedStyle(badge).outlineColor,
            ...(hovered ? { hovered: button.matches(':hover') } : {}),
          },
          expected,
          outlineStyle: getComputedStyle(badge).outlineStyle,
          outlineWidth: getComputedStyle(badge).outlineWidth,
          outlineOffset: getComputedStyle(badge).outlineOffset,
        };
      },
      { layout: variant, selected, hovered },
    );
  assert.deepEqual(actual, expected, `Profile selection state: ${selected}`);
  assert.equal(outlineStyle, 'solid');
  assert.equal(outlineWidth, '2px');
  assert.equal(outlineOffset, '2px');
  if (selected) {
    const contrast = await profile.evaluate((button) => {
      const badge = button.firstElementChild.firstElementChild;
      const foreground = getComputedStyle(badge)
        .outlineColor.match(/[\d.]+/g)
        .slice(0, 3)
        .map(Number);
      const probe = document.createElement('span');
      probe.style.color = 'var(--color-surface)';
      document.body.append(probe);
      const background = getComputedStyle(probe)
        .color.match(/[\d.]+/g)
        .slice(0, 3)
        .map(Number);
      probe.remove();
      const luminance = (rgb) => {
        const channels = rgb.map((value) => {
          const channel = value / 255;
          return channel <= 0.04045
            ? channel / 12.92
            : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return (
          0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
        );
      };
      const [dark, light] = [luminance(foreground), luminance(background)].sort(
        (a, b) => a - b,
      );
      return (light + 0.05) / (dark + 0.05);
    });
    assert.ok(contrast >= 3, `Selected ring contrast is ${contrast}:1`);
  }
  const icon = profile.locator(':scope > span').first();
  const badge = icon.locator(':scope > span').first();
  const [iconBox, badgeBox] = await Promise.all([
    icon.boundingBox(),
    badge.boundingBox(),
  ]);
  assert.ok(iconBox && badgeBox);
  assert.ok(
    Math.abs(
      iconBox.x + iconBox.width / 2 - (badgeBox.x + badgeBox.width / 2),
    ) <= 0.5,
    'Profile ring stays centered on the badge',
  );
}

async function checkFillAxis(
  button,
  icon,
  token,
  state,
  { hovered = false } = {},
) {
  // Read the painted pixels so this covers the whole fill, not just its CSS box.
  const png = await button.screenshot({ scale: 'css' });
  const [box, glyph] = await Promise.all([
    button.boundingBox(),
    icon.boundingBox(),
  ]);
  const { left, right, isHovered } = await button.evaluate(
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
      return { left, right, isHovered: element.matches(':hover') };
    },
    { png: png.toString('base64'), token },
  );
  if (hovered) {
    assert.ok(
      isHovered,
      `${state}: hover was lost (fill x=${left}–${right} in the screenshot)`,
    );
  }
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

// Hover, measure and compare in one attempt. A late render can shift the
// navigation bar and drop the hover between a separate wait and a later check,
// so every attempt re-hovers and `check` must assert `:hover` itself.
async function hoverAndCheck(page, target, check, { timeoutMs = 5000 } = {}) {
  await page.waitForLoadState('networkidle');
  await page.mouse.move(0, 0);
  const deadline = Date.now() + timeoutMs;
  let lastError;
  do {
    await target.hover();
    try {
      return await check();
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      lastError = error;
    }
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => resolve())),
    );
  } while (Date.now() < deadline);
  lastError.message = `Hovered state did not hold within ${timeoutMs}ms. Last measurement: ${lastError.message}`;
  throw lastError;
}

async function captureProfileStates(page, profile, prefix, selected) {
  const capture = async (state) => {
    await page.screenshot({
      path: join(navigationEvidence, `${prefix}-${state}.png`),
      animations: 'disabled',
    });
  };
  await page.mouse.move(0, 0);
  await capture(selected ? 'selected' : 'normal');
  await hoverAndCheck(page, profile, async () => {
    await capture(selected ? 'selected-hover' : 'hover');
    const evidence = await profile.evaluate((button) => ({
      hovered: button.matches(':hover'),
      outlineStyle: getComputedStyle(button.firstElementChild.firstElementChild)
        .outlineStyle,
    }));
    assert.deepEqual(
      evidence,
      { hovered: true, outlineStyle: 'solid' },
      'Hover evidence must show the hovered Profile ring',
    );
  });
  await profile.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert.equal(
    await profile.evaluate((button) => button.matches(':focus-visible')),
    true,
    'Profile must retain its visible keyboard focus state',
  );
  await capture(selected ? 'selected-focus' : 'focus');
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
        if (current === 'Profil') {
          await checkProfileRing(profile, 'sidebar', true);
        } else {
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
        if (navigationEvidence && height === 900) {
          await page.waitForLoadState('networkidle');
          await captureProfileStates(
            page,
            profile,
            'desktop-open',
            current === 'Profil',
          );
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
            const footer = nav.locator(':scope > div').last();
            const separator = await footer.evaluate((element) => {
              const style = getComputedStyle(element, '::before');
              const groupLabels = element.parentElement.querySelectorAll(
                '[class*="groupLabel"]',
              );
              const group = groupLabels[groupLabels.length - 1];
              const groupLine = getComputedStyle(group, '::after');
              const box = element.getBoundingClientRect();
              const groupBox = group.getBoundingClientRect();
              return {
                width: style.inlineSize,
                left: style.insetInlineStart,
                x: box.x + Number.parseFloat(style.insetInlineStart),
                groupX:
                  groupBox.x + Number.parseFloat(groupLine.insetInlineStart),
                color: style.borderTopColor,
                groupColor: groupLine.borderTopColor,
                expectedWidth: getComputedStyle(element)
                  .getPropertyValue('--sidebar-icon-slot')
                  .trim(),
                groupWidth: groupLine.inlineSize,
              };
            });
            assert.equal(separator.width, separator.expectedWidth);
            assert.equal(separator.groupWidth, separator.expectedWidth);
            assert.equal(separator.left, '0px');
            assert.equal(separator.x, separator.groupX);
            assert.equal(separator.color, separator.groupColor);
            measured.separator = separator;
            if (height === 420) await checkSidebarScroll(nav, profile, height);
            await page.mouse.move(150, 0);
            if (navigationEvidence && height === 900) {
              await page.waitForLoadState('networkidle');
              await captureProfileStates(
                page,
                profile,
                'desktop-collapsed',
                current === 'Profil',
              );
            }
            const selected = entry(current);
            const selectedIcon =
              current === 'Profil' ? targets.badge : targets.Suivi;
            const other = entry(current === 'Profil' ? 'Suivi' : 'Profil');
            const otherIcon =
              current === 'Profil' ? targets.Suivi : targets.badge;
            if (current === 'Profil') {
              await checkProfileRing(selected, 'sidebar', true);
              await hoverAndCheck(page, selected, () =>
                checkProfileRing(selected, 'sidebar', true, { hovered: true }),
              );
              const hover = await hoverAndCheck(page, other, () =>
                checkFillAxis(
                  other,
                  otherIcon,
                  '--color-primary-faint',
                  'Unselected hover',
                  { hovered: true },
                ),
              );
              measured.fills = { profile: 'transparent', hover };
            } else {
              const selectedFill = await checkFillAxis(
                selected,
                selectedIcon,
                '--color-primary',
                `${current} selected`,
              );
              const selectedHover = await hoverAndCheck(page, selected, () =>
                checkFillAxis(
                  selected,
                  selectedIcon,
                  '--color-primary-hover',
                  `${current} selected and hovered`,
                  { hovered: true },
                ),
              );
              await hoverAndCheck(page, other, () =>
                checkProfileRing(other, 'sidebar', false, { hovered: true }),
              );
              measured.fills = { selectedFill, selectedHover, profile: 'ring' };
            }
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
      const nav = page.locator(`[data-navigation="${variant}"]`);
      const profileEntry = () =>
        nav.getByRole('button', { name: 'Profil', ...exact });
      await page.goto(getOrigin());
      const normalProfile = profileEntry();
      await normalProfile.waitFor();
      const normalIsSelected =
        (await normalProfile.getAttribute('aria-current')) === 'page';
      await hoverAndCheck(page, normalProfile, () =>
        checkProfileRing(normalProfile, variant, normalIsSelected, {
          hovered: true,
        }),
      );
      if (navigationEvidence) {
        await captureProfileStates(
          page,
          normalProfile,
          device,
          normalIsSelected,
        );
      }
      await page.goto(`${getOrigin()}/profile`);
      const profile = profileEntry().and(nav.locator('[aria-current="page"]'));
      await profile.waitFor();
      await checkProfileRing(profile, variant, true);
      if (navigationEvidence) {
        await page.waitForLoadState('networkidle');
        await captureProfileStates(page, profile, device, true);
      }
    });
  }

  test('selected Profile ring remains visible in forced-colors mode', async (t) => {
    const page = await openPage(t, 1440, 0, {
      forcedColors: 'active',
      height: 900,
    });
    await page.goto(`${getOrigin()}/profile`);
    const nav = page.locator('[data-navigation="sidebar"]');
    const profile = nav
      .getByRole('button', { name: 'Profil', ...exact })
      .and(nav.locator('[aria-current="page"]'));
    await profile.waitFor();
    const badge = profile
      .locator(':scope > span')
      .first()
      .locator(':scope > span')
      .first();
    const ring = await badge.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        color: style.outlineColor,
        style: style.outlineStyle,
        width: style.outlineWidth,
      };
    });
    assert.notEqual(ring.color, 'rgba(0, 0, 0, 0)');
    assert.equal(ring.style, 'solid');
    assert.equal(ring.width, '2px');
  });
}
