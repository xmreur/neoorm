import { describe, expect, it } from "vitest";
import {
	columnsEqual,
	diffManifest,
	resolveMigrationSql,
} from "../src/codegen/diff-manifest.js";
import { schemaToManifest } from "../src/codegen/schema-to-manifest.js";
import { canAutoCastType, postgresDialect } from "../src/dialect/postgres.js";
import type {
	Manifest,
	ManifestColumn,
	ManifestTable,
} from "../src/dialect/types.js";
import {
	bigint,
	citext,
	decimal,
	defineSchema,
	double,
	enumType,
	id,
	int,
	table,
	text,
} from "../src/schema/index.js";
import { manifestTable } from "./helpers/manifest.js";

function col(
	tsName: string,
	sqlName: string,
	overrides: Partial<ManifestColumn> = {},
): ManifestColumn {
	return {
		tsName,
		sqlName,
		kind: "text",
		nullable: true,
		unique: false,
		primary: false,
		defaultNow: false,
		...overrides,
	};
}

function manifestTableDef(
	accessor: string,
	sqlName: string,
	columns: ManifestColumn[],
): ManifestTable {
	return {
		accessor,
		sqlName,
		columns,
		relations: [],
		indexes: [],
		primaryKey: columns.filter((c) => c.primary).map((c) => c.sqlName),
	};
}

function manifest(tables: Record<string, ManifestTable>): Manifest {
	return {
		version: 1,
		tables,
		manyToMany: [],
		enumMode: "check",
		extensions: [],
	};
}

describe("column constraint helpers", () => {
	it("emits VARCHAR on Postgres and length CHECK on SQLite for maxLength", () => {
		const schema = defineSchema({
			users: table({
				id: id(),
				email: text({ maxLength: 255 }).notNull(),
			}),
		});

		const pgManifest = schemaToManifest(schema, undefined, {
			provider: "postgresql",
		});
		const users = manifestTable(pgManifest, "users");
		const email = users.columns.find((c) => c.tsName === "email");
		expect(email?.typeOptions?.maxLength).toBe(255);
		expect(email?.checkExpression).toBeUndefined();
		expect(
			postgresDialect.emitCreateTable(users, { manifest: pgManifest }),
		).toContain('"email" VARCHAR(255) NOT NULL');

		const sqliteManifest = schemaToManifest(schema, undefined, {
			provider: "sqlite",
		});
		const sqliteUsers = manifestTable(sqliteManifest, "users");
		const sqliteEmail = sqliteUsers.columns.find(
			(c) => c.tsName === "email",
		);
		expect(sqliteEmail?.checkExpression).toBe('length("email") <= 255');
	});

	it("uses quoted SQL names after .map() for compiled checks", () => {
		const schema = defineSchema({
			posts: table({
				id: id(),
				title: text().notNull().minLength(1).map("item_title"),
			}),
		});

		const manifestResult = schemaToManifest(schema);
		const posts = manifestTable(manifestResult, "posts");
		expect(
			posts.columns.find((c) => c.tsName === "title")?.checkExpression,
		).toBe('char_length("item_title") >= 1');
	});

	it("compiles min, positive, and notEmpty with quoted SQL names", () => {
		const schema = defineSchema({
			posts: table({
				id: id(),
				views: int().notNull().min(0),
				rating: int().notNull().positive(),
				title: text().notNull().notEmpty(),
			}),
		});

		const manifestResult = schemaToManifest(schema);
		const posts = manifestTable(manifestResult, "posts");
		expect(
			posts.columns.find((c) => c.tsName === "views")?.checkExpression,
		).toBe('"views" >= 0');
		expect(
			posts.columns.find((c) => c.tsName === "rating")?.checkExpression,
		).toBe('"rating" > 0');
		expect(
			posts.columns.find((c) => c.tsName === "title")?.checkExpression,
		).toBe('char_length("title") > 0');
	});

	it("AND-composes helpers with user .check() and enum checks", () => {
		const schema = defineSchema({
			posts: table({
				id: id(),
				score: int().notNull().min(0).check("score < 100"),
				status: enumType(["draft", "published"]).notNull(),
			}),
		});

		const manifestResult = schemaToManifest(schema);
		const posts = manifestTable(manifestResult, "posts");
		expect(
			posts.columns.find((c) => c.tsName === "score")?.checkExpression,
		).toBe('("score" >= 0) AND (score < 100)');
		expect(
			posts.columns.find((c) => c.tsName === "status")?.checkExpression,
		).toBe("\"status\" IN ('draft', 'published')");
	});

	it("rejects invalid constraint combinations", () => {
		expect(() =>
			schemaToManifest(
				defineSchema({
					posts: table({
						id: id(),
						views: int().min(10).max(5),
					}),
				}),
			),
		).toThrow(/min .* cannot exceed max/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					posts: table({
						id: id(),
						title: text().maxLength(0),
					}),
				}),
			),
		).toThrow(/maxLength must be a positive integer/);
	});

	it("classifies TEXT to VARCHAR as destructive and VARCHAR to TEXT as safe", () => {
		expect(canAutoCastType("TEXT", "VARCHAR(255)")).toBe(false);
		expect(canAutoCastType("VARCHAR(255)", "TEXT")).toBe(true);
		expect(canAutoCastType("VARCHAR(10)", "VARCHAR(20)")).toBe(true);
		expect(canAutoCastType("VARCHAR(20)", "VARCHAR(10)")).toBe(false);
	});

	it("classifies TEXT to VARCHAR as destructive migration", () => {
		const prev = manifest({
			users: manifestTableDef("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("email", "email", { kind: "text", nullable: false }),
			]),
		});
		const next = manifest({
			users: manifestTableDef("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("email", "email", {
					kind: "text",
					nullable: false,
					typeOptions: { maxLength: 255 },
				}),
			]),
		});

		const diff = diffManifest(prev, next);
		expect(
			diff.sql.some((s) =>
				s.includes('ALTER COLUMN "email" TYPE VARCHAR(255)'),
			),
		).toBe(true);
		expect(
			diff.destructive.some((d) => d.kind === "alter_column_type_manual"),
		).toBe(true);

		const blocked = resolveMigrationSql(diff, prev, next, false);
		expect(blocked.sql.some((s) => s.includes("TYPE VARCHAR"))).toBe(false);
	});

	it("emits check constraint migration when adding .min() later", () => {
		const prev = manifest({
			items: manifestTableDef("items", "items", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("views", "views", { kind: "int", nullable: false }),
			]),
		});
		const next = manifest({
			items: manifestTableDef("items", "items", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("views", "views", {
					kind: "int",
					nullable: false,
					checkExpression: '"views" >= 0',
				}),
			]),
		});

		const { sql } = diffManifest(prev, next);
		expect(sql).toContain(
			'ALTER TABLE "items" DROP CONSTRAINT IF EXISTS "items_views_check";',
		);
		expect(sql).toContain(
			'ALTER TABLE "items" ADD CONSTRAINT "items_views_check" CHECK ("views" >= 0);',
		);
	});

	it("persists structured constraints without treating them as column diffs", () => {
		const schema = defineSchema({
			items: table({
				id: id(),
				views: int().notNull().min(0),
				title: text().notNull().minLength(1).notEmpty(),
			}),
		});
		const views = manifestTable(
			schemaToManifest(schema),
			"items",
		).columns.find((column) => column.tsName === "views");
		const title = manifestTable(
			schemaToManifest(schema),
			"items",
		).columns.find((column) => column.tsName === "title");
		expect(views?.checkMin).toBe(0);
		expect(title?.checkMinLength).toBe(1);
		expect(title?.checkNotEmpty).toBe(true);

		const withoutHints = col("views", "views", {
			kind: "int",
			nullable: false,
			checkExpression: '"views" >= 0',
		});
		const withHints = col("views", "views", {
			kind: "int",
			nullable: false,
			checkExpression: '"views" >= 0',
			checkMin: 0,
		});
		expect(columnsEqual(withoutHints, withHints)).toBe(true);
	});

	it("persists .email() without compiling a SQL CHECK", () => {
		const schema = defineSchema({
			users: table({
				id: id(),
				handle: text().notNull().email(),
			}),
		});
		const handle = manifestTable(
			schemaToManifest(schema),
			"users",
		).columns.find((column) => column.tsName === "handle");
		expect(handle?.checkEmail).toBe(true);
		expect(handle?.checkExpression).toBeUndefined();

		const withoutHint = col("handle", "handle", {
			kind: "text",
			nullable: false,
		});
		const withHint = col("handle", "handle", {
			kind: "text",
			nullable: false,
			checkEmail: true,
		});
		expect(columnsEqual(withoutHint, withHint)).toBe(true);
	});

	it("persists .url() without compiling a SQL CHECK", () => {
		const schema = defineSchema({
			users: table({
				id: id(),
				website: text().notNull().url(),
			}),
		});
		const website = manifestTable(
			schemaToManifest(schema),
			"users",
		).columns.find((column) => column.tsName === "website");
		expect(website?.checkUrl).toBe(true);
		expect(website?.checkExpression).toBeUndefined();

		const withoutHint = col("website", "website", {
			kind: "text",
			nullable: false,
		});
		const withHint = col("website", "website", {
			kind: "text",
			nullable: false,
			checkUrl: true,
		});
		expect(columnsEqual(withoutHint, withHint)).toBe(true);
	});

	it("compiles text().in() to CHECK (col IN (...)) on every enum mode", () => {
		const schema = defineSchema({
			users: table({
				id: id(),
				type: text()
					.notNull()
					.in(["email_verification", "password_reset"]),
			}),
		});
		const manifestResult = schemaToManifest(schema);
		const users = manifestTable(manifestResult, "users");
		const type = users.columns.find((column) => column.tsName === "type");
		expect(type?.checkIn).toEqual(["email_verification", "password_reset"]);
		expect(type?.checkExpression).toBe(
			"\"type\" IN ('email_verification', 'password_reset')",
		);
		expect(type?.kind).toBe("text");
		expect(
			postgresDialect.emitCreateTable(users, {
				manifest: manifestResult,
			}),
		).toContain(
			"CHECK (\"type\" IN ('email_verification', 'password_reset'))",
		);

		const mapped = schemaToManifest(
			defineSchema({
				users: table({
					id: id(),
					type: text()
						.notNull()
						.in(["email_verification", "password_reset"])
						.map("token_type"),
				}),
			}),
		);
		expect(
			manifestTable(mapped, "users").columns.find(
				(column) => column.tsName === "type",
			)?.checkExpression,
		).toBe("\"token_type\" IN ('email_verification', 'password_reset')");

		const cited = schemaToManifest(
			defineSchema({
				users: table({
					id: id(),
					kind: citext().in(["a", "b"]),
				}),
			}),
		);
		const kind = manifestTable(cited, "users").columns.find(
			(column) => column.tsName === "kind",
		);
		expect(kind?.kind).toBe("citext");
		expect(kind?.checkExpression).toBe("\"kind\" IN ('a', 'b')");

		const combined = schemaToManifest(
			defineSchema({
				users: table({
					id: id(),
					type: text().notEmpty().in(["a", "b"]).check("type <> 'x'"),
				}),
			}),
		);
		expect(
			manifestTable(combined, "users").columns.find(
				(column) => column.tsName === "type",
			)?.checkExpression,
		).toBe(
			"(char_length(\"type\") > 0 AND \"type\" IN ('a', 'b')) AND (type <> 'x')",
		);

		for (const enumMode of ["union", "native"] as const) {
			const modeManifest = schemaToManifest(schema, undefined, {
				enumMode,
			});
			const modeColumn = manifestTable(
				modeManifest,
				"users",
			).columns.find((column) => column.tsName === "type");
			expect(modeColumn?.kind).toBe("text");
			expect(modeColumn?.checkExpression).toBe(
				"\"type\" IN ('email_verification', 'password_reset')",
			);
			expect(modeManifest.enumTypes).toBeUndefined();
		}

		const mysql = schemaToManifest(schema, undefined, {
			provider: "mysql",
		});
		expect(
			manifestTable(mysql, "users").columns.find(
				(column) => column.tsName === "type",
			)?.checkExpression,
		).toBe("`type` IN ('email_verification', 'password_reset')");

		const quoted = schemaToManifest(
			defineSchema({
				users: table({
					id: id(),
					name: text().in(["o'reilly"]),
				}),
			}),
		);
		expect(
			manifestTable(quoted, "users").columns.find(
				(column) => column.tsName === "name",
			)?.checkExpression,
		).toContain("'o''reilly'");

		expect(
			columnsEqual(
				col("type", "type", {
					kind: "text",
					nullable: false,
					checkExpression:
						"\"type\" IN ('email_verification', 'password_reset')",
				}),
				col("type", "type", {
					kind: "text",
					nullable: false,
					checkExpression:
						"\"type\" IN ('email_verification', 'password_reset')",
					checkIn: ["email_verification", "password_reset"],
				}),
			),
		).toBe(true);
	});

	it("rejects empty, duplicate, and unlisted .in() defaults", () => {
		expect(() =>
			schemaToManifest(
				defineSchema({
					users: table({
						id: id(),
						// @ts-expect-error -- in() requires at least one value
						type: text().in([]),
					}),
				}),
			),
		).toThrow(/in\(\) requires at least one value/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					users: table({
						id: id(),
						type: text().in(["a", "a"]),
					}),
				}),
			),
		).toThrow(/in\(\) values must be unique/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					users: table({
						id: id(),
						type: text().default("nope").in(["a"]),
					}),
				}),
			),
		).toThrow(/is not listed in in\(\)/);

		const kept = schemaToManifest(
			defineSchema({
				users: table({
					id: id(),
					type: text().default("a").in(["a"]),
				}),
			}),
		);
		const type = manifestTable(kept, "users").columns.find(
			(column) => column.tsName === "type",
		);
		expect(type?.defaultValue).toBe("a");
		expect(type?.checkExpression).toBe("\"type\" IN ('a')");

		expect(() =>
			schemaToManifest(
				defineSchema({
					users: table({
						id: id(),
						// @ts-expect-error -- empty list is reported before the default
						type: text().default("nope").in([]),
					}),
				}),
			),
		).toThrow(/in\(\) requires at least one value/);
	});

	it("compiles numeric in(), between(), and nonNegative()", () => {
		const schema = defineSchema({
			items: table({
				id: id(),
				code: int().notNull().in([200, 404, 500]),
				amount: bigint().notNull().in([1n, 2n]),
				price: decimal().in(["1.50", "2"]),
				weight: double().in([1.5, 2]),
				qty: int().notNull().nonNegative(),
				priority: int().notNull().between(1, 5),
			}),
		});
		const manifestResult = schemaToManifest(schema);
		const items = manifestTable(manifestResult, "items");
		const column = (name: string) =>
			items.columns.find((entry) => entry.tsName === name);

		expect(column("code")?.checkInNumber).toEqual([200, 404, 500]);
		expect(column("code")?.checkExpression).toBe(
			'"code" IN (200, 404, 500)',
		);
		expect(column("code")?.kind).toBe("int");
		expect(
			postgresDialect.emitCreateTable(items, {
				manifest: manifestResult,
			}),
		).toContain('CHECK ("code" IN (200, 404, 500))');
		expect(column("amount")?.checkInNumber).toEqual(["1", "2"]);
		expect(column("amount")?.checkExpression).toBe('"amount" IN (1, 2)');
		expect(column("price")?.checkExpression).toBe('"price" IN (1.50, 2)');
		expect(column("weight")?.checkExpression).toBe('"weight" IN (1.5, 2)');
		expect(column("qty")?.checkNonNegative).toBe(true);
		expect(column("qty")?.checkExpression).toBe('"qty" >= 0');
		expect(column("priority")?.checkMin).toBe(1);
		expect(column("priority")?.checkMax).toBe(5);
		expect(column("priority")?.checkExpression).toBe(
			'"priority" >= 1 AND "priority" <= 5',
		);

		const mapped = schemaToManifest(
			defineSchema({
				items: table({
					id: id(),
					code: int().notNull().in([200, 404]).map("status_code"),
				}),
			}),
		);
		expect(
			manifestTable(mapped, "items").columns.find(
				(entry) => entry.tsName === "code",
			)?.checkExpression,
		).toBe('"status_code" IN (200, 404)');

		const mysql = schemaToManifest(schema, undefined, {
			provider: "mysql",
		});
		expect(
			manifestTable(mysql, "items").columns.find(
				(entry) => entry.tsName === "code",
			)?.checkExpression,
		).toBe("`code` IN (200, 404, 500)");

		const tightened = schemaToManifest(
			defineSchema({
				items: table({
					id: id(),
					qty: int().notNull().nonNegative().min(2),
				}),
			}),
		);
		expect(
			manifestTable(tightened, "items").columns.find(
				(entry) => entry.tsName === "qty",
			)?.checkExpression,
		).toBe('"qty" >= 0 AND "qty" >= 2');

		expect(
			columnsEqual(
				col("code", "code", {
					kind: "int",
					nullable: false,
					checkExpression: '"code" IN (200, 404)',
				}),
				col("code", "code", {
					kind: "int",
					nullable: false,
					checkExpression: '"code" IN (200, 404)',
					checkInNumber: [200, 404],
					checkNonNegative: true,
				}),
			),
		).toBe(true);
	});

	it("rejects bad numeric in() lists and defaults", () => {
		expect(() =>
			schemaToManifest(
				defineSchema({
					items: table({
						id: id(),
						// @ts-expect-error -- in() requires at least one value
						code: int().in([]),
					}),
				}),
			),
		).toThrow(/in\(\) requires at least one value/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					items: table({
						id: id(),
						code: int().in([1, 1]),
					}),
				}),
			),
		).toThrow(/in\(\) values must be unique/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					items: table({
						id: id(),
						code: int().in([1, "1"]),
					}),
				}),
			),
		).toThrow(/in\(\) values must be unique/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					items: table({
						id: id(),
						code: int().in([1.5]),
					}),
				}),
			),
		).toThrow(/in\(\) values must be integers/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					items: table({
						id: id(),
						code: int().in(["nope"]),
					}),
				}),
			),
		).toThrow(/in\(\) values must be numbers/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					items: table({
						id: id(),
						code: int().default(9).in([1, 2]),
					}),
				}),
			),
		).toThrow(/is not listed in in\(\)/);

		const kept = schemaToManifest(
			defineSchema({
				items: table({
					id: id(),
					code: int().default(1).in([1, 2]),
				}),
			}),
		);
		const code = manifestTable(kept, "items").columns.find(
			(entry) => entry.tsName === "code",
		);
		expect(code?.defaultValue).toBe(1);
		expect(code?.checkExpression).toBe('"code" IN (1, 2)');

		expect(() =>
			schemaToManifest(
				defineSchema({
					items: table({
						id: id(),
						priority: int().between(5, 1),
					}),
				}),
			),
		).toThrow(/min \(5\) cannot exceed max \(1\)/);

		expect(() =>
			schemaToManifest(
				defineSchema({
					items: table({
						id: id(),
						// @ts-expect-error -- empty list is reported before the default
						code: int().default(9).in([]),
					}),
				}),
			),
		).toThrow(/in\(\) requires at least one value/);
	});
});
