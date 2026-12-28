import { createRoot } from 'react-dom/client';

import ReadingComment from '../../src/components/ReadingComment';
import { createTranslator } from '../../src/i18n';
import '../../src/styles/index.css';

// Synthetic specimen for the reading-comment clamp browser test. Each case
// renders the real component at the widths the test reads from the URL.
const cases = {
  'short-word-url': `Voir https://example.test/${'culture-observation-'.repeat(25)}`,
  'sentence-long-word': `Counted under the lamp today. Demo${'Polypbase'.repeat(30)}`,
  'japanese-early-space': `観察 ${'ポリプの観察記録です。'.repeat(30)}`,
  'emoji-cut': `${'Demo👨‍👩‍👧🇯🇵'.repeat(60)}`,
  'normal-sentences':
    'Polyps were counted under the lamp after feeding. '.repeat(10),
};

const t = createTranslator('fr');
const widths = (new URLSearchParams(location.search).get('widths') ?? '640')
  .split(',')
  .map(Number);

function Specimen() {
  return (
    <main>
      <h1>Reading comment specimen</h1>
      {widths.flatMap((width) =>
        Object.entries(cases).map(([name, notes]) => (
          <section
            key={`${width}-${name}`}
            data-case={name}
            data-width={width}
            style={{ inlineSize: `${width}px`, marginBlock: '16px' }}
          >
            <ReadingComment
              comment={{
                notes,
                isCurrent: false,
                date: '02/03/2020',
                author: null,
              }}
              t={t}
            />
          </section>
        )),
      )}
    </main>
  );
}

const container = document.getElementById('root');
if (container) createRoot(container).render(<Specimen />);
