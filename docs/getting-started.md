---
title: Getting started
description: Install NeoORM, scaffold a project, and run your first migration.
group: start
order: 10
---

# Getting started

## Scaffold a new project

```bash
bunx neoorm init
```

This creates `neoorm.config.ts`, `schema.ts`, and `.env.example`. Run `bunx neoorm migrate dev` after setting your database URL.

```bash
cp .env.example .env
# edit DATABASE_URL in .env
bunx neoorm migrate dev
```

The CLI and the generated client both load `.env` automatically. You do not need to export `DATABASE_URL` in the shell first. Editing `.env` is enough for the next process that creates a client; you do not need to regenerate.

Browse and edit data with Studio:

```bash
bunx neoorm studio --open
```

See [Studio](studio.md).

Query:

```ts
import { db } from "./neoorm/client.js";

const user = await db.users.findById(userId, {
  with: { posts: { where: { published: true }, orderBy: { createdAt: "desc" }, take: 10 } },
});
```

## Manual setup

### 1. Define a schema

```ts
// schema.ts
import {
  defineSchema,
  fk,
  id,
  table,
  text,
  timestamps,
  uuid,
} from "neoorm/schema";

export const schema = defineSchema({
  users: table({
    id: uuid().primary(),
    email: text().notNull().unique(),
    ...timestamps(),
  }),

  posts: table({
    id: id(),
    authorId: fk("users").notNull().index(),
    title: text().notNull(),
  }),
});
```

- `table({ ... })` uses the accessor as the SQL table name.
- `fk("users")` references the **users accessor** (not a SQL string).
- Relation names are inferred (`authorId` → `author` on posts, `posts` on users).

See [Schema DSL](schema.md).

Browse [Examples](examples.md) for copy-paste patterns (CRUD, relations, pagination, transactions, `strip`, and more).

### 2. Configure NeoOrm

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

### 3. Generate the client

```bash
bunx neoorm generate
```

To emit Zod, TypeBox, or Elysia Select/Create/Update schemas, install the library and set `generate.zod` / `generate.typebox` / `generate.elysia` in config:

```bash
bun add zod
bun add typebox
bun add elysia
```

```ts
export default defineConfig({
  schema: "./schema.ts",
  out: "./neoorm",
  datasource: {
    provider: "postgresql",
    url: process.env.DATABASE_URL!,
  },
  generate: {
    zod: true,
    typebox: true,
    elysia: true,
  },
});
```

`neoorm generate` / `neoorm migrate dev` then writes `out/zod.ts`, `out/typebox.ts`, and/or `out/elysia.ts` (re-exported from `out/client.ts`). See [Zod schemas](zod.md), [TypeBox schemas](typebox.md), and [Elysia schemas](elysia.md). `neoorm init` leaves this commented in `neoorm.config.ts`.

## SQLite

Set `provider: "sqlite"` and `url` to a file path or `:memory:`:

```ts
datasource: {
  provider: "sqlite",
  url: "./dev.db",
},
```

```ts
import { createNeoOrmClient } from "neoorm";
import { manifest } from "./neoorm/manifest.js";

const db = createNeoOrmClient(manifest, {
  provider: "sqlite",
  databasePath: "./dev.db",
});
```

See [SQLite](sqlite.md), [MySQL](mysql.md), and [MariaDB](mariadb.md).

## Tenant-specific schemas

```ts
const tenantDb = createNeoOrmClient(manifest, {
  connectionString: process.env.DATABASE_URL!,
  schema: "tenant_acme",
});
```

Raw `db.sql` uses the same compiler as `neoorm/sql`. With PostgreSQL `schema: "tenant_acme"`, `db.sql` / `db.execute` qualify unqualified table names from your manifest (`FROM users` → `"tenant_acme"."users"`). `db.sqlId("users")` is schema-qualified; column `sqlId`s are not. Explicit `schema.table` refs are left alone.

Reuse an existing `pg` pool with `createNeoOrmClientFromPool(manifest, pool)`, or an existing SQLite handle with `createNeoOrmClientFromSqlite(manifest, database)`. `$disconnect()` does not close a borrowed pool or database — close it yourself when every consumer is done.

Log compiled SQL with `beforeQuery` / `afterQuery` on the same options object (see [Raw SQL & logging](raw-sql.md#logging-sql)).

PostgreSQL data queries use named prepared statements by default. Set `preparedStatements: false` if you use transaction-mode PgBouncer (named prepares are not supported there).

PostgreSQL pool settings (`ssl`, timeouts, `application_name`, size) go on `pool` and are passed through to `pg.Pool`:

```ts
const db = createNeoOrmClient(manifest, {
  connectionString: process.env.DATABASE_URL!,
  pool: {
    max: 10,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: "api",
    ssl: { rejectUnauthorized: true },
  },
});
```

For full `pg.Pool` control (custom host/user, event handlers), construct the pool yourself and pass it to `createNeoOrmClientFromPool`.

## Multiple pools & read replicas

Pass `replicas` for automatic read/write splitting and/or `pools` for named pools sharing the same compiled manifest:

```ts
import { createNeoOrmClient } from "neoorm";
import { manifest } from "./neoorm/manifest";

const db = createNeoOrmClient(manifest, {
  connectionString: process.env.DATABASE_URL!,
  replicas: [
    { connectionString: process.env.REPLICA_1_URL!, weight: 2, name: "replica-eu" },
    { connectionString: process.env.REPLICA_2_URL!, weight: 1, name: "replica-us" },
  ],
  replicaRouting: {
    strategy: "round-robin", // or "random"
    fallbackToPrimary: true, // retry once on primary on connection errors (default)
    onFallback: ({ replicaName, error }) => {
      console.warn(`Replica ${replicaName} failed, falling back to primary`, error);
    },
  },
  pools: {
    analytics: { connectionString: process.env.ANALYTICS_DATABASE_URL! },
  },
  afterQuery: (event) => {
    // event.pool is "primary", "replica-eu", "analytics", etc.
  },
});

// Reads route across replicas; writes and $transaction always use primary.
const users = await db.users.findMany();
await db.users.create({ data: { email: "a@example.com", name: "Alice" } });

// Force primary for read-after-write consistency.
const fresh = await db.$primary().users.findUnique({ where: { email: "a@example.com" } });

// Explicitly run raw read SQL on a replica (db.sql defaults to primary).
const stats = await db.$replica().sql`SELECT count(*) FROM users`;

// Route to a named pool.
const report = await db.$pool("analytics").users.count();
```

`createNeoOrmClientFromPool`, `createNeoOrmClientFromMysql`, `createNeoOrmClientFromMariadb`, and `createNeoOrmClientFromSqlite` also accept caller-owned `replicas`, `replicaRouting`, and `pools`. `$connect()` verifies every configured pool, and `$disconnect()` closes every pool created by `createNeoOrmClient` (leaving caller-owned pools open).
