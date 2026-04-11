# Local Database Test Environments

`test/local/` holds reproducible local database targets for manual extension testing.

The containers run under one Docker Compose project and one shared network named `dbeagle`, so Docker Desktop shows them in a single group.

This naming keeps the existing unit tests in `test/` untouched while scaling well as more databases are added:

- `test/local/trino/`
- `test/local/postgres/`
- `test/local/mysql/`
- shared compose services for PostgreSQL, MySQL, Vertica, and SQL Server

## Shared Dataset

All current targets seed the same logical dataset:

- Trino catalog/schema: `dbeagle.demo`
- PostgreSQL database/schema: `dbeagle.demo`
- MySQL database: `dbeagle`
- Vertica database/schema: `dbeagle.demo`
- SQL Server database/schema: `dbeagle.demo`
- tables: `customers`, `categories`, `products`, `addresses`, `dummy_orders`, `order_items`, `payments`
- default order rows: `100000`

The main fact table is `dummy_orders`, and the surrounding tables make metadata browsing, preview SQL, joins, and autocomplete smoke checks more realistic.

MySQL intentionally seeds directly into the `dbeagle` database because MySQL treats databases and schemas as the same namespace. DBeagle then reuses that database name as both the shared catalog and schema slot in metadata flows.

SQL Server seeds the same tables into the `demo` schema inside the `dbeagle` database and exposes all accessible databases as catalogs for tree and completion workflows.

## Suggested Smoke Queries

These queries line up with the manual Phase 3.4 smoke matrix in `TESTING.md` and give each shipped driver a quick run/cancel target against the shared seeded dataset:

- Trino run: `SELECT order_id, order_status FROM dbeagle.demo.dummy_orders ORDER BY order_id DESC LIMIT 20;`
- Trino cancel: `SELECT COUNT(*) FROM dbeagle.demo.dummy_orders a CROSS JOIN dbeagle.demo.order_items b;`
- PostgreSQL run: `SELECT order_id, order_status FROM demo.dummy_orders ORDER BY order_id DESC LIMIT 20;`
- PostgreSQL cancel: `SELECT COUNT(*) FROM demo.dummy_orders a CROSS JOIN demo.order_items b;`
- MySQL run: `SELECT order_id, order_status FROM dbeagle.dummy_orders ORDER BY order_id DESC LIMIT 20;`
- MySQL cancel: `SELECT COUNT(*) FROM dbeagle.dummy_orders a CROSS JOIN dbeagle.order_items b;`
- SQL Server run: `SELECT TOP (20) order_id, order_status FROM [dbeagle].[demo].[dummy_orders] ORDER BY order_id DESC;`
- SQL Server cancel: `SELECT COUNT(*) FROM [dbeagle].[demo].[dummy_orders] a CROSS JOIN [dbeagle].[demo].[order_items] b;`

## Start All Current Targets

To start all currently shipped services together inside the shared `dbeagle` group:

```bash
npm run test:local:up
```

To seed all current targets in one pass:

```bash
npm run test:local:seed
```

To stop and remove all current services plus the shared network:

```bash
npm run test:local:down
```

If you still have the older standalone local containers from before the shared compose setup, remove them once before the first shared `up`:

```bash
docker rm -f dbeagle-local-trino dbeagle-local-postgres dbeagle-local-mysql dbeagle-local-vertica dbeagle-local-mssql
```

## Trino

The Trino service uses the assets in `test/local/trino/` and runs inside the shared `dbeagle` compose project.

### Start Trino

```bash
npm run test:local:trino:up
```

Trino will be available at `http://localhost:8080`.

### Seed Dummy Data

```bash
npm run test:local:trino:seed
```

The seed script creates:

- catalog: `dbeagle`
- schema: `demo`
- main table: `dummy_orders`
- rows: `100000` by default
- related tables: `customers`, `categories`, `products`, `addresses`, `order_items`, `payments`

The seeded table is intentionally wide and varied so result grids, sorting, filtering, and preview flows get a more realistic workout.

To change the volume without editing the script:

```bash
TRINO_SEED_ROW_COUNT=250000 npm run test:local:trino:seed
```

### Stop Trino

```bash
npm run test:local:trino:down
```

### Suggested DBeagle Connection

- Name: `Local Trino`
- Driver: `Trino`
- Host: `localhost`
- Port: `8080`
- Catalog: `dbeagle`
- Schema: `demo`
- User: `dbeagle`
- SSL: `false`

### Notes

- The seeded catalog uses Trino's in-memory connector, so data is intended for quick local testing rather than persistence.
- The Python script uses Trino's HTTP API directly, which avoids extra Python package installs.
- The seed query is set-based inside Trino, so loading 100K rows is much faster than sending large batches of literal `INSERT` values from Python.

## PostgreSQL

The PostgreSQL service uses the shared compose project in `test/local/docker-compose.yml` and runs the official `postgres:16.8` image with a local `dbeagle` database.

### Start PostgreSQL

```bash
npm run test:local:postgres:up
```

PostgreSQL will be available at `localhost:5432`.

### Seed Dummy Data

```bash
npm run test:local:postgres:seed
```

The PostgreSQL seed path writes the same logical dataset as the Trino target into the `demo` schema.

To change the volume without editing the script:

```bash
POSTGRES_SEED_ROW_COUNT=250000 npm run test:local:postgres:seed
```

### Stop PostgreSQL

```bash
npm run test:local:postgres:down
```

### Suggested DBeagle Connection

- Name: `Local PostgreSQL`
- Driver: `PostgreSQL`
- Host: `localhost`
- Port: `5432`
- Database: `dbeagle`
- Schema: `demo`
- User: `dbeagle`
- Password: `dbeagle`
- SSL: `false`

### Notes

- The seed script uses `docker exec ... psql` inside the container, so it does not require a local PostgreSQL client or extra Python packages.
- The PostgreSQL seed path currently generates CSV data in Python and loads it with `COPY`, which keeps the host-side workflow dependency-light while still being fast enough for local smoke tests.

## MySQL

The MySQL service uses the shared compose project in `test/local/docker-compose.yml` and runs the official `mysql:8.4` image with a local `dbeagle` database.

### Start MySQL

```bash
npm run test:local:mysql:up
```

MySQL will be available at `localhost:3306`.

### Seed Dummy Data

```bash
npm run test:local:mysql:seed
```

The MySQL seed path writes the same logical dataset directly into the `dbeagle` database.

To change the volume without editing the script:

```bash
MYSQL_SEED_ROW_COUNT=250000 npm run test:local:mysql:seed
```

### Stop MySQL

```bash
npm run test:local:mysql:down
```

### Suggested DBeagle Connection

- Name: `Local MySQL`
- Driver: `MySQL`
- Host: `localhost`
- Port: `3306`
- Database: `dbeagle`
- User: `dbeagle`
- Password: `dbeagle`
- SSL: `false`

### Notes

- The compose service enables `local_infile`, and the seed script stages CSV files inside the container before loading them with `LOAD DATA LOCAL INFILE`.
- This avoids requiring a host-side MySQL client or Python driver while still being fast enough for local smoke tests.
- Because MySQL collapses database and schema, DBeagle will surface the `dbeagle` database as both the shared catalog and schema in tree and schema-scope workflows.

## Vertica

The Vertica service uses the shared compose project in `test/local/docker-compose.yml` and runs `opentext/vertica-k8s:23.4.0-0-minimal`.

On Apple Silicon Macs, Docker Desktop runs this image through `linux/amd64` emulation, so the first bootstrap and seed pass can take noticeably longer than PostgreSQL or MySQL.

### Start Vertica

```bash
npm run test:local:vertica:up
```

Vertica will be available at `localhost:5433` once the seed/bootstrap flow has created and started the local `dbeagle` database.

### Seed Dummy Data

```bash
npm run test:local:vertica:seed
```

The Vertica seed path bootstraps the local database with `admintools` if it does not exist yet, then writes the shared demo dataset into the `demo` schema.

To change the volume without editing the script:

```bash
VERTICA_SEED_ROW_COUNT=250000 npm run test:local:vertica:seed
```

### Stop Vertica

```bash
npm run test:local:vertica:down
```

### Suggested DBeagle Connection

- Name: `Local Vertica`
- Driver: `Vertica`
- Host: `localhost`
- Port: `5433`
- Database: `dbeagle`
- Schema: `demo`
- User: `dbadmin`
- Password: leave blank
- SSL: `false`

### Notes

- The seed script uses `admintools` plus `vsql` inside the container, so it does not require a host-side Vertica client or Python driver.
- The image already ships a Community Edition license cache, so the local bootstrap only needs to create and start the database before seeding.
- Vertica follows the shared database/schema model directly, so DBeagle surfaces `dbeagle.demo` without the MySQL-style namespace reuse workaround.

## SQL Server

The SQL Server service uses the shared compose project in `test/local/docker-compose.yml` and runs the official `mcr.microsoft.com/mssql/server:2022-latest` image.

On Apple Silicon Macs, Docker Desktop runs this image through `linux/amd64` emulation, so startup is slower than the PostgreSQL or MySQL targets.

### Start SQL Server

```bash
npm run test:local:mssql:up
```

SQL Server will be available at `localhost:1433`.

### Seed Dummy Data

```bash
npm run test:local:mssql:seed
```

The SQL Server seed path creates the `dbeagle` database if it does not already exist, creates the `demo` schema, and writes the same logical dataset used by the other local targets.

To change the volume without editing the script:

```bash
MSSQL_SEED_ROW_COUNT=250000 npm run test:local:mssql:seed
```

### Stop SQL Server

```bash
npm run test:local:mssql:down
```

### Suggested DBeagle Connection

- Name: `Local SQL Server`
- Driver: `Microsoft SQL Server`
- Host: `localhost`
- Port: `1433`
- Database: `dbeagle`
- Schema: `demo`
- User: `sa`
- Password: `DBeagle!Passw0rd`
- SSL: `false`

### Notes

- The seed script uses `docker exec ... sqlcmd` inside the container, so it does not require a host-side SQL Server client or extra Python packages.
- Seed inserts are batched multi-row `INSERT` statements instead of `BULK INSERT`, which keeps the local workflow dependency-light and works cleanly with nullable demo data.
- Keep `SSL` disabled for the local target unless you explicitly want to test SQL Server TLS behavior; the container uses a local developer setup rather than a trusted certificate.
