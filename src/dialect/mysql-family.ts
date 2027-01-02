import { getColumnTypeOrThrow } from "../plugins/registry.js";
import { compileError } from "../runtime/compile-error.js";
import { schemaError } from "../runtime/error-builders.js";
import { QueryErrorCode, SchemaErrorCode } from "../runtime/error-codes.js";
import {
	MYSQL_UNSUPPORTED_COLUMN_KINDS,
	mysqlUnsupportedColumnKindMessage,
} from "./column-kind-support.js";
import {
	columnFkClause,
	emitFkChangeAdd,
	findFkReferencedColumn,
	parseFkTarget,
	tableForeignKeyClause,
} from "./fk.js";
import { storedGeneratedSql } from "./generated-column.js";
import { joinPlaceholders, positionalPlaceholder } from "./placeholders.js";
import { resolveIndexSqlName } from "./postgres.js";
import {
	formatIndexKeyList,
	isSolePrimaryKeyColumn,
	resolveNotNullBackfillColumn,
} from "./shared.js";
import type {
	ColumnAlter,
	CreateTableOptions,
	Dialect,
	DialectName,
	Manifest,
	ManifestColumn,
	ManifestForeignKey,
	ManifestIndex,
	ManifestTable,
	OperatorMap,
	TableDiff,
} from "./types.js";

const MYSQL_INDEXED_VARCHAR_LENGTH = 191;

/** Expand `IN (?, …)` up to this many values; larger lists use `JSON_TABLE`. */
export const MYSQL_IN_PLACEHOLDER_LIMIT = 256;

export function compileMysqlFamilyInList(
	dialect: Dialect,
	sqlCol: string,
	values: readonly unknown[],
	nextParamIndex: number,
	negate: boolean,
): { sql: string; params: unknown[]; nextParamIndex: number } {
	if (values.length <= MYSQL_IN_PLACEHOLDER_LIMIT) {
		const placeholders = joinPlaceholders(
			dialect,
			values.length,
			nextParamIndex,
		);
		const inner = `${sqlCol} IN (${placeholders})`;
		return {
			sql: negate ? `NOT (${inner})` : inner,
			params: [...values],
			nextParamIndex: nextParamIndex + values.length,
		};
	}
	const op = negate
		? dialect.whereOperators.notIn
		: dialect.whereOperators.in;
	return {
		sql: op(sqlCol, nextParamIndex),
		params: [JSON.stringify(values)],
		nextParamIndex: nextParamIndex + 1,
	};
}

export function quoteMysqlIdentifier(name: string): string {
	return `\`${name.replace(/`/g, "``")}\``;
}

const q = quoteMysqlIdentifier;

export type MysqlFamilyDialectOptions = {
	name: Extract<DialectName, "mysql" | "mariadb">;
	unsupportedLabel: string;
	citextCollation: string;
	dropCheckKind: "check" | "constraint";
	upsertConflictSql: (
		conflictCols: string,
		setClauses: string,
		conflictWhere?: string,
	) => string;
	excludedRef: (quotedCol: string) => string;
	search: (col: string, i: number) => string;
	regex: (col: string, i: number, insensitive: boolean) => string;
};

function tableRef(table: ManifestTable): string {
	return q(table.sqlName);
}

function sqlLiteral(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function enumSql(values: readonly string[]): string {
	return `ENUM(${values.map(sqlLiteral).join(", ")})`;
}

function needsIndexedVarchar(col: ManifestColumn): boolean {
	return col.primary || col.unique === true;
}

function mysqlStorageTypeNeedsIndexPrefix(typeSql: string): boolean {
	const normalized = typeSql.toUpperCase();
	if (normalized.startsWith("VARCHAR(") || normalized.startsWith("CHAR(")) {
		return false;
	}
	return (
		normalized === "TEXT" ||
		normalized === "BLOB" ||
		normalized.endsWith("TEXT") ||
		normalized.endsWith("BLOB")
	);
}

function familyColumnType(
	col: ManifestColumn,
	manifest: Manifest | undefined,
	options: MysqlFamilyDialectOptions,
): string {
	if (col.storageSqlType) {
		return col.storageSqlType;
	}

	if (col.kind === "fk" && manifest) {
		const targetCol = findFkReferencedColumn(col, manifest);
		if (targetCol && targetCol !== col) {
			if (targetCol.kind === "serial") {
				return "INT";
			}
			return familyColumnType(targetCol, manifest, options);
		}
	}

	if (col.kind === "fk") {
		return needsIndexedVarchar(col)
			? `VARCHAR(${MYSQL_INDEXED_VARCHAR_LENGTH})`
			: "TEXT";
	}

	if (
		col.kind === "geometry" ||
		col.kind === "geography" ||
		col.kind === "point"
	) {
		throw schemaError(
			SchemaErrorCode.invalid_column,
			`PostGIS column kind "${col.kind}" is not supported on ${options.unsupportedLabel}`,
		);
	}

	if (MYSQL_UNSUPPORTED_COLUMN_KINDS.has(col.kind)) {
		throw schemaError(
			SchemaErrorCode.invalid_column,
			mysqlUnsupportedColumnKindMessage(
				col.kind,
				options.unsupportedLabel,
			),
		);
	}

	switch (col.kind) {
		case "id":
			return `VARCHAR(${MYSQL_INDEXED_VARCHAR_LENGTH})`;
		case "text": {
			const maxLength = col.typeOptions?.maxLength as number | undefined;
			if (maxLength !== undefined) {
				return `VARCHAR(${maxLength})`;
			}
			return needsIndexedVarchar(col)
				? `VARCHAR(${MYSQL_INDEXED_VARCHAR_LENGTH})`
				: "TEXT";
		}
		case "uuid":
			return "CHAR(36)";
		case "bool":
			return "TINYINT(1)";
		case "int":
			return "INT";
		case "bigint":
			return "BIGINT";
		case "serial":
			return "INT NOT NULL AUTO_INCREMENT";
		case "timestamp":
			return "DATETIME(6)";
		case "json":
		case "jsonb":
			return "JSON";
		case "decimal": {
			const precision = col.typeOptions?.precision as number | undefined;
			const scale = col.typeOptions?.scale as number | undefined;
			if (precision !== undefined && scale !== undefined) {
				return `DECIMAL(${precision},${scale})`;
			}
			if (precision !== undefined) {
				return `DECIMAL(${precision})`;
			}
			return "DECIMAL(65,30)";
		}
		case "bytea":
			return "BLOB";
		case "textArray":
		case "intArray":
		case "uuidArray":
		case "enumArray":
			return "JSON";
		case "real":
			return "FLOAT";
		case "double":
			return "DOUBLE";
		case "date":
			return "DATE";
		case "time":
			return "TIME";
		case "xml":
			return "LONGTEXT";
		case "money":
			return "DECIMAL(19,4)";
		case "citext": {
			const maxLength = col.typeOptions?.maxLength as number | undefined;
			const width = maxLength ?? MYSQL_INDEXED_VARCHAR_LENGTH;
			return `VARCHAR(${width}) COLLATE ${options.citextCollation}`;
		}
		case "enum": {
			const values = col.typeOptions?.values as
				| readonly string[]
				| undefined;
			if (
				manifest?.enumMode === "native" &&
				values &&
				values.length > 0
			) {
				return enumSql(values);
			}
			return needsIndexedVarchar(col)
				? `VARCHAR(${MYSQL_INDEXED_VARCHAR_LENGTH})`
				: "TEXT";
		}
		default:
			return needsIndexedVarchar(col)
				? `VARCHAR(${MYSQL_INDEXED_VARCHAR_LENGTH})`
				: "TEXT";
	}
}

function mysqlIndexColumnExpr(
	table: ManifestTable,
	columnSqlName: string,
	manifest: Manifest | undefined,
	options: MysqlFamilyDialectOptions,
): string {
	const quoted = q(columnSqlName);
	const col = table.columns.find((c) => c.sqlName === columnSqlName);
	if (!col) {
		return quoted;
	}
	const typeSql = familyColumnType(col, manifest, options);
	if (mysqlStorageTypeNeedsIndexPrefix(typeSql)) {
		return `${quoted}(${MYSQL_INDEXED_VARCHAR_LENGTH})`;
	}
	return quoted;
}

function formatDefaultValue(
	col: ManifestColumn,
	dialect: Dialect,
): string | null {
	if (col.defaultNow) {
		return dialect.defaultNowExpression();
	}
	if (col.defaultValue === undefined) {
		return null;
	}

	const plugin = getColumnTypeOrThrow(col.kind);
	if (plugin.formatDefault) {
		return plugin.formatDefault(col, col.defaultValue, dialect);
	}

	return typeof col.defaultValue === "string"
		? sqlLiteral(col.defaultValue)
		: String(col.defaultValue);
}

type ColumnAlterClauseOverrides = {
	nullable?: boolean;
	/** `null` drops the default. Absent keeps the column's own default. */
	defaultColumn?: ManifestColumn | null;
};

/** Primary columns are stored NOT NULL even when `nullable` is set. */
function columnIsNullable(col: ManifestColumn, override?: boolean): boolean {
	if (override !== undefined) return override;
	return col.primary ? false : col.nullable;
}

function alterDefaultSql(
	col: ManifestColumn,
	dialect: Dialect,
	overrides?: ColumnAlterClauseOverrides,
): string | null {
	if (overrides && Object.hasOwn(overrides, "defaultColumn")) {
		const source = overrides.defaultColumn;
		if (source === null || source === undefined) return null;
		return formatDefaultValue(source, dialect);
	}
	return formatDefaultValue(col, dialect);
}

/**
 * Column definition for CHANGE/MODIFY, which replace every attribute that
 * is not restated. Indexes and CHECK stay on their own statements.
 */
function columnAlterDefinition(
	col: ManifestColumn,
	manifest: Manifest | undefined,
	dialect: Dialect,
	options: MysqlFamilyDialectOptions,
	overrides?: ColumnAlterClauseOverrides,
): string {
	const parts: string[] = [familyColumnType(col, manifest, options)];
	if (col.kind !== "serial") {
		parts.push(
			columnIsNullable(col, overrides?.nullable) ? "NULL" : "NOT NULL",
		);
	}
	if (col.generatedExpression) {
		parts.push(storedGeneratedSql(col.generatedExpression));
	} else {
		const defaultSql = alterDefaultSql(col, dialect, overrides);
		if (defaultSql !== null) {
			parts.push(`DEFAULT ${defaultSql}`);
		}
	}
	return parts.join(" ");
}

function columnDef(
	col: ManifestColumn,
	table: ManifestTable,
	manifest: Manifest | undefined,
	dialect: Dialect,
	options: MysqlFamilyDialectOptions,
): string {
	const sqlType = familyColumnType(col, manifest, options);
	const parts: string[] = [q(col.sqlName)];

	if (isSolePrimaryKeyColumn(col, table) && col.kind === "serial") {
		parts.push("INT NOT NULL AUTO_INCREMENT PRIMARY KEY");
	} else {
		parts.push(sqlType);
		if (isSolePrimaryKeyColumn(col, table)) {
			parts.push("PRIMARY KEY");
		} else {
			if (!col.nullable && col.kind !== "serial") parts.push("NOT NULL");
			if (col.unique) parts.push("UNIQUE");
		}
	}

	if (col.generatedExpression) {
		parts.push(storedGeneratedSql(col.generatedExpression));
	} else {
		const defaultSql = formatDefaultValue(col, dialect);
		if (defaultSql !== null) {
			parts.push(`DEFAULT ${defaultSql}`);
		}
	}

	return parts.join(" ");
}

function checkConstraintName(
	tableSqlName: string,
	columnSqlName: string,
): string {
	return `${tableSqlName}_${columnSqlName}_check`;
}

function checkConstraintClause(
	table: ManifestTable,
	col: ManifestColumn,
): string | undefined {
	if (!col.checkExpression) return undefined;
	return `CONSTRAINT ${q(checkConstraintName(table.sqlName, col.sqlName))} CHECK (${col.checkExpression})`;
}

export function createMysqlFamilyDialect(
	options: MysqlFamilyDialectOptions,
): Dialect {
	const dialect: Dialect = {
		name: options.name,
		supportsReturning: options.name === "mariadb",
		supportsUpdateReturning: false,
		supportsXmax: false,
		quoteIdentifier: q,
		tableRef,
		columnType: (col, manifest) => familyColumnType(col, manifest, options),
		resolveIndexSqlName,
		emitCreateExtensions: () => [],
		emitCreateSchema: () => "",
		emitCreateEnumTypes: () => [],
		emitAddEnumValue: () => null,
		emitDropEnumType: () => null,
		emitCreateTable(table, createOptions = {}) {
			return emitCreateTable(table, createOptions, dialect, options);
		},
		emitDropTable(table) {
			return `DROP TABLE ${tableRef(table)};`;
		},
		emitCreateIndex(table, index, manifest) {
			return emitCreateIndex(table, index, options, manifest);
		},
		emitDropIndex(indexName, tableSqlName) {
			if (tableSqlName) {
				return `DROP INDEX ${q(indexName)} ON ${q(tableSqlName)};`;
			}
			return `DROP INDEX ${q(indexName)};`;
		},
		emitDropConstraint(tableSqlName, constraintName) {
			return `ALTER TABLE ${q(tableSqlName)} DROP CONSTRAINT ${q(constraintName)};`;
		},
		emitAlterTable(table, diff) {
			return emitAlterTable(table, diff, dialect, options);
		},
		emitAlterColumn(table, alter, manifest) {
			return emitAlterColumn(table, alter, manifest, dialect, options);
		},
		emitAddForeignKey,
		emitAddTableForeignKey,
		whereOperators: familyWhereOperators(options),
		placeholder: positionalPlaceholder,
		ilike: (col, _i) => `LOWER(${col}) LIKE LOWER(?)`,
		regex: options.regex,
		insertIgnoreModifier: () => "IGNORE ",
		onConflictDoNothing: () => "",
		upsertConflictSql: options.upsertConflictSql,
		excludedRef: options.excludedRef,
		defaultNowExpression: () => "CURRENT_TIMESTAMP(6)",
		emitCreateMigrationsTable: (ref) =>
			`CREATE TABLE IF NOT EXISTS ${ref} (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(191) NOT NULL UNIQUE, checksum TEXT NOT NULL, down_checksum TEXT, applied_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6))`,
		castToInt: (expr) => expr,
		castToNumeric: (expr) => `CAST(${expr} AS DECIMAL(65,30))`,
		rowToJsonObject(columns, refs, _aliasExpr) {
			const entries: string[] = [];
			for (let i = 0; i < columns.length; i++) {
				const col = columns[i];
				const ref = refs[i];
				if (!col || !ref) continue;
				entries.push(`'${col.sqlName}'`, ref);
			}
			return `JSON_OBJECT(${entries.join(", ")})`;
		},
		jsonBuildObjectExpr(entries) {
			return `JSON_OBJECT(${entries.join(", ")})`;
		},
		jsonAggExpr(expr) {
			return `JSON_ARRAYAGG(${expr})`;
		},
		jsonAggOrderedExpr(expr, orderBy) {
			// MySQL rejects ORDER BY inside JSON_ARRAYAGG. Callers keep that
			// engine on jsonAggExpr and force a LIMIT so the derived table
			// order survives. MariaDB accepts the clause.
			if (options.name === "mysql") {
				return `JSON_ARRAYAGG(${expr})`;
			}
			return `JSON_ARRAYAGG(${expr} ORDER BY ${orderBy})`;
		},
		jsonAggFilterExpr(expr, predicate) {
			// JSON_ARRAYAGG has no FILTER. A failed LEFT JOIN still emits one
			// row, and CASE WHEN … END aggregates that row as a JSON null.
			// That value is not SQL NULL, so COALESCE cannot replace it.
			// Skip the aggregate when nothing matched; the caller's COALESCE
			// then turns the SQL NULL into [].
			return `CASE WHEN COUNT(CASE WHEN ${predicate} THEN 1 END) = 0 THEN NULL ELSE JSON_ARRAYAGG(CASE WHEN ${predicate} THEN ${expr} END) END`;
		},
	};
	return dialect;
}

function familyWhereOperators(options: MysqlFamilyDialectOptions): OperatorMap {
	return {
		equals: (col) => `${col} = ?`,
		contains: (col) => `${col} LIKE ?`,
		startsWith: (col) => `${col} LIKE ?`,
		endsWith: (col) => `${col} LIKE ?`,
		search: options.search,
		gt: (col) => `${col} > ?`,
		gte: (col) => `${col} >= ?`,
		lt: (col) => `${col} < ?`,
		lte: (col) => `${col} <= ?`,
		in: (col) =>
			`${col} IN (SELECT jt.val FROM JSON_TABLE(?, '$[*]' COLUMNS (val VARCHAR(512) PATH '$')) AS jt)`,
		notIn: (col) =>
			`NOT (${col} IN (SELECT jt.val FROM JSON_TABLE(?, '$[*]' COLUMNS (val VARCHAR(512) PATH '$')) AS jt))`,
		isNull: (col) => `${col} IS NULL`,
		isNotNull: (col) => `${col} IS NOT NULL`,
	};
}

function emitCreateTable(
	table: ManifestTable,
	createOptions: CreateTableOptions,
	dialect: Dialect,
	options: MysqlFamilyDialectOptions,
): string {
	const inlineForeignKeys = createOptions.inlineForeignKeys ?? true;
	const manifest = createOptions.manifest;
	const lines: string[] = [];

	for (const col of table.columns) {
		lines.push(`  ${columnDef(col, table, manifest, dialect, options)}`);
	}

	if (table.primaryKey.length > 1) {
		const pkCols = table.primaryKey.map((c) => q(c)).join(", ");
		lines.push(`  PRIMARY KEY (${pkCols})`);
	}

	for (const col of table.columns) {
		const checkSql = checkConstraintClause(table, col);
		if (checkSql) lines.push(`  ${checkSql}`);
	}

	if (inlineForeignKeys) {
		for (const col of table.columns) {
			if (col.kind === "fk" && col.fkTarget) {
				const { tableSql: targetTable, columnSql: targetCol } =
					parseFkTarget(col.fkTarget);
				lines.push(
					`  ${columnFkClause(q, col, q(targetTable), targetCol)}`,
				);
			}
		}
		for (const fk of table.foreignKeys ?? []) {
			lines.push(`  ${tableForeignKeyClause(q, fk, q(fk.targetTable))}`);
		}
	}

	const body = lines.join(",\n");
	return `CREATE TABLE ${tableRef(table)} (\n${body}\n);`;
}

function emitCreateIndex(
	table: ManifestTable,
	index: ManifestIndex,
	options: MysqlFamilyDialectOptions,
	manifest?: Manifest,
): string {
	if (index.whereSql) {
		compileError(
			`Partial indexes are not supported on ${options.unsupportedLabel}`,
			{
				code: QueryErrorCode.unsupported_operation,
			},
		);
	}
	if (
		index.using &&
		index.using !== "btree" &&
		index.using !== "hash" &&
		index.using !== "fulltext"
	) {
		compileError(
			`${options.unsupportedLabel} does not support ${index.using} indexes`,
			{
				code: QueryErrorCode.unsupported_operation,
			},
		);
	}
	const indexName = resolveIndexSqlName(table.sqlName, index);
	const cols = formatIndexKeyList(index, q, {
		formatIdent: (sqlName) =>
			index.using === "fulltext"
				? q(sqlName)
				: mysqlIndexColumnExpr(table, sqlName, manifest, options),
		wrapExpr: (expression) => `(${expression})`,
	});
	if (index.using === "fulltext") {
		return `CREATE FULLTEXT INDEX ${q(indexName)} ON ${tableRef(table)} (${cols});`;
	}
	const unique = index.unique ? "UNIQUE " : "";
	const using =
		index.using && index.using !== "btree"
			? ` USING ${index.using.toUpperCase()}`
			: "";
	return `CREATE ${unique}INDEX ${q(indexName)} ON ${tableRef(table)} (${cols})${using};`;
}

function emitAddForeignKey(table: ManifestTable, col: ManifestColumn): string {
	if (!col.fkTarget) {
		throw schemaError(
			SchemaErrorCode.invalid_column,
			`FK column "${col.sqlName}" is missing fkTarget`,
		);
	}
	const { tableSql: targetTable, columnSql: targetCol } = parseFkTarget(
		col.fkTarget,
	);
	const constraintName =
		col.fkConstraintName ?? `${table.sqlName}_${col.sqlName}_fkey`;
	return `ALTER TABLE ${tableRef(table)} ADD CONSTRAINT ${q(constraintName)} ${columnFkClause(q, col, q(targetTable), targetCol)};`;
}

function emitAddTableForeignKey(
	table: ManifestTable,
	fk: ManifestForeignKey,
): string {
	return `ALTER TABLE ${tableRef(table)} ADD CONSTRAINT ${q(fk.name)} ${tableForeignKeyClause(q, fk, q(fk.targetTable))};`;
}

function emitAlterColumn(
	table: ManifestTable,
	alter: ColumnAlter,
	manifest: Manifest | undefined,
	dialect: Dialect,
	options: MysqlFamilyDialectOptions,
): string[] {
	const stmts: string[] = [];
	const tableName = tableRef(table);
	const colName = q(alter.sqlName);

	const rewritesColumn =
		Boolean(alter.setType) ||
		alter.setNullable !== undefined ||
		alter.setGeneratedExpression !== undefined;
	if (rewritesColumn) {
		const backfillCol = resolveNotNullBackfillColumn(alter, table);
		if (backfillCol) {
			const backfillSql = formatDefaultValue(backfillCol, dialect);
			if (backfillSql !== null) {
				stmts.push(
					`UPDATE ${tableName} SET ${colName} = ${backfillSql} WHERE ${colName} IS NULL;`,
				);
			}
		}
		const source =
			alter.setType ??
			table.columns.find((column) => column.sqlName === alter.sqlName);
		const overrides: ColumnAlterClauseOverrides = {};
		if (alter.setNullable !== undefined) {
			overrides.nullable = alter.setNullable;
		}
		if (alter.setDefault !== undefined) {
			overrides.defaultColumn = alter.setDefault;
		}
		const definition = source
			? columnAlterDefinition(
					source,
					manifest,
					dialect,
					options,
					overrides,
				)
			: alter.setNullable === false
				? "TEXT NOT NULL"
				: "TEXT NULL";
		stmts.push(
			`ALTER TABLE ${tableName} MODIFY COLUMN ${colName} ${definition};`,
		);
	}

	if (alter.setDefault !== undefined) {
		if (alter.setDefault === null) {
			// MODIFY already restates the column without DEFAULT, which
			// clears it. A following DROP DEFAULT is redundant.
			if (!rewritesColumn) {
				stmts.push(
					`ALTER TABLE ${tableName} ALTER COLUMN ${colName} DROP DEFAULT;`,
				);
			}
		} else {
			const defaultSql = formatDefaultValue(alter.setDefault, dialect);
			if (defaultSql !== null) {
				stmts.push(
					`ALTER TABLE ${tableName} ALTER COLUMN ${colName} SET DEFAULT ${defaultSql};`,
				);
			}
		}
	}

	if (alter.dropUniqueConstraint) {
		stmts.push(
			`ALTER TABLE ${tableName} DROP INDEX ${q(alter.dropUniqueConstraint)};`,
		);
	}

	if (alter.setUnique === true) {
		const constraintName = `${table.sqlName}_${alter.sqlName}_key`;
		const indexedCol = mysqlIndexColumnExpr(
			table,
			alter.sqlName,
			manifest,
			options,
		);
		stmts.push(
			`ALTER TABLE ${tableName} ADD UNIQUE INDEX ${q(constraintName)} (${indexedCol});`,
		);
	}

	if (alter.setCheckExpression !== undefined) {
		const constraintName = checkConstraintName(
			table.sqlName,
			alter.sqlName,
		);
		if (alter.dropCheck) {
			const dropKind =
				options.dropCheckKind === "check"
					? "DROP CHECK"
					: "DROP CONSTRAINT";
			stmts.push(
				`ALTER TABLE ${tableName} ${dropKind} ${q(constraintName)};`,
			);
		}
		if (alter.setCheckExpression !== null) {
			stmts.push(
				`ALTER TABLE ${tableName} ADD CONSTRAINT ${q(constraintName)} CHECK (${alter.setCheckExpression});`,
			);
		}
	}

	return stmts;
}

function emitAlterTable(
	table: ManifestTable,
	diff: TableDiff,
	dialect: Dialect,
	options: MysqlFamilyDialectOptions,
): string[] {
	const stmts: string[] = [];
	const manifest = diff.manifest;

	if (diff.renameFromSqlName) {
		stmts.push(
			`ALTER TABLE ${q(diff.renameFromSqlName)} RENAME TO ${q(table.sqlName)};`,
		);
	}

	if (diff.renameIndexes) {
		for (const rename of diff.renameIndexes) {
			stmts.push(
				`ALTER TABLE ${q(table.sqlName)} RENAME INDEX ${q(rename.from)} TO ${q(rename.to)};`,
			);
		}
	}

	if (diff.fkChanges) {
		for (const change of diff.fkChanges) {
			if (change.drop) {
				stmts.push(
					`ALTER TABLE ${tableRef(table)} DROP FOREIGN KEY ${q(change.drop)};`,
				);
			}
		}
	}

	if (diff.dropIndexes) {
		for (const indexName of diff.dropIndexes) {
			stmts.push(
				table.sqlName
					? `DROP INDEX ${q(indexName)} ON ${q(table.sqlName)};`
					: `DROP INDEX ${q(indexName)};`,
			);
		}
	}

	if (diff.dropColumns) {
		for (const col of diff.dropColumns) {
			stmts.push(`ALTER TABLE ${tableRef(table)} DROP COLUMN ${q(col)};`);
		}
	}

	if (diff.renameColumns) {
		for (const { from, to } of diff.renameColumns) {
			const nextCol = table.columns.find((c) => c.sqlName === to);
			const definition = nextCol
				? columnAlterDefinition(nextCol, manifest, dialect, options)
				: "TEXT NULL";
			stmts.push(
				`ALTER TABLE ${tableRef(table)} CHANGE COLUMN ${q(from)} ${q(to)} ${definition};`,
			);
		}
	}

	if (diff.addColumns) {
		for (const col of diff.addColumns) {
			stmts.push(
				`ALTER TABLE ${tableRef(table)} ADD COLUMN ${columnDef(col, table, manifest, dialect, options)};`,
			);
			const checkSql = checkConstraintClause(table, col);
			if (checkSql) {
				stmts.push(`ALTER TABLE ${tableRef(table)} ADD ${checkSql};`);
			}
		}
	}

	if (diff.alterColumns) {
		for (const alter of diff.alterColumns) {
			stmts.push(
				...emitAlterColumn(table, alter, manifest, dialect, options),
			);
		}
	}

	if (diff.addIndexes) {
		for (const index of diff.addIndexes) {
			stmts.push(emitCreateIndex(table, index, options, manifest));
		}
	}

	if (diff.fkChanges) {
		for (const change of diff.fkChanges) {
			if (change.add) {
				const sql = emitFkChangeAdd(
					table,
					change,
					(col) => emitAddForeignKey(table, col),
					(fk) => emitAddTableForeignKey(table, fk),
				);
				if (sql) stmts.push(sql);
			}
		}
	}

	return stmts;
}
