import type { Manifest, ManifestTable } from "../dialect/types.js";
import { QueryErrorCode, type QueryErrorCodeValue } from "./error-codes.js";
import type { KeyField, QueryErrorContext } from "./errors.js";
import { truncateSql } from "./pg-error.js";

export type SqliteErrorLike = {
	message: string;
	code?: string;
};

export function isSqliteError(err: unknown): err is SqliteErrorLike {
	if (!(err instanceof Error)) {
		return false;
	}
	const message = err.message;
	return (
		message.includes("SQLITE_") ||
		message.includes("constraint failed") ||
		message.includes("no such table") ||
		message.includes("no such column")
	);
}

const SCHEMA_DRIFT_PATTERNS = [
	/no such table/i,
	/no such column/i,
	/FOREIGN KEY constraint failed/i,
];

export function isSchemaDriftSqliteMessage(message: string): boolean {
	return SCHEMA_DRIFT_PATTERNS.some((pattern) => pattern.test(message));
}

function findTableBySqlName(
	manifest: Manifest,
	sqlName: string | undefined,
): ManifestTable | undefined {
	if (!sqlName) return undefined;
	return Object.values(manifest.tables).find(
		(table) => table.sqlName === sqlName,
	);
}

type SqliteConstraintColumn = { table?: string; column: string };

type SqliteConstraint = {
	kind?:
		| "unique"
		| "not_null"
		| "foreign_key"
		| "check"
		| "no_such_table"
		| "no_such_column";
	table?: string;
	column?: string;
	columns?: SqliteConstraintColumn[];
	constraint?: string;
};

function splitQualified(token: string): SqliteConstraintColumn {
	const dot = token.lastIndexOf(".");
	if (dot <= 0) return { column: token };
	return { table: token.slice(0, dot), column: token.slice(dot + 1) };
}

function constraintColumns(rest: string): SqliteConstraintColumn[] {
	return rest
		.split(/\s*,\s*/)
		.map((token) => token.trim())
		.filter((token) => token.length > 0)
		.map(splitQualified);
}

function columnList(rest: string): SqliteConstraint {
	const columns = constraintColumns(rest);
	const first = columns[0];
	const parsed: SqliteConstraint = { columns };
	if (first?.table !== undefined) parsed.table = first.table;
	if (columns.length === 1 && first) parsed.column = first.column;
	return parsed;
}

function parseSqliteConstraint(message: string): SqliteConstraint {
	const unique = message.match(/UNIQUE constraint failed:\s*(.+)/i);
	if (unique?.[1]) {
		return { kind: "unique", ...columnList(unique[1]) };
	}

	const notNull = message.match(/NOT NULL constraint failed:\s*(.+)/i);
	if (notNull?.[1]) {
		return { kind: "not_null", ...columnList(notNull[1]) };
	}

	const check = message.match(/CHECK constraint failed(?::\s*(.*))?/i);
	if (check) {
		const name = check[1]?.trim();
		return name ? { kind: "check", constraint: name } : { kind: "check" };
	}

	if (/FOREIGN KEY constraint failed/i.test(message)) {
		return { kind: "foreign_key" };
	}

	const noTable = message.match(/no such table:\s*(.+)/i);
	if (noTable?.[1]) {
		return { kind: "no_such_table", table: noTable[1].trim() };
	}

	const noColumn = message.match(/no such column:\s*(.+)/i);
	if (noColumn?.[1]) {
		const qualified = splitQualified(noColumn[1].trim());
		return qualified.table !== undefined
			? {
					kind: "no_such_column",
					table: qualified.table,
					column: qualified.column,
				}
			: { kind: "no_such_column", column: qualified.column };
	}

	return {};
}

function toKeyField(
	table: ManifestTable | undefined,
	token: string,
): { field: KeyField; matched: boolean } {
	const col = table?.columns.find((column) => column.sqlName === token);
	return {
		field: {
			column: col?.tsName ?? token,
			sqlName: col?.sqlName ?? token,
		},
		matched: col !== undefined,
	};
}

function headlineForSqlite(
	message: string,
	parsed: ReturnType<typeof parseSqliteConstraint>,
): string {
	switch (parsed.kind) {
		case "unique":
			return parsed.column
				? `duplicate value violates unique constraint on "${parsed.column}"`
				: "duplicate value violates unique constraint";
		case "not_null":
			return parsed.column
				? `null value in column "${parsed.column}" violates not-null constraint`
				: "null value violates not-null constraint";
		case "foreign_key":
			return "foreign key constraint failed";
		case "check":
			return parsed.constraint
				? `check constraint "${parsed.constraint}" violated`
				: "check constraint violated";
		case "no_such_table":
			return parsed.table
				? `table "${parsed.table}" does not exist`
				: "table does not exist";
		case "no_such_column":
			return parsed.column
				? `column "${parsed.column}" does not exist`
				: "column does not exist";
		default:
			return message;
	}
}

function errorCodeForSqlite(
	parsed: ReturnType<typeof parseSqliteConstraint>,
): QueryErrorCodeValue {
	switch (parsed.kind) {
		case "unique":
			return QueryErrorCode.unique_violation;
		case "not_null":
			return QueryErrorCode.not_null_violation;
		case "foreign_key":
			return QueryErrorCode.foreign_key_violation;
		case "check":
			return QueryErrorCode.check_violation;
		case "no_such_table":
			return QueryErrorCode.relation_not_found;
		case "no_such_column":
			return QueryErrorCode.column_not_found;
		default:
			return QueryErrorCode.driver_error;
	}
}

function suggestionsForSqlite(
	parsed: ReturnType<typeof parseSqliteConstraint>,
	table: ManifestTable | undefined,
	columnTsName?: string,
): string[] {
	const suggestions: string[] = [];

	switch (parsed.kind) {
		case "not_null":
			if (columnTsName) {
				suggestions.push(
					`Provide "${columnTsName}" in create/update input`,
				);
				const col = table?.columns.find(
					(c) => c.tsName === columnTsName,
				);
				if (col?.kind === "fk" && col.nullable === false) {
					suggestions.push(
						"This FK column is required because it is .notNull() in the schema",
					);
				}
			} else {
				suggestions.push(
					"A required column was omitted or set to null in the query input",
				);
			}
			break;
		case "unique":
			suggestions.push(
				"A record with the same unique value already exists",
			);
			suggestions.push(
				"Use upsert() or update an existing row instead of insert",
			);
			break;
		case "foreign_key":
			suggestions.push("The referenced parent row does not exist");
			suggestions.push(
				"Create the parent record first, or verify relation connect/write syntax",
			);
			suggestions.push(
				"Run `neoorm migrate deploy` if the schema changed recently",
			);
			break;
		case "check":
			suggestions.push(
				"A check constraint or enum value was rejected by the database",
			);
			break;
		case "no_such_table":
			suggestions.push(
				"The table does not exist in the database — schema may be out of date",
			);
			suggestions.push(
				"Run `neoorm migrate deploy` and regenerate the client (`neoorm generate`)",
			);
			break;
		case "no_such_column":
			suggestions.push(
				"The column does not exist in the database — schema may be out of date",
			);
			if (columnTsName && table) {
				suggestions.push(
					`In queries use the TypeScript name "${columnTsName}", not the SQL name`,
				);
			}
			suggestions.push(
				"Run `neoorm migrate deploy` and regenerate the client (`neoorm generate`)",
			);
			break;
		default:
			break;
	}

	return suggestions;
}

export function enrichSqliteError(
	err: SqliteErrorLike,
	manifest: Manifest,
	base: Pick<QueryErrorContext, "operation" | "sql"> & {
		tableAccessor?: string;
	},
): QueryErrorContext {
	const parsed = parseSqliteConstraint(err.message);
	const table =
		(base.tableAccessor
			? manifest.tables[base.tableAccessor]
			: undefined) ?? findTableBySqlName(manifest, parsed.table);

	let columnTsName: string | undefined;
	let columnSqlName: string | undefined;
	let fields: QueryErrorContext["fields"];
	let action: QueryErrorContext["action"];
	let constraint: string | undefined;
	if (parsed.kind === "unique") {
		const mapped = (parsed.columns ?? []).map((entry) =>
			toKeyField(table, entry.column),
		);
		fields = mapped.map((entry) => entry.field);
		const only = mapped.length === 1 ? mapped[0] : undefined;
		if (only?.matched) {
			columnTsName = only.field.column;
			columnSqlName = only.field.sqlName;
		}
	} else if (
		(parsed.kind === "not_null" || parsed.kind === "no_such_column") &&
		parsed.column
	) {
		const mapped = toKeyField(table, parsed.column);
		columnTsName = mapped.field.column;
		columnSqlName = mapped.field.sqlName;
	} else if (parsed.kind === "foreign_key") {
		fields = [];
		action = "unknown";
	} else if (parsed.kind === "check" && parsed.constraint) {
		constraint = parsed.constraint;
	}

	const code = errorCodeForSqlite(parsed);
	const context: QueryErrorContext = {
		operation: base.operation,
		phase: "runtime",
		sql: truncateSql(base.sql),
		code,
		detail: headlineForSqlite(err.message, parsed),
	};
	if (fields !== undefined) context.fields = fields;
	if (action !== undefined) context.action = action;
	if (constraint !== undefined) context.constraint = constraint;

	const tableAccessor = base.tableAccessor ?? table?.accessor;
	if (tableAccessor !== undefined) {
		context.tableAccessor = tableAccessor;
	}

	const tableSqlName = table?.sqlName ?? parsed.table;
	if (tableSqlName !== undefined) {
		context.tableSqlName = tableSqlName;
	}

	if (columnTsName !== undefined) {
		context.columnTsName = columnTsName;
	}

	if (columnSqlName !== undefined) {
		context.columnSqlName = columnSqlName;
	}

	const suggestions = suggestionsForSqlite(parsed, table, columnTsName);
	if (suggestions.length > 0) {
		context.suggestions = suggestions;
	}

	return context;
}
