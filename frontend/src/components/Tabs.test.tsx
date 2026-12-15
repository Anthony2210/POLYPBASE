import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import Tabs from './Tabs';

function Harness() {
  const [tab, setTab] = useState<'preferences' | 'security'>('preferences');
  return (
    <>
      <Tabs
        idPrefix="profile"
        label="Profile sections"
        options={[
          { value: 'preferences', label: 'Preferences' },
          { value: 'security', label: 'Security' },
        ]}
        value={tab}
        onChange={setTab}
      />
      <div
        id={`profile-panel-${tab}`}
        role="tabpanel"
        aria-labelledby={`profile-tab-${tab}`}
      >
        {tab === 'preferences' ? 'Preferences panel' : 'Security panel'}
      </div>
    </>
  );
}

describe('Tabs', () => {
  it('switches tabs on click and keyboard navigation', async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const preferencesTab = screen.getByRole('tab', { name: 'Preferences' });
    const securityTab = screen.getByRole('tab', { name: 'Security' });
    expect(preferencesTab.getAttribute('aria-selected')).toBe('true');
    expect(securityTab.getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tabpanel').textContent).toBe('Preferences panel');

    preferencesTab.focus();
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(securityTab);
    expect(securityTab.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tabpanel').textContent).toBe('Security panel');

    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(preferencesTab);
    expect(preferencesTab.getAttribute('aria-selected')).toBe('true');

    await user.click(securityTab);
    expect(securityTab.getAttribute('aria-selected')).toBe('true');
  });
});
