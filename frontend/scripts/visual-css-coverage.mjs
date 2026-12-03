import { writeFile } from 'node:fs/promises';

/** Record positive rule matches in Chromium; a missing match is not proof of dead CSS. */
export async function trackCssCoverage(context, page, output) {
  const session = await context.newCDPSession(page);
  const headers = new Map();
  const sheets = new Map();
  const cases = {};
  session.on('CSS.styleSheetAdded', ({ header }) => {
    if (header.sourceURL.endsWith('.css')) {
      headers.set(header.styleSheetId, header.sourceURL);
    }
  });
  session.on('CSS.styleSheetRemoved', ({ styleSheetId }) =>
    headers.delete(styleSheetId),
  );
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  await session.send('CSS.startRuleUsageTracking');
  return {
    async sample(screen) {
      for (const [styleSheetId, url] of headers) {
        if (!sheets.has(url)) {
          const { text } = await session.send('CSS.getStyleSheetText', {
            styleSheetId,
          });
          sheets.set(url, { text, used: new Map() });
        }
      }
      const { coverage } = await session.send('CSS.takeCoverageDelta');
      let matchedRanges = 0;
      for (const rule of coverage) {
        const url = headers.get(rule.styleSheetId);
        if (url && rule.used) {
          sheets.get(url).used.set(rule.startOffset, rule.endOffset);
          matchedRanges++;
        }
      }
      cases[screen] = matchedRanges;
    },
    async stop() {
      await session.send('CSS.stopRuleUsageTracking');
      await session.detach();
      const stylesheets = Object.fromEntries(
        [...sheets].map(([url, sheet]) => [
          url,
          {
            text: sheet.text,
            used: [...sheet.used].sort(([start], [other]) => start - other),
          },
        ]),
      );
      await writeFile(
        output,
        `${JSON.stringify({ cases, stylesheets }, null, 2)}\n`,
      );
    },
  };
}
