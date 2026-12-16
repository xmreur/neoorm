import { describe, expect, it } from "vitest";
import { emptyManifest } from "../codegen/diff-manifest.js";
import type { Manifest, ManifestColumn } from "../dialect/types.js";
import { QueryErrorCode } from "./error-codes.js";
import {
	createQueryError,
	formatQueryError,
	isNeoOrmCompile,
	isNeoOrmConflict,
	isNeoOrmError,
	NeoOrmCheckError,
	NeoOrmCompileError,
	NeoOrmConflictError,
	NeoOrmConnectionError,
	NeoOrmDriverError,
	NeoOrmError,
	NeoOrmForeignKeyError,
	NeoOrmInputError,
	NeoOrmNotNullError,
	NeoOrmQueryError,
} from "./errors.js";
import { enrichMysqlError } from "./mysql-error.js";
import { enrichPgError, isPgError } from "./pg-error.js";
import { requireTable } from "./query/table-index.js";
import { assertUniqueWhere } from "./query/unique.js";
import { enrichSqliteError, isSqliteError } from "./sqlite-error.js";

function column(
	tsName: string,
	sqlName: string,
	kind: "text" | "int" | "serial",
): ManifestColumn {
	return {
		tsName,
		sqlName,
		kind,
		primary: tsName === "id",
		unique: false,
		nullable: false,
		defaultNow: false,
	};
}

function sampleManifest(): Manifest {
	const manifest = emptyManifest();
	manifest.tables.users = {
		accessor: "users",
		sqlName: "users",
		primaryKey: ["id"],
		columns: [
			column("id", "id", "serial"),
			column("emailAddress", "email", "text"),
			column("tenantId", "tenant_id", "int"),
			column("name", "name", "text"),
		],
		indexes: [],
		relations: [],
	};
	manifest.tables.profiles = {
		accessor: "profiles",
		sqlName: "profiles",
		primaryKey: ["id"],
		columns: [
			column("id", "id", "serial"),
			column("userId", "user_id", "int"),
		],
		indexes: [],
		relations: [],
	};
	manifest.tables.posts = {
		accessor: "posts",
		sqlName: "posts",
		primaryKey: ["id"],
		columns: [column("id", "id", "serial")],
		indexes: [],
		relations: [],
	};
	return manifest;
}

function expectQueryError(err: unknown): void {
	expect(err).toBeInstanceOf(NeoOrmError);
	expect(err).toBeInstanceOf(NeoOrmQueryError);
	expect("context" in (err as object)).toBe(false);
}

describe("createQueryError", () => {
	it("returns NeoOrmConflictError for unique_violation code", () => {
		const err = createQueryError({
			operation: "insert",
			code: QueryErrorCode.unique_violation,
			phase: "runtime",
			sql: "INSERT INTO users",
			detail: "duplicate key",
		});
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		expect(err.code).toBe(QueryErrorCode.unique_violation);
	});

	it("returns NeoOrmCompileError for compile phase", () => {
		const err = createQueryError({
			operation: "select",
			code: QueryErrorCode.unknown_column,
			phase: "compile",
			sql: "",
			detail: "bad column",
		});
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmCompileError);
		expect(isNeoOrmCompile(err)).toBe(true);
	});

	it("returns NeoOrmCompileError even when the code is unique_violation", () => {
		const err = createQueryError({
			operation: "insert",
			code: QueryErrorCode.unique_violation,
			phase: "compile",
			sql: "",
		});
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmCompileError);
		expect(err).not.toBeInstanceOf(NeoOrmConflictError);
	});

	it("returns NeoOrmConnectionError for connection_error", () => {
		const err = createQueryError({
			operation: "raw",
			code: QueryErrorCode.connection_error,
			phase: "runtime",
			sql: "",
		});
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmConnectionError);
		expect(err.code).toBe(QueryErrorCode.connection_error);
	});
});

describe("isPgError", () => {
	it("accepts Postgres SQLSTATE codes", () => {
		expect(isPgError({ code: "23505" })).toBe(true);
		expect(isPgError({ code: "42P01" })).toBe(true);
	});

	it("rejects NeoOrmDriverError.code and SQLite ERR_ codes", () => {
		expect(isPgError({ code: "driver_error" })).toBe(false);
		expect(isPgError({ code: "ERR_SQLITE_ERROR" })).toBe(false);
		expect(
			isPgError(
				new NeoOrmDriverError(
					"INSERT INTO users",
					new Error("UNIQUE constraint failed: users.email"),
				),
			),
		).toBe(false);
	});
});

describe("PG error enrichment", () => {
	const manifest = sampleManifest();

	function pgError(
		err: Parameters<typeof enrichPgError>[0],
		tableAccessor: string,
	) {
		return createQueryError(
			enrichPgError(err, manifest, {
				operation: "insert",
				sql: "INSERT",
				tableAccessor,
			}),
		);
	}

	it("maps a single unique key to the TypeScript column and value", () => {
		const err = pgError(
			{
				code: "23505",
				constraint: "users_email_key",
				detail: "Key (email)=(a@b.com) already exists.",
			},
			"users",
		);
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		if (!(err instanceof NeoOrmConflictError)) return;
		expect(isNeoOrmConflict(err)).toBe(true);
		expect(err.table).toBe("users");
		expect(err.constraint).toBe("users_email_key");
		expect(err.fields).toEqual([
			{ column: "emailAddress", sqlName: "email", value: "a@b.com" },
		]);
		expect(err.column).toBe("emailAddress");
	});

	it("zips composite unique values as driver text", () => {
		const err = pgError(
			{
				code: "23505",
				detail: "Key (email, tenant_id)=(a@b.com, 7) already exists.",
			},
			"users",
		);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		if (!(err instanceof NeoOrmConflictError)) return;
		expect(err.fields).toEqual([
			{ column: "emailAddress", sqlName: "email", value: "a@b.com" },
			{ column: "tenantId", sqlName: "tenant_id", value: "7" },
		]);
		expect(err.column).toBeUndefined();
	});

	it("keeps commas inside a single unique value", () => {
		const err = pgError(
			{
				code: "23505",
				detail: "Key (name)=(Doe, Jane) already exists.",
			},
			"users",
		);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		if (!(err instanceof NeoOrmConflictError)) return;
		expect(err.fields).toEqual([
			{ column: "name", sqlName: "name", value: "Doe, Jane" },
		]);
	});

	it("omits values when a composite key cannot be zipped", () => {
		const err = pgError(
			{
				code: "23505",
				detail: "Key (email, name)=(a, b, c) already exists.",
			},
			"users",
		);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		if (!(err instanceof NeoOrmConflictError)) return;
		expect(err.fields).toEqual([
			{ column: "emailAddress", sqlName: "email" },
			{ column: "name", sqlName: "name" },
		]);
		expect(err.fields.every((field) => !("value" in field))).toBe(true);
	});

	it("keeps an unmatched expression as the field token", () => {
		const err = pgError(
			{
				code: "23505",
				detail: "Key (lower(email))=(a@b.com) already exists.",
			},
			"users",
		);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		if (!(err instanceof NeoOrmConflictError)) return;
		expect(err.fields).toEqual([
			{
				column: "lower(email)",
				sqlName: "lower(email)",
				value: "a@b.com",
			},
		]);
		expect(err.column).toBeUndefined();
	});

	it("maps a missing foreign key to the referenced accessor", () => {
		const err = pgError(
			{
				code: "23503",
				detail: 'Key (user_id)=(999) is not present in table "users".',
			},
			"profiles",
		);
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmForeignKeyError);
		if (!(err instanceof NeoOrmForeignKeyError)) return;
		expect(err.action).toBe("missing");
		expect(err.referencedTable).toBe("users");
		expect(err.fields).toEqual([
			{ column: "userId", sqlName: "user_id", value: "999" },
		]);
	});

	it("maps a referenced foreign key to the child accessor", () => {
		const err = pgError(
			{
				code: "23503",
				detail: 'Key (id)=(1) is still referenced from table "posts".',
			},
			"users",
		);
		expect(err).toBeInstanceOf(NeoOrmForeignKeyError);
		if (!(err instanceof NeoOrmForeignKeyError)) return;
		expect(err.action).toBe("referenced");
		expect(err.referencedTable).toBe("posts");
	});

	it("maps not-null violations to the column and not fields", () => {
		const err = pgError(
			{
				code: "23502",
				column: "user_id",
				message:
					'null value in column "user_id" violates not-null constraint',
			},
			"profiles",
		);
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmNotNullError);
		expect(err.column).toBe("userId");
		expect("fields" in err).toBe(false);
	});

	it("captures invalid input text from the driver message", () => {
		const err = pgError(
			{
				code: "22P02",
				message: 'invalid input syntax for type integer: "abc"',
			},
			"users",
		);
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmInputError);
		if (!(err instanceof NeoOrmInputError)) return;
		expect(err.value).toBe("abc");
	});
});

describe("SQLite error enrichment", () => {
	const manifest = sampleManifest();

	function sqliteError(message: string, tableAccessor?: string) {
		return createQueryError(
			enrichSqliteError({ message }, manifest, {
				operation: "insert",
				sql: "INSERT",
				...(tableAccessor !== undefined ? { tableAccessor } : {}),
			}),
		);
	}

	it("maps unique constraint message to shared code", () => {
		const err = sqliteError(
			"UNIQUE constraint failed: users.email",
			"users",
		);
		expect(err.code).toBe(QueryErrorCode.unique_violation);
		expect(isNeoOrmConflict(err)).toBe(true);
	});

	it("maps a composite unique constraint without values", () => {
		const err = sqliteError(
			"UNIQUE constraint failed: users.email, users.tenant_id",
			"users",
		);
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		if (!(err instanceof NeoOrmConflictError)) return;
		expect(err.table).toBe("users");
		expect(err.fields).toEqual([
			{ column: "emailAddress", sqlName: "email" },
			{ column: "tenantId", sqlName: "tenant_id" },
		]);
		expect(err.fields.every((field) => !("value" in field))).toBe(true);
	});

	it("maps a foreign key failure with an unknown action", () => {
		const err = sqliteError("FOREIGN KEY constraint failed", "posts");
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmForeignKeyError);
		if (!(err instanceof NeoOrmForeignKeyError)) return;
		expect(err.action).toBe("unknown");
		expect(err.fields).toEqual([]);
		expect(err.table).toBe("posts");
	});

	it("maps a named check constraint", () => {
		const err = sqliteError("CHECK constraint failed: age_check");
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmCheckError);
		expect(err.constraint).toBe("age_check");
	});

	it("does not treat NeoOrmDriverError as a Postgres error", () => {
		const err = new NeoOrmDriverError(
			"INSERT INTO users",
			new Error("UNIQUE constraint failed: users.email"),
		);
		expect(isPgError(err)).toBe(false);
		expect(isSqliteError(err)).toBe(true);
	});
});

describe("MySQL error enrichment", () => {
	const manifest = sampleManifest();

	function mysqlError(errno: number, message: string, tableAccessor: string) {
		return createQueryError(
			enrichMysqlError({ errno, message }, manifest, {
				operation: "insert",
				sql: "INSERT",
				tableAccessor,
			}),
		);
	}

	it("maps a duplicate entry to the column and value", () => {
		const err = mysqlError(
			1062,
			"Duplicate entry 'a@b.com' for key 'users.email'",
			"users",
		);
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		if (!(err instanceof NeoOrmConflictError)) return;
		expect(err.constraint).toBe("users.email");
		expect(err.fields).toEqual([
			{ column: "emailAddress", sqlName: "email", value: "a@b.com" },
		]);
		expect(err.column).toBe("emailAddress");
	});

	it("keeps an index name that is not a column", () => {
		const err = mysqlError(
			1062,
			"Duplicate entry 'a@b.com' for key 'users_email_key'",
			"users",
		);
		expect(err).toBeInstanceOf(NeoOrmConflictError);
		if (!(err instanceof NeoOrmConflictError)) return;
		expect(err.fields).toEqual([
			{
				column: "users_email_key",
				sqlName: "users_email_key",
				value: "a@b.com",
			},
		]);
		expect(err.column).toBeUndefined();
	});

	it("maps a missing foreign key without values", () => {
		const err = mysqlError(
			1452,
			"Cannot add or update a child row: a foreign key constraint fails (`db`.`profiles`, CONSTRAINT `profiles_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`))",
			"profiles",
		);
		expectQueryError(err);
		expect(err).toBeInstanceOf(NeoOrmForeignKeyError);
		if (!(err instanceof NeoOrmForeignKeyError)) return;
		expect(err.action).toBe("missing");
		expect(err.constraint).toBe("profiles_user_id_fkey");
		expect(err.referencedTable).toBe("users");
		expect(err.fields).toEqual([{ column: "userId", sqlName: "user_id" }]);
		expect("value" in (err.fields[0] ?? {})).toBe(false);
	});
});

describe("formatQueryError", () => {
	it("escapes field values so they cannot forge error lines", () => {
		const message = formatQueryError({
			operation: "insert",
			code: QueryErrorCode.unique_violation,
			phase: "runtime",
			sql: "INSERT",
			fields: [
				{ column: "email", sqlName: "email", value: "a\n  SQL: DROP" },
			],
		});
		expect(message).toContain("\\n");
		expect(
			message.split("\n").some((line) => line.startsWith("  SQL: DROP")),
		).toBe(false);
	});
});

describe("compile errors", () => {
	it("requireTable throws NeoOrmCompileError with unknown_table", () => {
		const manifest = emptyManifest();
		expect(() => requireTable(manifest, "missing", "select")).toThrow(
			NeoOrmCompileError,
		);
		try {
			requireTable(manifest, "missing", "select");
		} catch (err) {
			expect(isNeoOrmError(err)).toBe(true);
			expect((err as NeoOrmCompileError).code).toBe(
				QueryErrorCode.unknown_table,
			);
		}
	});

	it("assertUniqueWhere throws NeoOrmCompileError with unique_where_invalid", () => {
		const manifest = emptyManifest();
		const usersTable = {
			accessor: "users",
			sqlName: "users",
			primaryKey: ["id"],
			columns: [
				{
					tsName: "id",
					sqlName: "id",
					kind: "serial" as const,
					primary: true,
					unique: false,
					nullable: false,
					defaultNow: false,
				},
			],
			indexes: [],
			relations: [],
		};
		manifest.tables.users = usersTable;
		expect(() =>
			assertUniqueWhere(usersTable, { name: "x" }, "update"),
		).toThrow(NeoOrmCompileError);
		try {
			assertUniqueWhere(usersTable, { name: "x" }, "update");
		} catch (err) {
			expect((err as NeoOrmCompileError).code).toBe(
				QueryErrorCode.unique_where_invalid,
			);
		}
	});
});
