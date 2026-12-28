import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
	buildDownSql,
	detectColumnRenameCandidates,
	detectTableRenameCandidates,
	diffManifest,
	invertRenameHints,
	resolveMigrationSql,
} from "../src/codegen/diff-manifest.js";
import {
	generateFromSchema,
	previewMigrationSql,
} from "../src/codegen/generate.js";
import {
	parseRenameFlags,
	promptRenames,
} from "../src/codegen/rename-prompt.js";
import { schemaToManifest } from "../src/codegen/schema-to-manifest.js";
import { mariadbDialect } from "../src/dialect/mariadb.js";
import { mysqlDialect } from "../src/dialect/mysql.js";
import {
	applySchemaToManifest,
	postgresDialect,
} from "../src/dialect/postgres.js";
import { sqliteDialect } from "../src/dialect/sqlite.js";
import { dbPush } from "../src/migrate/runner.js";
import { sqliteClient } from "../src/runtime/driver.js";
import {
	defineSchema,
	fk,
	id,
	index,
	int,
	table,
	text,
} from "../src/schema/index.js";

describe("rename migrations (RenameHints)", () => {
	it("renames a table across all dialects when both accessor and sqlName change", () => {
		const prev = schemaToManifest(
			defineSchema({
				posts: table("posts", {
					id: id(),
					title: text().notNull(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				articles: table("articles", {
					id: id(),
					title: text().notNull(),
				}),
			}),
		);

		// Without hints, falls back to drop + create (destructive)
		const withoutHints = diffManifest(prev, next, postgresDialect);
		expect(
			withoutHints.destructive.some((d) => d.kind === "drop_table"),
		).toBe(true);

		const renames = { tables: { posts: "articles" } };

		const pg = diffManifest(prev, next, postgresDialect, { renames });
		expect(pg.sql).toEqual(['ALTER TABLE "posts" RENAME TO "articles";']);
		expect(pg.destructive).toEqual([]);

		const sqlite = diffManifest(prev, next, sqliteDialect, { renames });
		expect(sqlite.sql).toEqual([
			'ALTER TABLE "posts" RENAME TO "articles";',
		]);
		expect(sqlite.destructive).toEqual([]);

		const mysql = diffManifest(prev, next, mysqlDialect, { renames });
		expect(mysql.sql).toEqual([
			"ALTER TABLE `posts` RENAME TO `articles`;",
		]);
		expect(mysql.destructive).toEqual([]);

		const mariadb = diffManifest(prev, next, mariadbDialect, { renames });
		expect(mariadb.sql).toEqual([
			"ALTER TABLE `posts` RENAME TO `articles`;",
		]);
		expect(mariadb.destructive).toEqual([]);

		const down = buildDownSql(prev, next, postgresDialect, renames);
		expect(down).toEqual(['ALTER TABLE "articles" RENAME TO "posts";']);
	});

	it("renames a column across all dialects when both tsName and sqlName change", () => {
		const prev = schemaToManifest(
			defineSchema({
				users: table("users", {
					id: id(),
					bio: text(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				users: table("users", {
					id: id(),
					about: text(),
				}),
			}),
		);

		const renames = { columns: { users: { bio: "about" } } };

		const pg = diffManifest(prev, next, postgresDialect, { renames });
		expect(pg.sql).toEqual([
			'ALTER TABLE "users" RENAME COLUMN "bio" TO "about";',
		]);
		expect(pg.destructive).toEqual([]);

		const sqlite = diffManifest(prev, next, sqliteDialect, { renames });
		expect(sqlite.sql).toEqual([
			'ALTER TABLE "users" RENAME COLUMN "bio" TO "about";',
		]);
		expect(sqlite.destructive).toEqual([]);

		const mysql = diffManifest(prev, next, mysqlDialect, { renames });
		expect(mysql.sql).toEqual([
			"ALTER TABLE `users` CHANGE COLUMN `bio` `about` TEXT NULL;",
		]);
		expect(mysql.destructive).toEqual([]);

		const down = buildDownSql(prev, next, postgresDialect, renames);
		expect(down).toEqual([
			'ALTER TABLE "users" RENAME COLUMN "about" TO "bio";',
		]);
	});

	it("handles simultaneous table rename, column rename, and column alter", () => {
		const prev = schemaToManifest(
			defineSchema({
				posts: table("posts", {
					id: id(),
					title: text(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				articles: table("articles", {
					id: id(),
					headline: text().default("untitled"),
				}),
			}),
		);

		const renames = {
			tables: { posts: "articles" },
			columns: { articles: { title: "headline" } },
		};

		const pg = diffManifest(prev, next, postgresDialect, { renames });
		expect(pg.destructive).toEqual([]);
		expect(pg.sql).toEqual([
			'ALTER TABLE "posts" RENAME TO "articles";',
			'ALTER TABLE "articles" RENAME COLUMN "title" TO "headline";',
			'ALTER TABLE "articles" ALTER COLUMN "headline" SET DEFAULT \'untitled\';',
		]);

		const resolved = resolveMigrationSql(
			pg,
			prev,
			next,
			false,
			postgresDialect,
			{
				renames,
			},
		);
		expect(resolved.blocked).toEqual([]);
		expect(resolved.sql).toEqual(pg.sql);

		const down = buildDownSql(prev, next, postgresDialect, renames);
		expect(down).toEqual([
			'ALTER TABLE "articles" RENAME TO "posts";',
			'ALTER TABLE "posts" RENAME COLUMN "headline" TO "title";',
			'ALTER TABLE "posts" ALTER COLUMN "title" DROP DEFAULT;',
		]);
	});

	it("renames an index on a renamed column without marking drop_index destructive", () => {
		const prev = schemaToManifest(
			defineSchema({
				users: table(
					"users",
					{
						id: id(),
						bio: text().notNull(),
					},
					(t) => [index(t.bio)],
				),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				users: table(
					"users",
					{
						id: id(),
						about: text().notNull(),
					},
					(t) => [index(t.about)],
				),
			}),
		);

		const renames = { columns: { users: { bio: "about" } } };
		const pg = diffManifest(prev, next, postgresDialect, { renames });
		expect(pg.destructive).toEqual([]);
		expect(pg.sql).toContain(
			'ALTER TABLE "users" RENAME COLUMN "bio" TO "about";',
		);
		expect(pg.sql).toContain(
			'ALTER INDEX "users_bio_idx" RENAME TO "users_about_idx";',
		);
	});

	it("preserves foreign keys when renaming a table, an FK column, or a referenced column", () => {
		const prevUsers = table("users", {
			id: id(),
		});
		const prevPosts = table("posts", {
			id: id(),
			authorId: fk(prevUsers).as("author").inverse("posts"),
		});
		const prev = schemaToManifest(
			defineSchema({ users: prevUsers, posts: prevPosts }),
		);

		const nextAccounts = table("accounts", {
			userId: id(),
		});
		const nextArticles = table("articles", {
			id: id(),
			writerId: fk(nextAccounts).as("writer").inverse("articles"),
		});
		const next = schemaToManifest(
			defineSchema({ accounts: nextAccounts, articles: nextArticles }),
		);

		const renames = {
			tables: { users: "accounts", posts: "articles" },
			columns: {
				accounts: { id: "user_id" },
				articles: { author_id: "writer_id" },
			},
		};

		const pg = diffManifest(prev, next, postgresDialect, { renames });
		expect(pg.destructive).toEqual([]);
		expect(pg.sql).toContain('ALTER TABLE "users" RENAME TO "accounts";');
		expect(pg.sql).toContain('ALTER TABLE "posts" RENAME TO "articles";');
		expect(pg.sql).toContain(
			'ALTER TABLE "accounts" RENAME COLUMN "id" TO "user_id";',
		);
		expect(pg.sql).toContain(
			'ALTER TABLE "articles" RENAME COLUMN "author_id" TO "writer_id";',
		);
		expect(pg.sql.some((s) => s.includes("DROP CONSTRAINT"))).toBe(false);
		expect(pg.sql.some((s) => s.includes("ADD CONSTRAINT"))).toBe(false);
	});

	it("does not trigger alter_primary_key when renaming a primary key column", () => {
		const prev = schemaToManifest(
			defineSchema({
				items: table("items", {
					id: int().primary(),
					name: text().notNull(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				items: table("items", {
					itemId: int().primary(),
					name: text().notNull(),
				}),
			}),
		);

		const renames = { columns: { items: { id: "item_id" } } };
		const pg = diffManifest(prev, next, postgresDialect, { renames });
		expect(pg.destructive).toEqual([]);
		expect(pg.sql).toEqual([
			'ALTER TABLE "items" RENAME COLUMN "id" TO "item_id";',
		]);
	});

	it("preserves existing rows end-to-end on SQLite for forward and down rename migrations", () => {
		const prevUsers = table("users", {
			id: int().primary(),
			bio: text(),
		});
		const prevPosts = table("posts", {
			id: int().primary(),
			title: text().notNull(),
			authorId: fk(prevUsers).as("author").inverse("posts"),
		});
		const prev = schemaToManifest(
			defineSchema({ users: prevUsers, posts: prevPosts }),
		);

		const nextUsers = table("users", {
			id: int().primary(),
			about: text(),
		});
		const nextArticles = table("articles", {
			id: int().primary(),
			headline: text().notNull(),
			authorId: fk(nextUsers).as("author").inverse("articles"),
		});
		const next = schemaToManifest(
			defineSchema({ users: nextUsers, articles: nextArticles }),
		);

		const db = new DatabaseSync(":memory:");
		try {
			const init = diffManifest(null, prev, sqliteDialect);
			for (const stmt of init.sql) db.exec(stmt);

			db.exec(
				`INSERT INTO "users" ("id", "bio") VALUES (1, 'hello world')`,
			);
			db.exec(
				`INSERT INTO "posts" ("id", "title", "author_id") VALUES (10, 'first post', 1)`,
			);

			const renames = {
				tables: { posts: "articles" },
				columns: {
					users: { bio: "about" },
					articles: { title: "headline" },
				},
			};

			const forward = diffManifest(prev, next, sqliteDialect, {
				renames,
			});
			expect(forward.destructive).toEqual([]);
			for (const stmt of forward.sql) db.exec(stmt);

			const userRow = db
				.prepare(`SELECT "id", "about" FROM "users"`)
				.get();
			expect(userRow).toEqual({ id: 1, about: "hello world" });

			const articleRow = db
				.prepare(`SELECT "id", "headline", "author_id" FROM "articles"`)
				.get();
			expect(articleRow).toEqual({
				id: 10,
				headline: "first post",
				author_id: 1,
			});

			const down = buildDownSql(prev, next, sqliteDialect, renames);
			for (const stmt of down) db.exec(stmt);

			const rolledBackUser = db
				.prepare(`SELECT "id", "bio" FROM "users"`)
				.get();
			expect(rolledBackUser).toEqual({ id: 1, bio: "hello world" });

			const rolledBackPost = db
				.prepare(`SELECT "id", "title", "author_id" FROM "posts"`)
				.get();
			expect(rolledBackPost).toEqual({
				id: 10,
				title: "first post",
				author_id: 1,
			});
		} finally {
			db.close();
		}
	});
});

describe("rename candidate detection, flag parsing, and prompting", () => {
	it("detects table and column rename candidates across chained renames", () => {
		const prev = schemaToManifest(
			defineSchema({
				posts: table("posts", {
					id: id(),
					title: text().notNull(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				articles: table("articles", {
					id: id(),
					headline: text().notNull(),
				}),
			}),
		);

		const tableCandidates = detectTableRenameCandidates(prev, next);
		expect(tableCandidates.dropped.map((t) => t.sqlName)).toEqual([
			"posts",
		]);
		expect(tableCandidates.added.map((t) => t.sqlName)).toEqual([
			"articles",
		]);

		const colCandidatesBefore = detectColumnRenameCandidates(prev, next);
		expect(colCandidatesBefore).toEqual([]);

		const colCandidatesAfter = detectColumnRenameCandidates(prev, next, {
			tables: { posts: "articles" },
		});
		expect(colCandidatesAfter).toHaveLength(1);
		expect(colCandidatesAfter[0]?.tableSqlName).toBe("articles");
		expect(colCandidatesAfter[0]?.dropped.map((c) => c.sqlName)).toEqual([
			"title",
		]);
		expect(colCandidatesAfter[0]?.added.map((c) => c.sqlName)).toEqual([
			"headline",
		]);
	});

	it("inverts RenameHints accurately for rollback", () => {
		const inverted = invertRenameHints({
			tables: { posts: "articles" },
			columns: {
				articles: { title: "headline" },
				users: { bio: "about" },
			},
		});
		expect(inverted).toEqual({
			tables: { articles: "posts" },
			columns: {
				posts: { headline: "title" },
				users: { about: "bio" },
			},
		});
	});

	it("parses valid --rename flags and rejects invalid formats", () => {
		expect(parseRenameFlags(undefined)).toBeUndefined();
		expect(parseRenameFlags([])).toBeUndefined();
		expect(
			parseRenameFlags(["posts=articles", "articles.title=headline"]),
		).toEqual({
			tables: { posts: "articles" },
			columns: { articles: { title: "headline" } },
		});

		expect(() => parseRenameFlags(["posts"])).toThrow(/Invalid --rename/);
		expect(() => parseRenameFlags(["=articles"])).toThrow(
			/Invalid --rename/,
		);
		expect(() => parseRenameFlags(["posts="])).toThrow(/Invalid --rename/);
		expect(() => parseRenameFlags(["a=b=c"])).toThrow(/Invalid --rename/);
		expect(() => parseRenameFlags(["a.b.c=d"])).toThrow(
			/Invalid column --rename/,
		);
		expect(() => parseRenameFlags(["posts=a.b"])).toThrow(
			/Invalid table --rename/,
		);
	});

	it("prompts for table renames first and then column renames on the renamed table", async () => {
		const prev = schemaToManifest(
			defineSchema({
				posts: table("posts", {
					id: id(),
					title: text().notNull(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				articles: table("articles", {
					id: id(),
					headline: text().notNull(),
				}),
			}),
		);

		const prompts: string[] = [];
		const answers = ["posts", "title"];
		const result = await promptRenames(
			prev,
			next,
			undefined,
			async (opts) => {
				prompts.push(opts.message);
				return answers.shift() ?? "__neoorm_create_new__";
			},
		);

		expect(prompts).toHaveLength(2);
		expect(result).toEqual({
			tables: { posts: "articles" },
			columns: { articles: { title: "headline" } },
		});
	});
});

describe("rename regression edge cases", () => {
	it("ignores colliding, self, or nonexistent RenameHints safely", () => {
		const prev = schemaToManifest(
			defineSchema({
				users: table("users", {
					id: id(),
					bio: text(),
					email: text(),
				}),
				posts: table("posts", {
					id: id(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				users: table("users", {
					id: id(),
					bio: text(),
					email: text(),
				}),
				posts: table("posts", {
					id: id(),
				}),
			}),
		);

		const diff = diffManifest(prev, next, postgresDialect, {
			renames: {
				tables: {
					users: "posts",
					posts: "posts",
					ghost: "phantom",
				},
				columns: {
					users: {
						bio: "email",
						email: "email",
						missing: "other",
					},
				},
			},
		});
		expect(diff.sql).toEqual([]);
		expect(diff.destructive).toEqual([]);
	});

	it("keeps safe rename and blocks only the drop when mixed on the same table", () => {
		const prev = schemaToManifest(
			defineSchema({
				users: table("users", {
					id: id(),
					bio: text(),
					legacy: text(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				users: table("users", {
					id: id(),
					about: text(),
					nickname: text(),
				}),
			}),
		);

		const renames = { columns: { users: { bio: "about" } } };
		const diff = diffManifest(prev, next, postgresDialect, { renames });
		expect(diff.destructive.map((d) => d.kind)).toEqual(["drop_column"]);

		const safe = resolveMigrationSql(
			diff,
			prev,
			next,
			false,
			postgresDialect,
			{ renames },
		);
		expect(safe.blocked.map((d) => d.kind)).toEqual(["drop_column"]);
		expect(safe.sql).toContain(
			'ALTER TABLE "users" RENAME COLUMN "bio" TO "about";',
		);
		expect(safe.sql).toContain(
			'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;',
		);
		expect(safe.sql.some((s) => s.includes("DROP COLUMN"))).toBe(false);

		const accepted = resolveMigrationSql(
			diff,
			prev,
			next,
			true,
			postgresDialect,
			{ renames },
		);
		expect(accepted.blocked).toEqual([]);
		expect(accepted.sql).toContain(
			'ALTER TABLE "users" DROP COLUMN "legacy";',
		);
		expect(accepted.sql).toContain(
			'ALTER TABLE "users" RENAME COLUMN "bio" TO "about";',
		);
	});

	it("preserves rows during SQLite table rebuild when a column is both renamed and altered", () => {
		const prev = schemaToManifest(
			defineSchema({
				users: table("users", {
					id: int().primary(),
					bio: text(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				users: table("users", {
					id: int().primary(),
					about: text().default("none"),
				}),
			}),
		);

		const db = new DatabaseSync(":memory:");
		try {
			for (const stmt of diffManifest(null, prev, sqliteDialect).sql) {
				db.exec(stmt);
			}
			db.exec(
				`INSERT INTO "users" ("id", "bio") VALUES (1, 'preserved')`,
			);

			const renames = { columns: { users: { bio: "about" } } };
			const diff = diffManifest(prev, next, sqliteDialect, { renames });
			expect(diff.destructive).toEqual([]);
			for (const stmt of diff.sql) {
				db.exec(stmt);
			}

			const row = db
				.prepare(`SELECT "id", "about" FROM "users" WHERE "id" = 1`)
				.get();
			expect(row).toEqual({ id: 1, about: "preserved" });
		} finally {
			db.close();
		}
	});

	it("qualifies table, column, and index renames in a non-public Postgres schema", () => {
		const prev = applySchemaToManifest(
			schemaToManifest(
				defineSchema({
					posts: table(
						"posts",
						{
							id: id(),
							title: text().notNull(),
						},
						(t) => [index(t.title)],
					),
				}),
			),
			"app",
		);
		const next = applySchemaToManifest(
			schemaToManifest(
				defineSchema({
					articles: table(
						"articles",
						{
							id: id(),
							headline: text().notNull(),
						},
						(t) => [index(t.headline)],
					),
				}),
			),
			"app",
		);

		const renames = {
			tables: { posts: "articles" },
			columns: { articles: { title: "headline" } },
		};
		const diff = diffManifest(prev, next, postgresDialect, { renames });
		expect(diff.destructive).toEqual([]);
		expect(diff.sql).toEqual([
			'CREATE SCHEMA IF NOT EXISTS "app";',
			'ALTER TABLE "app"."posts" RENAME TO "articles";',
			'ALTER INDEX "app"."posts_title_idx" RENAME TO "articles_headline_idx";',
			'ALTER TABLE "app"."articles" RENAME COLUMN "title" TO "headline";',
		]);
	});

	it("writes non-destructive migration.sql and reversible down.sql via generateFromSchema and previewMigrationSql", async () => {
		const dir = await mkdtemp(join(tmpdir(), "neoorm-rename-gen-"));
		const schemaPath = join(dir, "schema.ts");
		const outDir = join(dir, "out");
		const schemaImport = join(process.cwd(), "src/schema/index.ts");

		try {
			await writeFile(
				schemaPath,
				`import { defineSchema, id, table, text } from ${JSON.stringify(schemaImport)};
export const schema = defineSchema({
	posts: table("posts", {
		id: id(),
		title: text().notNull(),
	}),
});
`,
				"utf-8",
			);

			await generateFromSchema(schemaPath, outDir, {
				provider: "sqlite",
				name: "init",
			});

			await writeFile(
				schemaPath,
				`import { defineSchema, id, table, text } from ${JSON.stringify(schemaImport)};
export const schema = defineSchema({
	articles: table("articles", {
		id: id(),
		headline: text().notNull(),
	}),
});
`,
				"utf-8",
			);

			const renames = {
				tables: { posts: "articles" },
				columns: { articles: { title: "headline" } },
			};

			const preview = await previewMigrationSql(schemaPath, outDir, {
				provider: "sqlite",
				renames,
			});
			expect(preview.destructiveBlocked).toBe(false);
			expect(preview.sql).toEqual([
				'ALTER TABLE "posts" RENAME TO "articles";',
				'ALTER TABLE "articles" RENAME COLUMN "title" TO "headline";',
			]);

			const generated = await generateFromSchema(schemaPath, outDir, {
				provider: "sqlite",
				name: "rename_posts",
				renames,
			});
			expect(generated.destructiveBlocked).toBe(false);
			expect(generated.migrationName).toBeTruthy();

			const migDir = join(
				outDir,
				"migrations",
				generated.migrationName as string,
			);
			const upSql = await readFile(
				join(migDir, "migration.sql"),
				"utf-8",
			);
			const downSql = await readFile(join(migDir, "down.sql"), "utf-8");
			expect(upSql).toContain(
				'ALTER TABLE "posts" RENAME TO "articles";',
			);
			expect(upSql).toContain(
				'ALTER TABLE "articles" RENAME COLUMN "title" TO "headline";',
			);
			expect(downSql).toContain(
				'ALTER TABLE "articles" RENAME TO "posts";',
			);
			expect(downSql).toContain(
				'ALTER TABLE "posts" RENAME COLUMN "headline" TO "title";',
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("applies table and column renames in dbPush with promptRenames without data loss", async () => {
		const prev = schemaToManifest(
			defineSchema({
				posts: table("posts", {
					id: int().primary(),
					title: text().notNull(),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				articles: table("articles", {
					id: int().primary(),
					headline: text().notNull(),
				}),
			}),
		);

		const db = new DatabaseSync(":memory:");
		const client = sqliteClient(db);
		try {
			await dbPush(client, sqliteDialect, prev);
			db.exec(
				`INSERT INTO "posts" ("id", "title") VALUES (1, 'keep me')`,
			);

			const result = await dbPush(client, sqliteDialect, next, {
				promptRenames: async () => ({
					tables: { posts: "articles" },
					columns: { articles: { title: "headline" } },
				}),
			});
			expect(result.destructiveBlocked).toEqual([]);
			expect(result.appliedStatements).toBe(2);

			const row = db
				.prepare(
					`SELECT "id", "headline" FROM "articles" WHERE "id" = 1`,
				)
				.get();
			expect(row).toEqual({ id: 1, headline: "keep me" });
		} finally {
			db.close();
		}
	});
});
