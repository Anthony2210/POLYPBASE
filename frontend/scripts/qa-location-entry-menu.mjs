import assert from 'node:assert/strict';
import { join } from 'node:path';

const labels = {
  fr: {
    record: 'Saisir',
    more: 'Plus d’actions',
    temperature: 'Température',
    salinity: 'Salinité',
    temperatureDialog: 'Saisir une température',
    salinityDialog: 'Saisir une salinité',
    saveTemperature: 'Enregistrer la température',
    saveSalinity: 'Enregistrer la salinité',
    viewBoxes: 'Voir les boîtes',
  },
  ja: {
    record: '記録する',
    more: 'その他の操作',
    temperature: '水温',
    salinity: '塩分',
  },
};

export async function verifyLocationEntryMenu({
  page,
  origin,
  state,
  gates,
  language,
  viewport,
  hasTouch,
  directory,
}) {
  const text = labels[language];
  const sheet = `${origin}/zones/31`;
  const chart = page.locator('.zone-probe-chart-section .probe-series-line');
  const record = page.getByRole('button', { name: text.record, exact: true });
  const more = page.getByRole('button', { name: text.more, exact: true });
  const menu = page.getByRole('menu', { name: text.record });
  const temperature = menu.getByRole('menuitem', {
    name: text.temperature,
    exact: true,
  });
  const salinity = menu.getByRole('menuitem', {
    name: text.salinity,
    exact: true,
  });
  const activate = (locator) => (hasTouch ? locator.tap() : locator.click());
  const keyboardTest = viewport.width === 1440 && language === 'fr';
  if (keyboardTest) {
    state.allowTemperature = false;
    state.writes = [];
    const finish = gates.hold('/api/thermal-zones/31/probe-readings/');
    await page.goto(sheet);
    await record.press('ArrowDown');
    await salinity.waitFor();
    assert(
      await temperature.isDisabled(),
      'Temperature is disabled while being checked',
    );
    await salinity.and(page.locator(':focus')).waitFor();
    assert(await salinity.isEnabled());
    await page.keyboard.press('Escape');
    await record.and(page.locator(':focus')).waitFor();
    finish();
    await chart.waitFor();
    await record.press('ArrowDown');
    assert(
      await temperature.isDisabled(),
      'A refused temperature is disabled after the check',
    );
    assert(await salinity.isEnabled());
    await page.keyboard.press('Escape');
  }
  state.allowTemperature = true;
  await page.goto(sheet);
  await chart.waitFor();
  await more.waitFor();
  await activate(record);
  await temperature.and(page.locator(':enabled')).waitFor();
  assert(await salinity.isEnabled());
  if (hasTouch) {
    assert((await record.boundingBox()).height >= 44, 'Entry touch target');
    assert(
      (await temperature.boundingBox()).height >= 44,
      'Menu item touch target',
    );
  }
  const visible = await menu.evaluate((panel) => {
    const { left, right, top, bottom } = panel.getBoundingClientRect();
    return (
      left >= 0 &&
      right <= innerWidth &&
      top >= 0 &&
      bottom <= innerHeight &&
      [...panel.querySelectorAll('button')].every((item) => {
        const box = item.getBoundingClientRect();
        return item.contains(
          document.elementFromPoint(
            box.left + box.width / 2,
            box.top + box.height / 2,
          ),
        );
      })
    );
  });
  assert(
    visible,
    'The viewport and bottom navigation do not clip or cover the menu',
  );
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.screenshot({
    path: join(directory, `${language}-${viewport.width}-entry-menu.png`),
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
  await record.and(page.locator(':focus')).waitFor();
  if (!keyboardTest) return;

  const controls = [
    {
      action: temperature,
      dialog: text.temperatureDialog,
      save: text.saveTemperature,
      move: 'Home',
    },
    {
      action: salinity,
      dialog: text.salinityDialog,
      save: text.saveSalinity,
      move: 'End',
    },
  ];
  for (const { action, dialog: title, save, move } of controls) {
    const dialog = page.getByRole('dialog', { name: title });
    for (const submit of [false, true]) {
      await record.press('ArrowDown');
      await temperature.and(page.locator(':enabled')).waitFor();
      await page.keyboard.press(move);
      assert(await action.evaluate((item) => item === document.activeElement));
      await page.keyboard.press('Enter');
      await dialog.waitFor();
      const input = dialog.getByRole('spinbutton');
      await input.and(page.locator(':focus')).waitFor();
      if (submit) {
        await input.fill('0');
        await dialog.getByRole('button', { name: save }).click();
      } else await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await record.and(page.locator(':focus')).waitFor();
    }
  }
  assert.deepEqual(
    state.writes.map(({ kind, payload }) => [
      kind,
      kind === 'temperature' ? payload.temperature_c : payload.salinity_psu,
    ]),
    [
      ['temperature', '0'],
      ['salinity', '0'],
    ],
  );

  state.role = 'viewer';
  await page.goto(sheet);
  await page
    .getByRole('button', { name: text.viewBoxes, exact: true })
    .waitFor();
  assert.equal(await record.count(), 0);
  assert.equal(await more.count(), 0);
}
