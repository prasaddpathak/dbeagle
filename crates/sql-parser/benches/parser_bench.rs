use std::time::Duration;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use dbeagle_sql_parser::{check_read_only, parse_sql, SqlDialectName};

const COMPLEX_QUERY: &str = r#"
WITH daily_sales AS (
  SELECT
    order_date,
    customer_id,
    region,
    SUM(total_price) AS revenue
  FROM hive.analytics.orders
  WHERE order_date >= DATE '2025-01-01'
  GROUP BY 1, 2, 3
),
ranked_sales AS (
  SELECT
    order_date,
    customer_id,
    region,
    revenue,
    RANK() OVER (PARTITION BY region ORDER BY revenue DESC) AS regional_rank
  FROM daily_sales
)
SELECT
  order_date,
  region,
  customer_id,
  revenue
FROM ranked_sales
WHERE regional_rank <= 10
ORDER BY order_date DESC, revenue DESC
"#;

fn bench_parse(c: &mut Criterion) {
    let mut group = c.benchmark_group("sql_parser");
    group.measurement_time(Duration::from_secs(8));
    group.sample_size(20);
    group.throughput(Throughput::Bytes(COMPLEX_QUERY.len() as u64));
    group.bench_function(BenchmarkId::new("parse_complex_query", "parse_sql"), |b| {
        b.iter(|| {
            parse_sql(COMPLEX_QUERY, SqlDialectName::Trino).expect("query should parse");
        });
    });
    group.bench_function(
        BenchmarkId::new("read_only_complex_query", "check_read_only"),
        |b| {
            b.iter(|| {
                check_read_only(COMPLEX_QUERY, SqlDialectName::Trino)
                    .expect("query should remain read-only");
            });
        },
    );
    group.finish();
}

criterion_group!(benches, bench_parse);
criterion_main!(benches);
