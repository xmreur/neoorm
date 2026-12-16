import type { Manifest, ManifestTable } from "../dialect/types.js";
import { QueryErrorCode, type QueryErrorCodeValue } from "./error-codes.js";
import type {
	ForeignKeyAction,
	KeyField,
	QueryErrorContext,
} from "./errors.js";
import { truncateSql } from "./pg-error.js";

export type MysqlErrorLike = {
	errno?: number;
	code?: string;
	sqlMessage?: string;
	message?: string;
	sqlState?: string;
};

const MYSQL_ERRNO = {
	dupEntry: 1062,
	badNull: 1048,
	noReferencedRow: 1452,
	rowIsReferenced: 1451,
	checkConstraint: 3819,
	mariadbConstraintFailed: 4025,
	noSuchTable: 1146,
	badField: 1054,
	wrongValueForField: 1366,
	truncatedWrongValue: 1292,
} as const;

export function isMysqlError(err: unknown): err is MysqlErrorLike {
	if (typeof err !== "object" || err === null) {
		return false;
	}
	const errno = (err as MysqlErrorLike).errno;
	const code = (err as MysqlErrorLike).code;
	return (
		typeof errno === "number" ||
		(typeof code === "string" && code.startsWith("ER_"))
	);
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

function stripIdent(token: string): string {
	const trimmed = token.trim();
	if (
		(trimmed.startsWith("`") &&
			trimmed.endsWith("`") &&
			trimmed.length >= 2) ||
		(trimmed.startsWith('"') &&
			trimmed.endsWith('"') &&
			trimmed.length >= 2)
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function nameList(inner: string): string[] {
	if (inner.trim() === "") return [];
	return inner
		.split(", ")
		.map((part) => stripIdent(part))
		.filter((name) => name.length > 0);
}

function firstMatch(
	message: string,
	patterns: readonly RegExp[],
): RegExpMatchArray | undefined {
	for (const pattern of patterns) {
		const match = message.match(pattern);
		if (match) return match;
	}
	return undefined;
}

function errorCodeForMysql(
	errno: number | undefined,
	message: string,
): QueryErrorCodeValue {
	switch (errno) {
		case MYSQL_ERRNO.dupEntry:
			return QueryErrorCode.unique_violation;
		case MYSQL_ERRNO.badNull:
			return QueryErrorCode.not_null_violation;
		case MYSQL_ERRNO.noReferencedRow:
		case MYSQL_ERRNO.rowIsReferenced:
			return QueryErrorCode.foreign_key_violation;
		case MYSQL_ERRNO.checkConstraint:
		case MYSQL_ERRNO.mariadbConstraintFailed:
			return QueryErrorCode.check_violation;
		case MYSQL_ERRNO.noSuchTable:
			return QueryErrorCode.relation_not_found;
		case MYSQL_ERRNO.badField:
			return QueryErrorCode.column_not_found;
		case MYSQL_ERRNO.wrongValueForField:
		case MYSQL_ERRNO.truncatedWrongValue:
			return QueryErrorCode.invalid_input;
		default:
			break;
	}
	if (/^Duplicate entry /.test(message)) {
		return QueryErrorCode.unique_violation;
	}
	if (/^Column '.+' cannot be null/.test(message)) {
		return QueryErrorCode.not_null_violation;
	}
	if (/^Check constraint /i.test(message)) {
		return QueryErrorCode.check_violation;
	}
	if (/^Table '.+' doesn't exist/.test(message)) {
		return QueryErrorCode.relation_not_found;
	}
	if (/^Unknown column /.test(message)) {
		return QueryErrorCode.column_not_found;
	}
	if (/^Incorrect \w+ value: /.test(message)) {
		return QueryErrorCode.invalid_input;
	}
	return QueryErrorCode.driver_error;
}

function headlineForMysql(code: QueryErrorCodeValue, message: string): string {
	switch (code) {
		case QueryErrorCode.unique_violation:
			return "duplicate value violates unique constraint";
		case QueryErrorCode.not_null_violation:
			return "null value violates not-null constraint";
		case QueryErrorCode.foreign_key_violation:
			return "foreign key violation";
		case QueryErrorCode.check_violation:
			return "check constraint violated";
		case QueryErrorCode.relation_not_found:
			return "table does not exist";
		case QueryErrorCode.column_not_found:
			return "column does not exist";
		case QueryErrorCode.invalid_input:
			return "invalid input value";
		default:
			return message;
	}
}

function foreignKeyAction(
	errno: number | undefined,
	message: string,
): ForeignKeyAction {
	if (errno === MYSQL_ERRNO.rowIsReferenced) return "referenced";
	if (errno === MYSQL_ERRNO.noReferencedRow) return "missing";
	if (/Cannot delete or update a parent row/i.test(message))
		return "referenced";
	if (/Cannot add or update a child row/i.test(message)) return "missing";
	return "unknown";
}

function referencedAccessor(manifest: Manifest, sqlName: string): string {
	return findTableBySqlName(manifest, sqlName)?.accessor ?? sqlName;
}

function assignFields(
	context: QueryErrorContext,
	table: ManifestTable | undefined,
	tokens: readonly string[],
	values?: readonly string[],
): void {
	const mapped = tokens.map((token, index) => {
		const value = values?.[index];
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
}

function assignColumn(
	context: QueryErrorContext,
	table: ManifestTable | undefined,
	token: string,
): void {
	const mapped = toKeyField(table, token);
	context.columnTsName = mapped.field.column;
	context.columnSqlName = mapped.field.sqlName;
}

function applyMysqlPayload(
	context: QueryErrorContext,
	err: MysqlErrorLike,
	message: string,
	manifest: Manifest,
	table: ManifestTable | undefined,
): void {
	switch (context.code) {
		case QueryErrorCode.unique_violation: {
			const match = firstMatch(message, [
				/Duplicate entry '([^']*)' for key '([^']+)'/,
				/Duplicate entry "([^"]*)" for key "([^"]+)"/,
			]);
			if (!match?.[2]) break;
			const value = match[1] ?? "";
			const keyToken = match[2];
			context.constraint = keyToken;
			const dot = keyToken.lastIndexOf(".");
			const label = dot === -1 ? keyToken : keyToken.slice(dot + 1);
			assignFields(context, table, [label], [value]);
			break;
		}
		case QueryErrorCode.not_null_violation: {
			const match = firstMatch(message, [
				/Column '([^']+)' cannot be null/,
				/Column "([^"]+)" cannot be null/,
			]);
			if (match?.[1]) assignColumn(context, table, match[1]);
			break;
		}
		case QueryErrorCode.foreign_key_violation: {
			context.action = foreignKeyAction(err.errno, message);
			const match = firstMatch(message, [
				/CONSTRAINT `([^`]+)` FOREIGN KEY \(([^)]+)\) REFERENCES `([^`]+)` \(([^)]+)\)/,
				/CONSTRAINT "([^"]+)" FOREIGN KEY \(([^)]+)\) REFERENCES "([^"]+)" \(([^)]+)\)/,
			]);
			if (!match) {
				context.fields = [];
				break;
			}
			if (match[1]) context.constraint = match[1];
			const fkColumns = nameList(match[2] ?? "");
			const referencedSql = match[3] ?? "";
			const referencedColumns = nameList(match[4] ?? "");
			if (context.action === "referenced") {
				assignFields(context, table, referencedColumns);
				const child = firstMatch(message, [
					/fails \(`[^`]*`\.`([^`]+)`/,
					/fails \("[^"]*"\."([^"]+)"/,
				]);
				if (child?.[1]) {
					context.referencedTable = referencedAccessor(
						manifest,
						child[1],
					);
				}
			} else {
				assignFields(context, table, fkColumns);
				if (referencedSql) {
					context.referencedTable = referencedAccessor(
						manifest,
						referencedSql,
					);
				}
			}
			break;
		}
		case QueryErrorCode.check_violation: {
			const match = firstMatch(message, [
				/Check constraint '([^']+)' is violated/i,
				/Check constraint "([^"]+)" is violated/i,
			]);
			if (match?.[1]) context.constraint = match[1];
			break;
		}
		case QueryErrorCode.invalid_input: {
			const match = firstMatch(message, [
				/Incorrect \w+ value: '([^']*)' for column '([^']+)'/,
				/Incorrect \w+ value: "([^"]*)" for column "([^"]+)"/,
			]);
			if (!match?.[2]) break;
			context.value = match[1] ?? "";
			assignColumn(context, table, match[2]);
			break;
		}
		case QueryErrorCode.column_not_found: {
			const match = firstMatch(message, [
				/Unknown column '([^']+)'/,
				/Unknown column "([^"]+)"/,
			]);
			if (match?.[1]) assignColumn(context, table, match[1]);
			break;
		}
		case QueryErrorCode.relation_not_found: {
			const match = firstMatch(message, [
				/Table '(?:[^']*\.)?([^']+)' doesn't exist/,
				/Table "(?:[^"]*\.)?([^"]+)" doesn't exist/,
			]);
			const sqlName = match?.[1];
			if (!sqlName || context.tableSqlName !== undefined) break;
			const found = findTableBySqlName(manifest, sqlName);
			context.tableSqlName = found?.sqlName ?? sqlName;
			if (context.tableAccessor === undefined && found) {
				context.tableAccessor = found.accessor;
			}
			break;
		}
		default:
			break;
	}
}

export function isSchemaDriftMysqlErrno(errno: number | undefined): boolean {
	return (
		errno === MYSQL_ERRNO.noSuchTable ||
		errno === MYSQL_ERRNO.badField ||
		errno === MYSQL_ERRNO.noReferencedRow
	);
}

export function enrichMysqlError(
	err: MysqlErrorLike,
	manifest: Manifest,
	base: Pick<QueryErrorContext, "operation" | "sql"> & {
		tableAccessor?: string;
	},
): QueryErrorContext {
	const message = err.sqlMessage ?? err.message ?? "MySQL error";
	const table = base.tableAccessor
		? manifest.tables[base.tableAccessor]
		: undefined;
	const code = errorCodeForMysql(err.errno, message);
	const context: QueryErrorContext = {
		operation: base.operation,
		phase: "runtime",
		sql: truncateSql(base.sql),
		code,
		detail: headlineForMysql(code, message),
	};

	const tableAccessor = base.tableAccessor ?? table?.accessor;
	if (tableAccessor !== undefined) {
		context.tableAccessor = tableAccessor;
	}
	if (table?.sqlName !== undefined) {
		context.tableSqlName = table.sqlName;
	}
	if (err.code !== undefined) {
		context.pgCode = err.code;
	}

	applyMysqlPayload(context, err, message, manifest, table);

	switch (code) {
		case QueryErrorCode.unique_violation:
			context.suggestions = [
				"A record with the same unique value already exists",
				"Use upsert() or update an existing row instead of insert",
			];
			break;
		case QueryErrorCode.foreign_key_violation:
			context.suggestions = [
				"The referenced parent row does not exist",
				"Create the parent record first, or verify relation connect/write syntax",
			];
			break;
		case QueryErrorCode.relation_not_found:
		case QueryErrorCode.column_not_found:
			context.suggestions = [
				"Run `neoorm migrate deploy` and regenerate the client (`neoorm generate`)",
			];
			break;
		case QueryErrorCode.not_null_violation:
			context.suggestions = context.columnTsName
				? [`Provide "${context.columnTsName}" in create/update input`]
				: [
						"A required column was omitted or set to null in the query input",
					];
			break;
		case QueryErrorCode.check_violation:
			context.suggestions = [
				"A check constraint or enum value was rejected by the database",
			];
			break;
		case QueryErrorCode.invalid_input:
			context.suggestions = context.columnTsName
				? [
						"The value type does not match the column type in the database",
						`Check the value passed for "${context.columnTsName}"`,
					]
				: [
						"The value type does not match the column type in the database",
					];
			break;
		default:
			break;
	}

	return context;
}
