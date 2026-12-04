import { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { isSharedPath } from './utils/boxSharing';
import { createTranslator, getStoredInterfaceLanguage } from './i18n';
import PageLoader from './components/PageLoader';
import { useIsDesktopApp } from './hooks/useIsDesktopApp';

// Non-Vite consumers, including the entry routing harness, default to off.
declare const __LABO_STYLEGUIDE__: boolean;

const App = lazy(() => import('./App'));
const Styleguide =
  typeof __LABO_STYLEGUIDE__ !== 'undefined' && __LABO_STYLEGUIDE__
    ? lazy(() => import('./styleguide/Styleguide'))
    : null;
// Administration stays desktop-only; the retired personal portal is not mounted.
export default function AppEntry() {
  const [path, setPath] = useState(window.location.pathname);
  const isDesktopApp = useIsDesktopApp();
  const blockedAdministration =
    path.startsWith('/administration') && !isDesktopApp;
  const retiredSharing = isSharedPath(path);
  useLayoutEffect(() => {
    if (!blockedAdministration && !retiredSharing) return;
    window.history.replaceState(null, '', '/');
    setPath('/');
  }, [blockedAdministration, retiredSharing]);
  useEffect(() => {
    const sync = () => setPath(window.location.pathname);
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  if (blockedAdministration || retiredSharing) return null;
  if (Styleguide && path === '/styleguide') {
    return (
      <Suspense fallback={null}>
        <Styleguide />
      </Suspense>
    );
  }
  const t = createTranslator(getStoredInterfaceLanguage() ?? 'fr');
  return (
    <Suspense
      fallback={<PageLoader variant="profile" label={t('pageLoading')} />}
    >
      <App />
    </Suspense>
  );
}
