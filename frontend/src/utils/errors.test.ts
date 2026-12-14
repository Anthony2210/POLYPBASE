import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, apiDownload, apiGet } from '../api/client';
import { createTranslator, setStoredInterfaceLanguage } from '../i18n';
import { getAccountErrorMessage, getErrorMessage } from './errors';

describe('generic request error fallbacks', () => {
  afterEach(() => {
    window.localStorage.removeItem('polypbase.interfaceLanguage');
    vi.unstubAllGlobals();
  });

  it.each(['fr', 'en'] as const)(
    'uses the active %s language for missing error messages',
    (language) => {
      setStoredInterfaceLanguage(language);
      const t = createTranslator(language);
      const expected = t('commonRequestFailed');

      expect(getErrorMessage(new Error('Failed to fetch'))).toBe(expected);
      expect(getErrorMessage(new ApiError(503, ''))).toBe(expected);
      expect(getAccountErrorMessage(new Error('Failed to fetch'), t)).toBe(
        expected,
      );
      expect(getAccountErrorMessage(new ApiError(503, ''), t)).toBe(expected);
    },
  );

  it.each(['fr', 'en'] as const)(
    'keeps API errors without details language-neutral until localized (%s)',
    async (language) => {
      setStoredInterfaceLanguage(language);
      const t = createTranslator(language);
      const expected = t('commonRequestFailed');

      for (const request of [
        () => apiGet('/api/test/'),
        () => apiDownload('/api/test/'),
      ]) {
        vi.stubGlobal(
          'fetch',
          vi.fn(
            async () =>
              new Response('{}', {
                status: 503,
                headers: { 'Content-Type': 'application/json' },
              }),
          ),
        );

        let requestError: unknown;
        try {
          await request();
        } catch (error) {
          requestError = error;
        }

        expect(requestError).toBeInstanceOf(ApiError);
        expect((requestError as ApiError).message).toBe('');
        expect(getErrorMessage(requestError)).toBe(expected);
      }
    },
  );
});
