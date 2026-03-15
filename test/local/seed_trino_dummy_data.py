#!/usr/bin/env python3

"""Seed a local Trino instance with a sizable writable dataset for extension testing."""

import json
import os
import sys
import time
import urllib.error
import urllib.request


TRINO_HOST = os.environ.get("TRINO_HOST", "localhost")
TRINO_PORT = int(os.environ.get("TRINO_PORT", "8080"))
TRINO_USER = os.environ.get("TRINO_USER", "dbeagle")
TRINO_CATALOG = os.environ.get("TRINO_CATALOG", "dbeagle")
TRINO_SCHEMA = os.environ.get("TRINO_SCHEMA", "demo")
TRINO_TABLE = os.environ.get("TRINO_TABLE", "dummy_orders")
TRINO_SEED_ROW_COUNT = int(os.environ.get("TRINO_SEED_ROW_COUNT", "100000"))
ROW_NUMBER_CHUNK_SIZE = 1000
WAIT_TIMEOUT_SECONDS = float(os.environ.get("TRINO_WAIT_TIMEOUT_SECONDS", "60"))
POLL_INTERVAL_SECONDS = float(os.environ.get("TRINO_POLL_INTERVAL_SECONDS", "2"))

FIRST_NAMES = [
    "Ada",
    "Grace",
    "Margaret",
    "Katherine",
    "Barbara",
    "Radia",
    "Donald",
    "Frances",
    "Claude",
    "Tim",
    "Edsger",
    "John",
]

LAST_NAMES = [
    "Lovelace",
    "Hopper",
    "Hamilton",
    "Johnson",
    "Liskov",
    "Perlman",
    "Knuth",
    "Allen",
    "Shannon",
    "Berners-Lee",
    "Dijkstra",
    "McCarthy",
]

ORDER_STATUSES = [
    "pending",
    "processing",
    "packed",
    "shipped",
    "delivered",
    "returned",
]

PRIORITIES = [
    "low",
    "normal",
    "high",
    "urgent",
]

PAYMENT_METHODS = [
    "card",
    "wire",
    "invoice",
    "ach",
]

REGIONS = [
    "north",
    "south",
    "east",
    "west",
    "central",
]

COUNTRY_CODES = [
    "US",
    "CA",
    "GB",
    "DE",
    "IN",
    "AU",
    "SG",
    "JP",
]

SALES_CHANNELS = [
    "web",
    "sales",
    "partner",
    "api",
]


class TrinoSeedError(Exception):
    """Raised when the local Trino seed workflow cannot proceed."""


def trino_base_url() -> str:
    return f"http://{TRINO_HOST}:{TRINO_PORT}"


def build_headers(catalog: str, schema=None) -> dict[str, str]:
    headers = {
        "X-Trino-User": TRINO_USER,
        "X-Trino-Catalog": catalog,
        "X-Trino-Source": "dbeagle-local-test-seed",
        "Content-Type": "text/plain; charset=utf-8",
    }
    if schema:
        headers["X-Trino-Schema"] = schema
    return headers


def fail(message: str) -> None:
    raise TrinoSeedError(message)


def decode_response(response) -> dict:
    body = response.read()
    if not body:
        return {}
    return json.loads(body.decode("utf-8"))


def raise_for_trino_error(payload: dict, sql: str) -> None:
    error = payload.get("error")
    if not error:
        return

    error_name = error.get("errorName") or "TRINO_ERROR"
    message = error.get("message") or "The Trino statement failed."
    fail(f"{error_name}: {message}\nSQL: {sql}")


def submit_sql(sql: str, catalog: str = TRINO_CATALOG, schema=None) -> dict:
    request = urllib.request.Request(
        url=f"{trino_base_url()}/v1/statement",
        data=sql.encode("utf-8"),
        headers=build_headers(catalog, schema),
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = decode_response(response)
    except urllib.error.URLError as error:
        fail(f"Could not reach Trino at {trino_base_url()}: {error}")

    raise_for_trino_error(payload, sql)
    all_rows = list(payload.get("data") or [])

    next_uri = payload.get("nextUri")
    while next_uri:
        poll_request = urllib.request.Request(url=next_uri, headers=build_headers(catalog, schema), method="GET")
        try:
            with urllib.request.urlopen(poll_request, timeout=30) as response:
                payload = decode_response(response)
        except urllib.error.URLError as error:
            fail(f"Could not poll Trino query state: {error}")

        raise_for_trino_error(payload, sql)
        all_rows.extend(payload.get("data") or [])
        next_uri = payload.get("nextUri")

    if all_rows:
        payload["data"] = all_rows

    return payload


def sql_string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def sql_array(values: list[str]) -> str:
    return "ARRAY[" + ", ".join(sql_string(value) for value in values) + "]"


def wait_for_trino() -> None:
    deadline = time.time() + WAIT_TIMEOUT_SECONDS
    last_error = "unknown error"

    while time.time() < deadline:
        try:
            submit_sql("SELECT 1", catalog="system", schema="runtime")
            print(f"Trino is ready at {trino_base_url()}")
            return
        except TrinoSeedError as error:
            last_error = str(error)
            time.sleep(POLL_INTERVAL_SECONDS)

    fail(f"Timed out waiting for Trino at {trino_base_url()}. Last error: {last_error}")


def create_seed_table_sql(qualified_table: str) -> str:
    if TRINO_SEED_ROW_COUNT < 1:
        fail("TRINO_SEED_ROW_COUNT must be greater than 0.")

    chunk_count = (TRINO_SEED_ROW_COUNT + ROW_NUMBER_CHUNK_SIZE - 1) // ROW_NUMBER_CHUNK_SIZE

    return f"""
CREATE TABLE {qualified_table} AS
WITH dictionaries AS (
    SELECT
        {sql_array(FIRST_NAMES)} AS first_names,
        {sql_array(LAST_NAMES)} AS last_names,
        {sql_array(ORDER_STATUSES)} AS order_statuses,
        {sql_array(PRIORITIES)} AS priorities,
        {sql_array(PAYMENT_METHODS)} AS payment_methods,
        {sql_array(REGIONS)} AS regions,
        {sql_array(COUNTRY_CODES)} AS country_codes,
        {sql_array(SALES_CHANNELS)} AS sales_channels
),
source AS (
    SELECT
        order_id,
        CAST(1000 + ((order_id * 17) % 50000) AS INTEGER) AS customer_id,
        CAST((order_id * 48271 + 12820163) % 2147483647 AS BIGINT) AS seed_a,
        CAST((order_id * 69621 + 54321) % 2147483647 AS BIGINT) AS seed_b,
        CAST((order_id * 32719 + 67890) % 2147483647 AS BIGINT) AS seed_c
    FROM (
        SELECT ((chunk_id - 1) * {ROW_NUMBER_CHUNK_SIZE}) + row_in_chunk AS order_id
        FROM UNNEST(sequence(1, {chunk_count})) AS chunks(chunk_id)
        CROSS JOIN UNNEST(sequence(1, {ROW_NUMBER_CHUNK_SIZE})) AS rows(row_in_chunk)
    )
    WHERE order_id <= {TRINO_SEED_ROW_COUNT}
),
typed_rows AS (
    SELECT
        source.order_id,
        source.customer_id,
        CONCAT(
            element_at(first_names, 1 + CAST(source.seed_a % cardinality(first_names) AS INTEGER)),
            ' ',
            element_at(last_names, 1 + CAST(source.seed_b % cardinality(last_names) AS INTEGER))
        ) AS customer_name,
        format('customer%06d@example.test', source.customer_id) AS email,
        ROUND(CAST(25 + (source.seed_a % 500000) / 100.0 AS DOUBLE), 2) AS order_total,
        ROUND(CAST(2.5 + (source.seed_b % 40000) / 100.0 AS DOUBLE), 2) AS tax_amount,
        ROUND(CAST((source.seed_c % 15000) / 100.0 AS DOUBLE), 2) AS discount_amount,
        CAST(1 + (source.seed_b % 12) AS INTEGER) AS quantity,
        element_at(order_statuses, 1 + CAST(source.seed_c % cardinality(order_statuses) AS INTEGER)) AS order_status,
        element_at(priorities, 1 + CAST(source.seed_a % cardinality(priorities) AS INTEGER)) AS priority,
        element_at(payment_methods, 1 + CAST(source.seed_b % cardinality(payment_methods) AS INTEGER)) AS payment_method,
        element_at(regions, 1 + CAST(source.seed_c % cardinality(regions) AS INTEGER)) AS region,
        element_at(country_codes, 1 + CAST(source.seed_a % cardinality(country_codes) AS INTEGER)) AS country_code,
        element_at(sales_channels, 1 + CAST(source.seed_b % cardinality(sales_channels) AS INTEGER)) AS sales_channel,
        source.seed_a % 9 = 0 AS is_priority_customer,
        date_add('second', CAST(source.seed_a % 31536000 AS BIGINT), TIMESTAMP '2025-01-01 00:00:00') AS created_at,
        date_add(
            'minute',
            CAST(source.seed_b % 2880 AS BIGINT),
            date_add('second', CAST(source.seed_a % 31536000 AS BIGINT), TIMESTAMP '2025-01-01 00:00:00')
        ) AS updated_at,
        date_add(
            'hour',
            CAST(4 + (source.seed_c % 96) AS BIGINT),
            date_add('second', CAST(source.seed_a % 31536000 AS BIGINT), TIMESTAMP '2025-01-01 00:00:00')
        ) AS expected_ship_at,
        CAST(
            date_add(
                'day',
                CAST(2 + (source.seed_b % 10) AS BIGINT),
                date_add('second', CAST(source.seed_a % 31536000 AS BIGINT), TIMESTAMP '2025-01-01 00:00:00')
            ) AS DATE
        ) AS expected_delivery_date,
        CASE
            WHEN source.seed_c % 11 = 0 THEN NULL
            ELSE format(
                'batch-%03d lane-%02d',
                CAST(source.seed_a % 500 AS INTEGER),
                CAST(source.seed_b % 24 AS INTEGER)
            )
        END AS notes
    FROM source
    CROSS JOIN dictionaries
)
SELECT
    order_id,
    customer_id,
    customer_name,
    email,
    order_total,
    tax_amount,
    discount_amount,
    quantity,
    order_status,
    priority,
    payment_method,
    region,
    country_code,
    sales_channel,
    is_priority_customer,
    created_at,
    updated_at,
    expected_ship_at,
    expected_delivery_date,
    notes
FROM typed_rows
""".strip()


def seed_data() -> None:
    qualified_schema = f"{TRINO_CATALOG}.{TRINO_SCHEMA}"
    qualified_table = f"{qualified_schema}.{TRINO_TABLE}"
    statements = [
        f"CREATE SCHEMA IF NOT EXISTS {qualified_schema}",
        f"DROP TABLE IF EXISTS {qualified_table}",
        create_seed_table_sql(qualified_table),
    ]

    for statement in statements:
        print(f"Running: {statement.splitlines()[0]}")
        submit_sql(statement)

    result = submit_sql(f"SELECT COUNT(*) AS row_count FROM {qualified_table}")
    rows = result.get("data") or []
    row_count = rows[0][0] if rows else "unknown"
    print(f"Seed complete. Loaded {row_count} rows into {qualified_table} with 20 columns")


def main() -> None:
    try:
        print(f"Waiting for Trino at {trino_base_url()} using catalog '{TRINO_CATALOG}'")
        wait_for_trino()
        seed_data()
    except TrinoSeedError as error:
        print(f"Error: {error}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
