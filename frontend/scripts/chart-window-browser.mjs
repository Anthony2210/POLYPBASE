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
  const track = chart.locator('.chart-scrubber-track');
  const date = chart.locator('.chart-scrubber-date').first();
  const endDate = chart.locator('.chart-scrubber-date').last();
  await start.scrollIntoViewIfNeeded();
  const initial = Number(await start.getAttribute('aria-valuenow'));
  const initialDate = await date.getAttribute('datetime');
  const [
    leftDate,
    rightDate,
    rail,
    startText,
    endText,
    visibleText,
    trackText,
  ] = await Promise.all([
    date.boundingBox(),
    endDate.boundingBox(),
    track.boundingBox(),
    date.textContent(),
    endDate.textContent(),
    scrubber.evaluate((node) =>
      Array.from(node.childNodes).flatMap((child) => {
        if (child.nodeType === 1 && child.classList.contains('sr-only'))
          return [];
        const text = child.textContent.trim();
        return text ? [text] : [];
      }),
    ),
    track.textContent(),
  ]);
  assert.deepEqual(visibleText, [startText.trim(), endText.trim()]);
  assert.equal(trackText, '');
  assert.ok(leftDate && rightDate && rail && rail.width > 24);
  assert.ok(
    leftDate.x + leftDate.width <= rail.x && rail.x + rail.width <= rightDate.x,
  );
  const centerY = (rect) => rect.y + rect.height / 2;
  assert.ok(Math.abs(centerY(leftDate) - centerY(rail)) < 2);
  assert.ok(Math.abs(centerY(rightDate) - centerY(rail)) < 2);

  const changedFrom = (value) =>
    start.and(page.locator(`[aria-valuenow]:not([aria-valuenow="${value}"])`));
  await start.press('Shift+ArrowRight');
  await changedFrom(initial).waitFor();
  assert.ok(Number(await start.getAttribute('aria-valuenow')) > initial);
  assert.notEqual(await date.getAttribute('datetime'), initialDate);
  assert.equal(
    await start.evaluate(
      (node) =>
        node.matches(':focus-visible') &&
        getComputedStyle(node).outlineStyle === 'solid',
    ),
    true,
  );
  if (!touch) return;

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
