import type { Manifest, ManifestTable } from "../dialect/types.js";
import { QueryErrorCode, type QueryErrorCodeValue } from "./error-codes.js";
import type {
	ForeignKeyAction,
	KeyField,
	QueryErrorContext,
	QueryOperation,
} from "./errors.js";

export type PgErrorLike = {
	code?: string;
	message?: string;
	detail?: string;
	table?: string;
	column?: string;
	constraint?: string;
	schema?: string;
};

export function isPgError(err: unknown): err is PgErrorLike {
	if (typeof err !== "object" || err === null || !("code" in err)) {
		return false;
	}
	const code = (err as PgErrorLike).code;
	return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);
}

export function truncateSql(sql: string, maxLen = 240): string {
	const collapsed = sql.replace(/\s+/g, " ").trim();
	if (collapsed.length <= maxLen) {
		return collapsed;
	}
	return `${collapsed.slice(0, maxLen - 1)}…`;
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

function findTableByAccessor(
	manifest: Manifest,
	accessor: string | undefined,
): ManifestTable | undefined {
	if (!accessor) return undefined;
	return manifest.tables[accessor];
}

function resolveColumnNames(
	table: ManifestTable | undefined,
	sqlColumn: string | undefined,
): { columnTsName?: string; columnSqlName?: string } {
	if (!sqlColumn) {
		return {};
	}
	const col = table?.columns.find((c) => c.sqlName === sqlColumn);
	return {
		columnSqlName: sqlColumn,
		columnTsName: col?.tsName ?? sqlColumn,
	};
}

function readParenGroup(
	input: string,
	openAt: number,
): { inner: string; closeAt: number } | undefined {
	if (input[openAt] !== "(") return undefined;
	let depth = 1;
	for (let i = openAt + 1; i < input.length; i++) {
		const ch = input[i];
		if (ch === "(") {
			depth++;
		} else if (ch === ")") {
			depth--;
			if (depth === 0) {
				return { inner: input.slice(openAt + 1, i), closeAt: i };
			}
		}
	}
	return undefined;
}

type ParsedPgKey = {
	columns: string[];
	/** Parallel to `columns`. Absent when the value list could not be zipped. */
	values?: string[];
	action?: ForeignKeyAction;
	referencedSqlName?: string;
};

function parsePgKeyDetail(detail: string): ParsedPgKey | undefined {
	const marker = "Key (";
	const at = detail.indexOf(marker);
	if (at < 0) return undefined;
	const columnsGroup = readParenGroup(detail, at + marker.length - 1);
	if (!columnsGroup) return undefined;
	if (
		detail.slice(columnsGroup.closeAt + 1, columnsGroup.closeAt + 3) !==
		"=("
	) {
		return undefined;
	}
	const valuesGroup = readParenGroup(detail, columnsGroup.closeAt + 2);
	if (!valuesGroup) return undefined;

	const columns =
		columnsGroup.inner === "" ? [] : columnsGroup.inner.split(", ");
	let values: string[] | undefined;
	if (columns.length === 1) {
		values = [valuesGroup.inner];
	} else if (columns.length > 1) {
		const parts = valuesGroup.inner.split(", ");
		if (parts.length === columns.length) values = parts;
	}

	const parsed: ParsedPgKey = { columns };
	if (values !== undefined) parsed.values = values;

	const suffix = detail.slice(valuesGroup.closeAt + 1);
	const missing = suffix.match(/ is not present in table "([^"]*)"/);
	const referenced = suffix.match(
		/ is still referenced from table "([^"]*)"/,
	);
	if (missing?.[1] !== undefined) {
		parsed.action = "missing";
		parsed.referencedSqlName = missing[1];
	} else if (referenced?.[1] !== undefined) {
		parsed.action = "referenced";
		parsed.referencedSqlName = referenced[1];
	}
	return parsed;
}

function invalidInputValue(text: string | undefined): string | undefined {
	if (!text) return undefined;
	return text.match(/invalid input syntax for type [^:]+: "([^"]*)"/)?.[1];
}

function toKeyField(
	table: ManifestTable | undefined,
	token: string,
	value?: string,
): { field: KeyField; matched: boolean } {
	const col = table?.columns.find((column) => column.sqlName === token);
	const field: KeyField = {
		column: col?.tsName ?? token,
		sqlName: col?.sqlName ?? token,
	};
	if (value !== undefined) field.value = value;
	return { field, matched: col !== undefined };
}

function referencedAccessor(manifest: Manifest, sqlName: string): string {
	return findTableBySqlName(manifest, sqlName)?.accessor ?? sqlName;
}

function headlineForPgCode(err: PgErrorLike): string {
	switch (err.code) {
		case "23502":
			return err.column
				? `null value in column "${err.column}" violates not-null constraint`
				: "null value violates not-null constraint";
		case "23505":
			return err.constraint
				? `duplicate key value violates unique constraint "${err.constraint}"`
				: "duplicate key value violates unique constraint";
		case "23503":
			return err.constraint
				? `foreign key violation on constraint "${err.constraint}"`
				: "foreign key violation";
		case "23514":
			return err.constraint
				? `check constraint "${err.constraint}" violated`
				: "check constraint violated";
		case "42P01":
			return err.message ?? "relation does not exist";
		case "42703":
			return err.column
				? `column "${err.column}" does not exist`
				: (err.message ?? "column does not exist");
		default:
			return err.message ?? "database error";
	}
}

function suggestionsForPgError(
	err: PgErrorLike,
	table: ManifestTable | undefined,
	columnTsName?: string,
): string[] {
	const suggestions: string[] = [];

	switch (err.code) {
		case "23502":
			if (columnTsName) {
				suggestions.push(
					`Provide "${columnTsName}" in create/update input`,
				);
				const col = table?.columns.find(
					(c) => c.tsName === columnTsName,
				);
				if (col?.kind === "fk") {
					suggestions.push(
						"Connect the related record first, or set the FK column directly",
					);
					if (col.nullable === false) {
						suggestions.push(
							"This FK column is required because it is .notNull() in the schema",
						);
					}
				}
			} else {
				suggestions.push(
					"A required column was omitted or set to null in the query input",
				);
			}
			break;
		case "23505":
			suggestions.push(
				"A record with the same unique value already exists",
			);
			suggestions.push(
				"Use upsert() or update an existing row instead of insert",
			);
			break;
		case "23503":
			suggestions.push("The referenced parent row does not exist");
			suggestions.push(
				"Create the parent record first, or verify relation connect/write syntax",
			);
			suggestions.push(
				"Run `neoorm migrate deploy` if the schema changed recently",
			);
			break;
		case "23514":
			suggestions.push(
				"A check constraint or enum value was rejected by the database",
			);
			break;
		case "42P01":
			suggestions.push(
				"The table does not exist in the database — schema may be out of date",
			);
			suggestions.push(
				"Run `neoorm migrate deploy` and regenerate the client (`neoorm generate`)",
			);
			break;
		case "42703":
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
		case "22P02":
			suggestions.push(
				"The value type does not match the column type in the database",
			);
			if (columnTsName) {
				suggestions.push(
					`Check the value passed for "${columnTsName}"`,
				);
			}
			break;
		default:
			break;
	}

	return suggestions;
}

function errorCodeForPg(err: PgErrorLike): QueryErrorCodeValue {
	switch (err.code) {
		case "23502":
			return QueryErrorCode.not_null_violation;
		case "23505":
			return QueryErrorCode.unique_violation;
		case "23503":
			return QueryErrorCode.foreign_key_violation;
		case "23514":
			return QueryErrorCode.check_violation;
		case "42P01":
			return QueryErrorCode.relation_not_found;
		case "42703":
			return QueryErrorCode.column_not_found;
		case "22P02":
			return QueryErrorCode.invalid_input;
		default:
			return QueryErrorCode.driver_error;
	}
}

const SCHEMA_DRIFT_CODES = new Set(["42P01", "42703", "23503"]);

export function isSchemaDriftPgCode(code: string | undefined): boolean {
	return code !== undefined && SCHEMA_DRIFT_CODES.has(code);
}

export function enrichPgError(
	err: PgErrorLike,
	manifest: Manifest,
	base: Pick<QueryErrorContext, "operation" | "sql"> & {
		tableAccessor?: string;
	},
): QueryErrorContext {
	const table =
		findTableByAccessor(manifest, base.tableAccessor) ??
		findTableBySqlName(manifest, err.table);

	const context: QueryErrorContext = {
		operation: base.operation,
		phase: "runtime",
		sql: truncateSql(base.sql),
		code: errorCodeForPg(err),
		detail: err.detail
			? `${headlineForPgCode(err)} (${err.detail})`
			: headlineForPgCode(err),
	};

	const tableAccessor = base.tableAccessor ?? table?.accessor;
	if (tableAccessor !== undefined) {
		context.tableAccessor = tableAccessor;
	}

	const tableSqlName = table?.sqlName ?? err.table;
	if (tableSqlName !== undefined) {
		context.tableSqlName = tableSqlName;
	}

	if (err.code !== undefined) {
		context.pgCode = err.code;
	}

	if (err.constraint !== undefined) {
		context.constraint = err.constraint;
	}

	const key = err.detail ? parsePgKeyDetail(err.detail) : undefined;
	const parsedKey =
		(err.code === "23505" || err.code === "23503") &&
		key !== undefined &&
		key.columns.length > 0;

	if (parsedKey && key) {
		const mapped = key.columns.map((token, index) => {
			const value = key.values?.[index];
			return value !== undefined
				? toKeyField(table, token, value)
				: toKeyField(table, token);
		});
		context.fields = mapped.map((entry) => entry.field);
		const only = mapped.length === 1 ? mapped[0] : undefined;
		if (only?.matched) {
			context.columnTsName = only.field.column;
			context.columnSqlName = only.field.sqlName;
		}
	} else {
		const { columnTsName, columnSqlName } = resolveColumnNames(
			table,
			err.column,
		);
		if (columnTsName !== undefined) {
			context.columnTsName = columnTsName;
		}
		if (columnSqlName !== undefined) {
			context.columnSqlName = columnSqlName;
		}
	}

	if (err.code === "23503") {
		if (key?.action === "missing" || key?.action === "referenced") {
			context.action = key.action;
			if (key.referencedSqlName) {
				context.referencedTable = referencedAccessor(
					manifest,
					key.referencedSqlName,
				);
			}
		} else {
			context.action = "unknown";
		}
		if (context.fields === undefined) {
			context.fields = [];
		}
	}

	if (err.code === "22P02") {
		const value =
			invalidInputValue(err.message) ?? invalidInputValue(err.detail);
		if (value !== undefined) {
			context.value = value;
		}
	}

	const suggestions = suggestionsForPgError(err, table, context.columnTsName);
	if (suggestions.length > 0) {
		context.suggestions = suggestions;
	}

	return context;
}

export function emptyReturningContext(
	operation: Extract<QueryOperation, "insert" | "upsert" | "findOrCreate">,
	manifest: Manifest,
	tableAccessor: string,
	sql: string,
): QueryErrorContext {
	const table = manifest.tables[tableAccessor];
	const operationLabel =
		operation === "insert"
			? "INSERT"
			: operation === "upsert"
				? "UPSERT"
				: "FIND OR CREATE";
	const context: QueryErrorContext = {
		operation,
		phase: "runtime",
		code: QueryErrorCode.empty_returning,
		tableAccessor,
		sql: truncateSql(sql),
		detail: `${operationLabel} … RETURNING returned no row`,
		suggestions: [
			"The insert may have been blocked by a trigger or RLS policy",
			"Check database triggers and row-level security on this table",
		],
	};
	if (table?.sqlName !== undefined) {
		context.tableSqlName = table.sqlName;
	}
	return context;
}
