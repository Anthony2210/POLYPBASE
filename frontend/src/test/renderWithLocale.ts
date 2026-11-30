import { render, type RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';

import { createTranslator, type Language, type Translator } from '../i18n';

/**
 * Renders a component with the translator bound to `language`. Components take
 * their copy through props, so the test builds the element from the translator
 * and asserts the text users see for that locale.
 */
export function renderWithLocale(
  language: Language,
  ui: (t: Translator) => ReactElement,
): RenderResult {
  return render(ui(createTranslator(language)));
}
