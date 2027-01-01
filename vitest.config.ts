import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text'],
      // Just below current coverage. Raise these as tests are added.
      thresholds: { statements: 90, branches: 85, functions: 90, lines: 90 },
    },
  },
});
