import { context } from 'esbuild';

const isWatch = process.argv.includes('--watch');
const isProduction = process.argv.includes('--production');

const shared = {
  bundle: true,
  format: 'cjs',
  minify: isProduction,
  sourcemap: !isProduction,
  sourcesContent: false,
  logLevel: 'info',
  target: 'node18',
  platform: 'node',
};

const builds = [
  {
    ...shared,
    entryPoints: ['src/cli.ts'],
    outfile: 'dist/cli.js',
  },
  {
    ...shared,
    entryPoints: ['src/extension.ts'],
    external: ['vscode'],
    outfile: 'dist/extension.js',
  },
  {
    ...shared,
    entryPoints: ['webview/results/index.ts'],
    platform: 'browser',
    format: 'iife',
    globalName: 'DBeagleResultsApp',
    outfile: 'dist/webview/results.js',
  },
  {
    ...shared,
    entryPoints: ['webview/connection/index.ts'],
    platform: 'browser',
    format: 'iife',
    globalName: 'DBeagleConnectionApp',
    outfile: 'dist/webview/connection.js',
  },
  {
    ...shared,
    entryPoints: ['webview/parameters/index.ts'],
    platform: 'browser',
    format: 'iife',
    globalName: 'DBeagleParametersApp',
    outfile: 'dist/webview/parameters.js',
  },
];

async function run() {
  if (isWatch) {
    const contexts = await Promise.all(builds.map((options) => context(options)));
    await Promise.all(contexts.map((instance) => instance.watch()));
    return;
  }

  const contexts = await Promise.all(builds.map((options) => context(options)));
  try {
    await Promise.all(contexts.map((instance) => instance.rebuild()));
  } finally {
    await Promise.all(contexts.map((instance) => instance.dispose()));
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
