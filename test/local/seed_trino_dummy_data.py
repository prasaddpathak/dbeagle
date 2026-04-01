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

PRODUCT_CATEGORIES = [
    "Electronics",
    "Clothing",
    "Home & Garden",
    "Sports",
    "Books",
    "Toys",
    "Food & Beverage",
    "Health & Beauty",
]

PRODUCT_NAMES = [
    "Wireless Mouse",
    "USB-C Cable",
    "Running Shoes",
    "Cotton T-Shirt",
    "Coffee Maker",
    "Yoga Mat",
    "Novel Book",
    "Board Game",
    "Face Cream",
    "Garden Tools",
    "Bluetooth Speaker",
    "Winter Jacket",
    "Cooking Pan",
    "Dumbbells",
    "Puzzle Set",
    "Energy Drink",
]

ADDRESS_TYPES = ["billing", "shipping"]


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
        poll_request = urllib.request.Request(
            url=next_uri, headers=build_headers(catalog, schema), method="GET"
        )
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


def create_customers_table_sql(qualified_table: str) -> str:
    return f"""
CREATE TABLE {qualified_table} AS
WITH dictionaries AS (
    SELECT
        {sql_array(FIRST_NAMES)} AS first_names,
        {sql_array(LAST_NAMES)} AS last_names,
        {sql_array(REGIONS)} AS regions,
        {sql_array(COUNTRY_CODES)} AS country_codes
),
source AS (
    SELECT customer_id
    FROM UNNEST(sequence(1000, 1000 + {TRINO_SEED_ROW_COUNT // 10} - 1)) AS t(customer_id)
),
typed_rows AS (
    SELECT
        source.customer_id,
        CONCAT(
            element_at(first_names, 1 + CAST((source.customer_id * 17) % cardinality(first_names) AS INTEGER)),
            ' ',
            element_at(last_names, 1 + CAST((source.customer_id * 31) % cardinality(last_names) AS INTEGER))
        ) AS name,
        format('customer%06d@example.test', source.customer_id) AS email,
        element_at(regions, 1 + CAST((source.customer_id * 13) % cardinality(regions) AS INTEGER)) AS region,
        element_at(country_codes, 1 + CAST((source.customer_id * 23) % cardinality(country_codes) AS INTEGER)) AS country_code,
        date_add('day', CAST((source.customer_id * 7) % 1000 AS BIGINT), TIMESTAMP '2020-01-01 00:00:00') AS registered_at,
        CASE WHEN source.customer_id % 5 = 0 THEN TRUE ELSE FALSE END AS is_vip
    FROM source
    CROSS JOIN dictionaries
)
SELECT customer_id, name, email, region, country_code, registered_at, is_vip
FROM typed_rows
""".strip()


def create_categories_table_sql(qualified_table: str) -> str:
    return f"""
CREATE TABLE {qualified_table} AS
WITH source AS (
    SELECT category_id, category_name
    FROM UNNEST(sequence(1, {len(PRODUCT_CATEGORIES)})) AS t(category_id)
    CROSS JOIN UNNEST({sql_array(PRODUCT_CATEGORIES)}) AS t(category_name)
)
SELECT category_id, category_name AS name, category_id * 10.0 AS discount_percent
FROM source
""".strip()


def create_products_table_sql(qualified_table: str) -> str:
    return f"""
CREATE TABLE {qualified_table} AS
WITH dictionaries AS (
    SELECT
        {sql_array(PRODUCT_NAMES)} AS product_names,
        {sql_array(PRODUCT_CATEGORIES)} AS category_names
),
source AS (
    SELECT product_id, product_name, category_idx
    FROM UNNEST(sequence(1, {len(PRODUCT_NAMES)})) AS t(product_id)
    CROSS JOIN UNNEST({sql_array(PRODUCT_NAMES)}) AS t(product_name)
    CROSS JOIN UNNEST(sequence(1, {len(PRODUCT_CATEGORIES)})) AS t(category_idx)
    WHERE category_idx = 1 + (product_id - 1) % cardinality({sql_array(PRODUCT_CATEGORIES)})
)
SELECT
    source.product_id,
    source.product_name AS name,
    category_idx AS category_id,
    ROUND(CAST(9.99 + (source.product_id * 5.50) AS DOUBLE), 2) AS price,
    CAST(10 + (source.product_id * 3) % 990 AS INTEGER) AS stock_quantity,
    CASE WHEN source.product_id % 7 = 0 THEN TRUE ELSE FALSE END AS is_active
FROM source
""".strip()


def create_addresses_table_sql(qualified_table: str) -> str:
    return f"""
CREATE TABLE {qualified_table} AS
WITH dictionaries AS (
    SELECT
        {sql_array(ADDRESS_TYPES)} AS address_types,
        ARRAY['New York', 'Los Angeles', 'Chicago', 'Houston', 'Phoenix', 'Philadelphia', 'San Antonio', 'San Diego', 'Dallas', 'San Jose'] AS cities,
        ARRAY['NY', 'CA', 'IL', 'TX', 'AZ', 'PA', 'TX', 'CA', 'TX', 'CA'] AS states
),
source AS (
    SELECT customer_id, address_type_idx
    FROM UNNEST(sequence(1000, 1000 + {TRINO_SEED_ROW_COUNT // 10} - 1)) AS t(customer_id)
    CROSS JOIN UNNEST(sequence(1, 2)) AS t(address_type_idx)
)
SELECT
    ROW_NUMBER() OVER (ORDER BY source.customer_id, source.address_type_idx) AS address_id,
    source.customer_id,
    element_at(address_types, source.address_type_idx) AS address_type,
    element_at(cities, 1 + CAST((source.customer_id * 11) % cardinality(cities) AS INTEGER)) AS city,
    element_at(states, 1 + CAST((source.customer_id * 13) % cardinality(states) AS INTEGER)) AS state,
    format('%05d', CAST((source.customer_id * 7) % 100000 AS INTEGER)) AS postal_code,
    format('%d%d %s Street', source.customer_id % 999, (source.customer_id * 3) % 999, element_at(address_types, source.address_type_idx)) AS street_address
FROM source
CROSS JOIN dictionaries
""".strip()


def create_order_items_table_sql(qualified_table: str) -> str:
    chunk_count = (
        TRINO_SEED_ROW_COUNT + ROW_NUMBER_CHUNK_SIZE - 1
    ) // ROW_NUMBER_CHUNK_SIZE
    return f"""
CREATE TABLE {qualified_table} AS
WITH source AS (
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
)
SELECT
    source.order_id,
    CAST(1 + (source.seed_a % 20) AS INTEGER) AS product_id,
    CAST(1 + (source.seed_b % 5) AS INTEGER) AS quantity,
    ROUND(CAST(9.99 + (source.seed_c % 500) / 100.0 AS DOUBLE), 2) AS unit_price,
    CAST((source.seed_a % 200) / 100.0 AS DOUBLE) AS discount_percent
FROM source
""".strip()


def create_payments_table_sql(qualified_table: str) -> str:
    chunk_count = (
        TRINO_SEED_ROW_COUNT + ROW_NUMBER_CHUNK_SIZE - 1
    ) // ROW_NUMBER_CHUNK_SIZE
    return f"""
CREATE TABLE {qualified_table} AS
WITH dictionaries AS (
    SELECT
        {sql_array(PAYMENT_METHODS)} AS payment_methods
),
source AS (
    SELECT
        order_id,
        CAST(1000 + ((order_id * 17) % 50000) AS INTEGER) AS customer_id,
        CAST((order_id * 48271 + 12820163) % 2147483647 AS BIGINT) AS seed_a,
        CAST((order_id * 69621 + 54321) % 2147483647 AS BIGINT) AS seed_b
    FROM (
        SELECT ((chunk_id - 1) * {ROW_NUMBER_CHUNK_SIZE}) + row_in_chunk AS order_id
        FROM UNNEST(sequence(1, {chunk_count})) AS chunks(chunk_id)
        CROSS JOIN UNNEST(sequence(1, {ROW_NUMBER_CHUNK_SIZE})) AS rows(row_in_chunk)
    )
    WHERE order_id <= {TRINO_SEED_ROW_COUNT}
)
SELECT
    ROW_NUMBER() OVER (ORDER BY source.order_id) AS payment_id,
    source.order_id,
    source.customer_id,
    ROUND(CAST(20 + (source.seed_a % 50000) / 100.0 AS DOUBLE), 2) AS amount,
    element_at(payment_methods, 1 + CAST(source.seed_b % cardinality(payment_methods) AS INTEGER)) AS payment_method,
    CASE
        WHEN source.order_id % 20 = 0 THEN 'failed'
        WHEN source.order_id % 25 = 0 THEN 'refunded'
        ELSE 'completed'
    END AS payment_status,
    date_add('second', CAST(source.seed_a % 86400 AS BIGINT), date_add('day', CAST((source.order_id * 3) % 30 AS BIGINT), TIMESTAMP '2025-01-01 00:00:00')) AS paid_at
FROM source
CROSS JOIN dictionaries
""".strip()


def create_seed_table_sql(qualified_table: str) -> str:
    if TRINO_SEED_ROW_COUNT < 1:
        fail("TRINO_SEED_ROW_COUNT must be greater than 0.")

    chunk_count = (
        TRINO_SEED_ROW_COUNT + ROW_NUMBER_CHUNK_SIZE - 1
    ) // ROW_NUMBER_CHUNK_SIZE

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

    customers_table = f"{qualified_schema}.customers"
    categories_table = f"{qualified_schema}.categories"
    products_table = f"{qualified_schema}.products"
    addresses_table = f"{qualified_schema}.addresses"
    order_items_table = f"{qualified_schema}.order_items"
    payments_table = f"{qualified_schema}.payments"

    print(f"\n=== Creating schema: {qualified_schema} ===")
    submit_sql(f"CREATE SCHEMA IF NOT EXISTS {qualified_schema}")

    tables_to_create = [
        ("customers", customers_table, create_customers_table_sql(customers_table)),
        ("categories", categories_table, create_categories_table_sql(categories_table)),
        ("products", products_table, create_products_table_sql(products_table)),
        ("addresses", addresses_table, create_addresses_table_sql(addresses_table)),
        ("dummy_orders", qualified_table, create_seed_table_sql(qualified_table)),
        (
            "order_items",
            order_items_table,
            create_order_items_table_sql(order_items_table),
        ),
        ("payments", payments_table, create_payments_table_sql(payments_table)),
    ]

    print(f"\n=== Dropping old tables ===")
    for name, full_name, _ in tables_to_create:
        print(f"  DROP TABLE IF EXISTS {full_name}")
        submit_sql(f"DROP TABLE IF EXISTS {full_name}")

    print(f"\n=== Creating and populating tables ===")
    for name, full_name, create_sql in tables_to_create:
        print(f"\n  Creating {name} ({full_name})...")
        try:
            submit_sql(create_sql)
        except TrinoSeedError as e:
            print(f"    -> ERROR: {e}")
            raise
        try:
            result = submit_sql(f"SELECT COUNT(*) AS row_count FROM {full_name}")
            rows = result.get("data") or []
            row_count = rows[0][0] if rows else "unknown"
            print(f"    -> {row_count} rows")
        except TrinoSeedError as e:
            print(f"    -> COUNT ERROR: {e}")
            raise

    print("\n=== Table relationships ===")
    print("  customers -> addresses (customer_id)")
    print("  orders -> customers (customer_id)")
    print("  orders -> order_items (order_id)")
    print("  products -> categories (category_id)")
    print("  order_items -> products (product_id)")
    print("  order_items -> orders (order_id)")
    print("  payments -> orders (order_id)")
    print("  payments -> customers (customer_id)")

    print(f"\n=== Seed complete ===")


def main() -> None:
    try:
        print(
            f"Waiting for Trino at {trino_base_url()} using catalog '{TRINO_CATALOG}'"
        )
        wait_for_trino()
        seed_data()
    except TrinoSeedError as error:
        print(f"Error: {error}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
