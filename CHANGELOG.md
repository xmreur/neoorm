# Changelog

## 0.11.1

### Fixed

- Incremental migrations on PostgreSQL, MySQL, and MariaDB now emit DDL in dependency phases — schema moves/table renames and FK drops, `DROP TABLE`, structural table/column/index alters, `CREATE TABLE` + indexes, and finally all `ADD CONSTRAINT ... FOREIGN KEY` statements — so adding a foreign key on an existing table to a newly created, renamed, or altered table succeeds in a single migration (including `db push` and `down.sql`).

## 0.11.0

### Added

- Multi-pool connection support across PostgreSQL, MySQL, MariaDB, and SQLite (`createNeoOrmClient` and `createNeoOrmClientFrom*`):
  - **Primary + Read Replicas (`replicas`, `replicaRouting`)**: automatic read/write splitting with weighted `"round-robin"` (default) or `"random"` routing, automatic fallback to primary on transient connection/availability errors (`fallbackToPrimary`, `onFallback`), and `$primary()` / `$replica()` escape hatches. Writes, `$transaction`, and raw `db.sql`/`db.execute` default to primary.
  - **Named Pools (`pools`)**: register additional pools sharing the compiled manifest and route explicitly via `db.$pool(name)` and `db.$pools()`.
  - **Observability & lifecycle**: `QueryEvent.pool` tags `beforeQuery`/`afterQuery` hooks with the active pool name (`"primary"`, `"replica-0"`, named pool key) on multi-pool clients; `$connect()` verifies all configured pools and `$disconnect()` closes all client-owned pools via `Promise.allSettled`.

## 0.10.5

### Changed

- Overhauled NeoORM Studio UX (`neoorm studio`):
  - One-click **`NULL`** actions on every nullable cell editor, `Delete`/`Backspace` shortcut on focused cells, right-click **Set to NULL**, one-click **`Set NULL`** in the row inspector, and **Bulk edit / NULL** for selected rows, with `""` kept distinct from `NULL` on nullable text columns.
  - Right-click cell context menu (Edit, Set NULL, Set `""`, Revert change, Copy, Filter/Exclude by value, Inspect, Duplicate, Delete) and spreadsheet keyboard navigation (Arrow keys, `Enter`/`F2`, `Tab`/`Shift+Tab`, `⌘C`, `Space`, safe `Escape`).
  - In-place FK preview popover in the data grid and inline expandable FK preview in `RowSheet`, plus persistent `RowSheet` editing with Prev/Next row navigation.
  - Visual Query Builder on the Query page (plain-English actions, type-aware filters, clickable relation/column/groupBy/aggregate chips, presets, and a JSON toggle) and plain-English, type-aware search filters in the Data tab.
  - Replaced emoji and unicode glyphs across Studio with `lucide-react` icons and added non-blocking toast notifications.

### Fixed

- Studio "Copy TypeScript" now omits the `.js` import extension and formats generated queries with clean 2-space indentation.

## 0.10.4

### Added

- `text` and `citext` `.in(values)` emit `CHECK (col IN (...))` on every dialect and a hoisted enum validator. The column stays text and the model type stays `string`.
- Numeric `.in(values)` emits an unquoted `IN` list. Validators are a literal or a union of literals. The model type stays `number`, `bigint`, or `string` for `decimal`.
- Numeric `.between(min, max)` and `.nonNegative()` emit inclusive CHECK bounds (`col >= 0`, distinct from `.positive()`).

### Fixed

- `table()` accepts a column named `kind`.

## 0.10.3

### Fixed

- `.env` values expand `$NAME` and `${NAME}`, including nested references. A `DATABASE_URL` that Bun already stored as the raw line, or only partly expanded, is expanded before `pg` parses it.

## 0.10.2

### Changed

- Rebuilt the local docs site (`neoorm docs`) with updated branding, navigation, search, and restructured documentation with link validation.
- Restyled the Studio UI (`neoorm studio`) to match the docs brand palette, wordmark, symbol, favicon, and dark/light surfaces.

## 0.10.1

### Added

- Filter parent rows by how many related rows match: `posts: { _count: { gte: 5, where: { published: true } } }` on `findMany`, `updateMany`, and `deleteMany`.
- Stored generated columns: `.generated("expr")` emits `GENERATED ALWAYS AS (expr) STORED` on Postgres, SQLite, MySQL, and MariaDB. Migrations own the expression, and `db pull` round-trips it.

### Fixed

- Inverse one-to-one filters join the child's foreign key.
- MySQL and MariaDB `groupBy` quotes select columns as identifiers, and `OFFSET` without `LIMIT` is preceded by a max `LIMIT`.
- A primary-key change stays manual until real DDL exists, so the snapshot does not move ahead of the database.
- A down migration that would drop a manual change is refused, and `snapshot.json` is not restored.
- MySQL `createManyAndReturn({ skipDuplicates: true })` returns only rows that insert wrote.
- Composite foreign keys use every column for loads, counts, disconnect, and delete.
- A table rename emits an index rename when the SQL index name changes.
- Non-public schemas qualify index and enum DDL and move tables with `SET SCHEMA`.
- MySQL and MariaDB migrations record progress per statement and skip a `DROP DEFAULT` that `MODIFY` already applied.
- `findMany` and `findFirst` place nulls the same way as `paginate`.
- Nested writes continue after `set`, so a later `connect` or `create` still runs.
- The generated client imports column plugins before creating the client.
- Table renames pair by accessor instead of dropping and recreating the table.
- Array columns accept `has`, `hasEvery`, and `hasSome`. Appended enum values emit DDL.
- `searchTs` is limited to searchable text, and MySQL and MariaDB can declare a `FULLTEXT` index.

## 0.10.0

### Security

- `snapshot.json`, migration `snapshot.before.json`, and generated `manifest.ts` no longer include the datasource connection URL. Reading an older snapshot drops `url`. If that URL contains a password, NeoORM prints a one-time warning telling you to re-run generate and rotate the password. The warning does not include the URL.

### Breaking

- Postgres, MySQL, and MariaDB no longer connect with a URL stored on the manifest. Set `DATABASE_URL` (or `MYSQL_URL` / `MARIADB_URL`) or pass `connectionString`.
- SQLite persists a non-secret file path or `:memory:` as `sqlitePath`. Connection URLs are not copied into generated files.
