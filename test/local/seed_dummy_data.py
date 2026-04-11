#!/usr/bin/env python3

"""Seed local Trino, PostgreSQL, MySQL, Vertica, or SQL Server instances with the same sizeable demo dataset."""

from __future__ import annotations

import csv
import http.client
import io
import json
import os
import shlex
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta
from typing import Callable, Iterable, Sequence


DEFAULT_SEED_ROW_COUNT = int(os.environ.get("LOCAL_SEED_ROW_COUNT", "100000"))

TRINO_HOST = os.environ.get("TRINO_HOST", "localhost")
TRINO_PORT = int(os.environ.get("TRINO_PORT", "8080"))
TRINO_USER = os.environ.get("TRINO_USER", "dbeagle")
TRINO_CATALOG = os.environ.get("TRINO_CATALOG", "dbeagle")
TRINO_SCHEMA = os.environ.get("TRINO_SCHEMA", "demo")
TRINO_TABLE = os.environ.get("TRINO_TABLE", "dummy_orders")
TRINO_SEED_ROW_COUNT = int(os.environ.get("TRINO_SEED_ROW_COUNT", str(DEFAULT_SEED_ROW_COUNT)))
TRINO_WAIT_TIMEOUT_SECONDS = float(os.environ.get("TRINO_WAIT_TIMEOUT_SECONDS", os.environ.get("LOCAL_WAIT_TIMEOUT_SECONDS", "60")))
TRINO_POLL_INTERVAL_SECONDS = float(os.environ.get("TRINO_POLL_INTERVAL_SECONDS", os.environ.get("LOCAL_POLL_INTERVAL_SECONDS", "2")))

POSTGRES_HOST = os.environ.get("POSTGRES_HOST", "localhost")
POSTGRES_PORT = int(os.environ.get("POSTGRES_PORT", "5432"))
POSTGRES_CONTAINER_NAME = os.environ.get("POSTGRES_CONTAINER_NAME", "dbeagle-local-postgres")
POSTGRES_USER = os.environ.get("POSTGRES_USER", "dbeagle")
POSTGRES_DATABASE = os.environ.get("POSTGRES_DATABASE", "dbeagle")
POSTGRES_SCHEMA = os.environ.get("POSTGRES_SCHEMA", "demo")
POSTGRES_TABLE = os.environ.get("POSTGRES_TABLE", "dummy_orders")
POSTGRES_SEED_ROW_COUNT = int(os.environ.get("POSTGRES_SEED_ROW_COUNT", str(TRINO_SEED_ROW_COUNT)))
POSTGRES_WAIT_TIMEOUT_SECONDS = float(os.environ.get("POSTGRES_WAIT_TIMEOUT_SECONDS", os.environ.get("LOCAL_WAIT_TIMEOUT_SECONDS", "60")))
POSTGRES_POLL_INTERVAL_SECONDS = float(os.environ.get("POSTGRES_POLL_INTERVAL_SECONDS", os.environ.get("LOCAL_POLL_INTERVAL_SECONDS", "2")))

MYSQL_HOST = os.environ.get("MYSQL_HOST", "localhost")
MYSQL_PORT = int(os.environ.get("MYSQL_PORT", "3306"))
MYSQL_CONTAINER_NAME = os.environ.get("MYSQL_CONTAINER_NAME", "dbeagle-local-mysql")
MYSQL_USER = os.environ.get("MYSQL_USER", "dbeagle")
MYSQL_PASSWORD = os.environ.get("MYSQL_PASSWORD", "dbeagle")
MYSQL_DATABASE = os.environ.get("MYSQL_DATABASE", "dbeagle")
MYSQL_TABLE = os.environ.get("MYSQL_TABLE", "dummy_orders")
MYSQL_SEED_ROW_COUNT = int(os.environ.get("MYSQL_SEED_ROW_COUNT", str(TRINO_SEED_ROW_COUNT)))
MYSQL_WAIT_TIMEOUT_SECONDS = float(os.environ.get("MYSQL_WAIT_TIMEOUT_SECONDS", os.environ.get("LOCAL_WAIT_TIMEOUT_SECONDS", "90")))
MYSQL_POLL_INTERVAL_SECONDS = float(os.environ.get("MYSQL_POLL_INTERVAL_SECONDS", os.environ.get("LOCAL_POLL_INTERVAL_SECONDS", "2")))

VERTICA_HOST = os.environ.get("VERTICA_HOST", "localhost")
VERTICA_PORT = int(os.environ.get("VERTICA_PORT", "5433"))
VERTICA_CONTAINER_NAME = os.environ.get("VERTICA_CONTAINER_NAME", "dbeagle-local-vertica")
VERTICA_USER = os.environ.get("VERTICA_USER", "dbadmin")
VERTICA_PASSWORD = os.environ.get("VERTICA_PASSWORD", "")
VERTICA_DATABASE = os.environ.get("VERTICA_DATABASE", "dbeagle")
VERTICA_SCHEMA = os.environ.get("VERTICA_SCHEMA", "demo")
VERTICA_TABLE = os.environ.get("VERTICA_TABLE", "dummy_orders")
VERTICA_SEED_ROW_COUNT = int(os.environ.get("VERTICA_SEED_ROW_COUNT", str(TRINO_SEED_ROW_COUNT)))
VERTICA_WAIT_TIMEOUT_SECONDS = float(os.environ.get("VERTICA_WAIT_TIMEOUT_SECONDS", os.environ.get("LOCAL_WAIT_TIMEOUT_SECONDS", "240")))
VERTICA_POLL_INTERVAL_SECONDS = float(os.environ.get("VERTICA_POLL_INTERVAL_SECONDS", os.environ.get("LOCAL_POLL_INTERVAL_SECONDS", "3")))
VERTICA_INSERT_BATCH_SIZE = int(os.environ.get("VERTICA_INSERT_BATCH_SIZE", "250"))

MSSQL_HOST = os.environ.get("MSSQL_HOST", "localhost")
MSSQL_PORT = int(os.environ.get("MSSQL_PORT", "1433"))
MSSQL_CONTAINER_NAME = os.environ.get("MSSQL_CONTAINER_NAME", "dbeagle-local-mssql")
MSSQL_SQLCMD_BINARY = os.environ.get("MSSQL_SQLCMD_BINARY", "/opt/mssql-tools18/bin/sqlcmd")
MSSQL_USER = os.environ.get("MSSQL_USER", "sa")
MSSQL_PASSWORD = os.environ.get("MSSQL_PASSWORD", "DBeagle!Passw0rd")
MSSQL_DATABASE = os.environ.get("MSSQL_DATABASE", "dbeagle")
MSSQL_SCHEMA = os.environ.get("MSSQL_SCHEMA", "demo")
MSSQL_TABLE = os.environ.get("MSSQL_TABLE", "dummy_orders")
MSSQL_SEED_ROW_COUNT = int(os.environ.get("MSSQL_SEED_ROW_COUNT", str(TRINO_SEED_ROW_COUNT)))
MSSQL_WAIT_TIMEOUT_SECONDS = float(os.environ.get("MSSQL_WAIT_TIMEOUT_SECONDS", os.environ.get("LOCAL_WAIT_TIMEOUT_SECONDS", "150")))
MSSQL_POLL_INTERVAL_SECONDS = float(os.environ.get("MSSQL_POLL_INTERVAL_SECONDS", os.environ.get("LOCAL_POLL_INTERVAL_SECONDS", "3")))
MSSQL_INSERT_BATCH_SIZE = int(os.environ.get("MSSQL_INSERT_BATCH_SIZE", "250"))

ROW_NUMBER_CHUNK_SIZE = 1000
SOURCE_EPOCH_2020 = datetime(2020, 1, 1, 0, 0, 0)
SOURCE_EPOCH_2025 = datetime(2025, 1, 1, 0, 0, 0)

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
ADDRESS_CITIES = [
    "New York",
    "Los Angeles",
    "Chicago",
    "Houston",
    "Phoenix",
    "Philadelphia",
    "San Antonio",
    "San Diego",
    "Dallas",
    "San Jose",
]
ADDRESS_STATES = ["NY", "CA", "IL", "TX", "AZ", "PA", "TX", "CA", "TX", "CA"]


class LocalSeedError(Exception):
    """Raised when a local seed workflow cannot proceed."""


def fail(message: str) -> None:
    raise LocalSeedError(message)


def sql_string(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def sql_array(values: Sequence[str]) -> str:
    return "ARRAY[" + ", ".join(sql_string(value) for value in values) + "]"


def trino_base_url() -> str:
    return f"http://{TRINO_HOST}:{TRINO_PORT}"


def postgres_base_url() -> str:
    return f"postgresql://{POSTGRES_HOST}:{POSTGRES_PORT}/{POSTGRES_DATABASE}"


def mysql_base_url() -> str:
    return f"mysql://{MYSQL_HOST}:{MYSQL_PORT}/{MYSQL_DATABASE}"


def vertica_base_url() -> str:
    return f"vertica://{VERTICA_HOST}:{VERTICA_PORT}/{VERTICA_DATABASE}"


def mssql_base_url() -> str:
    return f"sqlserver://{MSSQL_HOST}:{MSSQL_PORT}/{MSSQL_DATABASE}"


def build_headers(catalog: str, schema: str | None = None) -> dict[str, str]:
    headers = {
        "X-Trino-User": TRINO_USER,
        "X-Trino-Catalog": catalog,
        "X-Trino-Source": "dbeagle-local-test-seed",
        "Content-Type": "text/plain; charset=utf-8",
    }
    if schema:
        headers["X-Trino-Schema"] = schema
    return headers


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


def format_trino_connection_error(error: Exception) -> str:
    return f"Could not reach Trino at {trino_base_url()}: {error}"


def submit_sql(sql: str, catalog: str = TRINO_CATALOG, schema: str | None = None) -> dict:
    request = urllib.request.Request(
        url=f"{trino_base_url()}/v1/statement",
        data=sql.encode("utf-8"),
        headers=build_headers(catalog, schema),
        method="POST",
    )

    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = decode_response(response)
    except (
        ConnectionResetError,
        TimeoutError,
        http.client.RemoteDisconnected,
        urllib.error.URLError,
    ) as error:
        fail(format_trino_connection_error(error))

    raise_for_trino_error(payload, sql)
    all_rows = list(payload.get("data") or [])

    next_uri = payload.get("nextUri")
    while next_uri:
        poll_request = urllib.request.Request(url=next_uri, headers=build_headers(catalog, schema), method="GET")
        try:
            with urllib.request.urlopen(poll_request, timeout=30) as response:
                payload = decode_response(response)
        except (
            ConnectionResetError,
            TimeoutError,
            http.client.RemoteDisconnected,
            urllib.error.URLError,
        ) as error:
            fail(f"Could not poll Trino query state: {error}")

        raise_for_trino_error(payload, sql)
        all_rows.extend(payload.get("data") or [])
        next_uri = payload.get("nextUri")

    if all_rows:
        payload["data"] = all_rows

    return payload


def wait_for_trino() -> None:
    deadline = time.time() + TRINO_WAIT_TIMEOUT_SECONDS
    last_error = "unknown error"

    while time.time() < deadline:
        try:
            submit_sql("SELECT 1", catalog="system", schema="runtime")
            print(f"Trino is ready at {trino_base_url()}")
            return
        except LocalSeedError as error:
            last_error = str(error)
            time.sleep(TRINO_POLL_INTERVAL_SECONDS)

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
    FROM UNNEST(
        sequence(1, {len(PRODUCT_CATEGORIES)}),
        {sql_array(PRODUCT_CATEGORIES)}
    ) AS t(category_id, category_name)
)
SELECT category_id, category_name AS name, category_id * 10.0 AS discount_percent
FROM source
""".strip()


def create_products_table_sql(qualified_table: str) -> str:
    return f"""
CREATE TABLE {qualified_table} AS
WITH source AS (
    SELECT product_id, product_name
    FROM UNNEST(
        sequence(1, {len(PRODUCT_NAMES)}),
        {sql_array(PRODUCT_NAMES)}
    ) AS t(product_id, product_name)
)
SELECT
    source.product_id,
    source.product_name AS name,
    1 + (source.product_id - 1) % cardinality({sql_array(PRODUCT_CATEGORIES)}) AS category_id,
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
        {sql_array(ADDRESS_CITIES)} AS cities,
        {sql_array(ADDRESS_STATES)} AS states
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
    chunk_count = (TRINO_SEED_ROW_COUNT + ROW_NUMBER_CHUNK_SIZE - 1) // ROW_NUMBER_CHUNK_SIZE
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
    chunk_count = (TRINO_SEED_ROW_COUNT + ROW_NUMBER_CHUNK_SIZE - 1) // ROW_NUMBER_CHUNK_SIZE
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


def seed_trino_data() -> None:
    qualified_schema = f"{TRINO_CATALOG}.{TRINO_SCHEMA}"
    qualified_table = f"{qualified_schema}.{TRINO_TABLE}"

    customers_table = f"{qualified_schema}.customers"
    categories_table = f"{qualified_schema}.categories"
    products_table = f"{qualified_schema}.products"
    addresses_table = f"{qualified_schema}.addresses"
    order_items_table = f"{qualified_schema}.order_items"
    payments_table = f"{qualified_schema}.payments"

    print(f"\n=== Creating Trino schema: {qualified_schema} ===")
    submit_sql(f"CREATE SCHEMA IF NOT EXISTS {qualified_schema}")

    tables_to_create = [
        ("customers", customers_table, create_customers_table_sql(customers_table)),
        ("categories", categories_table, create_categories_table_sql(categories_table)),
        ("products", products_table, create_products_table_sql(products_table)),
        ("addresses", addresses_table, create_addresses_table_sql(addresses_table)),
        ("dummy_orders", qualified_table, create_seed_table_sql(qualified_table)),
        ("order_items", order_items_table, create_order_items_table_sql(order_items_table)),
        ("payments", payments_table, create_payments_table_sql(payments_table)),
    ]

    print("\n=== Dropping old Trino tables ===")
    for _, full_name, _ in tables_to_create:
        print(f"  DROP TABLE IF EXISTS {full_name}")
        submit_sql(f"DROP TABLE IF EXISTS {full_name}")

    print("\n=== Creating and populating Trino tables ===")
    for name, full_name, create_sql in tables_to_create:
        print(f"\n  Creating {name} ({full_name})...")
        submit_sql(create_sql)
        result = submit_sql(f"SELECT COUNT(*) AS row_count FROM {full_name}")
        rows = result.get("data") or []
        row_count = rows[0][0] if rows else "unknown"
        print(f"    -> {row_count} rows")

    print_relationships()
    print("\n=== Trino seed complete ===")


def run_local_subprocess(command: list[str], input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            command,
            input=input_text,
            text=True,
            capture_output=True,
            check=False,
        )
    except FileNotFoundError as error:
        fail(f"Could not run {' '.join(command[:2])}: {error}")


def run_postgres_subprocess(command: list[str], input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    return run_local_subprocess(command, input_text=input_text)


def run_mysql_subprocess(command: list[str], input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    return run_local_subprocess(command, input_text=input_text)


def run_vertica_subprocess(command: list[str], input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    return run_local_subprocess(command, input_text=input_text)


def run_mssql_subprocess(command: list[str], input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    return run_local_subprocess(command, input_text=input_text)


def run_postgres_psql(*arguments: str, input_text: str | None = None) -> str:
    command = [
        "docker",
        "exec",
        "-i",
        POSTGRES_CONTAINER_NAME,
        "psql",
        "-X",
        "-U",
        POSTGRES_USER,
        "-d",
        POSTGRES_DATABASE,
        "-v",
        "ON_ERROR_STOP=1",
        *arguments,
    ]
    result = run_postgres_subprocess(command, input_text=input_text)
    if result.returncode != 0:
        message = result.stderr.strip() or result.stdout.strip() or "unknown error"
        fail(f"PostgreSQL command failed: {message}")
    return result.stdout


def run_mysql_cli(
    *arguments: str,
    input_text: str | None = None,
    database: str | None = MYSQL_DATABASE,
    batch: bool = False,
) -> str:
    command = [
        "docker",
        "exec",
        "-i",
        "-e",
        f"MYSQL_PWD={MYSQL_PASSWORD}",
        MYSQL_CONTAINER_NAME,
        "mysql",
        "--local-infile=1",
        "--user",
        MYSQL_USER,
    ]
    if database:
        command.extend(["--database", database])
    if batch:
        command.extend(["--batch", "--skip-column-names"])

    command.extend(arguments)
    result = run_mysql_subprocess(command, input_text=input_text)
    if result.returncode != 0:
        message = result.stderr.strip() or result.stdout.strip() or "unknown error"
        fail(f"MySQL command failed: {message}")
    return result.stdout


def run_vertica_admintools(*arguments: str, input_text: str | None = None) -> str:
    command = [
        "docker",
        "exec",
        "-i",
        VERTICA_CONTAINER_NAME,
        "admintools",
        *arguments,
    ]
    result = run_vertica_subprocess(command, input_text=input_text)
    if result.returncode != 0:
        message = result.stderr.strip() or result.stdout.strip() or "unknown error"
        fail(f"Vertica admintools command failed: {message}")
    return result.stdout


def run_vertica_vsql(
    *arguments: str,
    input_text: str | None = None,
    database: str | None = VERTICA_DATABASE,
) -> str:
    command = ["docker", "exec", "-i"]
    if VERTICA_PASSWORD:
        command.extend(["-e", f"PGPASSWORD={VERTICA_PASSWORD}"])
    command.extend(
        [
            VERTICA_CONTAINER_NAME,
            "vsql",
            "-X",
            "-v",
            "ON_ERROR_STOP=1",
            "-w",
        ]
    )
    if VERTICA_USER:
        command.extend(["-U", VERTICA_USER])
    if database:
        command.extend(["-d", database])

    command.extend(arguments)
    result = run_vertica_subprocess(command, input_text=input_text)
    if result.returncode != 0:
        message = result.stderr.strip() or result.stdout.strip() or "unknown error"
        fail(f"Vertica vsql command failed: {message}")
    return result.stdout


def run_mssql_sqlcmd(
    *arguments: str,
    input_text: str | None = None,
    database: str | None = MSSQL_DATABASE,
) -> str:
    command = [
        "docker",
        "exec",
        "-i",
        "-e",
        f"SQLCMDPASSWORD={MSSQL_PASSWORD}",
        MSSQL_CONTAINER_NAME,
        MSSQL_SQLCMD_BINARY,
        "-S",
        "localhost",
        "-U",
        MSSQL_USER,
        "-C",
        "-b",
    ]
    if database:
        command.extend(["-d", database])

    command.extend(arguments)
    result = run_mssql_subprocess(command, input_text=input_text)
    if result.returncode != 0:
        message = result.stderr.strip() or result.stdout.strip() or "unknown error"
        fail(f"SQL Server command failed: {message}")
    return result.stdout


def wait_for_postgres() -> None:
    deadline = time.time() + POSTGRES_WAIT_TIMEOUT_SECONDS
    last_error = "unknown error"

    while time.time() < deadline:
        result = run_postgres_subprocess(
            [
                "docker",
                "exec",
                POSTGRES_CONTAINER_NAME,
                "pg_isready",
                "-U",
                POSTGRES_USER,
                "-d",
                POSTGRES_DATABASE,
            ]
        )
        if result.returncode == 0:
            print(f"PostgreSQL is ready at {postgres_base_url()}")
            return

        last_error = result.stderr.strip() or result.stdout.strip() or "postgres not ready yet"
        time.sleep(POSTGRES_POLL_INTERVAL_SECONDS)

    fail(f"Timed out waiting for PostgreSQL at {postgres_base_url()}. Last error: {last_error}")


def wait_for_mysql() -> None:
    deadline = time.time() + MYSQL_WAIT_TIMEOUT_SECONDS
    last_error = "unknown error"

    while time.time() < deadline:
        result = run_mysql_subprocess(
            [
                "docker",
                "exec",
                "-e",
                f"MYSQL_PWD={MYSQL_PASSWORD}",
                MYSQL_CONTAINER_NAME,
                "mysqladmin",
                "ping",
                "--user",
                MYSQL_USER,
                "--silent",
            ]
        )
        if result.returncode == 0:
            print(f"MySQL is ready at {mysql_base_url()}")
            return

        last_error = result.stderr.strip() or result.stdout.strip() or "mysql not ready yet"
        time.sleep(MYSQL_POLL_INTERVAL_SECONDS)

    fail(f"Timed out waiting for MySQL at {mysql_base_url()}. Last error: {last_error}")


def vertica_database_exists() -> bool:
    result = run_vertica_subprocess(
        [
            "docker",
            "exec",
            "-i",
            VERTICA_CONTAINER_NAME,
            "admintools",
            "-t",
            "list_db",
            "-d",
            VERTICA_DATABASE,
        ]
    )
    return result.returncode == 0 and VERTICA_DATABASE in result.stdout


def ensure_vertica_database() -> None:
    if vertica_database_exists():
        return

    print(f"Creating Vertica database {VERTICA_DATABASE}...")
    run_vertica_admintools(
        "-t",
        "create_db",
        "-d",
        VERTICA_DATABASE,
        "-s",
        "127.0.0.1",
        "-i",
        "--timeout",
        "600",
    )


def start_vertica_database() -> None:
    run_vertica_admintools(
        "-t",
        "start_db",
        "-d",
        VERTICA_DATABASE,
        "-i",
        "--timeout",
        "600",
    )


def wait_for_vertica() -> None:
    deadline = time.time() + VERTICA_WAIT_TIMEOUT_SECONDS
    last_error = "unknown error"

    while time.time() < deadline:
        result = run_vertica_subprocess(
            [
                "docker",
                "exec",
                VERTICA_CONTAINER_NAME,
                "/bin/sh",
                "-lc",
                "test -x /opt/vertica/bin/admintools && test -x /opt/vertica/bin/vsql",
            ]
        )
        if result.returncode == 0:
            break

        last_error = result.stderr.strip() or result.stdout.strip() or "vertica tools not ready yet"
        time.sleep(VERTICA_POLL_INTERVAL_SECONDS)
    else:
        fail(f"Timed out waiting for Vertica container tools. Last error: {last_error}")

    ensure_vertica_database()

    while time.time() < deadline:
        result = run_vertica_subprocess(
            [
                "docker",
                "exec",
                "-i",
                VERTICA_CONTAINER_NAME,
                "vsql",
                "-X",
                "-w",
                "-U",
                VERTICA_USER,
                "-d",
                VERTICA_DATABASE,
                "-c",
                "SELECT 1",
            ]
        )
        if result.returncode == 0:
            print(f"Vertica is ready at {vertica_base_url()}")
            return

        last_error = result.stderr.strip() or result.stdout.strip() or "vertica database not ready yet"
        try:
            start_vertica_database()
        except LocalSeedError as error:
            last_error = str(error)

        time.sleep(VERTICA_POLL_INTERVAL_SECONDS)

    fail(f"Timed out waiting for Vertica at {vertica_base_url()}. Last error: {last_error}")


def wait_for_mssql() -> None:
    deadline = time.time() + MSSQL_WAIT_TIMEOUT_SECONDS
    last_error = "unknown error"

    while time.time() < deadline:
        result = run_mssql_subprocess(
            [
                "docker",
                "exec",
                "-i",
                "-e",
                f"SQLCMDPASSWORD={MSSQL_PASSWORD}",
                MSSQL_CONTAINER_NAME,
                MSSQL_SQLCMD_BINARY,
                "-S",
                "localhost",
                "-U",
                MSSQL_USER,
                "-C",
                "-b",
                "-Q",
                "SELECT 1",
            ]
        )
        if result.returncode == 0:
            print(f"SQL Server is ready at {mssql_base_url()}")
            return

        last_error = result.stderr.strip() or result.stdout.strip() or "sql server not ready yet"
        time.sleep(MSSQL_POLL_INTERVAL_SECONDS)

    fail(f"Timed out waiting for SQL Server at {mssql_base_url()}. Last error: {last_error}")


def postgres_bool(value: bool) -> str:
    return "true" if value else "false"


def mysql_bool(value: bool) -> int:
    return 1 if value else 0


def vertica_bool(value: bool) -> bool:
    return value


def mssql_bool(value: bool) -> int:
    return 1 if value else 0


def format_decimal(value: float) -> str:
    return f"{value:.2f}"


def format_timestamp(value: datetime) -> str:
    return value.strftime("%Y-%m-%d %H:%M:%S")


def format_date(value: datetime) -> str:
    return value.strftime("%Y-%m-%d")


def seeded_customer_id(order_id: int) -> int:
    return 1000 + ((order_id * 17) % 50000)


def seeded_values(order_id: int) -> tuple[int, int, int]:
    return (
        (order_id * 48271 + 12820163) % 2147483647,
        (order_id * 69621 + 54321) % 2147483647,
        (order_id * 32719 + 67890) % 2147483647,
    )


def array_pick(values: Sequence[str], index_seed: int) -> str:
    return values[index_seed % len(values)]


def iter_customers(
    row_count: int,
    bool_formatter: Callable[[bool], object] = postgres_bool,
) -> Iterable[tuple[object, ...]]:
    customer_count = row_count // 10
    for customer_id in range(1000, 1000 + customer_count):
        yield (
            customer_id,
            f"{array_pick(FIRST_NAMES, customer_id * 17)} {array_pick(LAST_NAMES, customer_id * 31)}",
            f"customer{customer_id:06d}@example.test",
            array_pick(REGIONS, customer_id * 13),
            array_pick(COUNTRY_CODES, customer_id * 23),
            format_timestamp(SOURCE_EPOCH_2020 + timedelta(days=(customer_id * 7) % 1000)),
            bool_formatter(customer_id % 5 == 0),
        )


def iter_categories() -> Iterable[tuple[object, ...]]:
    for category_id, name in enumerate(PRODUCT_CATEGORIES, start=1):
        yield (category_id, name, format_decimal(category_id * 10.0))


def iter_products(
    bool_formatter: Callable[[bool], object] = postgres_bool,
) -> Iterable[tuple[object, ...]]:
    for product_id, product_name in enumerate(PRODUCT_NAMES, start=1):
        yield (
            product_id,
            product_name,
            1 + (product_id - 1) % len(PRODUCT_CATEGORIES),
            format_decimal(9.99 + (product_id * 5.50)),
            10 + (product_id * 3) % 990,
            bool_formatter(product_id % 7 == 0),
        )


def iter_addresses(row_count: int) -> Iterable[tuple[object, ...]]:
    customer_count = row_count // 10
    address_id = 1
    for customer_id in range(1000, 1000 + customer_count):
        for address_type_index, address_type in enumerate(ADDRESS_TYPES, start=1):
            yield (
                address_id,
                customer_id,
                address_type,
                array_pick(ADDRESS_CITIES, customer_id * 11),
                array_pick(ADDRESS_STATES, customer_id * 13),
                f"{(customer_id * 7) % 100000:05d}",
                f"{customer_id % 999}{(customer_id * 3) % 999} {address_type} Street",
            )
            address_id += 1


def iter_order_items(row_count: int) -> Iterable[tuple[object, ...]]:
    for order_id in range(1, row_count + 1):
        seed_a, seed_b, seed_c = seeded_values(order_id)
        yield (
            order_id,
            1 + (seed_a % 20),
            1 + (seed_b % 5),
            format_decimal(9.99 + (seed_c % 500) / 100.0),
            format_decimal((seed_a % 200) / 100.0),
        )


def iter_payments(row_count: int) -> Iterable[tuple[object, ...]]:
    for payment_id in range(1, row_count + 1):
        order_id = payment_id
        customer_id = seeded_customer_id(order_id)
        seed_a, seed_b, _ = seeded_values(order_id)
        if order_id % 20 == 0:
            payment_status = "failed"
        elif order_id % 25 == 0:
            payment_status = "refunded"
        else:
            payment_status = "completed"

        paid_at = SOURCE_EPOCH_2025 + timedelta(days=(order_id * 3) % 30, seconds=seed_a % 86400)
        yield (
            payment_id,
            order_id,
            customer_id,
            format_decimal(20 + (seed_a % 50000) / 100.0),
            array_pick(PAYMENT_METHODS, seed_b),
            payment_status,
            format_timestamp(paid_at),
        )


def iter_orders(
    row_count: int,
    bool_formatter: Callable[[bool], object] = postgres_bool,
) -> Iterable[tuple[object, ...]]:
    for order_id in range(1, row_count + 1):
        customer_id = seeded_customer_id(order_id)
        seed_a, seed_b, seed_c = seeded_values(order_id)
        created_at = SOURCE_EPOCH_2025 + timedelta(seconds=seed_a % 31536000)
        updated_at = created_at + timedelta(minutes=seed_b % 2880)
        expected_ship_at = created_at + timedelta(hours=4 + (seed_c % 96))
        expected_delivery_date = created_at + timedelta(days=2 + (seed_b % 10))
        notes = None if seed_c % 11 == 0 else f"batch-{seed_a % 500:03d} lane-{seed_b % 24:02d}"

        yield (
            order_id,
            customer_id,
            f"{array_pick(FIRST_NAMES, seed_a)} {array_pick(LAST_NAMES, seed_b)}",
            f"customer{customer_id:06d}@example.test",
            format_decimal(25 + (seed_a % 500000) / 100.0),
            format_decimal(2.5 + (seed_b % 40000) / 100.0),
            format_decimal((seed_c % 15000) / 100.0),
            1 + (seed_b % 12),
            array_pick(ORDER_STATUSES, seed_c),
            array_pick(PRIORITIES, seed_a),
            array_pick(PAYMENT_METHODS, seed_b),
            array_pick(REGIONS, seed_c),
            array_pick(COUNTRY_CODES, seed_a),
            array_pick(SALES_CHANNELS, seed_b),
            bool_formatter(seed_a % 9 == 0),
            format_timestamp(created_at),
            format_timestamp(updated_at),
            format_timestamp(expected_ship_at),
            format_date(expected_delivery_date),
            notes,
        )


def postgres_create_schema_sql(schema: str) -> str:
    return f"CREATE SCHEMA IF NOT EXISTS {schema};"


def postgres_create_table_sql(schema: str, table: str, columns_sql: str) -> str:
    return f"CREATE TABLE {schema}.{table} (\n{columns_sql}\n);"


def postgres_copy_table(full_name: str, columns: Sequence[str], rows: Iterable[tuple[object, ...]]) -> None:
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    for row in rows:
        writer.writerow(
            [
                "\\N" if value is None else value
                for value in row
            ]
        )

    run_postgres_psql(
        "-c",
        f"COPY {full_name} ({', '.join(columns)}) FROM STDIN WITH (FORMAT csv, NULL '\\N')",
        input_text=buffer.getvalue(),
    )


def postgres_count_rows(full_name: str) -> int:
    output = run_postgres_psql("-At", "-c", f"SELECT COUNT(*) FROM {full_name}")
    try:
        return int(output.strip())
    except ValueError as error:
        fail(f"Could not parse PostgreSQL row count for {full_name}: {error}")


def postgres_drop_table(full_name: str) -> None:
    run_postgres_psql("-c", f"DROP TABLE IF EXISTS {full_name} CASCADE")


def seed_postgres_data() -> None:
    if POSTGRES_SEED_ROW_COUNT < 1:
        fail("POSTGRES_SEED_ROW_COUNT must be greater than 0.")

    qualified_schema = POSTGRES_SCHEMA
    qualified_table = f"{qualified_schema}.{POSTGRES_TABLE}"
    tables = [
        (
            "customers",
            f"{qualified_schema}.customers",
            postgres_create_table_sql(
                qualified_schema,
                "customers",
                """  customer_id integer PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  region text NOT NULL,
  country_code text NOT NULL,
  registered_at timestamp NOT NULL,
  is_vip boolean NOT NULL""",
            ),
            ("customer_id", "name", "email", "region", "country_code", "registered_at", "is_vip"),
            lambda: iter_customers(POSTGRES_SEED_ROW_COUNT),
        ),
        (
            "categories",
            f"{qualified_schema}.categories",
            postgres_create_table_sql(
                qualified_schema,
                "categories",
                """  category_id integer PRIMARY KEY,
  name text NOT NULL,
  discount_percent numeric(6, 2) NOT NULL""",
            ),
            ("category_id", "name", "discount_percent"),
            iter_categories,
        ),
        (
            "products",
            f"{qualified_schema}.products",
            postgres_create_table_sql(
                qualified_schema,
                "products",
                """  product_id integer PRIMARY KEY,
  name text NOT NULL,
  category_id integer NOT NULL,
  price numeric(12, 2) NOT NULL,
  stock_quantity integer NOT NULL,
  is_active boolean NOT NULL""",
            ),
            ("product_id", "name", "category_id", "price", "stock_quantity", "is_active"),
            iter_products,
        ),
        (
            "addresses",
            f"{qualified_schema}.addresses",
            postgres_create_table_sql(
                qualified_schema,
                "addresses",
                """  address_id integer PRIMARY KEY,
  customer_id integer NOT NULL,
  address_type text NOT NULL,
  city text NOT NULL,
  state text NOT NULL,
  postal_code text NOT NULL,
  street_address text NOT NULL""",
            ),
            ("address_id", "customer_id", "address_type", "city", "state", "postal_code", "street_address"),
            lambda: iter_addresses(POSTGRES_SEED_ROW_COUNT),
        ),
        (
            "dummy_orders",
            qualified_table,
            postgres_create_table_sql(
                qualified_schema,
                POSTGRES_TABLE,
                """  order_id integer PRIMARY KEY,
  customer_id integer NOT NULL,
  customer_name text NOT NULL,
  email text NOT NULL,
  order_total numeric(12, 2) NOT NULL,
  tax_amount numeric(12, 2) NOT NULL,
  discount_amount numeric(12, 2) NOT NULL,
  quantity integer NOT NULL,
  order_status text NOT NULL,
  priority text NOT NULL,
  payment_method text NOT NULL,
  region text NOT NULL,
  country_code text NOT NULL,
  sales_channel text NOT NULL,
  is_priority_customer boolean NOT NULL,
  created_at timestamp NOT NULL,
  updated_at timestamp NOT NULL,
  expected_ship_at timestamp NOT NULL,
  expected_delivery_date date NOT NULL,
  notes text""",
            ),
            (
                "order_id",
                "customer_id",
                "customer_name",
                "email",
                "order_total",
                "tax_amount",
                "discount_amount",
                "quantity",
                "order_status",
                "priority",
                "payment_method",
                "region",
                "country_code",
                "sales_channel",
                "is_priority_customer",
                "created_at",
                "updated_at",
                "expected_ship_at",
                "expected_delivery_date",
                "notes",
            ),
            lambda: iter_orders(POSTGRES_SEED_ROW_COUNT),
        ),
        (
            "order_items",
            f"{qualified_schema}.order_items",
            postgres_create_table_sql(
                qualified_schema,
                "order_items",
                """  order_id integer NOT NULL,
  product_id integer NOT NULL,
  quantity integer NOT NULL,
  unit_price numeric(12, 2) NOT NULL,
  discount_percent numeric(6, 2) NOT NULL""",
            ),
            ("order_id", "product_id", "quantity", "unit_price", "discount_percent"),
            lambda: iter_order_items(POSTGRES_SEED_ROW_COUNT),
        ),
        (
            "payments",
            f"{qualified_schema}.payments",
            postgres_create_table_sql(
                qualified_schema,
                "payments",
                """  payment_id integer PRIMARY KEY,
  order_id integer NOT NULL,
  customer_id integer NOT NULL,
  amount numeric(12, 2) NOT NULL,
  payment_method text NOT NULL,
  payment_status text NOT NULL,
  paid_at timestamp NOT NULL""",
            ),
            ("payment_id", "order_id", "customer_id", "amount", "payment_method", "payment_status", "paid_at"),
            lambda: iter_payments(POSTGRES_SEED_ROW_COUNT),
        ),
    ]

    print(f"\n=== Creating PostgreSQL schema: {qualified_schema} ===")
    run_postgres_psql("-c", postgres_create_schema_sql(qualified_schema))

    print("\n=== Dropping old PostgreSQL tables ===")
    for _, full_name, _, _, _ in tables:
        print(f"  DROP TABLE IF EXISTS {full_name}")
        postgres_drop_table(full_name)

    print("\n=== Creating and populating PostgreSQL tables ===")
    for name, full_name, create_sql, columns, rows_factory in tables:
        print(f"\n  Creating {name} ({full_name})...")
        run_postgres_psql("-c", create_sql)
        postgres_copy_table(full_name, columns, rows_factory())
        print(f"    -> {postgres_count_rows(full_name)} rows")

    print_relationships()
    print("\n=== PostgreSQL seed complete ===")


def mysql_quote_identifier(value: str) -> str:
    return "`" + value.replace("`", "``") + "`"


def mysql_qualified_name(table: str, database: str = MYSQL_DATABASE) -> str:
    return f"{mysql_quote_identifier(database)}.{mysql_quote_identifier(table)}"


def mysql_create_table_sql(table: str, columns_sql: str) -> str:
    return (
        f"CREATE TABLE {mysql_qualified_name(table)} (\n{columns_sql}\n)"
        " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;"
    )


def mysql_write_container_file(path: str, content: str) -> None:
    result = run_mysql_subprocess(
        [
            "docker",
            "exec",
            "-i",
            MYSQL_CONTAINER_NAME,
            "sh",
            "-lc",
            f"cat > {shlex.quote(path)}",
        ],
        input_text=content,
    )
    if result.returncode != 0:
        message = result.stderr.strip() or result.stdout.strip() or "unknown error"
        fail(f"Could not write MySQL seed file {path}: {message}")


def mysql_remove_container_file(path: str) -> None:
    run_mysql_subprocess(
        [
            "docker",
            "exec",
            MYSQL_CONTAINER_NAME,
            "rm",
            "-f",
            path,
        ]
    )


def mysql_load_table(table: str, columns: Sequence[str], rows: Iterable[tuple[object, ...]]) -> None:
    buffer = io.StringIO()
    writer = csv.writer(
        buffer,
        lineterminator="\n",
        quotechar='"',
        escapechar="\\",
        doublequote=False,
    )
    writer.writerow(columns)
    for row in rows:
        writer.writerow(["\\N" if value is None else value for value in row])

    temp_path = f"/tmp/dbeagle-seed-{table}.csv"
    mysql_write_container_file(temp_path, buffer.getvalue())
    try:
        load_sql = (
            f"LOAD DATA LOCAL INFILE {sql_string(temp_path)} INTO TABLE {mysql_qualified_name(table)} "
            "CHARACTER SET utf8mb4 "
            "FIELDS TERMINATED BY ',' OPTIONALLY ENCLOSED BY '\"' ESCAPED BY '\\\\' "
            "LINES TERMINATED BY '\\n' "
            "IGNORE 1 LINES "
            f"({', '.join(mysql_quote_identifier(column) for column in columns)});"
        )
        run_mysql_cli("-e", load_sql)
    finally:
        mysql_remove_container_file(temp_path)


def mysql_count_rows(table: str) -> int:
    output = run_mysql_cli("-e", f"SELECT COUNT(*) FROM {mysql_qualified_name(table)};", batch=True)
    try:
        return int(output.strip())
    except ValueError as error:
        fail(f"Could not parse MySQL row count for {table}: {error}")


def mysql_drop_table(table: str) -> None:
    run_mysql_cli("-e", f"DROP TABLE IF EXISTS {mysql_qualified_name(table)};")


def seed_mysql_data() -> None:
    if MYSQL_SEED_ROW_COUNT < 1:
        fail("MYSQL_SEED_ROW_COUNT must be greater than 0.")

    tables = [
        (
            "customers",
            mysql_create_table_sql(
                "customers",
                """  customer_id INT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  region VARCHAR(64) NOT NULL,
  country_code CHAR(2) NOT NULL,
  registered_at DATETIME NOT NULL,
  is_vip BOOLEAN NOT NULL""",
            ),
            ("customer_id", "name", "email", "region", "country_code", "registered_at", "is_vip"),
            lambda: iter_customers(MYSQL_SEED_ROW_COUNT, mysql_bool),
        ),
        (
            "categories",
            mysql_create_table_sql(
                "categories",
                """  category_id INT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  discount_percent DECIMAL(6, 2) NOT NULL""",
            ),
            ("category_id", "name", "discount_percent"),
            iter_categories,
        ),
        (
            "products",
            mysql_create_table_sql(
                "products",
                """  product_id INT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  category_id INT NOT NULL,
  price DECIMAL(12, 2) NOT NULL,
  stock_quantity INT NOT NULL,
  is_active BOOLEAN NOT NULL""",
            ),
            ("product_id", "name", "category_id", "price", "stock_quantity", "is_active"),
            lambda: iter_products(mysql_bool),
        ),
        (
            "addresses",
            mysql_create_table_sql(
                "addresses",
                """  address_id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  address_type VARCHAR(32) NOT NULL,
  city VARCHAR(128) NOT NULL,
  state VARCHAR(32) NOT NULL,
  postal_code VARCHAR(16) NOT NULL,
  street_address VARCHAR(255) NOT NULL""",
            ),
            ("address_id", "customer_id", "address_type", "city", "state", "postal_code", "street_address"),
            lambda: iter_addresses(MYSQL_SEED_ROW_COUNT),
        ),
        (
            MYSQL_TABLE,
            mysql_create_table_sql(
                MYSQL_TABLE,
                """  order_id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  customer_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  order_total DECIMAL(12, 2) NOT NULL,
  tax_amount DECIMAL(12, 2) NOT NULL,
  discount_amount DECIMAL(12, 2) NOT NULL,
  quantity INT NOT NULL,
  order_status VARCHAR(32) NOT NULL,
  priority VARCHAR(32) NOT NULL,
  payment_method VARCHAR(32) NOT NULL,
  region VARCHAR(32) NOT NULL,
  country_code CHAR(2) NOT NULL,
  sales_channel VARCHAR(32) NOT NULL,
  is_priority_customer BOOLEAN NOT NULL,
  created_at DATETIME NOT NULL,
  updated_at DATETIME NOT NULL,
  expected_ship_at DATETIME NOT NULL,
  expected_delivery_date DATE NOT NULL,
  notes TEXT NULL""",
            ),
            (
                "order_id",
                "customer_id",
                "customer_name",
                "email",
                "order_total",
                "tax_amount",
                "discount_amount",
                "quantity",
                "order_status",
                "priority",
                "payment_method",
                "region",
                "country_code",
                "sales_channel",
                "is_priority_customer",
                "created_at",
                "updated_at",
                "expected_ship_at",
                "expected_delivery_date",
                "notes",
            ),
            lambda: iter_orders(MYSQL_SEED_ROW_COUNT, mysql_bool),
        ),
        (
            "order_items",
            mysql_create_table_sql(
                "order_items",
                """  order_id INT NOT NULL,
  product_id INT NOT NULL,
  quantity INT NOT NULL,
  unit_price DECIMAL(12, 2) NOT NULL,
  discount_percent DECIMAL(6, 2) NOT NULL""",
            ),
            ("order_id", "product_id", "quantity", "unit_price", "discount_percent"),
            lambda: iter_order_items(MYSQL_SEED_ROW_COUNT),
        ),
        (
            "payments",
            mysql_create_table_sql(
                "payments",
                """  payment_id INT PRIMARY KEY,
  order_id INT NOT NULL,
  customer_id INT NOT NULL,
  amount DECIMAL(12, 2) NOT NULL,
  payment_method VARCHAR(32) NOT NULL,
  payment_status VARCHAR(32) NOT NULL,
  paid_at DATETIME NOT NULL""",
            ),
            ("payment_id", "order_id", "customer_id", "amount", "payment_method", "payment_status", "paid_at"),
            lambda: iter_payments(MYSQL_SEED_ROW_COUNT),
        ),
    ]

    print(f"\n=== Preparing MySQL database: {MYSQL_DATABASE} ===")

    print("\n=== Dropping old MySQL tables ===")
    for table_name, _, _, _ in tables:
        print(f"  DROP TABLE IF EXISTS {mysql_qualified_name(table_name)}")
        mysql_drop_table(table_name)

    print("\n=== Creating and populating MySQL tables ===")
    for table_name, create_sql, columns, rows_factory in tables:
        print(f"\n  Creating {table_name} ({mysql_qualified_name(table_name)})...")
        run_mysql_cli("-e", create_sql)
        mysql_load_table(table_name, columns, rows_factory())
        print(f"    -> {mysql_count_rows(table_name)} rows")

    print_relationships()
    print("\n=== MySQL seed complete ===")


def vertica_quote_identifier(value: str) -> str:
    return '"' + value.replace('"', '""') + '"'


def vertica_qualified_name(table: str, schema: str = VERTICA_SCHEMA) -> str:
    return f"{vertica_quote_identifier(schema)}.{vertica_quote_identifier(table)}"


def vertica_sql_literal(value: object) -> str:
    if value is None:
        return "NULL"

    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"

    if isinstance(value, (int, float)):
        return str(value)

    return sql_string(str(value))


def vertica_create_schema_sql(schema: str) -> str:
    return f"CREATE SCHEMA IF NOT EXISTS {vertica_quote_identifier(schema)};"


def vertica_create_table_sql(schema: str, table: str, columns_sql: str) -> str:
    return f"CREATE TABLE {vertica_qualified_name(table, schema)} (\n{columns_sql}\n);"


def vertica_drop_table(full_name: str) -> None:
    run_vertica_vsql("-c", f"DROP TABLE IF EXISTS {full_name} CASCADE;")


def vertica_insert_table(full_name: str, columns: Sequence[str], rows: Iterable[tuple[object, ...]]) -> None:
    buffer = io.StringIO()
    quoted_columns = ", ".join(vertica_quote_identifier(column) for column in columns)
    batch: list[tuple[object, ...]] = []

    def flush_batch() -> None:
        if not batch:
            return

        buffer.write(f"INSERT INTO {full_name} ({quoted_columns}) VALUES\n")
        buffer.write(
            ",\n".join(
                "(" + ", ".join(vertica_sql_literal(value) for value in row) + ")"
                for row in batch
            )
        )
        buffer.write(";\n")
        batch.clear()

    for row in rows:
        batch.append(row)
        if len(batch) >= VERTICA_INSERT_BATCH_SIZE:
            flush_batch()

    flush_batch()
    if not buffer.getvalue():
        return

    # `vsql` does not auto-commit SQL fed over stdin in our container setup,
    # so persist the generated insert batches explicitly before the session exits.
    buffer.write("COMMIT;\n")
    run_vertica_vsql(input_text=buffer.getvalue())


def vertica_count_rows(full_name: str) -> int:
    output = run_vertica_vsql("-A", "-t", "-c", f"SELECT COUNT(*) FROM {full_name};")
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    if not lines:
        fail(f"Could not parse Vertica row count for {full_name}: empty output")

    try:
        return int(lines[-1])
    except ValueError as error:
        fail(f"Could not parse Vertica row count for {full_name}: {error}")


def seed_vertica_data() -> None:
    if VERTICA_SEED_ROW_COUNT < 1:
        fail("VERTICA_SEED_ROW_COUNT must be greater than 0.")

    qualified_schema = VERTICA_SCHEMA
    qualified_table = vertica_qualified_name(VERTICA_TABLE, qualified_schema)
    tables = [
        (
            "customers",
            vertica_qualified_name("customers", qualified_schema),
            vertica_create_table_sql(
                qualified_schema,
                "customers",
                """  customer_id INT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  region VARCHAR(64) NOT NULL,
  country_code CHAR(2) NOT NULL,
  registered_at TIMESTAMP NOT NULL,
  is_vip BOOLEAN NOT NULL""",
            ),
            ("customer_id", "name", "email", "region", "country_code", "registered_at", "is_vip"),
            lambda: iter_customers(VERTICA_SEED_ROW_COUNT, vertica_bool),
        ),
        (
            "categories",
            vertica_qualified_name("categories", qualified_schema),
            vertica_create_table_sql(
                qualified_schema,
                "categories",
                """  category_id INT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  discount_percent NUMERIC(6, 2) NOT NULL""",
            ),
            ("category_id", "name", "discount_percent"),
            iter_categories,
        ),
        (
            "products",
            vertica_qualified_name("products", qualified_schema),
            vertica_create_table_sql(
                qualified_schema,
                "products",
                """  product_id INT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  category_id INT NOT NULL,
  price NUMERIC(12, 2) NOT NULL,
  stock_quantity INT NOT NULL,
  is_active BOOLEAN NOT NULL""",
            ),
            ("product_id", "name", "category_id", "price", "stock_quantity", "is_active"),
            lambda: iter_products(vertica_bool),
        ),
        (
            "addresses",
            vertica_qualified_name("addresses", qualified_schema),
            vertica_create_table_sql(
                qualified_schema,
                "addresses",
                """  address_id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  address_type VARCHAR(32) NOT NULL,
  city VARCHAR(128) NOT NULL,
  state VARCHAR(32) NOT NULL,
  postal_code VARCHAR(16) NOT NULL,
  street_address VARCHAR(255) NOT NULL""",
            ),
            ("address_id", "customer_id", "address_type", "city", "state", "postal_code", "street_address"),
            lambda: iter_addresses(VERTICA_SEED_ROW_COUNT),
        ),
        (
            VERTICA_TABLE,
            qualified_table,
            vertica_create_table_sql(
                qualified_schema,
                VERTICA_TABLE,
                """  order_id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  customer_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  order_total NUMERIC(12, 2) NOT NULL,
  tax_amount NUMERIC(12, 2) NOT NULL,
  discount_amount NUMERIC(12, 2) NOT NULL,
  quantity INT NOT NULL,
  order_status VARCHAR(32) NOT NULL,
  priority VARCHAR(32) NOT NULL,
  payment_method VARCHAR(32) NOT NULL,
  region VARCHAR(32) NOT NULL,
  country_code CHAR(2) NOT NULL,
  sales_channel VARCHAR(32) NOT NULL,
  is_priority_customer BOOLEAN NOT NULL,
  created_at TIMESTAMP NOT NULL,
  updated_at TIMESTAMP NOT NULL,
  expected_ship_at TIMESTAMP NOT NULL,
  expected_delivery_date DATE NOT NULL,
  notes VARCHAR(512)""",
            ),
            (
                "order_id",
                "customer_id",
                "customer_name",
                "email",
                "order_total",
                "tax_amount",
                "discount_amount",
                "quantity",
                "order_status",
                "priority",
                "payment_method",
                "region",
                "country_code",
                "sales_channel",
                "is_priority_customer",
                "created_at",
                "updated_at",
                "expected_ship_at",
                "expected_delivery_date",
                "notes",
            ),
            lambda: iter_orders(VERTICA_SEED_ROW_COUNT, vertica_bool),
        ),
        (
            "order_items",
            vertica_qualified_name("order_items", qualified_schema),
            vertica_create_table_sql(
                qualified_schema,
                "order_items",
                """  order_id INT NOT NULL,
  product_id INT NOT NULL,
  quantity INT NOT NULL,
  unit_price NUMERIC(12, 2) NOT NULL,
  discount_percent NUMERIC(6, 2) NOT NULL""",
            ),
            ("order_id", "product_id", "quantity", "unit_price", "discount_percent"),
            lambda: iter_order_items(VERTICA_SEED_ROW_COUNT),
        ),
        (
            "payments",
            vertica_qualified_name("payments", qualified_schema),
            vertica_create_table_sql(
                qualified_schema,
                "payments",
                """  payment_id INT PRIMARY KEY,
  order_id INT NOT NULL,
  customer_id INT NOT NULL,
  amount NUMERIC(12, 2) NOT NULL,
  payment_method VARCHAR(32) NOT NULL,
  payment_status VARCHAR(32) NOT NULL,
  paid_at TIMESTAMP NOT NULL""",
            ),
            ("payment_id", "order_id", "customer_id", "amount", "payment_method", "payment_status", "paid_at"),
            lambda: iter_payments(VERTICA_SEED_ROW_COUNT),
        ),
    ]

    print(f"\n=== Preparing Vertica database: {VERTICA_DATABASE} ===")
    print(f"\n=== Creating Vertica schema: {qualified_schema} ===")
    run_vertica_vsql("-c", vertica_create_schema_sql(qualified_schema))

    print("\n=== Dropping old Vertica tables ===")
    for _, full_name, _, _, _ in tables:
        print(f"  DROP TABLE IF EXISTS {full_name}")
        vertica_drop_table(full_name)

    print("\n=== Creating and populating Vertica tables ===")
    for name, full_name, create_sql, columns, rows_factory in tables:
        print(f"\n  Creating {name} ({full_name})...")
        run_vertica_vsql("-c", create_sql)
        vertica_insert_table(full_name, columns, rows_factory())
        print(f"    -> {vertica_count_rows(full_name)} rows")

    print_relationships()
    print("\n=== Vertica seed complete ===")


def mssql_quote_identifier(value: str) -> str:
    return "[" + value.replace("]", "]]") + "]"


def mssql_qualified_name(table: str, schema: str = MSSQL_SCHEMA) -> str:
    return f"{mssql_quote_identifier(schema)}.{mssql_quote_identifier(table)}"


def mssql_sql_literal(value: object) -> str:
    if value is None:
        return "NULL"

    if isinstance(value, bool):
        return "1" if value else "0"

    if isinstance(value, (int, float)):
        return str(value)

    return "N'" + str(value).replace("'", "''") + "'"


def mssql_create_schema_sql(schema: str) -> str:
    escaped_schema = schema.replace("'", "''")
    return (
        f"IF SCHEMA_ID(N'{escaped_schema}') IS NULL "
        f"EXEC(N'CREATE SCHEMA {mssql_quote_identifier(schema)}');"
    )


def mssql_create_table_sql(schema: str, table: str, columns_sql: str) -> str:
    return f"CREATE TABLE {mssql_qualified_name(table, schema)} (\n{columns_sql}\n);"


def mssql_drop_table(full_name: str) -> None:
    escaped_name = full_name.replace("'", "''")
    run_mssql_sqlcmd(
        "-Q",
        f"IF OBJECT_ID(N'{escaped_name}', N'U') IS NOT NULL DROP TABLE {full_name};",
    )


def mssql_insert_table(full_name: str, columns: Sequence[str], rows: Iterable[tuple[object, ...]]) -> None:
    buffer = io.StringIO()
    buffer.write("SET NOCOUNT ON;\n")
    quoted_columns = ", ".join(mssql_quote_identifier(column) for column in columns)
    batch: list[tuple[object, ...]] = []

    def flush_batch() -> None:
        if not batch:
            return

        buffer.write(f"INSERT INTO {full_name} ({quoted_columns}) VALUES\n")
        buffer.write(
            ",\n".join(
                "(" + ", ".join(mssql_sql_literal(value) for value in row) + ")"
                for row in batch
            )
        )
        buffer.write(";\nGO\n")
        batch.clear()

    for row in rows:
        batch.append(row)
        if len(batch) >= MSSQL_INSERT_BATCH_SIZE:
            flush_batch()

    flush_batch()
    run_mssql_sqlcmd(input_text=buffer.getvalue())


def mssql_count_rows(full_name: str) -> int:
    output = run_mssql_sqlcmd(
        "-h",
        "-1",
        "-W",
        "-Q",
        f"SET NOCOUNT ON; SELECT COUNT(*) FROM {full_name};",
    )
    lines = [line.strip() for line in output.splitlines() if line.strip()]
    if not lines:
        fail(f"Could not parse SQL Server row count for {full_name}: empty output")

    try:
        return int(lines[-1])
    except ValueError as error:
        fail(f"Could not parse SQL Server row count for {full_name}: {error}")


def seed_mssql_data() -> None:
    if MSSQL_SEED_ROW_COUNT < 1:
        fail("MSSQL_SEED_ROW_COUNT must be greater than 0.")

    qualified_schema = MSSQL_SCHEMA
    qualified_table = mssql_qualified_name(MSSQL_TABLE, qualified_schema)
    tables = [
        (
            "customers",
            mssql_qualified_name("customers", qualified_schema),
            mssql_create_table_sql(
                qualified_schema,
                "customers",
                """  customer_id INT PRIMARY KEY,
  name NVARCHAR(255) NOT NULL,
  email NVARCHAR(255) NOT NULL,
  region NVARCHAR(64) NOT NULL,
  country_code CHAR(2) NOT NULL,
  registered_at DATETIME2 NOT NULL,
  is_vip BIT NOT NULL""",
            ),
            ("customer_id", "name", "email", "region", "country_code", "registered_at", "is_vip"),
            lambda: iter_customers(MSSQL_SEED_ROW_COUNT, mssql_bool),
        ),
        (
            "categories",
            mssql_qualified_name("categories", qualified_schema),
            mssql_create_table_sql(
                qualified_schema,
                "categories",
                """  category_id INT PRIMARY KEY,
  name NVARCHAR(255) NOT NULL,
  discount_percent DECIMAL(6, 2) NOT NULL""",
            ),
            ("category_id", "name", "discount_percent"),
            iter_categories,
        ),
        (
            "products",
            mssql_qualified_name("products", qualified_schema),
            mssql_create_table_sql(
                qualified_schema,
                "products",
                """  product_id INT PRIMARY KEY,
  name NVARCHAR(255) NOT NULL,
  category_id INT NOT NULL,
  price DECIMAL(12, 2) NOT NULL,
  stock_quantity INT NOT NULL,
  is_active BIT NOT NULL""",
            ),
            ("product_id", "name", "category_id", "price", "stock_quantity", "is_active"),
            lambda: iter_products(mssql_bool),
        ),
        (
            "addresses",
            mssql_qualified_name("addresses", qualified_schema),
            mssql_create_table_sql(
                qualified_schema,
                "addresses",
                """  address_id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  address_type NVARCHAR(32) NOT NULL,
  city NVARCHAR(128) NOT NULL,
  state NVARCHAR(32) NOT NULL,
  postal_code NVARCHAR(16) NOT NULL,
  street_address NVARCHAR(255) NOT NULL""",
            ),
            ("address_id", "customer_id", "address_type", "city", "state", "postal_code", "street_address"),
            lambda: iter_addresses(MSSQL_SEED_ROW_COUNT),
        ),
        (
            MSSQL_TABLE,
            qualified_table,
            mssql_create_table_sql(
                qualified_schema,
                MSSQL_TABLE,
                """  order_id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  customer_name NVARCHAR(255) NOT NULL,
  email NVARCHAR(255) NOT NULL,
  order_total DECIMAL(12, 2) NOT NULL,
  tax_amount DECIMAL(12, 2) NOT NULL,
  discount_amount DECIMAL(12, 2) NOT NULL,
  quantity INT NOT NULL,
  order_status NVARCHAR(32) NOT NULL,
  priority NVARCHAR(32) NOT NULL,
  payment_method NVARCHAR(32) NOT NULL,
  region NVARCHAR(32) NOT NULL,
  country_code CHAR(2) NOT NULL,
  sales_channel NVARCHAR(32) NOT NULL,
  is_priority_customer BIT NOT NULL,
  created_at DATETIME2 NOT NULL,
  updated_at DATETIME2 NOT NULL,
  expected_ship_at DATETIME2 NOT NULL,
  expected_delivery_date DATE NOT NULL,
  notes NVARCHAR(MAX) NULL""",
            ),
            (
                "order_id",
                "customer_id",
                "customer_name",
                "email",
                "order_total",
                "tax_amount",
                "discount_amount",
                "quantity",
                "order_status",
                "priority",
                "payment_method",
                "region",
                "country_code",
                "sales_channel",
                "is_priority_customer",
                "created_at",
                "updated_at",
                "expected_ship_at",
                "expected_delivery_date",
                "notes",
            ),
            lambda: iter_orders(MSSQL_SEED_ROW_COUNT, mssql_bool),
        ),
        (
            "order_items",
            mssql_qualified_name("order_items", qualified_schema),
            mssql_create_table_sql(
                qualified_schema,
                "order_items",
                """  order_id INT NOT NULL,
  product_id INT NOT NULL,
  quantity INT NOT NULL,
  unit_price DECIMAL(12, 2) NOT NULL,
  discount_percent DECIMAL(6, 2) NOT NULL""",
            ),
            ("order_id", "product_id", "quantity", "unit_price", "discount_percent"),
            lambda: iter_order_items(MSSQL_SEED_ROW_COUNT),
        ),
        (
            "payments",
            mssql_qualified_name("payments", qualified_schema),
            mssql_create_table_sql(
                qualified_schema,
                "payments",
                """  payment_id INT PRIMARY KEY,
  order_id INT NOT NULL,
  customer_id INT NOT NULL,
  amount DECIMAL(12, 2) NOT NULL,
  payment_method NVARCHAR(32) NOT NULL,
  payment_status NVARCHAR(32) NOT NULL,
  paid_at DATETIME2 NOT NULL""",
            ),
            ("payment_id", "order_id", "customer_id", "amount", "payment_method", "payment_status", "paid_at"),
            lambda: iter_payments(MSSQL_SEED_ROW_COUNT),
        ),
    ]

    print(f"\n=== Preparing SQL Server database: {MSSQL_DATABASE} ===")
    escaped_database = MSSQL_DATABASE.replace("'", "''")
    run_mssql_sqlcmd(
        "-Q",
        f"IF DB_ID(N'{escaped_database}') IS NULL CREATE DATABASE {mssql_quote_identifier(MSSQL_DATABASE)};",
        database="master",
    )

    print(f"\n=== Creating SQL Server schema: {qualified_schema} ===")
    run_mssql_sqlcmd("-Q", mssql_create_schema_sql(qualified_schema))

    print("\n=== Dropping old SQL Server tables ===")
    for _, full_name, _, _, _ in tables:
        print(f"  DROP TABLE IF EXISTS {full_name}")
        mssql_drop_table(full_name)

    print("\n=== Creating and populating SQL Server tables ===")
    for name, full_name, create_sql, columns, rows_factory in tables:
        print(f"\n  Creating {name} ({full_name})...")
        run_mssql_sqlcmd("-Q", create_sql)
        mssql_insert_table(full_name, columns, rows_factory())
        print(f"    -> {mssql_count_rows(full_name)} rows")

    print_relationships()
    print("\n=== SQL Server seed complete ===")


def print_relationships() -> None:
    print("\n=== Table relationships ===")
    print("  customers -> addresses (customer_id)")
    print("  orders -> customers (customer_id)")
    print("  orders -> order_items (order_id)")
    print("  products -> categories (category_id)")
    print("  order_items -> products (product_id)")
    print("  order_items -> orders (order_id)")
    print("  payments -> orders (order_id)")
    print("  payments -> customers (customer_id)")


def resolve_targets(argv: Sequence[str], default_target: str) -> list[str]:
    requested_target = argv[1].strip().lower() if len(argv) > 1 else os.environ.get("SEED_TARGET", default_target).strip().lower()
    if requested_target == "":
        requested_target = default_target

    if requested_target == "all":
        return ["trino", "postgres", "mysql", "vertica", "mssql"]

    if requested_target not in {"trino", "postgres", "mysql", "vertica", "mssql"}:
        fail("Usage: seed_dummy_data.py [trino|postgres|mysql|vertica|mssql|all]")

    return [requested_target]


def main(argv: Sequence[str] | None = None, default_target: str = "trino") -> None:
    arguments = list(argv or sys.argv)
    try:
        for target in resolve_targets(arguments, default_target):
            if target == "trino":
                print(f"Waiting for Trino at {trino_base_url()} using catalog '{TRINO_CATALOG}'")
                wait_for_trino()
                seed_trino_data()
            elif target == "postgres":
                print(f"Waiting for PostgreSQL at {postgres_base_url()} using schema '{POSTGRES_SCHEMA}'")
                wait_for_postgres()
                seed_postgres_data()
            elif target == "mysql":
                print(f"Waiting for MySQL at {mysql_base_url()} using database '{MYSQL_DATABASE}'")
                wait_for_mysql()
                seed_mysql_data()
            elif target == "vertica":
                print(f"Waiting for Vertica at {vertica_base_url()} using schema '{VERTICA_SCHEMA}'")
                wait_for_vertica()
                seed_vertica_data()
            else:
                print(f"Waiting for SQL Server at {mssql_base_url()} using database '{MSSQL_DATABASE}' and schema '{MSSQL_SCHEMA}'")
                wait_for_mssql()
                seed_mssql_data()
    except LocalSeedError as error:
        print(f"Error: {error}", file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
