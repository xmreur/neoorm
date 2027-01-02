import { getColumnTypeOrThrow } from "../plugins/registry.js";
import { compileError } from "../runtime/compile-error.js";
import { QueryErrorCode } from "../runtime/error-codes.js";
import {
	SQLITE_UNSUPPORTED_COLUMN_KINDS,
	sqliteUnsupportedColumnKindMessage,
} from "./column-kind-support.js";
import {
	columnFkClause,
	findFkReferencedColumn,
	parseFkTarget,
	tableForeignKeyClause,
} from "./fk.js";
import { storedGeneratedSql } from "./generated-column.js";
import { numberedPlaceholder } from "./placeholders.js";
import { resolveIndexSqlName } from "./postgres.js";
import {
	formatIndexKeyList,
	isSolePrimaryKeyColumn,
	quoteIdentifier as q,
	resolveNotNullBackfillColumn,
	tableRef,
} from "./shared.js";
import type {
	ColumnAlter,
	CreateTableOptions,
	Dialect,
	Manifest,
	ManifestColumn,
	ManifestForeignKey,
	ManifestIndex,
	ManifestTable,
	OperatorMap,
	TableDiff,
} from "./types.js";

const SQLITE_INTEGER_TYPES = new Set(["int", "serial"]);
const SQLITE_REAL_TYPES = new Set(["real", "double"]);
const SQLITE_TEXT_TYPES = new Set([
	"id",
	"text",
	"uuid",
	"json",
	"jsonb",
	"decimal",
	"textArray",
	"intArray",
	"uuidArray",
	"enumArray",
	"citext",
	"tsvector",
	"enum",
	"timestamp",
	"date",
	"time",
	"interval",
	"inet",
	"cidr",
	"xml",
	"money",
]);

export function sqliteColumnType(
	col: ManifestColumn,
	manifest?: Manifest,
): string {
	if (col.storageSqlType) {
		return col.storageSqlType;
	}

	if (col.kind === "fk" && manifest) {
		const targetCol = findFkReferencedColumn(col, manifest);
		if (targetCol && targetCol !== col) {
			return sqliteColumnType(targetCol, manifest);
		}
	}

	if (col.kind === "fk") {
		return "TEXT";
	}

	if (SQLITE_UNSUPPORTED_COLUMN_KINDS.has(col.kind)) {
		throw compileError(sqliteUnsupportedColumnKindMessage(col.kind), {
			code: QueryErrorCode.unsupported_operation,
		});
	}

	if (SQLITE_INTEGER_TYPES.has(col.kind)) {
		return "INTEGER";
	}
	if (SQLITE_REAL_TYPES.has(col.kind)) {
		return "REAL";
	}
	if (SQLITE_TEXT_TYPES.has(col.kind)) {
		return "TEXT";
	}
	if (col.kind === "bool") {
		return "BOOLEAN";
	}
	if (col.kind === "bytea") {
		return "BLOB";
	}
	return "TEXT";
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
		? `'${col.defaultValue.replace(/'/g, "''")}'`
		: String(col.defaultValue);
}

function columnDef(
	col: ManifestColumn,
	table: ManifestTable,
	manifest: Manifest | undefined,
	dialect: Dialect,
): string {
	const sqlType = sqliteColumnType(col, manifest);
	const parts: string[] = [];

	if (isSolePrimaryKeyColumn(col, table)) {
		if (col.kind === "serial") {
			parts.push(q(col.sqlName), "INTEGER PRIMARY KEY AUTOINCREMENT");
		} else {
			parts.push(q(col.sqlName), sqlType, "PRIMARY KEY");
		}
	} else {
		parts.push(q(col.sqlName), sqlType);
		if (!col.nullable) parts.push("NOT NULL");
		if (col.unique) parts.push("UNIQUE");
	}

	if (col.generatedExpression) {
		parts.push(storedGeneratedSql(col.generatedExpression));
	} else {
		const defaultSql = formatDefaultValue(col, dialect);
		if (defaultSql !== null) {
			parts.push(`DEFAULT ${defaultSql}`);
		}
	}

	if (col.checkExpression) {
		parts.push(`CHECK (${col.checkExpression})`);
	}

	return parts.join(" ");
}

function emitCreateTable(
	table: ManifestTable,
	options: CreateTableOptions = {},
): string {
	const inlineForeignKeys = options.inlineForeignKeys ?? true;
	const manifest = options.manifest;
	const lines: string[] = [];

	for (const col of table.columns) {
		lines.push(`  ${columnDef(col, table, manifest, sqliteDialect)}`);
	}

	if (table.primaryKey.length > 1) {
		const pkCols = table.primaryKey.map((c) => q(c)).join(", ");
		lines.push(`  PRIMARY KEY (${pkCols})`);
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

function emitDropTable(table: ManifestTable): string {
	return `DROP TABLE ${tableRef(table)};`;
}

function emitCreateIndex(table: ManifestTable, index: ManifestIndex): string {
	if (index.using && index.using !== "btree") {
		compileError(`SQLite does not support ${index.using} indexes`, {
			code: QueryErrorCode.unsupported_operation,
		});
	}
	const indexName = resolveIndexSqlName(table.sqlName, index);
	const cols = formatIndexKeyList(index, q);
	const unique = index.unique ? "UNIQUE " : "";
	const where = index.whereSql ? ` WHERE ${index.whereSql}` : "";
	return `CREATE ${unique}INDEX ${q(indexName)} ON ${tableRef(table)} (${cols})${where};`;
}

function emitDropIndex(indexName: string, _tableSqlName?: string): string {
	return `DROP INDEX IF EXISTS ${q(indexName)};`;
}

function emitDropConstraint(
	_tableSqlName: string,
	_constraintName: string,
): string {
	return "";
}

function emitAddForeignKey(
	_table: ManifestTable,
	_col: ManifestColumn,
): string {
	return "";
}

function emitAddTableForeignKey(
	_table: ManifestTable,
	_fk: ManifestForeignKey,
): string {
	return "";
}

function rebuildColumnCopyNames(diff: TableDiff): Array<{
	newName: string;
	oldName: string;
	backfillSql: string | null;
}> {
	const addCols = new Set(diff.addColumns?.map((col) => col.sqlName) ?? []);
	const renames = new Map(
		(diff.renameColumns ?? []).map((rename) => [rename.to, rename.from]),
	);
	const altersByName = new Map(
		(diff.alterColumns ?? []).map((alter) => [alter.sqlName, alter]),
	);
	const copyCols: Array<{
		newName: string;
		oldName: string;
		backfillSql: string | null;
	}> = [];
	for (const col of diff.table.columns) {
		if (addCols.has(col.sqlName)) continue;
		if (col.generatedExpression) continue;
		const alter = altersByName.get(col.sqlName);
		const backfillCol = alter
			? resolveNotNullBackfillColumn(alter, diff.table)
			: null;
		const backfillSql = backfillCol
			? formatDefaultValue(backfillCol, sqliteDialect)
			: null;
		copyCols.push({
			newName: col.sqlName,
			oldName: renames.get(col.sqlName) ?? col.sqlName,
			backfillSql,
		});
	}
	return copyCols;
}

function emitRebuildSql(table: ManifestTable, diff: TableDiff): string[] {
	const newTableName = `__neoorm_${table.sqlName}_new`;
	const manifest = diff.manifest;

	const stmts: string[] = ["PRAGMA foreign_keys = OFF"];
	stmts.push(
		emitCreateTable(
			{ ...table, sqlName: newTableName },
			manifest
				? { inlineForeignKeys: true, manifest }
				: { inlineForeignKeys: true },
		),
	);

	const source = diff.renameFromSqlName
		? { ...table, sqlName: diff.renameFromSqlName }
		: table;
	const copyCols = rebuildColumnCopyNames(diff);
	if (copyCols.length > 0) {
		const insertCols = copyCols.map((col) => q(col.newName)).join(", ");
		const selectCols = copyCols
			.map((col) =>
				col.backfillSql !== null
					? `COALESCE(${q(col.oldName)}, ${col.backfillSql})`
					: q(col.oldName),
			)
			.join(", ");
		stmts.push(
			`INSERT INTO ${q(newTableName)} (${insertCols}) SELECT ${selectCols} FROM ${tableRef(source)};`,
		);
	}

	stmts.push(`DROP TABLE ${tableRef(source)};`);
	stmts.push(`ALTER TABLE ${q(newTableName)} RENAME TO ${q(table.sqlName)};`);

	for (const index of table.indexes) {
		stmts.push(
			emitCreateIndex({ ...table, sqlName: table.sqlName }, index),
		);
	}

	stmts.push("PRAGMA foreign_keys = ON");
	return stmts;
}

function emitAlterTable(table: ManifestTable, diff: TableDiff): string[] {
	const needsRebuild =
		(diff.alterColumns?.length ?? 0) > 0 ||
		(diff.fkChanges?.some((change) => change.add || change.drop) ?? false);

	if (needsRebuild) {
		return emitRebuildSql(table, diff);
	}

	const stmts: string[] = [];

	if (diff.renameFromSqlName) {
		stmts.push(
			`ALTER TABLE ${tableRef({ ...table, sqlName: diff.renameFromSqlName })} RENAME TO ${q(table.sqlName)};`,
		);
	}

	if (diff.renameIndexes) {
		for (const rename of diff.renameIndexes) {
			stmts.push(emitDropIndex(rename.from));
			stmts.push(emitCreateIndex(table, rename.index));
		}
	}

	if (diff.dropColumns) {
		for (const col of diff.dropColumns) {
			stmts.push(`ALTER TABLE ${tableRef(table)} DROP COLUMN ${q(col)};`);
		}
	}

	if (diff.renameColumns) {
		for (const { from, to } of diff.renameColumns) {
			stmts.push(
				`ALTER TABLE ${tableRef(table)} RENAME COLUMN ${q(from)} TO ${q(to)};`,
			);
		}
	}

	if (diff.addColumns) {
		for (const col of diff.addColumns) {
			stmts.push(
				`ALTER TABLE ${tableRef(table)} ADD COLUMN ${columnDef(col, table, diff.manifest, sqliteDialect)};`,
			);
		}
	}

	if (diff.dropIndexes) {
		for (const indexName of diff.dropIndexes) {
			stmts.push(emitDropIndex(indexName));
		}
	}

	if (diff.addIndexes) {
		for (const index of diff.addIndexes) {
			stmts.push(emitCreateIndex(table, index));
		}
	}

	return stmts;
}

function emitAlterColumn(
	table: ManifestTable,
	alter: ColumnAlter,
	manifest?: Manifest,
): string[] {
	const diff: TableDiff = {
		table,
		alterColumns: [alter],
		...(manifest ? { manifest } : {}),
	};
	return emitRebuildSql(table, diff);
}

const whereOperators: OperatorMap = {
	equals: (col, i) => `${col} = $${i}`,
	contains: (col, i) => `${col} LIKE $${i}`,
	startsWith: (col, i) => `${col} LIKE $${i}`,
	endsWith: (col, i) => `${col} LIKE $${i}`,
	search: (col, i) => `${col} REGEXP $${i}`,
	gt: (col, i) => `${col} > $${i}`,
	gte: (col, i) => `${col} >= $${i}`,
	lt: (col, i) => `${col} < $${i}`,
	lte: (col, i) => `${col} <= $${i}`,
	in: (col, i) => `${col} IN (SELECT value FROM json_each($${i}))`,
	notIn: (col, i) => `NOT (${col} IN (SELECT value FROM json_each($${i})))`,
	isNull: (col) => `${col} IS NULL`,
	isNotNull: (col) => `${col} IS NOT NULL`,
};

export const sqliteDialect: Dialect = {
	name: "sqlite",
	supportsReturning: true,
	supportsUpdateReturning: true,
	supportsXmax: false,
	quoteIdentifier: q,
	tableRef: (table) => q(table.sqlName),
	columnType: sqliteColumnType,
	resolveIndexSqlName,
	emitCreateExtensions: () => [],
	emitCreateSchema: () => "",
	emitCreateEnumTypes: () => [],
	emitAddEnumValue: () => null,
	emitDropEnumType: () => null,
	emitCreateTable,
	emitDropTable,
	emitCreateIndex,
	emitDropIndex,
	emitDropConstraint,
	emitAlterTable,
	emitAlterColumn,
	emitAddForeignKey,
	emitAddTableForeignKey,
	whereOperators,
	placeholder: numberedPlaceholder,
	ilike: (col, i) => `LOWER(${col}) LIKE LOWER($${i})`,
	regex: (col, i, insensitive) =>
		insensitive ? `regexp_i($${i}, ${col})` : `${col} REGEXP $${i}`,
	insertIgnoreModifier: () => "",
	onConflictDoNothing: () => "ON CONFLICT DO NOTHING",
	upsertConflictSql: (conflictCols, setClauses, conflictWhere) =>
		conflictWhere
			? `ON CONFLICT (${conflictCols}) WHERE ${conflictWhere} DO UPDATE SET ${setClauses}`
			: `ON CONFLICT (${conflictCols}) DO UPDATE SET ${setClauses}`,
	excludedRef: (quotedCol) => `excluded.${quotedCol}`,
	defaultNowExpression: () => "CURRENT_TIMESTAMP",
	emitCreateMigrationsTable: (ref) =>
		`CREATE TABLE IF NOT EXISTS ${ref} (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, checksum TEXT NOT NULL, down_checksum TEXT, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
	castToInt: (expr) => expr,
	castToNumeric: (expr) => `CAST(${expr} AS NUMERIC)`,
	rowToJsonObject(columns, refs, _aliasExpr) {
		const entries: string[] = [];
		for (let i = 0; i < columns.length; i++) {
			const col = columns[i];
			const ref = refs[i];
			if (!col || !ref) continue;
			entries.push(`'${col.sqlName}'`, ref);
		}
		return `json_object(${entries.join(", ")})`;
	},
	jsonBuildObjectExpr(entries) {
		return `json_object(${entries.join(", ")})`;
	},
	jsonAggExpr(expr) {
		return `json_group_array(json(${expr}))`;
	},
	jsonAggOrderedExpr(expr, orderBy) {
		return `json_group_array(json(${expr}) ORDER BY ${orderBy})`;
	},
	jsonAggFilterExpr(expr, predicate) {
		return `json_group_array(json(${expr})) FILTER (WHERE ${predicate})`;
	},
};
