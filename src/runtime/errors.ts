import {
	QueryErrorCode,
	type QueryErrorCodeValue,
	type SchemaErrorCodeValue,
} from "./error-codes.js";

export type QueryOperation =
	| "select"
	| "insert"
	| "update"
	| "delete"
	| "upsert"
	| "findOrCreate"
	| "raw";

/** One column of a unique or foreign key the driver reported. */
export type KeyField = {
	/** TS column name when the manifest matches `sqlName`; otherwise the driver token. */
	column: string;
	sqlName: string;
	/** Driver text. Omit the property when the dialect did not report a value. */
	value?: string;
};

/** Why a foreign key statement was rejected. */
export type ForeignKeyAction = "missing" | "referenced" | "unknown";

/** Context attached to {@link NeoOrmQueryError}. */
export type QueryErrorContext = {
	operation: QueryOperation;
	code: QueryErrorCodeValue;
	tableAccessor?: string;
	tableSqlName?: string;
	columnTsName?: string;
	columnSqlName?: string;
	sql: string;
	pgCode?: string;
	constraint?: string;
	detail?: string;
	migrationHint?: string;
	phase?: "compile" | "runtime";
	suggestions?: string[];
	fields?: readonly KeyField[];
	referencedTable?: string;
	action?: ForeignKeyAction;
	/** Rejected input text for invalid_input. Not used for conflicts (those use `fields`). */
	value?: string;
};

/** Context attached to {@link NeoOrmSchemaError}. */
export type SchemaErrorContext = {
	code: SchemaErrorCodeValue;
	schemaPath?: string;
	tableAccessor?: string;
	tableSqlName?: string;
	manyToManyHint?: string;
	migrationName?: string;
	sqlPath?: string;
	statement?: string;
	detail?: string;
	suggestions?: string[];
};

const OPERATION_LABEL: Record<QueryOperation, string> = {
	select: "Select",
	insert: "Insert",
	update: "Update",
	delete: "Delete",
	upsert: "Upsert",
	findOrCreate: "Find or create",
	raw: "Query",
};

/**
 * Keep a value on one structured error line. Raw newlines (and other
 * controls) would otherwise open fake fields such as `SQL:` or
 * `PostgreSQL code:`.
 */
export function sanitizeErrorText(value: string): string {
	let out = "";
	for (const ch of value) {
		const code = ch.codePointAt(0);
		if (code === undefined) continue;
		if (code === 0x0a) {
			out += "\\n";
			continue;
		}
		if (code === 0x0d) {
			out += "\\r";
			continue;
		}
		if (code === 0x09) {
			out += "\\t";
			continue;
		}
		if (code === 0x2028) {
			out += "\\u2028";
			continue;
		}
		if (code === 0x2029) {
			out += "\\u2029";
			continue;
		}
		if (code < 0x20 || code === 0x7f) {
			out += `\\u${code.toString(16).padStart(4, "0")}`;
			continue;
		}
		out += ch;
	}
	return out;
}

function operationTarget(context: QueryErrorContext): string {
	if (context.tableAccessor) {
		return `"${sanitizeErrorText(context.tableAccessor)}"`;
	}
	if (context.tableSqlName) {
		return `"${sanitizeErrorText(context.tableSqlName)}"`;
	}
	return "query";
}

function appendSuggestions(lines: string[], suggestions?: string[]): void {
	if (!suggestions || suggestions.length === 0) return;
	lines.push("");
	lines.push("  Suggestions:");
	for (const suggestion of suggestions) {
		lines.push(`  - ${sanitizeErrorText(suggestion)}`);
	}
}

function formatKeyField(field: KeyField): string {
	const column = sanitizeErrorText(field.column);
	if (field.value === undefined) return column;
	return `${column}="${sanitizeErrorText(field.value)}"`;
}

/** Format a query error context into a multi-line message. */
export function formatQueryError(context: QueryErrorContext): string {
	const target = operationTarget(context);
	const reason = sanitizeErrorText(context.detail ?? "database error");
	const lines: string[] = [];
	const hasFields = context.fields !== undefined && context.fields.length > 0;

	if (context.phase === "compile") {
		lines.push(`Query build failed on ${target}: ${reason}`);
	} else {
		const label = OPERATION_LABEL[context.operation];
		lines.push(`${label} on ${target} failed: ${reason}`);
	}

	if (context.tableAccessor || context.tableSqlName) {
		const parts: string[] = [];
		if (context.tableAccessor)
			parts.push(`accessor: ${sanitizeErrorText(context.tableAccessor)}`);
		if (context.tableSqlName)
			parts.push(`SQL: "${sanitizeErrorText(context.tableSqlName)}"`);
		lines.push(`  Table: ${parts.join(", ")}`);
	}

	if (!hasFields && (context.columnTsName || context.columnSqlName)) {
		if (
			context.columnTsName &&
			context.columnSqlName &&
			context.columnTsName !== context.columnSqlName
		) {
			lines.push(
				`  Column: ${sanitizeErrorText(context.columnTsName)} (SQL: "${sanitizeErrorText(context.columnSqlName)}")`,
			);
		} else if (context.columnTsName) {
			lines.push(`  Column: ${sanitizeErrorText(context.columnTsName)}`);
		} else if (context.columnSqlName) {
			lines.push(
				`  Column: SQL: "${sanitizeErrorText(context.columnSqlName)}"`,
			);
		}
	}

	if (hasFields && context.fields) {
		lines.push(
			`  Fields: ${context.fields.map(formatKeyField).join(", ")}`,
		);
	}

	if (context.referencedTable) {
		lines.push(
			`  References: ${sanitizeErrorText(context.referencedTable)}`,
		);
	}

	if (context.action === "missing" || context.action === "referenced") {
		lines.push(`  Action: ${context.action}`);
	}

	if (context.value !== undefined && !hasFields) {
		lines.push(`  Value: "${sanitizeErrorText(context.value)}"`);
	}

	if (context.constraint) {
		lines.push(`  Constraint: ${sanitizeErrorText(context.constraint)}`);
	}

	if (context.pgCode) {
		const label = /^[0-9A-Z]{5}$/.test(context.pgCode)
			? "PostgreSQL code"
			: "Driver code";
		lines.push(`  ${label}: ${sanitizeErrorText(context.pgCode)}`);
	}

	if (context.sql) {
		lines.push(`  SQL: ${sanitizeErrorText(context.sql)}`);
	}

	if (context.migrationHint) {
		lines.push(`  Migration: ${sanitizeErrorText(context.migrationHint)}`);
	}

	appendSuggestions(lines, context.suggestions);

	return lines.join("\n");
}

/** Format a schema error context into a multi-line message. */
export function formatSchemaError(context: SchemaErrorContext): string {
	const lines: string[] = [];

	if (context.migrationName) {
		lines.push("Migration error");
	} else if (context.schemaPath) {
		lines.push(`Schema error in ${sanitizeErrorText(context.schemaPath)}`);
	} else {
		lines.push("Schema error");
	}
	lines.push("");

	if (context.tableAccessor || context.tableSqlName) {
		const parts: string[] = [];
		if (context.tableAccessor) {
			parts.push(sanitizeErrorText(context.tableAccessor));
		}
		if (context.tableSqlName) {
			parts.push(`SQL: "${sanitizeErrorText(context.tableSqlName)}"`);
		}
		let tableLine = `  Table: ${parts.join(", ")}`;
		if (context.manyToManyHint) {
			tableLine += ` (${sanitizeErrorText(context.manyToManyHint)})`;
		}
		lines.push(tableLine);
		lines.push("");
	}

	if (context.migrationName) {
		lines.push(
			`  Migration "${sanitizeErrorText(context.migrationName)}" failed`,
		);
		if (context.sqlPath) {
			lines.push(`  File: ${sanitizeErrorText(context.sqlPath)}`);
		}
		lines.push("");
	}

	if (context.detail) {
		lines.push(`  ${sanitizeErrorText(context.detail)}`);
		lines.push("");
	}

	if (context.statement) {
		lines.push("  SQL:");
		for (const line of context.statement.split("\n")) {
			lines.push(`  ${sanitizeErrorText(line)}`);
		}
	}

	appendSuggestions(lines, context.suggestions);

	return lines.join("\n").trimEnd();
}

/** Base class for all NeoOrm errors. */
export abstract class NeoOrmError extends Error {
	abstract readonly code: string;
	override readonly cause: unknown;

	constructor(message: string, cause?: unknown) {
		super(message);
		this.name = "NeoOrmError";
		this.cause = cause;
	}
}

/** Thrown when a query fails at compile time or at the database. */
export class NeoOrmQueryError extends NeoOrmError {
	readonly code: QueryErrorCodeValue;
	readonly operation: QueryOperation;
	readonly phase: "compile" | "runtime";
	readonly table?: string;
	readonly sqlName?: string;
	readonly column?: string;
	readonly columnSql?: string;
	readonly constraint?: string;
	readonly sql: string;
	readonly detail: string;
	readonly suggestions: readonly string[];
	readonly migration?: string;
	readonly driverCode?: string;

	constructor(context: QueryErrorContext, cause?: unknown) {
		super(formatQueryError(context), cause);
		this.name = "NeoOrmQueryError";
		this.code = context.code;
		this.operation = context.operation;
		this.phase = context.phase ?? "runtime";
		this.sql = context.sql;
		this.detail = context.detail ?? "database error";
		this.suggestions = context.suggestions ?? [];
		if (context.tableAccessor !== undefined) {
			this.table = context.tableAccessor;
		}
		if (context.tableSqlName !== undefined) {
			this.sqlName = context.tableSqlName;
		}
		if (context.columnTsName !== undefined) {
			this.column = context.columnTsName;
		}
		if (context.columnSqlName !== undefined) {
			this.columnSql = context.columnSqlName;
		}
		if (context.constraint !== undefined) {
			this.constraint = context.constraint;
		}
		if (context.migrationHint !== undefined) {
			this.migration = context.migrationHint;
		}
		if (context.pgCode !== undefined) {
			this.driverCode = context.pgCode;
		}
	}
}

/** Thrown when a query fails at compile time (query builder mistakes). */
export class NeoOrmCompileError extends NeoOrmQueryError {
	constructor(context: QueryErrorContext, cause?: unknown) {
		super({ ...context, phase: "compile" }, cause);
		this.name = "NeoOrmCompileError";
	}
}

/** Thrown when a unique constraint is violated at the database. */
export class NeoOrmConflictError extends NeoOrmQueryError {
	readonly fields: readonly KeyField[];

	constructor(context: QueryErrorContext, cause?: unknown) {
		const forced: QueryErrorContext = {
			...context,
			code: QueryErrorCode.unique_violation,
			phase: "runtime",
		};
		super(forced, cause);
		this.name = "NeoOrmConflictError";
		this.fields = forced.fields ?? [];
	}
}

/** Thrown when a foreign key constraint is violated at the database. */
export class NeoOrmForeignKeyError extends NeoOrmQueryError {
	readonly fields: readonly KeyField[];
	readonly referencedTable?: string;
	readonly action: ForeignKeyAction;

	constructor(context: QueryErrorContext, cause?: unknown) {
		const forced: QueryErrorContext = {
			...context,
			code: QueryErrorCode.foreign_key_violation,
			phase: "runtime",
		};
		super(forced, cause);
		this.name = "NeoOrmForeignKeyError";
		this.fields = forced.fields ?? [];
		this.action = forced.action ?? "unknown";
		if (forced.referencedTable !== undefined) {
			this.referencedTable = forced.referencedTable;
		}
	}
}

/** Thrown when a not-null constraint is violated at the database. */
export class NeoOrmNotNullError extends NeoOrmQueryError {
	constructor(context: QueryErrorContext, cause?: unknown) {
		super(
			{
				...context,
				code: QueryErrorCode.not_null_violation,
				phase: "runtime",
			},
			cause,
		);
		this.name = "NeoOrmNotNullError";
	}
}

/** Thrown when a check constraint is violated at the database. */
export class NeoOrmCheckError extends NeoOrmQueryError {
	constructor(context: QueryErrorContext, cause?: unknown) {
		super(
			{
				...context,
				code: QueryErrorCode.check_violation,
				phase: "runtime",
			},
			cause,
		);
		this.name = "NeoOrmCheckError";
	}
}

/** Thrown when the database rejects a value due to invalid input/type. */
export class NeoOrmInputError extends NeoOrmQueryError {
	readonly value?: string;

	constructor(context: QueryErrorContext, cause?: unknown) {
		const forced: QueryErrorContext = {
			...context,
			code: QueryErrorCode.invalid_input,
			phase: "runtime",
		};
		super(forced, cause);
		this.name = "NeoOrmInputError";
		if (forced.value !== undefined) {
			this.value = forced.value;
		}
	}
}

/** Thrown when a table or column is missing (schema drift). */
export class NeoOrmDriftError extends NeoOrmQueryError {
	constructor(context: QueryErrorContext, cause?: unknown) {
		super({ ...context, phase: "runtime" }, cause);
		this.name = "NeoOrmDriftError";
	}
}

/** Thrown when opening the database connection fails. */
export class NeoOrmConnectionError extends NeoOrmQueryError {
	constructor(context: QueryErrorContext, cause?: unknown) {
		super(
			{
				...context,
				code: QueryErrorCode.connection_error,
				phase: "runtime",
			},
			cause,
		);
		this.name = "NeoOrmConnectionError";
	}
}

/** Pick the appropriate query error subclass for a context. */
export function createQueryError(
	context: QueryErrorContext,
	cause?: unknown,
): NeoOrmQueryError {
	if (context.phase === "compile") {
		return new NeoOrmCompileError(context, cause);
	}

	switch (context.code) {
		case QueryErrorCode.unique_violation:
			return new NeoOrmConflictError(context, cause);
		case QueryErrorCode.foreign_key_violation:
			return new NeoOrmForeignKeyError(context, cause);
		case QueryErrorCode.not_null_violation:
			return new NeoOrmNotNullError(context, cause);
		case QueryErrorCode.check_violation:
			return new NeoOrmCheckError(context, cause);
		case QueryErrorCode.invalid_input:
			return new NeoOrmInputError(context, cause);
		case QueryErrorCode.relation_not_found:
		case QueryErrorCode.column_not_found:
			return new NeoOrmDriftError(context, cause);
		case QueryErrorCode.connection_error:
			return new NeoOrmConnectionError(context, cause);
		default:
			return new NeoOrmQueryError(context, cause);
	}
}

/** Thrown when schema compilation or migration fails. */
export class NeoOrmSchemaError extends NeoOrmError {
	readonly code: SchemaErrorCodeValue;
	readonly detail: string;
	readonly suggestions: readonly string[];
	readonly schemaPath?: string;
	readonly table?: string;
	readonly sqlName?: string;
	readonly hint?: string;
	readonly migration?: string;
	readonly file?: string;
	readonly statement?: string;

	constructor(context: SchemaErrorContext, cause?: unknown) {
		super(formatSchemaError(context), cause);
		this.name = "NeoOrmSchemaError";
		this.code = context.code;
		this.detail = context.detail ?? "";
		this.suggestions = context.suggestions ?? [];
		if (context.schemaPath !== undefined) {
			this.schemaPath = context.schemaPath;
		}
		if (context.tableAccessor !== undefined) {
			this.table = context.tableAccessor;
		}
		if (context.tableSqlName !== undefined) {
			this.sqlName = context.tableSqlName;
		}
		if (context.manyToManyHint !== undefined) {
			this.hint = context.manyToManyHint;
		}
		if (context.migrationName !== undefined) {
			this.migration = context.migrationName;
		}
		if (context.sqlPath !== undefined) {
			this.file = context.sqlPath;
		}
		if (context.statement !== undefined) {
			this.statement = context.statement;
		}
	}
}

/** Thrown when the database driver rejects a statement. */
export class NeoOrmDriverError extends NeoOrmError {
	readonly statement: string;
	readonly code = QueryErrorCode.driver_error;

	constructor(statement: string, cause: unknown) {
		const detail = cause instanceof Error ? cause.message : String(cause);
		super(detail, cause);
		this.name = "NeoOrmDriverError";
		this.statement = statement;
	}
}

export function isNeoOrmError(err: unknown): err is NeoOrmError {
	return err instanceof NeoOrmError;
}

export function isQueryError(err: unknown): err is NeoOrmQueryError {
	return err instanceof NeoOrmQueryError;
}

export function isSchemaError(err: unknown): err is NeoOrmSchemaError {
	return err instanceof NeoOrmSchemaError;
}

export function isNeoOrmCompile(err: unknown): err is NeoOrmCompileError {
	return err instanceof NeoOrmCompileError;
}

export function isNeoOrmConflict(err: unknown): err is NeoOrmConflictError {
	return err instanceof NeoOrmConflictError;
}

export function isNeoOrmForeignKey(err: unknown): err is NeoOrmForeignKeyError {
	return err instanceof NeoOrmForeignKeyError;
}

export function isNeoOrmNotNull(err: unknown): err is NeoOrmNotNullError {
	return err instanceof NeoOrmNotNullError;
}

export function isNeoOrmCheck(err: unknown): err is NeoOrmCheckError {
	return err instanceof NeoOrmCheckError;
}

export function isNeoOrmInput(err: unknown): err is NeoOrmInputError {
	return err instanceof NeoOrmInputError;
}

export function isNeoOrmDrift(err: unknown): err is NeoOrmDriftError {
	return err instanceof NeoOrmDriftError;
}

export function isNeoOrmConnection(err: unknown): err is NeoOrmConnectionError {
	return err instanceof NeoOrmConnectionError;
}
