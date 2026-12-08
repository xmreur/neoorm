---
title: Zod schemas
description: Generate Zod 4 schemas for rows, inserts, and updates.
group: validation
order: 20
---

# Zod schemas

`neoorm generate` can print Select, Create, and Update **scalar** Zod schemas next to the typed client. Codegen maps your schema to a validator-neutral IR first; Zod, [TypeBox](typebox.md), and [Elysia `t`](elysia.md) are the printers shipped today.

Generated schemas match the TypeScript shapes of row / insert / update scalars — not nested relation writes (`connect`, `create`, `set`). Those stay TypeScript-only.

## Enable

Install Zod 4 in the app, then opt in:

```bash
bun add zod
```

```ts
// neoorm.config.ts
import { defineConfig } from "neoorm";

export default defineConfig({
  schema: "./schema.ts",
  out: "./neoorm",
  datasource: {
    provider: "postgresql",
    url: process.env.DATABASE_URL!,
  },
  generate: {
    zod: true,
  },
});
```

Re-run `neoorm generate` (or `neoorm migrate dev`). Output:

- `out/zod.ts` — generated schemas
- `out/client.ts` re-exports them

Disable `generate.zod` and generate again to remove `zod.ts`.

`zod` is an optional peer of NeoOrm. The generated file imports `zod` directly; NeoOrm does not bundle it. If `generate.zod` is on and `zod` is not installed, `neoorm generate` still writes `zod.ts` and prints a warning (`bun add zod`).

## Usage

```ts
import { db, UserCreateSchema, type UserCreate } from "./neoorm/client.js";

const data: UserCreate = UserCreateSchema.parse(body);
await db.users.create({ data });
```

Per table (accessor `users` → model `User`):

| Export | Shape |
|--------|--------|
| `UserSchema` / `UserSelect` | Select row (default query output: no `.hidden()`, includes `timestamps()`) |
| `UserCreateSchema` / `UserCreate` | Insert scalars (no primary / serial / `updatedAt`; `defaultNow` defaults optional; includes `.hidden()`) |
| `UserUpdateSchema` / `UserUpdate` | Update scalars (no primary / `updatedAt`; all optional; includes `.hidden()`) |

`UserSelect` / `UserCreate` / `UserUpdate` are `z.infer` aliases. They are named that way so they do not collide with the model type `User` from `models.ts`. Hoisted enums also get a type (`PostStatus` from `PostStatusSchema`).

`schemas.users.select` / `.create` / `.update` are the same objects.

`.hidden()` columns (for example `password`) are omitted from select schemas so they match default query results. They stay on create and update so login/register and password-change payloads can still be parsed. Use `includeHidden: true` on the query when the app needs those fields internally.

`updatedAt` from `timestamps()` (and any `.updatedAt()` column) is ORM-managed. It appears on select schemas only — create and update parsers reject it so API clients cannot stamp it. A `timestamp().defaultNow()` without `.updatedAt()` is just a SQL default: optional on create, writable on update.

Create with `author: { connect: { id } }` is not in `PostCreateSchema`. Pass the FK scalar (`authorId`) or keep nested writes in TypeScript.

## Junction (M2M) tables

Many-to-many through tables (auto `posts_tags` from `tags: many("tags")`, or an explicit `through` table) are not ordinary entities. Both FK columns are usually the composite primary key, so a naive Create/Update export would be `z.object({})`.

Codegen treats them as **link** tables:

| Export | Shape |
|--------|--------|
| `{Model}Schema` / `{Model}Select` | Junction row (both FK ids, plus extras like `priority`) |
| `{Model}LinkCreateSchema` / `{Model}LinkCreate` | Both FK ids required; extra create-allowed columns |
| `{Model}CreateSchema` / `{Model}Create` | Alias of `LinkCreateSchema` |
| `{Model}UpdateSchema` | Extra scalar columns only. **Omitted** when the junction has no updatable fields |

Generated comments point at nested writes on the parent (`db.posts.update({ data: { tags: { connect: [{ id }] } } })`). Direct `db.posts_tags.create` is rarely needed. `schemas.posts_tags` has `select` and `create`; `update` is present only when the through table has extra columns.

Prefer validating parent payloads in TypeScript (`tags: { connect, set, … }`). Junction Zod is for the rare case you insert a link row yourself.

## Types and constraints

Timestamp columns accept both ORM `Date` values and JSON ISO-8601 strings (`2020-01-01T00:00:00.000Z`, including offsets). `parse` always returns a `Date`, so the same schema works for HTTP bodies and query results.

`z.bigint()` and `Buffer` still match generated models, not JSON. Wrap those fields if the payload is a JSON number/string.

Typed schema helpers map into Zod:

| Schema | Zod |
|--------|-----|
| `.minLength()` / `.maxLength()` / `.notEmpty()` | `z.string().min()` / `.max()` |
| `email` / `*Email` column names, or `.email()` on `text` / `citext` | `z.email()` |
| `url` / `*Url` column names, or `.url()` on `text` / `citext` | `z.url()` |
| `.min()` / `.max()` / `.positive()` on int/serial/bigint | matching number/bigint checks |
| `.nonNegative()` / `.between(min, max)` | same as `.min(0)` / `.min().max()` |
| same helpers on `decimal()` | `z.string().refine(...)` |
| `enumType([...])` | hoisted `z.enum` |
| `.in(values)` on `text` / `citext` | hoisted `z.enum` |
| `.in(values)` on numeric columns | `z.literal` or `z.union` of `z.literal` |
| `json()` / `jsonb()` with no type arg | `z.record(z.string(), z.unknown())` |
| `jsonb<Record<string, unknown>>()` | `z.record(z.string(), z.unknown())` |
| `jsonb<{ featured: boolean }>()` (inline object type) | `z.object({ featured: z.boolean(), … })` |
| `json()` / `jsonb()` with `.schema()` validation IR | same as IR (`z.object`, nested `z.record`, …); wins over generics |
| `timestamp()` | `Date` or ISO datetime string → `Date` |

Raw `.check("sql")` is not mapped. With `generate.zod: true`, `generate.typebox: true`, or `generate.elysia: true`, codegen reads inline `json()` / `jsonb()` type arguments from `schema.ts` and maps object literals to `z.object`, `Record<K,V>` to `z.record`, and primitives to the matching Zod types. Type aliases and imported types are not resolved yet — use an inline type or `.schema()` for those.

```ts
metadata: jsonb<{ featured: boolean; category?: string }>(),
// → metadata: z.object({ featured: z.boolean(), category: z.string().optional() }).nullable()
```

For shapes codegen cannot infer from the generic, use `.schema()`:

```ts
metadata: jsonb().schema({
  kind: "object",
  fields: [
    {
      name: "featured",
      type: { kind: "boolean" },
      nullable: false,
      optional: false,
    },
  ],
}),
```
