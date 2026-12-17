import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import ts from 'typescript';

function loadModuleWithRequire(relativePath, requireMap) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  const require = (specifier) => {
    if (specifier in requireMap) return requireMap[specifier];
    throw new Error(`Unexpected require: ${specifier}`);
  };
  vm.runInNewContext(outputText, { exports, require, URLSearchParams });
  return exports;
}

const catalogue = loadModuleWithRequire(
  '../src/utils/auditActionCatalogue.generated.ts',
  {},
);
const weekday = loadModuleWithRequire('../src/utils/weekday.ts', {});
const temperatureThresholds = loadModuleWithRequire(
  '../src/utils/temperatureThresholds.ts',
  {},
);
const auditJournal = loadModuleWithRequire('../src/utils/auditJournal.ts', {
  './auditActionCatalogue.generated': catalogue,
  './temperatureThresholds': temperatureThresholds,
  './weekday': weekday,
});
const t = Object.assign((key) => key, { language: 'en' });

test('the API type admits null strobilae, distinct from a measured zero', () => {
  const types = readFileSync(
    new URL('../src/types.ts', import.meta.url),
    'utf8',
  );
  assert.match(types, /strobila_count: number \| null;/);
});

test('audit values show an unmeasured strobila count differently from zero', () => {
  assert.equal(
    auditJournal.formatJournalScalar('strobila_count', null, 'en-GB', t),
    'auditValueNotSpecified',
  );
  assert.equal(
    auditJournal.formatJournalScalar('strobila_count', 0, 'en-GB', t),
    '0',
  );
  assert.notEqual(
    auditJournal.formatJournalScalar('strobila_count', null, 'en-GB', t),
    auditJournal.formatJournalScalar('strobila_count', 0, 'en-GB', t),
  );
});

function hasStrobilaReference(path, source) {
  if (path === 'utils/boxSharing.ts') {
    source = source.replace(
      /'observation\.strobila_count':\s*'shareStrobilae'(?=\s*[,}])/,
      '',
    );
  }
  if (path === 'components/BoxDetailsHistory.test.tsx') {
    source = source.replace(/^\s*strobila_count: null,\s*$/m, '');
  }
  return /strobila_count|strobiles/.test(source);
}

test('sharing labels are metadata but numerical strobila readers remain detectable', () => {
  const path = 'utils/boxSharing.ts';
  const label = "'observation.strobila_count': 'shareStrobilae',";
  assert.equal(hasStrobilaReference(path, label), false);
  assert.equal(hasStrobilaReference('other.ts', label), true);
  for (const expression of [
    'Number(row.strobila_count)',
    '+row.strobila_count',
    'row.strobila_count ?? 0',
    'row.strobila_count || 0',
    'Number(row.strobiles)',
  ]) {
    assert.equal(
      hasStrobilaReference(
        path,
        `${label}
const count = ${expression};`,
      ),
      true,
      expression,
    );
  }
});

test('no unreviewed numerical strobila references exist outside the typed API', () => {
  const root = new URL('../src/', import.meta.url);
  const offenders = [];
  const walk = (directory) => {
    for (const name of readdirSync(directory)) {
      const path = new URL(
        `${name}${statSync(new URL(`${directory.href}${name}`)).isDirectory() ? '/' : ''}`,
        directory,
      );
      if (statSync(path).isDirectory()) walk(path);
      else if (
        /\.(ts|tsx)$/.test(name) &&
        hasStrobilaReference(
          path.pathname.split('/src/')[1],
          readFileSync(path, 'utf8'),
        )
      ) {
        offenders.push(path.pathname.split('/src/')[1]);
      }
    }
  };
  walk(root);
  // Sharing metadata labels name the field without coercing its scientific value.
  assert.deepEqual(offenders.sort(), ['types.ts']);
});
