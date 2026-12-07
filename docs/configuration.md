---
title: Configuration
description: Configure the schema path, output directory, and datasource.
group: start
order: 20
---

# Configuration

The `neoorm.config.ts` file configures schema location, output directory, and datasource.

```ts
// neoorm.config.ts
import { defineConfig } from "neoorm";

export default defineConfig({
  schema: "./schema.ts",
  out: "./neoorm",
  datasource: {
    provider: "postgresql",
    url: process.env.DATABASE_URL!,
    schema: "public",
    enum: "check",
  },
});
```

CLI commands load `.env` from the project directory before evaluating this file, so `process.env.DATABASE_URL` is set after `cp .env.example .env`. `createNeoOrmClient` (including the generated `db`) does the same from `process.cwd()` before it picks a connection URL, so a later `.env` edit is used without regenerating. A value already in the environment wins when it is different from the `.env` line. Postgres, MySQL, and MariaDB require `connectionString` or `DATABASE_URL` (`MYSQL_URL` / `MARIADB_URL` for those engines). The connection URL is not written to `snapshot.json` or generated `manifest.ts`. SQLite may persist a plain file path or `:memory:` as `sqlitePath`.

`$NAME` and `${NAME}` expand, including names defined later in the file and references whose values are themselves references. `${NAME:-default}` uses `default` only when `NAME` is unset; an empty value stays empty. `\$` is a literal `$`. Unset names become an empty string. A cycle is left as `${NAME}`. Bun loads `.env` on its own and will not replace a variable that is already set, so a `DATABASE_URL` that is still `postgresql://${POSTGRES_USER}:@${POSTGRES_HOST}:${POSTGRES_PORT}/${POSTGRES_DB}` (or only partly expanded, with `${...}` left in the host) stays invalid and `pg` throws `Invalid URL`. NeoOrm expands that line itself. A `$` that should stay in the value (for example inside a password) has to be written `\$`.

## Options

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `schema` | `string` | required | Path to the schema file |
| `out` | `string` | required | Output directory for generated files |
| `datasource.provider` | `"postgresql" \| "postgres" \| "sqlite" \| "mysql" \| "mariadb"` | required | Database provider. `"postgres"` is an alias of `"postgresql"`. |
| `datasource.url` | `string` | required | Connection string (PostgreSQL / MySQL / MariaDB) or database file path / `:memory:` (SQLite) |
| `datasource.schema` | `string` | `"public"` | PostgreSQL schema for migrations and queries (SQLite, MySQL, and MariaDB: not applicable) |
| `datasource.enum` | `"check" \| "union" \| "native"` | `"check"` | How to store enum columns |
| `generate.zod` | `boolean` | `false` | Emit Select/Create/Update Zod schemas to `out/zod.ts`. See [Zod schemas](zod.md). |
| `generate.typebox` | `boolean` | `false` | Emit Select/Create/Update TypeBox schemas to `out/typebox.ts`. See [TypeBox schemas](typebox.md). |
| `generate.elysia` | `boolean` | `false` | Emit Select/Create/Update Elysia `t` schemas to `out/elysia.ts`. See [Elysia schemas](elysia.md). |
| `seed.file` | `string` | unset | Default seed file, project-root relative. CLI `--file` overrides it. See [Seeding](seeding.md). |
| `seed.env` | `string` | unset | Default environment: runs `seeds/<env>.ts` next to the schema. CLI `--env` overrides it. |

### Validation emit

Set `generate.zod` to write `out/zod.ts`, `generate.typebox` to write `out/typebox.ts`, and/or `generate.elysia` to write `out/elysia.ts` on `neoorm generate` / `neoorm migrate dev`. Install `zod` (`^4`), `typebox` (`^1`), and/or `elysia` (`>=1.2`) in the app. If a printer is enabled and its peer is missing, generate still writes the file and warns. Codegen uses a library-agnostic IR; Zod, TypeBox 1.x, and Elysia `t` are the shipped printers. See [Zod schemas](zod.md), [TypeBox schemas](typebox.md), and [Elysia schemas](elysia.md).

### SQLite

Set `provider: "sqlite"` and `url` to a file path, a `file:` or `sqlite:` URI, or `":memory:"`. A `postgresql://`, `mysql://`, or other connection URL is rejected so it is not opened as a filename or silently dropped:

```ts
datasource: {
  provider: "sqlite",
  url: "./dev.db",
},
```

`datasource.schema` is PostgreSQL-only (ignored on SQLite, MySQL, and MariaDB). A non-public schema is created if needed, and index and enum DDL is schema-qualified (`DROP INDEX IF EXISTS "app"."posts_title_idx"`, `CREATE TYPE "app"."posts_status"`). Changing the schema moves each table with `ALTER TABLE … SET SCHEMA` and moves existing enum types the same way. `datasource.enum: "native"` is PostgreSQL `CREATE TYPE` or MySQL/MariaDB column `ENUM`. See [SQLite](sqlite.md), [MySQL](mysql.md), and [MariaDB](mariadb.md).

### Enum modes

| Mode | SQL | DB enforcement |
|------|-----|----------------|
| `check` (default) | `TEXT` + `CHECK (...)` | yes |
| `union` | `TEXT` | no (TypeScript union only) |
| `native` | Postgres `CREATE TYPE ... AS ENUM` or MySQL/MariaDB column `ENUM` | yes |
