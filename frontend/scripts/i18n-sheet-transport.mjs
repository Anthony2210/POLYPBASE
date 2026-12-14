import { isDeepStrictEqual } from 'node:util';
import {
  SECTIONS_HEADER,
  SECTIONS_TAB_TITLE,
  TRANSLATIONS_HEADER,
  TRANSLATIONS_TAB_TITLE,
} from './i18n-sheet-catalog.mjs';
import { languages, REMARK_COLUMN } from './i18n-sheet-review.mjs';
import {
  columnName,
  REVIEWER_HEADER_ROW,
  reviewerTabs,
  reviewerTitles,
} from './i18n-sheet-reviewer-tabs.mjs';
import { range, reviewerGridRequests } from './i18n-sheet-reviewer-grid.mjs';

const MAIN = TRANSLATIONS_TAB_TITLE;
const SECTIONS = SECTIONS_TAB_TITLE;
const BACKUP = `${MAIN} (sauvegarde)`;
const LEGACY = 'À vérifier';
const LEGACY_BACKUP = `${LEGACY} (sauvegarde)`;
const ARCHIVES = [
  `${MAIN} (archive 2026-11, avant bot)`,
  `${MAIN} (archive 2026-11)`,
];
export const WRITTEN_TITLES = [
  MAIN,
  SECTIONS,
  LEGACY,
  LEGACY_BACKUP,
  BACKUP,
  ...reviewerTitles,
];
export const BOT_GRID_PROTECTION = 'polypbase:i18n-reviewer-grid:v1';
const SYNC_TITLES = [
  MAIN,
  SECTIONS,
  LEGACY,
  LEGACY_BACKUP,
  BACKUP,
  ...reviewerTitles,
  ...ARCHIVES,
];
const MAIN_WIDTH = TRANSLATIONS_HEADER.length;
const SECTIONS_WIDTH = SECTIONS_HEADER.length;
const ARCHIVE_WIDTH = 8;
const REVIEW_COLUMNS = languages.map(([, column]) => column);
const STATUS_COLUMNS = REVIEW_COLUMNS.map((column) => column + 1);
const FR_STATUS_COLUMN = STATUS_COLUMNS[0];
const ARCHIVE_EN_STATUS_COLUMN = 4;
const ARCHIVE_STATUS_COLUMNS = [ARCHIVE_EN_STATUS_COLUMN, 7];
const CORRECTION_NOTE =
  'Colonne historique. Son contenu n’est pas importé par le bot.';

const PROPERTIES =
  'properties(sheetId,title,hidden,gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount))';
const GRID_DATA =
  'data(startRow,startColumn,rowData(values(userEnteredValue,note)))';
export const CATALOG_FIELDS = `properties(locale),sheets(${PROPERTIES})`;
export const PROTECTION_FIELDS =
  'sheets(properties(sheetId,title),protectedRanges(protectedRangeId,description,range))';
export const READ_FIELDS = `sheets(${PROPERTIES},merges,conditionalFormats,protectedRanges(protectedRangeId,description,range,unprotectedRanges),${GRID_DATA})`;
const IMPORT_FIELDS = `sheets(${PROPERTIES},${GRID_DATA})`;
const VALUE_FIELDS = `sheets(${PROPERTIES},data(startRow,startColumn,rowData(values(userEnteredValue))))`;
const WIDTH_FIELDS = `sheets(${PROPERTIES},data(startColumn,columnMetadata(pixelSize)))`;
export const WRITE_FIELDS =
  'userEnteredValue,note,userEnteredFormat.textFormat.bold';
export const SHEET_FIELDS = [
  CATALOG_FIELDS,
  PROTECTION_FIELDS,
  READ_FIELDS,
  IMPORT_FIELDS,
  VALUE_FIELDS,
  WIDTH_FIELDS,
  WRITE_FIELDS,
];

const quote = (title) => `'${title.replaceAll("'", "''")}'`;
const a1 = (title, columns) => `${quote(title)}${columns ? `!${columns}` : ''}`;
const columnLetter = (index) => 'ABCDEFGH'[index];
function importRanges(title) {
  const spec = Object.values(reviewerTabs).find((tab) => tab.title === title);
  const target = columnName(spec.text);
  return [a1(title, 'A:B'), a1(title, `${target}:${target}`)];
}

function enteredCell(cell) {
  const value = cell?.userEnteredValue;
  const note = cell?.note;
  return value || note ? { value, note } : null;
}

function readCells(blocks = []) {
  const cells = [];
  for (const { startRow = 0, startColumn = 0, rowData = [] } of blocks) {
    for (const [i, row] of rowData.entries()) {
      for (const [j, cell] of (row.values ?? []).entries()) {
        const entered = enteredCell(cell);
        if (!entered) continue;
        cells[startRow + i] ??= [];
        cells[startRow + i][startColumn + j] = entered;
      }
    }
  }
  return Array.from(cells, (row) => row ?? []);
}

function tabValues(tab, width) {
  return (tab?.cells ?? []).map((row) => {
    const values = Array.from({ length: width }, (_, index) => {
      const cell = row[index]?.value;
      return (
        cell?.stringValue ??
        cell?.formulaValue ??
        cell?.numberValue ??
        cell?.boolValue ??
        ''
      );
    });
    while (values.at(-1) === '') values.pop();
    return values;
  });
}

function reviewNotes(tab, width = MAIN_WIDTH) {
  return (tab?.cells ?? []).map((row) =>
    // Sync also reads pre-migration notes at their old column positions.
    Array.from({ length: width }, (_, index) => row[index]?.note ?? ''),
  );
}

export class MissingTabError extends Error {}

function assertSameSheet(expected, sheet) {
  if (!isDeepStrictEqual(sheet?.properties, expected))
    throw new Error('Bot tabs changed while being read; retry the sync');
}

/** Read only selected tabs; the recovery copy is observed through metadata only. */
export function createTabReader(call) {
  function read(ranges, fields = READ_FIELDS) {
    const params = new URLSearchParams({ fields });
    for (const range of ranges) params.append('ranges', range);
    // Sheets needs %20 rather than the form-encoded + in A1 range values.
    return call(
      `?${params.toString().replace(/\+/g, '%20')}`,
      {},
      'read bot tabs',
    );
  }

  async function snapshot(titles, { importOnly = false } = {}) {
    const catalog = await call(
      `?fields=${CATALOG_FIELDS}`,
      {},
      'list sheet titles',
    );
    const properties = new Map(
      (catalog.sheets ?? []).map((sheet) => [
        sheet.properties.title,
        sheet.properties,
      ]),
    );
    const tabs = new Map(
      titles
        .filter((title) => properties.has(title))
        .map((title) => [title, { properties: properties.get(title) }]),
    );
    const archiveTitle = ARCHIVES.find((title) => tabs.has(title));
    if (archiveTitle) {
      const archive = tabs.get(archiveTitle);
      const width = Math.min(
        archive.properties.gridProperties.columnCount,
        ARCHIVE_WIDTH,
      );
      const rows = await read(
        [a1(archiveTitle, width === 1 ? 'A:A' : 'A:B')],
        VALUE_FIELDS,
      );
      assertSameSheet(archive.properties, rows.sheets?.[0]);
      archive.cells = readCells(rows.sheets[0].data);
      const dimensions = await read(
        [a1(archiveTitle, `A1:${columnLetter(width - 1)}1`)],
        WIDTH_FIELDS,
      );
      assertSameSheet(archive.properties, dimensions.sheets?.[0]);
      const { startColumn = 0, columnMetadata = [] } =
        dimensions.sheets[0].data?.[0] ?? {};
      archive.widths = Array.from(
        { length: width },
        (_, i) => columnMetadata[i - startColumn]?.pixelSize,
      );
    }
    // Recheck the editable grids last to narrow the gap before the write.
    const owned = [...tabs.keys()].filter(
      (title) => title !== BACKUP && !ARCHIVES.includes(title),
    );
    if (owned.length) {
      const ranges = owned.flatMap((title) =>
        importOnly ? importRanges(title) : [a1(title)],
      );
      const data = await read(ranges, importOnly ? IMPORT_FIELDS : READ_FIELDS);
      const sheets = new Map(
        (data.sheets ?? []).map((sheet) => [sheet.properties.title, sheet]),
      );
      for (const title of owned) {
        const tab = tabs.get(title);
        const sheet = sheets.get(title);
        assertSameSheet(tab.properties, sheet);
        tab.cells = readCells(sheet.data);
        tab.merges = sheet.merges ?? [];
        tab.conditionalFormats = sheet.conditionalFormats ?? [];
        tab.botProtection = sheet.protectedRanges?.find(
          ({ description }) => description === BOT_GRID_PROTECTION,
        );
      }
    }
    return {
      tabs,
      archiveTitle,
      locale: catalog.properties?.locale,
      ids: [...properties.values()].map(({ sheetId }) => sheetId),
    };
  }

  return {
    snapshot,
    async readReviewerTabs() {
      const { tabs } = await snapshot(reviewerTitles, { importOnly: true });
      const reviewers = {};
      for (const { title, header } of Object.values(reviewerTabs)) {
        const tab = tabs.get(title);
        if (!tab)
          throw new MissingTabError(`tab ${JSON.stringify(title)} is missing`);
        reviewers[title] = {
          values: tabValues(tab, header.length),
          reviewNotes: reviewNotes(tab, header.length),
        };
      }
      return { reviewers };
    },
  };
}

const rawType = (value) =>
  ({ boolean: 'boolValue', number: 'numberValue' })[typeof value] ??
  'stringValue';

function writeGrid(
  sheetId,
  height,
  width,
  rows,
  { main, notes, reviewer } = {},
) {
  const dataWidth =
    reviewer?.header.length ?? (main ? MAIN_WIDTH : SECTIONS_WIDTH);
  const formulaCells = new Set(reviewer?.formulas.map(([i, j]) => `${i}:${j}`));
  const groups = new Set(reviewer?.groups);
  return {
    updateCells: {
      range: range(sheetId, 0, height, 0, width),
      fields: WRITE_FIELDS,
      // A ranged UpdateCells clears the masked fields outside the supplied rows.
      rows: rows.map((row, i) => ({
        values: Array.from({ length: dataWidth }, (_, j) => {
          const cell = {};
          const value = row[j];
          if (value != null && value !== '') {
            // Only bot-generated counters and progress cells become formulas.
            const generated = reviewer
              ? formulaCells.has(`${i}:${j}`)
              : !main && i > 0 && (j === 2 || j === 3);
            cell.userEnteredValue = {
              [generated ? 'formulaValue' : rawType(value)]: value,
            };
          }
          if (
            i === 0 ||
            (main && j === 0 && value) ||
            (reviewer && (i === REVIEWER_HEADER_ROW || groups.has(i)))
          )
            cell.userEnteredFormat = { textFormat: { bold: true } };
          const note =
            main && i === 0 && j === REMARK_COLUMN
              ? CORRECTION_NOTE
              : notes?.[i]?.[j];
          if (note) cell.note = note;
          return cell;
        }),
      })),
    },
  };
}

const STATUSES = [
  ['Fait', { red: 0.72, green: 0.88, blue: 0.69 }],
  ['À vérifier', { red: 1, green: 0.92, blue: 0.65 }],
  ['Refusé', { red: 0.96, green: 0.72, blue: 0.72 }],
];

function statusRequests(sheetId, oldRules, height, rowCount, editable) {
  const requests = Array.from({ length: oldRules }, (_, i) => ({
    deleteConditionalFormatRule: { sheetId, index: oldRules - i - 1 },
  }));
  const ranges = STATUS_COLUMNS.map((column) =>
    range(sheetId, 1, height, column, column + 1),
  );
  for (const [i, activeRange] of ranges.entries()) {
    const column = STATUS_COLUMNS[i];
    requests.push({
      setDataValidation: {
        range: range(sheetId, 0, rowCount, column, column + 1),
      },
    });
    if (height > 1 && editable)
      requests.push({
        setDataValidation: {
          range: activeRange,
          rule: {
            condition: {
              type: 'ONE_OF_LIST',
              values: STATUSES.map(([userEnteredValue]) => ({
                userEnteredValue,
              })),
            },
            strict: true,
            showCustomUi: true,
          },
        },
      });
  }
  if (height > 1) {
    for (const [index, [userEnteredValue, rgbColor]] of STATUSES.entries()) {
      requests.push({
        addConditionalFormatRule: {
          index,
          rule: {
            ranges,
            booleanRule: {
              condition: { type: 'TEXT_EQ', values: [{ userEnteredValue }] },
              format: { backgroundColorStyle: { rgbColor } },
            },
          },
        },
      });
    }
  }
  return requests;
}

/** Build the single atomic batch, with the recovery copy preceding any rebuild. */
export function updateRequests(snapshot, layout, bot) {
  const { tabs } = snapshot;
  const {
    translations,
    sections,
    merges,
    reviewNotes: notes,
    reviewerLayouts,
  } = layout;
  const requests = [];
  const occupied = new Set(snapshot.ids);
  let nextId = 0;
  const allocate = () => {
    while (occupied.has(nextId)) nextId += 1;
    return nextId++;
  };
  const mainTab = tabs.get(MAIN);
  const backup = tabs.get(BACKUP);
  if (mainTab) {
    const newSheetId = allocate();
    if (backup)
      requests.push({ deleteSheet: { sheetId: backup.properties.sheetId } });
    requests.push(
      {
        duplicateSheet: {
          sourceSheetId: mainTab.properties.sheetId,
          newSheetId,
          newSheetName: BACKUP,
        },
      },
      {
        updateSheetProperties: {
          properties: { sheetId: newSheetId, hidden: true },
          fields: 'hidden',
        },
      },
    );
  }

  for (const [title, rows, reviewer] of [
    [MAIN, translations],
    [SECTIONS, sections],
    ...Object.entries(reviewerLayouts ?? {}).map(([title, reviewer]) => [
      title,
      reviewer.values,
      reviewer,
    ]),
  ]) {
    const main = title === MAIN;
    const before = tabs.get(title);
    const sheetId = before?.properties.sheetId ?? allocate();
    const grid = before?.properties.gridProperties;
    const freeze = reviewer
      ? { frozenRowCount: REVIEWER_HEADER_ROW + 1, frozenColumnCount: 0 }
      : { frozenRowCount: 1, frozenColumnCount: 2 };
    const rowCount = Math.max(rows.length, grid?.rowCount ?? 1000);
    const width =
      reviewer?.header.length ?? (main ? MAIN_WIDTH : SECTIONS_WIDTH);
    const columnCount = Math.max(width, grid?.columnCount ?? 26);
    if (!grid) {
      requests.push({
        addSheet: {
          properties: {
            title,
            sheetId,
            gridProperties: {
              rowCount,
              columnCount,
              ...(main || reviewer ? freeze : {}),
            },
          },
        },
      });
    } else {
      for (const [dimension, length] of [
        ['ROWS', rowCount - grid.rowCount],
        ['COLUMNS', columnCount - grid.columnCount],
      ]) {
        if (length > 0)
          requests.push({ appendDimension: { sheetId, dimension, length } });
      }
      if (before.merges.length)
        requests.push({
          unmergeCells: { range: range(sheetId, 0, rowCount, 0, columnCount) },
        });
      if (main || reviewer)
        requests.push({
          updateSheetProperties: {
            properties: { sheetId, gridProperties: freeze },
            fields:
              'gridProperties.frozenRowCount,gridProperties.frozenColumnCount',
          },
        });
    }
    requests.push(
      writeGrid(sheetId, rowCount, columnCount, rows, {
        main,
        reviewer,
        notes: reviewer?.reviewNotes ?? (main ? notes : undefined),
      }),
    );
    if (reviewer)
      requests.push(
        ...reviewerGridRequests(sheetId, rowCount, before, reviewer),
      );
    if (reviewerLayouts && (reviewer || main)) {
      requests.push(referenceProtection(sheetId, before, bot, reviewer));
    }
    if (!main) continue;
    for (const [start, end] of merges) {
      if (start < end)
        requests.push({
          mergeCells: {
            range: range(sheetId, start - 1, end, 0, 1),
            mergeType: 'MERGE_ALL',
          },
        });
    }
    const widths = [...(tabs.get(snapshot.archiveTitle)?.widths ?? [])];
    widths.splice(FR_STATUS_COLUMN, 0, widths[ARCHIVE_EN_STATUS_COLUMN]);
    for (const [i, pixelSize] of widths.entries()) {
      if (Number.isInteger(pixelSize) && pixelSize > 0)
        requests.push({
          updateDimensionProperties: {
            range: {
              sheetId,
              dimension: 'COLUMNS',
              startIndex: i,
              endIndex: i + 1,
            },
            properties: { pixelSize },
            fields: 'pixelSize',
          },
        });
    }
    const previousFrenchStatus = before?.cells[0]?.[FR_STATUS_COLUMN]?.value;
    if (
      previousFrenchStatus?.stringValue ===
      TRANSLATIONS_HEADER[REVIEW_COLUMNS[1]]
    ) {
      // Old dropdown columns now contain translation text, not statuses.
      for (const column of ARCHIVE_STATUS_COLUMNS) {
        if (column < grid.columnCount)
          requests.push({
            setDataValidation: {
              range: range(sheetId, 0, rowCount, column, column + 1),
            },
          });
      }
    }
    requests.push(
      ...statusRequests(
        sheetId,
        before?.conditionalFormats.length ?? 0,
        rows.length,
        rowCount,
        !reviewerLayouts,
      ),
    );
  }
  for (const title of [LEGACY, LEGACY_BACKUP]) {
    const tab = tabs.get(title);
    if (tab)
      requests.push({ deleteSheet: { sheetId: tab.properties.sheetId } });
  }
  return requests;
}

function referenceProtection(sheetId, before, bot, reviewer) {
  const editable =
    reviewer?.blocks.flatMap(([start, end]) =>
      [0, reviewer.text, reviewer.note].map((column) =>
        range(sheetId, start, end, column, column + 1),
      ),
    ) ?? [];
  const protectedRange = {
    range: { sheetId },
    description: BOT_GRID_PROTECTION,
    warningOnly: false,
    editors: { users: [bot], domainUsersCanEdit: false },
    unprotectedRanges: editable,
  };
  if (!before?.botProtection) return { addProtectedRange: { protectedRange } };
  protectedRange.protectedRangeId = before.botProtection.protectedRangeId;
  return {
    updateProtectedRange: {
      protectedRange,
      fields: 'range,description,warningOnly,editors,unprotectedRanges',
    },
  };
}

/** Recheck all inputs under protection before rebuilding the bot tabs. */
export async function syncCatalogTabs(client, buildTabs) {
  const first = await client.snapshot(SYNC_TITLES);
  const rebuild = async () => {
    const latest = await client.snapshot(SYNC_TITLES);
    for (const title of SYNC_TITLES) {
      if (!isDeepStrictEqual(first.tabs.get(title), latest.tabs.get(title)))
        return {
          aborted: true,
          reason: `tab ${JSON.stringify(title)} changed since the first read; aborting without writing`,
        };
    }
    if (first.locale !== latest.locale)
      return {
        aborted: true,
        reason:
          'spreadsheet locale changed since the first read; aborting without writing',
      };
    const main = latest.tabs.get(MAIN);
    const layout = buildTabs({
      previousTranslations: tabValues(main, MAIN_WIDTH),
      previousSections: tabValues(latest.tabs.get(SECTIONS), SECTIONS_WIDTH),
      archiveRows: tabValues(latest.tabs.get(latest.archiveTitle), 2),
      locale: latest.locale,
      legacyRows: tabValues(latest.tabs.get(LEGACY), 10),
      legacyBackupRows: tabValues(latest.tabs.get(LEGACY_BACKUP), 10),
      reviewNotes: reviewNotes(main),
      previousReviewers: Object.fromEntries(
        Object.values(reviewerTabs).flatMap(({ title, header }) => {
          const tab = latest.tabs.get(title);
          return tab
            ? [
                [
                  title,
                  {
                    values: tabValues(tab, header.length),
                    reviewNotes: reviewNotes(tab, header.length),
                  },
                ],
              ]
            : [];
        }),
      ),
    });
    await client.writeTabs(latest, layout);
    return { ...layout, aborted: false };
  };
  const targets = WRITTEN_TITLES.flatMap((title) => {
    const tab = first.tabs.get(title);
    return tab ? [tab.properties] : [];
  });
  return targets.length
    ? client.withTabProtection(targets, rebuild)
    : rebuild();
}
