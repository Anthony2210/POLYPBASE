import { useState } from 'react';
import { createRoot } from 'react-dom/client';

import Checkbox from '../../src/components/Checkbox';
import '../../src/styles/index.css';

// Synthetic specimen for the checkbox base-rule browser test: one shared
// Checkbox and one bare native checkbox, both styled by the app stylesheets.
function Specimen() {
  const [checked, setChecked] = useState(false);
  return (
    <main>
      <h1>Checkbox base specimen</h1>
      <Checkbox
        id="shared-checkbox"
        label="Shared checkbox"
        secondary="Secondary detail"
        checked={checked}
        onChange={setChecked}
      />
      <label id="native-label" htmlFor="native-checkbox">
        <input id="native-checkbox" type="checkbox" />
        Native checkbox
      </label>
    </main>
  );
}

const container = document.getElementById('root');
if (container) createRoot(container).render(<Specimen />);
