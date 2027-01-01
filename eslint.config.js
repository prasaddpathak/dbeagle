const eslint = require('@eslint/js');
const tseslint = require('typescript-eslint');

module.exports = tseslint.config(
  {
    ignores: [
      '.vscode-test/**',
      '.opencode/**',
      'artifacts/**',
      'dist/**',
      'coverage/**',
      'node_modules/**',
      'out/**',
      'target/**',
      '**/target/**',
      'crates/sql-parser/dist/**',
      'esbuild.mjs',
      'eslint.config.js',
      'native/index.js',
      'native/index.d.ts',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['scripts/package-runtime.mjs'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly', fetch: 'readonly' } },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
        },
      ],
    },
  },
);
