---
title: Common errors
description: Structured error codes, constraint subclasses, and fixes.
group: queries
order: 70
---

# Common errors

NeoOrm surfaces structured errors with dialect-agnostic codes, optional subclasses for constraint violations, and fix suggestions. Catch them programmatically or read the CLI output after `neoorm generate` / query failures.

## Error types

- **`NeoOrmError`** — base class for all NeoOrm errors
- **`NeoOrmSchemaError`** — schema compilation (`neoorm generate`) or migration failures
- **`NeoOrmQueryError`** — database runtime failures that do not have a more specific subclass (`empty_returning`, and an enriched but unclassified driver failure)
- **`NeoOrmCompileError`** — compile-time query builder mistakes (`phase: "compile"`)
- **`NeoOrmConflictError`** — unique constraint violations
- **`NeoOrmForeignKeyError`** — foreign key violations (`action` is `missing`, `referenced`, or `unknown`)
- **`NeoOrmNotNullError`** — not-null violations
- **`NeoOrmCheckError`** — check constraint violations
- **`NeoOrmInputError`** — invalid input or type mismatch
- **`NeoOrmDriftError`** — missing table or column (`relation_not_found`, `column_not_found`)
- **`NeoOrmConnectionError`** — `$connect` failed
- **`NeoOrmDriverError`** — unclassified driver/SQL failures (`driver_error`)

Every error exposes **`err.code`**. Query errors also expose the facts needed to handle them: `err.table`, `err.column`, `err.detail`, `err.suggestions`, and the fields that apply to that failure. `NeoOrmConflictError` and `NeoOrmForeignKeyError` expose **`err.fields`** (`column`, `sqlName`, and `value` when the driver sent one). `fields[].value` is driver text and is omitted when the dialect did not send it (SQLite unique and not-null failures, MySQL foreign keys). NeoOrm does not load the existing row.

```ts
import {
  NeoOrmConflictError,
  NeoOrmForeignKeyError,
  NeoOrmNotNullError,
  NeoOrmQueryError,
  QueryErrorCode,
  isNeoOrmConflict,
} from "neoorm";

try {
  await db.users.create({ data: { email: "a@b.com" } });
} catch (err) {
  if (err instanceof NeoOrmConflictError) {
    return { status: 409, table: err.table, fields: err.fields };
  }
  if (err instanceof NeoOrmForeignKeyError) {
    return { status: 400, table: err.referencedTable, action: err.action };
  }
  if (err instanceof NeoOrmNotNullError) {
    return { status: 400, column: err.column };
  }
  if (err instanceof NeoOrmQueryError) {
    switch (err.code) {
      case QueryErrorCode.invalid_input:
        return { status: 400 };
      default:
        throw err;
    }
  }
  throw err;
}
```

Type guards (`isNeoOrmConflict`, `isNeoOrmCompile`, `isNeoOrmError`, …) are exported for bundle-boundary safety.

## Query error codes

Codes are **dialect-agnostic** — the same `unique_violation` code is used for PostgreSQL, SQLite, MySQL, and MariaDB.

| Code | Subclass | Typical HTTP | When |
|------|----------|--------------|------|
| `unique_violation` | `NeoOrmConflictError` | 409 | Duplicate unique key |
| `foreign_key_violation` | `NeoOrmForeignKeyError` | 400 | Missing parent row, or a parent row is still referenced |
| `not_null_violation` | `NeoOrmNotNullError` | 400 | Required column null |
| `check_violation` | `NeoOrmCheckError` | 400 | Check/enum rejected |
| `invalid_input` | `NeoOrmInputError` | 400 | Type mismatch (PG `22P02`) |
| `relation_not_found` | `NeoOrmDriftError` | 500 | Table missing (PG `42P01`) |
| `column_not_found` | `NeoOrmDriftError` | 500 | Column missing (PG `42703`) |
| `empty_returning` | `NeoOrmQueryError` | 500 | INSERT … RETURNING returned no row |
| `connection_error` | `NeoOrmConnectionError` | 503 | `$connect` failed |
| `driver_error` | `NeoOrmDriverError` | 500 | Unclassified driver/SQL failure |
| `unknown_table` | `NeoOrmCompileError` | 400 | Bad table accessor |
| `unknown_column` | `NeoOrmCompileError` | 400 | Bad column in where/select/omit/groupBy |
| `unknown_relation` | `NeoOrmCompileError` | 400 | Bad relation name on `with` or nested writes |
| `invalid_args` | `NeoOrmCompileError` | 400 | Unsupported where/having operator |
| `invalid_nested_write` | `NeoOrmCompileError` | 400 | Relation field is not a pure nested write bag |
| `invalid_cursor` | `NeoOrmCompileError` | 400 | Malformed or mismatched pagination cursor |
| `unique_where_invalid` | `NeoOrmCompileError` | 400 | unique where is not unique, or uses filter operators |
| `where_required` | `NeoOrmCompileError` | 400 | update/delete missing where |
| `missing_primary_key` | `NeoOrmCompileError` | 400 | Table or RETURNING row is missing a primary key |
| `unsupported_operation` | `NeoOrmCompileError` | 400 | Operator not supported on this dialect (e.g. SQLite `search`) |

The driver code is preserved on `err.driverCode` when available (a PostgreSQL SQLSTATE or a MySQL `ER_*` code).

`findUnique` / `findFirst` return `null` when no row is found — they do not throw a not-found error.

## Schema: use accessors, not SQL names

Foreign keys and `many()` targets refer to **schema accessors** (the keys in `defineSchema({ ... })`), not SQL table names.

```ts
// Wrong — "server_members" is the SQL table name
userId: fk("server_members")

// Right — "serverMembers" is the accessor
userId: fk("serverMembers")
```

If you see `Foreign key references unknown table accessor "server_members"`, check the suggestions block for the correct camelCase accessor.

## Queries: use TypeScript column names

Filters, `select`, `omit`, `orderBy`, `groupBy`, and `create`/`update` `data` use **TypeScript property names** from your schema, not SQL `snake_case` names. Unknown keys fail at compile time (`unknown_column`).

```ts
// Wrong
db.users.findMany({ where: { created_at: { gt: date } } });

// Right
db.users.findMany({ where: { createdAt: { gt: date } } });
```

## Schema drift

Runtime errors like missing tables/columns often mean the database is behind your schema:

1. Run `neoorm migrate dev` (or `neoorm migrate deploy` in production)
2. Regenerate the client with `neoorm generate`

`NeoOrmQueryError` may include a **Migration** line with pending migration info when schema drift is detected.

## After changing the schema

Always regenerate after editing `schema.ts`:

```bash
neoorm generate
```

If migrations are enabled, create and apply them:

```bash
neoorm migrate dev
```
