/* global console, process */

import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(scriptDirectory, '..');
const criterionDirectory = path.join(workspaceRoot, 'target', 'criterion');

const benchmarks = [
  {
    crateLabel: 'native',
    command: [
      'cargo',
      'bench',
      '--manifest-path',
      'native/Cargo.toml',
      '--bench',
      'result_store_bench',
      '--no-default-features',
    ],
    measurements: [
      {
        name: 'ingest_100k_rows',
        estimatePath: ['native_result_store', 'ingest_100k_rows', 'append_page', 'new', 'estimates.json'],
        maxMilliseconds: 200,
      },
      {
        name: 'sort_100k_rows_single_column',
        estimatePath: ['native_result_store', 'sort_100k_rows_single_column', 'get_page', 'new', 'estimates.json'],
        maxMilliseconds: 200,
      },
      {
        name: 'filter_100k_rows_regex',
        estimatePath: ['native_result_store', 'filter_100k_rows_regex', 'count_rows', 'new', 'estimates.json'],
        maxMilliseconds: 100,
      },
      {
        name: 'profile_100k_rows',
        estimatePath: ['native_result_store', 'profile_100k_rows', 'column_profile', 'new', 'estimates.json'],
        maxMilliseconds: 100,
      },
      {
        name: 'export_csv_100k_rows',
        estimatePath: ['native_result_store', 'export_csv_100k_rows', 'export_csv', 'new', 'estimates.json'],
        maxMilliseconds: 400,
      },
    ],
  },
  {
    crateLabel: 'sql-parser',
    command: ['cargo', 'bench', '-p', 'dbeagle_sql_parser', '--bench', 'parser_bench'],
    measurements: [
      {
        name: 'parse_complex_query',
        estimatePath: ['sql_parser', 'parse_complex_query', 'parse_sql', 'new', 'estimates.json'],
        maxMilliseconds: 50,
      },
      {
        name: 'read_only_complex_query',
        estimatePath: ['sql_parser', 'read_only_complex_query', 'check_read_only', 'new', 'estimates.json'],
        maxMilliseconds: 50,
      },
    ],
  },
];

function runCommand(command, args) {
  const result = spawnSync(command, args, {
    cwd: workspaceRoot,
    stdio: 'inherit',
  });

  if (result.error) {
    throw result.error;
  }

  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1);
  }
}

function readEstimate(pathSegments) {
  const filePath = path.join(criterionDirectory, ...pathSegments);

  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const pointEstimate = parsed?.mean?.point_estimate;

    if (typeof pointEstimate !== 'number') {
      throw new Error('Criterion output did not include mean.point_estimate.');
    }

    return pointEstimate / 1_000_000;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read benchmark estimate at ${filePath}: ${reason}`);
  }
}

rmSync(criterionDirectory, { force: true, recursive: true });

const failures = [];
const rows = [];

for (const benchmark of benchmarks) {
  const [command, ...args] = benchmark.command;
  console.log(`\nRunning ${benchmark.crateLabel} benchmarks...`);
  runCommand(command, args);

  for (const measurement of benchmark.measurements) {
    const milliseconds = readEstimate(measurement.estimatePath);
    rows.push({
      name: measurement.name,
      actual: milliseconds,
      max: measurement.maxMilliseconds,
    });

    if (milliseconds > measurement.maxMilliseconds) {
      failures.push(
        `${measurement.name} took ${milliseconds.toFixed(2)}ms (limit ${measurement.maxMilliseconds}ms)`,
      );
    }
  }
}

console.log('\nRust benchmark summary:');
for (const row of rows) {
  console.log(
    `- ${row.name}: ${row.actual.toFixed(2)}ms / ${row.max.toFixed(2)}ms limit`,
  );
}

if (failures.length > 0) {
  console.error('\nBenchmark regression detected:');
  for (const failure of failures) {
    console.error(`- ${failure}`);
  }
  process.exit(1);
}
