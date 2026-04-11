import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: [
        'src/config.ts',
        'src/connectionForm/**/*.ts',
        'src/drivers/**/*.ts',
        'src/managers/**/*.ts',
        'src/native/module.ts',
        'src/query/**/*.ts',
        'src/results/charting.ts',
        'src/results/pageSizing.ts',
        'src/results/webview.ts',
        'src/sql/module.ts',
        'src/status/connectionStatusBar.ts',
        'webview/connection/render.ts',
        'webview/connection/state.ts',
        'webview/connection/validation.ts',
      ],
      exclude: [
        'src/extension.ts',
        'src/constants.ts',
        'src/connectionForm/protocol.ts',
        'src/query/parameterProtocol.ts',
        'src/query/types.ts',
      ],
      thresholds: {
        lines: 80,
        functions: 85,
        statements: 80,
        branches: 70,
      },
    },
  },
});
