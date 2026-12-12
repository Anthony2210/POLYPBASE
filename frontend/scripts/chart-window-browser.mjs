import assert from 'node:assert/strict';

export const chartViewports = [1440, 1024, 768, 390];

export async function assertChartWindow(page, chart, { touch }) {
  const scrubber = chart.getByRole('group', {
    name: 'Displayed period',
    exact: true,
  });
  await scrubber.waitFor();
  assert.equal(
    await chart.getByText('Displayed period', { exact: true }).count(),
    0,
  );
  assert.equal(
    await chart.getByText('Full history', { exact: true }).count(),
    0,
  );
  const start = scrubber.getByRole('slider', {
    name: 'Start of displayed period',
  });
  const end = scrubber.getByRole('slider', { name: 'End of displayed period' });
  const track = start.locator('..');
  const tooltip = start.locator('time');
  await start.scrollIntoViewIfNeeded();
  const initial = Number(await start.getAttribute('aria-valuenow'));
  const initialDate = await start.getAttribute('aria-valuetext');
  assert.equal(await scrubber.locator('time').count(), 0, 'No idle dates');
  assert.equal(await track.textContent(), '', 'No stray zero on either handle');
  const generated = await scrubber
    .getByRole('slider')
    .evaluateAll((sliders) =>
      sliders.flatMap((slider) =>
        ['::before', '::after'].map(
          (pseudo) => getComputedStyle(slider, pseudo).content,
        ),
      ),
    );
  assert.ok(
    generated.every(
      (content) =>
        content === 'none' || content === 'normal' || content === '""',
    ),
  );
  const assertCurrentTooltip = async () => {
    await tooltip.waitFor();
    const [date, accessibleDate] = await start.evaluate((node) => [
      node.querySelector('time')?.textContent,
      node.getAttribute('aria-valuetext'),
    ]);
    assert.equal(date, accessibleDate);
  };
  await start.focus();
  await tooltip.waitFor();
  assert.equal(await tooltip.textContent(), initialDate);
  await end.focus();
  assert.equal(await tooltip.count(), 0);
  const endTooltip = end.locator('time');
  await endTooltip.waitFor();
  assert.equal(
    await endTooltip.textContent(),
    await end.getAttribute('aria-valuetext'),
  );
  const centerY = (rect) => rect.y + rect.height / 2;

  const changedFrom = (value) =>
    start.and(page.locator(`[aria-valuenow]:not([aria-valuenow="${value}"])`));
  await page.keyboard.press('Shift+Tab');
  assert.equal(
    await start.evaluate((node) => node === document.activeElement),
    true,
  );
  await page.keyboard.press('Shift+ArrowRight');
  await changedFrom(initial).waitFor();
  assert.ok(Number(await start.getAttribute('aria-valuenow')) > initial);
  assert.notEqual(await start.getAttribute('aria-valuetext'), initialDate);
  await assertCurrentTooltip();
  assert.equal(
    await start.evaluate(
      (node) =>
        node.matches(':focus-visible') &&
        getComputedStyle(node).outlineStyle === 'solid',
    ),
    true,
  );
  await start.evaluate((node) => node.blur());
  assert.equal(await tooltip.count(), 0);

  const before = Number(await start.getAttribute('aria-valuemin'));
  await start.press('Home');
  await start.and(page.locator(`[aria-valuenow="${before}"]`)).waitFor();
  await start.evaluate((node) =>
    node.scrollIntoView({
      block: 'center',
      inline: 'nearest',
      behavior: 'instant',
    }),
  );
  const bounds = await start.boundingBox();
  const target = await track.boundingBox();
  assert.ok(bounds && target);
  const x = Math.round(bounds.x + bounds.width / 2);
  const y = Math.round(centerY(bounds));
  assert.equal(
    await start.evaluate(
      (node, { x, y }) => {
        const hit = document.elementFromPoint(x, y);
        return hit === node ? 'start thumb' : hit?.outerHTML.slice(0, 200);
      },
      { x, y },
    ),
    'start thumb',
    'The touch starts on the thumb, not a sticky overlay',
  );
  const distance = Math.min(42, Math.round(target.width / 3));
  if (!touch) {
    await start.evaluate((node) => node.blur());
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + distance, y, { steps: 4 });
    await changedFrom(before).waitFor();
    await assertCurrentTooltip();
    await page.mouse.up();
    return;
  }
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y }],
    });
    for (let step = 1; step <= 4; step++) {
      await session.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: x + Math.round((distance * step) / 4), y }],
      });
    }
    await changedFrom(before).waitFor();
    await assertCurrentTooltip();
    await session.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    });
  } finally {
    await session.detach();
  }
  await changedFrom(before).waitFor();
  assert.ok(
    Number(await start.getAttribute('aria-valuenow')) > before,
    'Touch drag narrows the displayed period',
  );
}
