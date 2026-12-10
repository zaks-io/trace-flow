import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    reporters: ['dot'],
    globals: true,
    environment: 'node',
    env: {
      TINYBIRD_ADMIN_TOKEN: 'test-admin-token',
      TINYBIRD_WORKSPACE_ID: 'test-workspace-id',
      // Deterministic non-production 32-byte key for field encryption tests.
      CONVEX_FIELD_ENCRYPTION_KEY: 'BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=',
      // Functions log to Axiom when a token is set; a developer's shell token
      // must not ship test logs.
      AXIOM_TOKEN: '',
    },
    server: {
      deps: {
        inline: ['convex-test', /@convex-dev\/agent/, /@convex-dev\/rate-limiter/],
      },
    },
    coverage: {
      provider: 'v8',
      include: ['**/*.ts'],
      exclude: ['__tests__/**', '_generated/**', 'migrations/**', 'vitest.config.ts'],
    },
  },
});
