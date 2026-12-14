import { columnName, REMOVE } from './i18n-sheet-reviewer-tabs.mjs';

export const range = (
  sheetId,
  startRowIndex,
  endRowIndex,
  startColumnIndex,
  endColumnIndex,
) => ({
  sheetId,
  startRowIndex,
  endRowIndex,
  startColumnIndex,
  endColumnIndex,
});

export function reviewerGridRequests(sheetId, rowCount, before, layout) {
  const { header, data, blocks, groups, text, length, language } = layout;
  const french = language === 'fr';
  const widths = french
    ? [130, 235, 410, 110, 255]
    : [70, 235, 355, 410, 110, 255];
  const requests = widths.map((pixelSize, i) => ({
    updateDimensionProperties: {
      range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 },
      properties: { pixelSize },
      fields: 'pixelSize',
    },
  }));
  requests.push(
    {
      repeatCell: {
        range: range(sheetId, 0, rowCount, 0, header.length),
        cell: {
          userEnteredFormat: { wrapStrategy: 'WRAP', verticalAlignment: 'TOP' },
        },
        fields:
          'userEnteredFormat.wrapStrategy,userEnteredFormat.verticalAlignment',
      },
    },
    { setDataValidation: { range: range(sheetId, 0, rowCount, 0, 1) } },
  );
  for (const [start, end] of blocks) {
    requests.push({
      setDataValidation: {
        range: range(sheetId, start, end, 0, 1),
        rule: {
          condition: french
            ? {
                type: 'ONE_OF_LIST',
                values: ['OK', REMOVE].map((userEnteredValue) => ({
                  userEnteredValue,
                })),
              }
            : { type: 'BOOLEAN' },
          strict: true,
          showCustomUi: true,
        },
      },
    });
  }
  for (const i of [0, ...groups]) {
    const start = i === 0 ? 0 : 1;
    requests.push({
      mergeCells: {
        range: range(sheetId, i, i + 1, start, header.length),
        mergeType: 'MERGE_ALL',
      },
    });
  }
  for (
    let index = (before?.conditionalFormats.length ?? 0) - 1;
    index >= 0;
    index--
  )
    requests.push({ deleteConditionalFormatRule: { sheetId, index } });
  const byLimit = new Map();
  for (const { index, max } of data) {
    if (!byLimit.has(max)) byLimit.set(max, []);
    const ranges = byLimit.get(max);
    const last = ranges.at(-1);
    if (last?.endRowIndex === index) last.endRowIndex++;
    else ranges.push(range(sheetId, index, index + 1, length, length + 1));
  }
  for (const [max, ranges] of byLimit) {
    const formula = `=LEN(INDIRECT("${columnName(text)}"&ROW()))>${max}`;
    requests.push({
      addConditionalFormatRule: {
        index: 0,
        rule: {
          ranges,
          booleanRule: {
            condition: {
              type: 'CUSTOM_FORMULA',
              values: [{ userEnteredValue: formula }],
            },
            format: {
              backgroundColorStyle: {
                rgbColor: { red: 1, green: 0.72, blue: 0.72 },
              },
            },
          },
        },
      },
    });
  }
  return requests;
}
