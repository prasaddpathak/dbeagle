# Local Database Test Environments

`test/local/` holds reproducible local database targets for manual extension testing.

This naming keeps the existing unit tests in `test/` untouched while scaling well as more databases are added:

- `test/local/trino/`
- `test/local/postgres/`
- `test/local/mysql/`

## Trino

The first environment lives in `test/local/trino/` and uses a pinned Trino image with a writable memory catalog named `dbeagle`.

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
- table: `dummy_orders`
- rows: `100000` by default
- columns: `20`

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
