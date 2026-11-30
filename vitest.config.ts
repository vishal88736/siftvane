import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@siftvane/shared': path.resolve(__dirname, 'packages/shared/src/index.ts'),
      '@siftvane/server': path.resolve(__dirname, 'apps/server/src'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    // Tests use fake Google transports: Gmail request pacing (a real-quota protection) would only slow them and let background
    // jobs overlap assertions. The quota-pause behaviour has its own test.
    env: { SIFTVANE_GMAIL_SPACING_MS: '0' },
    hookTimeout: 20000,
  },
});
