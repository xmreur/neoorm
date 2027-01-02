import { getColumnTypeOrThrow } from "../plugins/registry.js";
import { compileError } from "../runtime/compile-error.js";
import { schemaError } from "../runtime/error-builders.js";
import { QueryErrorCode, SchemaErrorCode } from "../runtime/error-codes.js";
import {
	columnFkClause,
	emitFkChangeAdd,
	findFkReferencedColumn,
	parseFkTarget,
	tableForeignKeyClause,
} from "./fk.js";
import { storedGeneratedSql } from "./generated-column.js";
import { numberedPlaceholder } from "./placeholders.js";
import {
	formatIndexKeyList,
	indexUsingClause,
	indexWithClause,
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

export const DEFAULT_PG_SCHEMA = "public";

export function validatePgSchemaName(schema: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
		throw schemaError(
			SchemaErrorCode.invalid_config,
			`Invalid PostgreSQL schema name "${schema}". Use an unquoted identifier such as public or tenant_123.`,
		);
	}
	return schema;
}

export function resolvePgSchemaName(schema: string | undefined): string {
	return validatePgSchemaName(schema ?? DEFAULT_PG_SCHEMA);
}

export function quoteQualifiedIdentifier(
	schema: string | undefined,
	name: string,
): string {
	const resolved = resolvePgSchemaName(schema);
	return `${q(resolved)}.${q(name)}`;
}

export { quoteIdentifier, tableRef } from "./shared.js";

function sameSchemaRef(table: ManifestTable, sqlName: string): string {
	return table.schemaName && table.schemaName !== DEFAULT_PG_SCHEMA
		? quoteQualifiedIdentifier(table.schemaName, sqlName)
		: q(sqlName);
}

export function applySchemaToManifest(
	manifest: Manifest,
	schema: string | undefined,
): Manifest {
	const schemaName = resolvePgSchemaName(schema);
	if (schemaName === DEFAULT_PG_SCHEMA) {
		return manifest;
	}

	return {
		...manifest,
		tables: Object.fromEntries(
			Object.entries(manifest.tables).map(([accessor, table]) => [
				accessor,
				{ ...table, schemaName },
			]),
		),
	};
}

const whereOperators: OperatorMap = {
	equals: (col, i) => `${col} = $${i}`,
	contains: (col, i) => `${col} LIKE $${i}`,
	startsWith: (col, i) => `${col} LIKE $${i}`,
	endsWith: (col, i) => `${col} LIKE $${i}`,
	search: (col, i) => `${col} ~ $${i}`,
	gt: (col, i) => `${col} > $${i}`,
	gte: (col, i) => `${col} >= $${i}`,
	lt: (col, i) => `${col} < $${i}`,
	lte: (col, i) => `${col} <= $${i}`,
	in: (col, i) => `${col} = ANY($${i})`,
	notIn: (col, i) => `NOT (${col} = ANY($${i}))`,
	isNull: (col) => `${col} IS NULL`,
	isNotNull: (col) => `${col} IS NOT NULL`,
};

function columnType(col: ManifestColumn, manifest?: Manifest): string {
	return resolveColumnSqlType(col, manifest);
}

export function resolveColumnSqlType(
	col: ManifestColumn,
	manifest?: Manifest,
): string {
	if (col.storageSqlType) {
		return col.storageSqlType;
	}

	if (col.kind === "fk" && manifest) {
		const targetCol = findFkReferencedColumn(col, manifest);
		if (targetCol && targetCol !== col) {
			return resolveColumnSqlType(targetCol, manifest);
		}
	}

	if (col.kind === "fk") {
		return "TEXT";
	}

	return getColumnTypeOrThrow(col.kind).columnType(col);
}

export function pgStorageSqlType(
	dataType: string,
	udtName: string,
	characterMaximumLength?: number | null,
): string {
	if (udtName === "uuid") {
		return "UUID";
	}
	switch (dataType) {
		case "boolean":
			return "BOOLEAN";
		case "integer":
		case "smallint":
			return "INTEGER";
		case "bigint":
			return "BIGINT";
		case "timestamp with time zone":
			return "TIMESTAMPTZ";
		case "timestamp without time zone":
			return "TIMESTAMP";
		case "character varying":
			if (
				characterMaximumLength !== undefined &&
				characterMaximumLength !== null
			) {
				return `VARCHAR(${characterMaximumLength})`;
			}
			return "TEXT";
		case "text":
			return "TEXT";
		case "json":
			return "JSON";
		case "jsonb":
			return "JSONB";
		case "numeric":
			return "NUMERIC";
		case "real":
			return "REAL";
		case "double precision":
			return "DOUBLE PRECISION";
		case "date":
			return "DATE";
		case "time without time zone":
		case "time with time zone":
			return "TIME";
		case "interval":
			return "INTERVAL";
		case "inet":
			return "INET";
		case "cidr":
			return "CIDR";
		case "xml":
			return "XML";
		case "money":
			return "MONEY";
		case "bytea":
			return "BYTEA";
		case "ARRAY":
			if (udtName === "_text") {
				return "TEXT[]";
			}
			if (udtName === "_int4") {
				return "INTEGER[]";
			}
			if (udtName === "_uuid") {
				return "UUID[]";
			}
			if (udtName.startsWith("_")) {
				return `${udtName.slice(1)}[]`;
			}
			return "TEXT[]";
		default:
			if (udtName === "citext") {
				return "CITEXT";
			}
			return udtName.toUpperCase();
	}
}

function columnTypeSql(
	col: ManifestColumn,
	table: ManifestTable,
	manifest?: Manifest,
): string {
	const native = col.typeOptions?.nativeTypeName;
	if (
		(col.kind === "enum" || col.kind === "enumArray") &&
		typeof native === "string" &&
		table.schemaName &&
		table.schemaName !== DEFAULT_PG_SCHEMA
	) {
		const qualified = quoteQualifiedIdentifier(table.schemaName, native);
		return col.kind === "enumArray" ? `${qualified}[]` : qualified;
	}
	return columnType(col, manifest);
}

function columnDef(
	col: ManifestColumn,
	table: ManifestTable,
	manifest?: Manifest,
): string {
	const parts = [q(col.sqlName), columnTypeSql(col, table, manifest)];

	if (isSolePrimaryKeyColumn(col, table)) {
		parts.push("PRIMARY KEY");
	} else {
		if (!col.nullable) parts.push("NOT NULL");
		if (col.unique) parts.push("UNIQUE");
	}

	if (col.generatedExpression) {
		parts.push(storedGeneratedSql(col.generatedExpression));
	} else {
		const defaultSql = formatDefaultValue(col);
		if (defaultSql !== null) {
			parts.push(`DEFAULT ${defaultSql}`);
		}
	}

	if (col.checkExpression) {
		parts.push(`CHECK (${col.checkExpression})`);
	}

	return parts.join(" ");
}

function formatDefaultValue(col: ManifestColumn): string | null {
	if (col.defaultNow) {
		return defaultNowExpression();
	}
	if (col.defaultValue === undefined) {
		return null;
	}

	const plugin = getColumnTypeOrThrow(col.kind);
	if (plugin.formatDefault) {
		return plugin.formatDefault(col, col.defaultValue, postgresDialect);
	}

	return typeof col.defaultValue === "string"
		? `'${col.defaultValue.replace(/'/g, "''")}'`
		: String(col.defaultValue);
}

function defaultNowExpression(): string {
	return "NOW()";
}

export function typeCastUsing(
	sqlName: string,
	fromType: string,
	toType: string,
): string | undefined {
	const col = q(sqlName);
	const from = fromType.toUpperCase();
	const to = toType.toUpperCase();
	if (from === to) {
		return undefined;
	}
	if (from === "TEXT" && to === "UUID") {
		return `${col}::uuid`;
	}
	if (from === "UUID" && to === "TEXT") {
		return `${col}::text`;
	}
	if (from === "INTEGER" && to === "TEXT") {
		return `${col}::text`;
	}
	if (from === "TEXT" && to === "INTEGER") {
		return `${col}::integer`;
	}
	if (from === "BOOLEAN" && to === "TEXT") {
		return `${col}::text`;
	}
	if (from === "TEXT" && to === "BOOLEAN") {
		return `${col}::boolean`;
	}
	if (
		(from === "TIMESTAMP WITH TIME ZONE" || from === "TIMESTAMPTZ") &&
		(to === "TIMESTAMP WITHOUT TIME ZONE" || to === "TIMESTAMP")
	) {
		return `${col}::timestamp`;
	}
	if (
		(from === "TIMESTAMP WITHOUT TIME ZONE" || from === "TIMESTAMP") &&
		(to === "TIMESTAMP WITH TIME ZONE" || to === "TIMESTAMPTZ")
	) {
		return `${col}::timestamptz`;
	}
	if (from === "TEXT" && (to === "JSONB" || to === "JSON")) {
		return `${col}::${to.toLowerCase()}`;
	}
	if ((from === "JSONB" || from === "JSON") && to === "TEXT") {
		return `${col}::text`;
	}
	if (from === "TEXT" && to.startsWith("NUMERIC")) {
		return `${col}::numeric`;
	}
	if (from.startsWith("NUMERIC") && to === "TEXT") {
		return `${col}::text`;
	}
	return undefined;
}

function parseVarcharLength(type: string): number | undefined {
	const match = /^VARCHAR\((\d+)\)$/i.exec(type.trim());
	return match ? Number(match[1]) : undefined;
}

function normalizeSqlType(type: string): string {
	return type.trim().toUpperCase();
}

/** Whether Postgres can alter a column type without explicit USING and without data-loss risk. */
export function canAutoCastType(fromType: string, toType: string): boolean {
	const from = normalizeSqlType(fromType);
	const to = normalizeSqlType(toType);
	if (from === to) {
		return true;
	}
	if (typeCastUsing("x", fromType, toType) !== undefined) {
		return true;
	}

	const fromLen = parseVarcharLength(from);
	const toLen = parseVarcharLength(to);

	if (fromLen !== undefined && to === "TEXT") {
		return true;
	}
	if (fromLen !== undefined && toLen !== undefined && toLen >= fromLen) {
		return true;
	}
	if (from === "TEXT" && toLen !== undefined) {
		return false;
	}
	if (fromLen !== undefined && toLen !== undefined && toLen < fromLen) {
		return false;
	}

	return false;
}

export function resolveIndexSqlName(
	tableSqlName: string,
	index: ManifestIndex,
): string {
	if (index.sqlName) {
		return index.sqlName;
	}
	const suffix = index.unique ? "_key" : "_idx";
	return `${tableSqlName}_${index.name}${suffix}`;
}

export function resolveFkConstraintName(
	tableSqlName: string,
	columnSqlName: string,
): string {
	return `${tableSqlName}_${columnSqlName}_fkey`;
}

export function resolveUniqueConstraintName(
	tableSqlName: string,
	columnSqlName: string,
): string {
	return `${tableSqlName}_${columnSqlName}_key`;
}

function emitCreateExtensions(extensions: readonly string[]): string[] {
	return extensions.map((ext) => `CREATE EXTENSION IF NOT EXISTS ${q(ext)};`);
}

function enumLiteral(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

function qualifyPgName(schemaName: string | undefined, name: string): string {
	if (!schemaName || schemaName === DEFAULT_PG_SCHEMA) return q(name);
	return quoteQualifiedIdentifier(schemaName, name);
}

export function emitCreateEnumTypes(
	enumTypes: Record<string, { values: readonly string[] }>,
	schemaName?: string,
): string[] {
	return Object.entries(enumTypes).map(([name, definition]) => {
		const quotedValues = definition.values.map(enumLiteral).join(", ");
		return `CREATE TYPE ${qualifyPgName(schemaName, name)} AS ENUM (${quotedValues});`;
	});
}

export function emitAddEnumValue(
	typeName: string,
	value: string,
	schemaName?: string,
): string {
	return `ALTER TYPE ${qualifyPgName(schemaName, typeName)} ADD VALUE ${enumLiteral(value)};`;
}

export function emitDropEnumType(
	typeName: string,
	schemaName?: string,
): string {
	return `DROP TYPE ${qualifyPgName(schemaName, typeName)};`;
}

export function emitCreateSchema(schema: string | undefined): string {
	return `CREATE SCHEMA IF NOT EXISTS ${q(resolvePgSchemaName(schema))};`;
}

function emitCreateTable(
	table: ManifestTable,
	options: CreateTableOptions = {},
): string {
	const inlineForeignKeys = options.inlineForeignKeys ?? true;
	const manifest = options.manifest;
	const lines: string[] = [];

	for (const col of table.columns) {
		lines.push(`  ${columnDef(col, table, manifest)}`);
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
					`  ${columnFkClause(q, col, sameSchemaRef(table, targetTable), targetCol)}`,
				);
			}
		}
		for (const fk of table.foreignKeys ?? []) {
			lines.push(
				`  ${tableForeignKeyClause(q, fk, sameSchemaRef(table, fk.targetTable))}`,
			);
		}
	}

	const body = lines.join(",\n");
	return `CREATE TABLE ${tableRef(table)} (\n${body}\n);`;
}

function emitDropTable(table: ManifestTable): string {
	return `DROP TABLE ${tableRef(table)};`;
}

function emitCreateIndex(table: ManifestTable, index: ManifestIndex): string {
	if (index.using === "fulltext") {
		compileError("PostgreSQL does not support fulltext indexes", {
			code: QueryErrorCode.unsupported_operation,
		});
	}
	const indexName = resolveIndexSqlName(table.sqlName, index);
	const cols = formatIndexKeyList(index, q);
	const unique = index.unique ? "UNIQUE " : "";
	const using = indexUsingClause(index);
	const withClause = indexWithClause(index);
	const where = index.whereSql ? ` WHERE ${index.whereSql}` : "";
	return `CREATE ${unique}INDEX ${q(indexName)} ON ${tableRef(table)}${using} (${cols})${withClause}${where};`;
}

function emitDropIndex(
	indexName: string,
	_tableSqlName?: string,
	schemaName?: string,
): string {
	return `DROP INDEX IF EXISTS ${qualifyPgName(schemaName, indexName)};`;
}

function emitDropConstraint(
	tableSqlName: string,
	constraintName: string,
): string {
	return `ALTER TABLE ${q(tableSqlName)} DROP CONSTRAINT ${q(constraintName)};`;
}

function emitDropTableConstraint(
	table: ManifestTable,
	constraintName: string,
): string {
	return `ALTER TABLE ${tableRef(table)} DROP CONSTRAINT ${q(constraintName)};`;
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
		col.fkConstraintName ??
		resolveFkConstraintName(table.sqlName, col.sqlName);
	return `ALTER TABLE ${tableRef(table)} ADD CONSTRAINT ${q(constraintName)} ${columnFkClause(q, col, sameSchemaRef(table, targetTable), targetCol)};`;
}

function emitAddTableForeignKey(
	table: ManifestTable,
	fk: ManifestForeignKey,
): string {
	return `ALTER TABLE ${tableRef(table)} ADD CONSTRAINT ${q(fk.name)} ${tableForeignKeyClause(q, fk, sameSchemaRef(table, fk.targetTable))};`;
}

function indexReferencesColumn(index: ManifestIndex, sqlName: string): boolean {
	if (index.columns.includes(sqlName)) return true;
	return index.keys?.some((key) => key.sqlName === sqlName) ?? false;
}

function emitAlterColumn(
	table: ManifestTable,
	alter: ColumnAlter,
	manifest?: Manifest,
): string[] {
	const stmts: string[] = [];
	const tableName = tableRef(table);
	const colName = q(alter.sqlName);

	if (typeof alter.setGeneratedExpression === "string") {
		const col = table.columns.find(
			(column) => column.sqlName === alter.sqlName,
		);
		if (!col) {
			return stmts;
		}
		const replaced = [
			`ALTER TABLE ${tableName} DROP COLUMN ${colName};`,
			`ALTER TABLE ${tableName} ADD COLUMN ${columnDef(col, table, manifest)};`,
		];
		for (const index of table.indexes) {
			if (!indexReferencesColumn(index, alter.sqlName)) continue;
			replaced.push(emitCreateIndex(table, index));
		}
		return replaced;
	}

	if (alter.setGeneratedExpression === null) {
		stmts.push(
			`ALTER TABLE ${tableName} ALTER COLUMN ${colName} DROP EXPRESSION;`,
		);
	}

	if (alter.setType) {
		const typeSql = columnTypeSql(alter.setType, table, manifest);
		const using =
			alter.fromSqlType !== undefined
				? typeCastUsing(alter.sqlName, alter.fromSqlType, typeSql)
				: undefined;
		const usingClause = using ? ` USING ${using}` : "";
		stmts.push(
			`ALTER TABLE ${tableName} ALTER COLUMN ${colName} TYPE ${typeSql}${usingClause};`,
		);
	}

	if (alter.setNullable !== undefined) {
		const backfillCol = resolveNotNullBackfillColumn(alter, table);
		if (backfillCol) {
			const backfillSql = formatDefaultValue(backfillCol);
			if (backfillSql !== null) {
				stmts.push(
					`UPDATE ${tableName} SET ${colName} = ${backfillSql} WHERE ${colName} IS NULL;`,
				);
			}
		}
		stmts.push(
			alter.setNullable
				? `ALTER TABLE ${tableName} ALTER COLUMN ${colName} DROP NOT NULL;`
				: `ALTER TABLE ${tableName} ALTER COLUMN ${colName} SET NOT NULL;`,
		);
	}

	if (alter.setDefault !== undefined) {
		if (alter.setDefault === null) {
			stmts.push(
				`ALTER TABLE ${tableName} ALTER COLUMN ${colName} DROP DEFAULT;`,
			);
		} else {
			const defaultSql = formatDefaultValue(alter.setDefault);
			if (defaultSql !== null) {
				stmts.push(
					`ALTER TABLE ${tableName} ALTER COLUMN ${colName} SET DEFAULT ${defaultSql};`,
				);
			}
		}
	}

	if (alter.dropUniqueConstraint) {
		stmts.push(emitDropTableConstraint(table, alter.dropUniqueConstraint));
	}

	if (alter.setUnique === true) {
		const constraintName = resolveUniqueConstraintName(
			table.sqlName,
			alter.sqlName,
		);
		stmts.push(
			`ALTER TABLE ${tableName} ADD CONSTRAINT ${q(constraintName)} UNIQUE (${colName});`,
		);
	}

	if (alter.setCheckExpression !== undefined) {
		const constraintName = `${table.sqlName}_${alter.sqlName}_check`;
		stmts.push(
			`ALTER TABLE ${tableName} DROP CONSTRAINT IF EXISTS ${q(constraintName)};`,
		);
		if (alter.setCheckExpression !== null) {
			stmts.push(
				`ALTER TABLE ${tableName} ADD CONSTRAINT ${q(constraintName)} CHECK (${alter.setCheckExpression});`,
			);
		}
	}

	return stmts;
}

function emitAlterTable(table: ManifestTable, diff: TableDiff): string[] {
	const stmts: string[] = [];
	const manifest = diff.manifest;

	if (diff.moveFromSchema) {
		const currentName = diff.renameFromSqlName ?? table.sqlName;
		stmts.push(
			`ALTER TABLE ${quoteQualifiedIdentifier(diff.moveFromSchema, currentName)} SET SCHEMA ${q(resolvePgSchemaName(table.schemaName))};`,
		);
	}

	if (diff.renameFromSqlName) {
		stmts.push(
			`ALTER TABLE ${tableRef({ ...table, sqlName: diff.renameFromSqlName })} RENAME TO ${q(table.sqlName)};`,
		);
	}

	if (diff.renameIndexes) {
		for (const rename of diff.renameIndexes) {
			stmts.push(
				`ALTER INDEX ${sameSchemaRef(table, rename.from)} RENAME TO ${q(rename.to)};`,
			);
		}
	}

	if (diff.fkChanges) {
		for (const change of diff.fkChanges) {
			if (change.drop) {
				stmts.push(emitDropTableConstraint(table, change.drop));
			}
		}
	}

	if (diff.dropIndexes) {
		for (const indexName of diff.dropIndexes) {
			stmts.push(
				emitDropIndex(indexName, table.sqlName, table.schemaName),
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
			stmts.push(
				`ALTER TABLE ${tableRef(table)} RENAME COLUMN ${q(from)} TO ${q(to)};`,
			);
		}
	}

	if (diff.addColumns) {
		for (const col of diff.addColumns) {
			stmts.push(
				`ALTER TABLE ${tableRef(table)} ADD COLUMN ${columnDef(col, table, manifest)};`,
			);
		}
	}

	if (diff.alterColumns) {
		for (const alter of diff.alterColumns) {
			stmts.push(...emitAlterColumn(table, alter, manifest));
		}
	}

	if (diff.addIndexes) {
		for (const index of diff.addIndexes) {
			stmts.push(emitCreateIndex(table, index));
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

export const postgresDialect: Dialect = {
	name: "postgresql",
	supportsReturning: true,
	supportsUpdateReturning: true,
	supportsXmax: true,
	quoteIdentifier: q,
	tableRef,
	columnType,
	resolveIndexSqlName,
	emitCreateExtensions,
	emitCreateSchema,
	emitCreateEnumTypes,
	emitAddEnumValue,
	emitDropEnumType,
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
	ilike: (col, i) => `${col} ILIKE $${i}`,
	regex: (col, i, insensitive) =>
		insensitive ? `${col} ~* $${i}` : `${col} ~ $${i}`,
	insertIgnoreModifier: () => "",
	onConflictDoNothing: () => "ON CONFLICT DO NOTHING",
	upsertConflictSql: (conflictCols, setClauses, conflictWhere) =>
		conflictWhere
			? `ON CONFLICT (${conflictCols}) WHERE ${conflictWhere} DO UPDATE SET ${setClauses}`
			: `ON CONFLICT (${conflictCols}) DO UPDATE SET ${setClauses}`,
	excludedRef: (quotedCol) => `excluded.${quotedCol}`,
	defaultNowExpression,
	emitCreateMigrationsTable: (ref) =>
		`CREATE TABLE IF NOT EXISTS ${ref} (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, checksum TEXT NOT NULL, down_checksum TEXT, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
	castToInt: (expr) => `${expr}::int`,
	castToNumeric: (expr) => `${expr}::numeric`,
	rowToJsonObject(_columns, _refs, aliasExpr) {
		return `row_to_json(${aliasExpr})`;
	},
	jsonBuildObjectExpr(entries) {
		return `json_build_object(${entries.join(", ")})`;
	},
	jsonAggExpr(expr) {
		return `json_agg(${expr})`;
	},
	jsonAggOrderedExpr(expr, orderBy) {
		return `json_agg(${expr} ORDER BY ${orderBy})`;
	},
	jsonAggFilterExpr(expr, predicate) {
		return `json_agg(${expr}) FILTER (WHERE ${predicate})`;
	},
};
