import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { schemaToManifest } from "../../codegen/schema-to-manifest.js";
import { sqliteDialect } from "../../dialect/sqlite.js";
import { defineSchema, fk, id, table, text } from "../../schema/index.js";
import {
	NeoOrmConflictError,
	NeoOrmForeignKeyError,
	NeoOrmNotNullError,
} from "../errors.js";
import { createSqliteExecutor } from "../executor.js";
import { createRecord } from "./create.js";
import type { QueryRuntime } from "./execute.js";
import { buildManifestIndex, requireTable } from "./table-index.js";

const schema = defineSchema({
	users: table({
		id: id(),
		email: text().notNull().unique(),
		name: text().notNull(),
	}),
	posts: table({
		id: id(),
		title: text().notNull(),
		authorId: fk("users").notNull(),
	}),
});

describe("SQLite constraint errors", () => {
	function openDb() {
		const db = new DatabaseSync(":memory:");
		const manifest = schemaToManifest(schema);
		const runtime: QueryRuntime = {
			manifest,
			tableIndex: buildManifestIndex(manifest, sqliteDialect),
			dialect: sqliteDialect,
		};
		db.exec(
			sqliteDialect.emitCreateTable(
				requireTable(manifest, "users", "select"),
				{ manifest },
			),
		);
		db.exec(
			sqliteDialect.emitCreateTable(
				requireTable(manifest, "posts", "select"),
				{ manifest },
			),
		);
		return { db, runtime, executor: createSqliteExecutor(db) };
	}

	it("maps unique failures to NeoOrmConflictError", async () => {
		const { db, runtime, executor } = openDb();
		try {
			await createRecord(executor, runtime, "users", {
				data: { email: "a@b.com", name: "Ada" },
			});
			await createRecord(executor, runtime, "users", {
				data: { email: "a@b.com", name: "Grace" },
			});
			expect.unreachable("expected unique violation");
		} catch (err) {
			expect(err).toBeInstanceOf(NeoOrmConflictError);
			if (!(err instanceof NeoOrmConflictError)) return;
			expect(err.table).toBe("users");
			expect(err.fields).toEqual([{ column: "email", sqlName: "email" }]);
		} finally {
			db.close();
		}
	});

	it("maps NOT NULL failures to NeoOrmNotNullError", async () => {
		const { db, runtime, executor } = openDb();
		try {
			await createRecord(executor, runtime, "users", {
				data: { email: "a@b.com" },
			});
			expect.unreachable("expected not-null violation");
		} catch (err) {
			expect(err).toBeInstanceOf(NeoOrmNotNullError);
			if (!(err instanceof NeoOrmNotNullError)) return;
			expect(err.column).toBe("name");
		} finally {
			db.close();
		}
	});

	it("maps foreign key failures to NeoOrmForeignKeyError", async () => {
		const { db, runtime, executor } = openDb();
		try {
			await createRecord(executor, runtime, "posts", {
				data: { title: "Hello", authorId: "missing" },
			});
			expect.unreachable("expected foreign key violation");
		} catch (err) {
			expect(err).toBeInstanceOf(NeoOrmForeignKeyError);
			if (!(err instanceof NeoOrmForeignKeyError)) return;
			expect(err.action).toBe("unknown");
			expect(err.fields).toEqual([]);
		} finally {
			db.close();
		}
	});
});
