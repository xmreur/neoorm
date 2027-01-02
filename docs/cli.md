---
title: CLI reference
description: Every `neoorm` command and flag.
group: tooling
order: 30
---

# CLI reference

Commands that read `neoorm.config.ts` load `.env` from the current working directory first. A different value already in the environment wins. `$NAME` and `${NAME}` in values are expanded, including when that variable is already set to the raw `.env` line.

## `neoorm init`

Scaffold a new NeoOrm project.

```
neoorm init [options]
```

Creates `neoorm.config.ts`, `schema.ts`, and `.env.example` only — no codegen or migrations. Run `neoorm migrate dev` afterwards to generate the client and first migration.

On a TTY, `neoorm init` opens a Clack wizard (provider, database URL, schema path, output directory). If any scaffold files already exist, it asks before overwriting. Ctrl+C cancels. Flags skip the matching step. In CI / non-TTY, it uses defaults and fails if files already exist unless `--force` is passed.

Options:
- `--provider <provider>` — `postgresql` (default), `sqlite`, `mysql`, or `mariadb`. `postgres` and `pg` are aliases of `postgresql`. If omitted on a TTY, prompts to choose.
- `--database-url <url>` — override database URL / file path (default: `postgresql://postgres:postgres@localhost:5432/myapp` for postgres, `./dev.db` for sqlite, `mysql://root@localhost:3306/myapp` for mysql, `mariadb://root@localhost:3306/myapp` for mariadb). Control characters are rejected. Quotes, whitespace, and backslashes are escaped in `neoorm.config.ts` and `.env.example`. When the provider is sqlite, a non-SQLite `scheme://` URL is rejected.
- `--schema <path>` — schema file path (default: `./schema.ts`). Must end in `.ts`, `.mts`, or `.cts`, stay inside the project directory, and must not be `neoorm.config.ts`.
- `--out <dir>` — generated output directory (default: `./neoorm`). Must stay inside the project directory, and cannot be the project directory, the schema file, or `neoorm.config.ts`.
- `--force` — overwrite existing scaffold files without confirming

## `neoorm generate`

Generate manifest, typed client, models, includes, and migrations from your schema. With `generate.zod` in config, also writes `out/zod.ts` (install `zod` `^4`; generate warns if it is missing). With `generate.typebox`, also writes `out/typebox.ts` (install `typebox` `^1`; generate warns if it is missing). With `generate.elysia`, also writes `out/elysia.ts` (install `elysia` `>=1.2`; generate warns if it is missing).

```
neoorm generate [options]
```

Options:
- `-n, --name <name>` — migration name (e.g. `--name add_users`). Only needed when a migration is created: prompts on a TTY at that point, errors in CI. Folders are `<timestamp>_<slug>` with the slug capped at 50 chars. No-change runs (client regeneration only) and pending-apply-only `dev` runs never prompt and succeed without `--name`.
- `--accept-data-loss` — include destructive DDL such as column and table drops. Appending a native enum value is written without this flag. Removing or reordering enum values, primary key changes, unsafe type changes, and `ADD COLUMN … NOT NULL` or `SET NOT NULL` without a default stay blocked and need a default or a manual migration.

## `neoorm migrate dev`

Apply pending migrations, then generate a new migration if the schema changed. If a pending `CREATE TABLE` targets a relation that already exists, catch the live database up to `schema.ts` and record those files as applied instead of re-running the create.

```
neoorm migrate dev --name <name>
```

- `-n, --name <name>` — same as `generate`: only needed when `dev` creates a migration, prompts on a TTY at that point, errors in CI. Applying pending migrations never requires `--name`. Not used by `deploy`, `status`, `reset`, or `down`.

## `neoorm migrate diff`

Preview the migration SQL `generate` / `migrate dev` would write, without writing anything.

```
neoorm migrate diff [--accept-data-loss] [--json]
```

Read-only: diffs `schema.ts` against `snapshot.json` only. No database connection, no files written, and `--name` is never needed (ignored if passed). Shows the exact statements that would go into `migration.sql`, so you can inspect a change before naming it.

- `--accept-data-loss` — include destructive DDL in the preview (by default destructive changes are reported as blocked, same as `generate`)
- `--json` — print `{ schemaChanged, sql, blocked, destructiveBlocked, warnings }` instead of human-readable text

Exit code is `1` when destructive changes would block the migration (mirrors `generate`), `0` otherwise. For already-written but unapplied migrations, use `migrate status`.

## `neoorm migrate deploy`

Apply all pending migrations. Throws `migration_drift` if a pending `CREATE TABLE` would hit an existing relation.

```
neoorm migrate deploy
```

## `neoorm migrate status`

List applied vs pending migrations.

```
neoorm migrate status
```

Shows timestamps, pending folders on disk, and warnings for applied migrations missing on disk.

## `neoorm migrate down`

Roll back the most recently applied migration(s).

```
neoorm migrate down [--steps N]
```

- `--steps` — number of migrations to roll back (default: 1)

Requires `down.sql` and `snapshot.before.json` in each migration folder (written automatically by `neoorm generate` and `neoorm migrate dev`).

## `neoorm migrate reset`

Drop the `public` schema (PostgreSQL) or all tables (SQLite, MySQL, and MariaDB) and re-apply all migrations.

```
neoorm migrate reset --force [--skip-apply]
```

- `--force` — required (safety guard)
- `--skip-apply` — only drop, don't re-apply

PostgreSQL: the connecting role owns the recreated schema. `PUBLIC` is not granted.

## `neoorm seed`

Run a seed script against the database inside a single transaction. Any failure rolls the whole seed back.

```
neoorm seed [--env <name>] [--file <path>]
```

- `--env <name>` — run `seeds/<name>.ts` (next to `schema.ts`) instead of `seed.ts`
- `--file <path>` — run a specific seed file (wins over `--env` and config)

Resolution order: `--file` → config `seed.file` → `seeds/<env>.ts` → `seed.ts`. The client is compiled from `schema.ts`, so seeding works on a fresh checkout with no codegen. Write idempotent seeds (`upsert`, `findOrCreate`, `createMany` with `skipDuplicates`) — re-runs are by convention, there is no seed ledger. See [Seeding](seeding.md).

## `neoorm docs`

Serve the NeoOrm documentation that ships with this package. A project's own `docs/` directory is not used. Raw HTML in the markdown is escaped.

```
neoorm docs [options]
```

Options:
- `-p, --port <port>` — port to listen on (default: `7583`)
- `-H, --host <host>` — host to bind (default: `127.0.0.1`)
- `--open` — open the docs site in your default browser

The sidebar includes a search box with live results across all documentation pages.

## `neoorm studio`

Browse and edit data in a local Studio UI (spreadsheet grid, SQL console, query playground, schema explorer, ER graph, migrate status).

```
neoorm studio [options]
```

Options:
- `-p, --port <port>` — port to listen on (default: `7584`)
- `-H, --host <host>` — host to bind (default: `127.0.0.1`)
- `--open` — open Studio in your default browser
- `--read-only` — block row mutations and SQL that writes, including `EXPLAIN` of a write and data-modifying CTEs
- `--verbose` — log SQL statements executed by Studio
- `--token <token>` — require this token for API access (generated automatically when binding a non-loopback host). The opened browser URL does not include it. Loopback still checks `Host` / `Origin` / `Content-Type` so other websites cannot call the API.
- `--er-layout <path>` — enable team-shared ER layout stored at `<path>` (e.g. `./neoorm.er-layout.json`); `PUT` is blocked under `--read-only`

See [Studio](studio.md) for features, keyboard shortcuts, and security notes.

## `neoorm db push`

Push the current `schema.ts` to the database without going through the migration ledger. You do not need to run `generate` first — push compiles the schema file you just saved. After a successful push, `snapshot.json` is updated so later `generate` does not emit the same DDL again.

```
neoorm db push
```

## `neoorm db pull`

Introspect the database and write a schema file.

```
neoorm db pull
```
