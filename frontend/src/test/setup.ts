import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Auto-cleanup relies on a global afterEach hook, which stays disabled with
// vitest globals off, so unmount between tests explicitly.
afterEach(cleanup);
