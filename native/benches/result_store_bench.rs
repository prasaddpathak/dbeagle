use std::time::Duration;

use criterion::{criterion_group, criterion_main, BatchSize, BenchmarkId, Criterion, Throughput};
use dbeagle_native::BenchmarkStore;
use serde_json::json;
use tempfile::tempdir;

fn encode_payload(value: &serde_json::Value) -> Vec<u8> {
    rmp_serde::to_vec_named(value).expect("benchmark payload should encode")
}

fn build_rows(row_count: usize) -> Vec<Vec<serde_json::Value>> {
    (0..row_count)
        .map(|index| {
            vec![
                json!(index as i64),
                json!(format!("customer-{index:06}")),
                json!((row_count - index) as i64),
            ]
        })
        .collect()
}

fn build_page_payload(row_count: usize) -> Vec<u8> {
    encode_payload(&json!({
      "columns": [
        { "name": "id", "type": "bigint" },
        { "name": "name", "type": "varchar" },
        { "name": "score", "type": "bigint" }
      ],
      "rows": build_rows(row_count)
    }))
}

fn seeded_store(page_payload: &[u8]) -> BenchmarkStore {
    let mut store = BenchmarkStore::new();
    store
        .append_page(page_payload)
        .expect("seed page should append");
    store.finalize();
    store
}

fn bench_ingest(c: &mut Criterion) {
    let page_payload = build_page_payload(100_000);
    let mut group = c.benchmark_group("native_result_store");
    group.measurement_time(Duration::from_secs(10));
    group.sample_size(10);
    group.throughput(Throughput::Elements(100_000));
    group.bench_function(BenchmarkId::new("ingest_100k_rows", "append_page"), |b| {
        b.iter_batched(
            BenchmarkStore::new,
            |mut store| {
                store
                    .append_page(&page_payload)
                    .expect("append_page should succeed");
            },
            BatchSize::SmallInput,
        );
    });
    group.finish();
}

fn bench_sort(c: &mut Criterion) {
    let page_payload = build_page_payload(100_000);
    let sort_options = encode_payload(&json!({
      "sort": [
        {
          "column": "score",
          "direction": "asc",
          "nulls": "last"
        }
      ]
    }));
    let store = seeded_store(&page_payload);

    let mut group = c.benchmark_group("native_result_store");
    group.measurement_time(Duration::from_secs(10));
    group.sample_size(10);
    group.throughput(Throughput::Elements(100_000));
    group.bench_function(
        BenchmarkId::new("sort_100k_rows_single_column", "get_page"),
        |b| {
            b.iter(|| {
                store
                    .get_page(0, 100, Some(&sort_options))
                    .expect("sorted page should load");
            });
        },
    );
    group.finish();
}

fn bench_filter(c: &mut Criterion) {
    let page_payload = build_page_payload(100_000);
    let filter_options = encode_payload(&json!({
      "filters": [
        {
          "column": "name",
          "operator": "regex",
          "value": "customer-09[0-9]{4}",
          "caseSensitive": true
        }
      ]
    }));
    let store = seeded_store(&page_payload);

    let mut group = c.benchmark_group("native_result_store");
    group.measurement_time(Duration::from_secs(10));
    group.sample_size(10);
    group.throughput(Throughput::Elements(100_000));
    group.bench_function(
        BenchmarkId::new("filter_100k_rows_regex", "count_rows"),
        |b| {
            b.iter(|| {
                store
                    .count_rows(Some(&filter_options))
                    .expect("filtered row count should load");
            });
        },
    );
    group.finish();
}

fn bench_column_profile(c: &mut Criterion) {
    let page_payload = build_page_payload(100_000);
    let request = encode_payload(&json!({ "column": "name", "limit": 100 }));
    let store = seeded_store(&page_payload);

    let mut group = c.benchmark_group("native_result_store");
    group.measurement_time(Duration::from_secs(10));
    group.sample_size(10);
    group.throughput(Throughput::Elements(100_000));
    group.bench_function(
        BenchmarkId::new("profile_100k_rows", "column_profile"),
        |b| {
            b.iter(|| {
                store
                    .column_profile(&request)
                    .expect("column profile should load");
            });
        },
    );
    group.finish();
}

fn bench_export(c: &mut Criterion) {
    let page_payload = build_page_payload(100_000);
    let store = seeded_store(&page_payload);

    let mut group = c.benchmark_group("native_result_store");
    group.measurement_time(Duration::from_secs(10));
    group.sample_size(10);
    group.throughput(Throughput::Elements(100_000));
    group.bench_function(
        BenchmarkId::new("export_csv_100k_rows", "export_csv"),
        |b| {
            b.iter_batched(
                || {
                    let directory = tempdir().expect("temporary directory should be created");
                    let path = directory.path().join("results.csv");
                    (directory, path)
                },
                |(_directory, path)| {
                    store
                        .export_csv(path.to_string_lossy().into_owned(), None)
                        .expect("CSV export should succeed");
                },
                BatchSize::SmallInput,
            );
        },
    );
    group.finish();
}

criterion_group!(
    benches,
    bench_ingest,
    bench_sort,
    bench_filter,
    bench_column_profile,
    bench_export
);
criterion_main!(benches);
