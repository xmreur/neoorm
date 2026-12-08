import {
	type DatabaseProvider,
	isMariadbProvider,
	isMysqlFamilyProvider,
	isSqliteProvider,
} from "../datasource-provider.js";
import {
	MYSQL_UNSUPPORTED_COLUMN_KINDS,
	mysqlUnsupportedColumnKindMessage,
	SQLITE_UNSUPPORTED_COLUMN_KINDS,
	sqliteUnsupportedColumnKindMessage,
} from "../dialect/column-kind-support.js";
import { parseFkTarget } from "../dialect/fk.js";
import { resolveIndexSqlName } from "../dialect/postgres.js";
import type {
	Manifest,
	ManifestColumn,
	ManifestForeignKey,
	ManifestIndex,
	ManifestManyToMany,
	ManifestRelation,
	ManifestTable,
} from "../dialect/types.js";
import {
	collectExtensionsForKinds,
	getColumnType,
	getPluginRegistry,
} from "../plugins/registry.js";
import type { NeoOrmPlugin } from "../plugins/types.js";
import { schemaError } from "../runtime/error-builders.js";
import { SchemaErrorCode } from "../runtime/error-codes.js";
import {
	didYouMean,
	formatCandidateList,
	listColumnTsNames,
	listTableAccessors,
	suggestSchemaColumn,
	suggestSchemaTableAccessor,
} from "../runtime/error-hints.js";
import { resolveFkTargetSqlColumn } from "../runtime/query/primary-key.js";
import type { ColumnBuilder, ColumnMeta } from "../schema/column.js";
import {
	compileColumnCheckConstraints,
	compileInCheckExpression,
	numericLiteralKey,
} from "../schema/column-constraints.js";
import type { SchemaDef } from "../schema/define-schema.js";
import type { ManyToManyExtra } from "../schema/many-to-many.js";
import {
	type FkBuilder,
	fk,
	resolveFkAccessorTarget,
} from "../schema/relation.js";
import {
	type BloomIndexOptions,
	type ColumnDef,
	type ColumnNaming,
	type ForeignKeyDef,
	findPrimaryKeyColumn,
	type IndexKeyInput,
	type IndexMethod,
	type IndexWherePredicate,
	isIndexExpr,
	type TableDef,
	type TableExtra,
} from "../schema/table.js";
import { resolveSqlColumnName } from "../utils/case.js";
import { singularize } from "../utils/inflect.js";
import { modelTypeName } from "./manifest-relations.js";

export type SchemaValidationIssue = {
	code: string;
	message: string;
	suggestions?: string[];
};

/** Options for {@link schemaToManifest}. */
export type SchemaToManifestOptions = {
	enumMode?: "check" | "union" | "native";
	provider?: DatabaseProvider;
	url?: string;
};

const POSTGIS_COLUMN_KINDS = new Set(["geometry", "geography", "point"]);

type SqlNameCollision = {
	kind: "exact" | "case";
	prior: string;
};

/** Fold SQL names so `Users` and `users` cannot both be stored. */
function noteSqlName(
	seen: Map<string, string>,
	sqlName: string,
): SqlNameCollision | undefined {
	const fold = sqlName.toLowerCase();
	const prior = seen.get(fold);
	if (prior === undefined) {
		seen.set(fold, sqlName);
		return undefined;
	}
	if (prior === sqlName) return { kind: "exact", prior };
	return { kind: "case", prior };
}

function duplicateTableSqlMessage(
	sqlName: string,
	collision: SqlNameCollision,
): string {
	switch (collision.kind) {
		case "exact":
			return `Duplicate table SQL name: ${sqlName}`;
		case "case":
			return `Table SQL names "${collision.prior}" and "${sqlName}" differ only by case`;
		default: {
			const _exhaustive: never = collision.kind;
			return _exhaustive;
		}
	}
}

function duplicateColumnSqlMessage(
	tableAccessor: string,
	sqlName: string,
	collision: SqlNameCollision,
): string {
	switch (collision.kind) {
		case "exact":
			return `Duplicate column SQL name "${sqlName}" on table "${tableAccessor}"`;
		case "case":
			return `Column SQL names "${collision.prior}" and "${sqlName}" on table "${tableAccessor}" differ only by case`;
		default: {
			const _exhaustive: never = collision.kind;
			return _exhaustive;
		}
	}
}

function resolveEnumTypeName(
	tableSqlName: string,
	columnSqlName: string,
	explicitName?: string,
): string {
	return explicitName ?? `${tableSqlName}_${columnSqlName}`;
}

function requireColumnDef(
	columns: Record<string, ColumnDef>,
	tsName: string,
	tableAccessor?: string,
): ColumnDef {
	const column = columns[tsName];
	if (!column) {
		throw schemaError(
			"unknown_column",
			`Unknown column "${tsName}" in table extras`,
			tableAccessor ? { tableAccessor } : {},
			suggestSchemaColumn(tsName, columns, tableAccessor),
		);
	}
	return column;
}

function inferFkAs(tsName: string): string {
	return tsName.replace(/_(Id|id)$/, "").replace(/Id$/, "");
}

function _pluralize(word: string): string {
	if (/(s|x|z|ch|sh)$/.test(word)) {
		return `${word}es`;
	}
	if (/[^aeiou]y$/.test(word)) {
		return `${word.slice(0, -1)}ies`;
	}
	return `${word}s`;
}

function autoJunctionName(leftSql: string, rightSql: string): string {
	return [leftSql, rightSql].sort().join("_");
}

function finalizeEnumColumns(
	manifestTables: Record<string, ManifestTable>,
	enumMode: "check" | "union" | "native",
	provider?: DatabaseProvider,
): Record<string, { values: readonly string[] }> | undefined {
	const enumTypes: Record<string, { values: readonly string[] }> = {};
	const enumNames = new Map<string, string>();

	for (const table of Object.values(manifestTables)) {
		for (const col of table.columns) {
			if (col.kind !== "enum" && col.kind !== "enumArray") {
				continue;
			}

			const values = col.typeOptions?.values as
				| readonly string[]
				| undefined;
			if (!values || values.length === 0) {
				continue;
			}

			if (enumMode === "check") {
				if (col.kind === "enumArray") {
					continue;
				}
				const enumCheck = compileInCheckExpression(
					col.sqlName,
					values,
					provider,
				);
				col.checkExpression = col.checkExpression
					? `(${col.checkExpression}) AND (${enumCheck})`
					: enumCheck;
				continue;
			}

			if (enumMode === "native") {
				const enumName = resolveEnumTypeName(
					table.sqlName,
					col.sqlName,
					col.typeOptions?.name as string | undefined,
				);
				col.typeOptions = {
					...col.typeOptions,
					nativeTypeName: enumName,
				};
				const collision = noteSqlName(enumNames, enumName);
				const existing = enumTypes[enumName];
				// Keep the first definition. validateManifest reports the clash
				// so `neoorm validate` still says "Schema validation failed".
				if (collision?.kind === "case" || existing) {
					continue;
				}
				enumTypes[enumName] = { values };
			}
		}
	}

	return Object.keys(enumTypes).length > 0 ? enumTypes : undefined;
}

function isFkBuilder(col: ColumnDef): col is FkBuilder {
	return "_meta" in col && col._meta.kind === "fk";
}

function isColumnBuilder(col: ColumnDef): col is ColumnBuilder<unknown> {
	return "_meta" in col && col._meta.kind !== "fk";
}

function isManyToMany(col: ColumnDef): col is ManyToManyExtra {
	return "kind" in col && col.kind === "manyToMany";
}

const UPDATED_AT_COLUMN_KINDS = new Set(["timestamp"]);

function validateUpdatedAtColumn(tsName: string, kind: string): void {
	if (!UPDATED_AT_COLUMN_KINDS.has(kind)) {
		throw schemaError(
			"invalid_updated_at",
			`Column "${tsName}": .updatedAt() is only supported on timestamp columns (got "${kind}")`,
			{},
			[
				"Use .updatedAt() only on timestamp() columns",
				"Example: `updatedAt: timestamp().notNull().updatedAt()`",
			],
		);
	}
}

function resolveSqlName(
	tsName: string,
	col: ColumnDef,
	columnNaming: ColumnNaming,
): string {
	const mapName = "_meta" in col ? col._meta.mapName : undefined;
	return resolveSqlColumnName(tsName, columnNaming, mapName);
}

function resolveFkTargetSql(
	col: FkBuilder,
	tables: Record<string, TableDef>,
	defaultColumnNaming: ColumnNaming,
	_sourceColumnNaming: ColumnNaming,
): string {
	const { accessor, column } = resolveFkAccessorTarget(col._meta, tables);
	const targetTable = tables[accessor];
	if (!targetTable) {
		throw schemaError(
			"unknown_table_accessor",
			`Foreign key references unknown table accessor "${accessor}"`,
			{},
			suggestSchemaTableAccessor(accessor, tables),
		);
	}

	const targetColumnTs = column ?? findPrimaryKeyColumn(targetTable._columns);
	if (!targetColumnTs) {
		throw schemaError(
			"missing_primary_key",
			`Foreign key target "${accessor}" has no primary key column`,
			{ tableAccessor: accessor, tableSqlName: targetTable._tableName },
			[
				`Add a primary key to "${accessor}" (e.g. id: uuid().primary() or id: id())`,
				'Or pass an explicit column: fk("users.id")',
			],
		);
	}

	if (!targetTable._columns[targetColumnTs]) {
		throw schemaError(
			"unknown_column",
			`Foreign key references unknown column "${accessor}.${targetColumnTs}"`,
			{ tableAccessor: accessor },
			suggestSchemaColumn(targetColumnTs, targetTable._columns, accessor),
		);
	}

	const targetColumnNaming = targetTable._columnNaming ?? defaultColumnNaming;
	const targetColSql = resolveSqlName(
		targetColumnTs,
		targetTable._columns[targetColumnTs],
		targetColumnNaming,
	);

	return `${targetTable._tableName}.${targetColSql}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Date)
	);
}

function quoteIndexColumn(
	sqlName: string,
	provider?: DatabaseProvider,
): string {
	if (isMysqlFamilyProvider(provider)) {
		return `\`${sqlName.replace(/`/g, "``")}\``;
	}
	return `"${sqlName.replace(/"/g, '""')}"`;
}

function formatIndexLiteral(
	value: boolean | number | bigint | string | Date,
	provider?: DatabaseProvider,
): string {
	if (typeof value === "boolean") {
		return isSqliteProvider(provider) || isMysqlFamilyProvider(provider)
			? value
				? "1"
				: "0"
			: value
				? "true"
				: "false";
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throw schemaError(
				"invalid_column",
				`Index where value must be finite (got ${value})`,
			);
		}
		return String(value);
	}
	if (typeof value === "bigint") {
		return value.toString();
	}
	if (value instanceof Date) {
		if (Number.isNaN(value.getTime())) {
			throw schemaError("invalid_column", "Index where Date is invalid");
		}
		return `'${value.toISOString().replace(/'/g, "''")}'`;
	}
	return `'${value.replace(/'/g, "''")}'`;
}

function escapeIndexLikePattern(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/%/g, "\\%")
		.replace(/_/g, "\\_");
}

function indexLikeEscape(provider?: DatabaseProvider): string {
	return isMysqlFamilyProvider(provider) ? "ESCAPE '\\\\'" : "ESCAPE '\\'";
}

function indexModeOf(
	filter: Record<string, unknown>,
): "default" | "insensitive" {
	const mode = filter.mode;
	if (mode === undefined || mode === "default") return "default";
	if (mode === "insensitive") return "insensitive";
	throw schemaError(
		"invalid_column",
		`Index where mode must be "default" or "insensitive" (got ${JSON.stringify(mode)})`,
	);
}

const INDEX_WHERE_STRING_OPS = new Set([
	"equals",
	"contains",
	"startsWith",
	"endsWith",
	"search",
]);

const INDEX_WHERE_OPERATORS = new Set([
	"equals",
	"contains",
	"startsWith",
	"endsWith",
	"search",
	"gt",
	"gte",
	"lt",
	"lte",
	"in",
	"notIn",
	"isNull",
	"isNotNull",
	"mode",
]);

function suggestIndexOperator(op: string): string[] {
	return didYouMean(
		op,
		[...INDEX_WHERE_OPERATORS].filter((c) => c !== "mode"),
	);
}

function compileIndexComparison(
	quoted: string,
	op: ">" | ">=" | "<" | "<=",
	value: unknown,
	provider?: DatabaseProvider,
	tsName?: string,
): string {
	if (
		typeof value !== "boolean" &&
		typeof value !== "number" &&
		typeof value !== "bigint" &&
		typeof value !== "string" &&
		!(value instanceof Date)
	) {
		throw schemaError(
			"invalid_column",
			`Index where operator on "${tsName ?? quoted}" requires a scalar literal`,
		);
	}
	return `${quoted} ${op} ${formatIndexLiteral(value, provider)}`;
}

function compileIndexInList(
	quoted: string,
	negated: boolean,
	value: unknown,
	provider?: DatabaseProvider,
	tsName?: string,
): string {
	if (!Array.isArray(value) || value.length === 0) {
		throw schemaError(
			"invalid_column",
			`Index where "${negated ? "notIn" : "in"}" on "${tsName ?? quoted}" requires a non-empty array`,
		);
	}
	const items = value.map((entry) => {
		if (entry === null || entry === undefined) {
			throw schemaError(
				"invalid_column",
				`Index where "${negated ? "notIn" : "in"}" on "${tsName ?? quoted}" cannot contain null (use isNull instead)`,
			);
		}
		if (
			typeof entry !== "boolean" &&
			typeof entry !== "number" &&
			typeof entry !== "bigint" &&
			typeof entry !== "string" &&
			!(entry instanceof Date)
		) {
			throw schemaError(
				"invalid_column",
				`Index where "${negated ? "notIn" : "in"}" on "${tsName ?? quoted}" accepts only scalar literals`,
			);
		}
		return formatIndexLiteral(entry, provider);
	});
	return negated
		? `${quoted} NOT IN (${items.join(", ")})`
		: `${quoted} IN (${items.join(", ")})`;
}

function compileIndexPattern(
	quoted: string,
	op: "contains" | "startsWith" | "endsWith",
	pattern: unknown,
	mode: "default" | "insensitive",
	provider?: DatabaseProvider,
	tsName?: string,
): string {
	if (typeof pattern !== "string" && typeof pattern !== "number") {
		throw schemaError(
			"invalid_column",
			`Index where "${op}" on "${tsName ?? quoted}" requires a string`,
		);
	}
	const escaped = escapeIndexLikePattern(String(pattern)).replace(/'/g, "''");
	const body =
		op === "contains"
			? `%${escaped}%`
			: op === "startsWith"
				? `${escaped}%`
				: `%${escaped}`;
	const sqlLiteral = `'${body}'`;
	if (mode === "insensitive") {
		return `LOWER(${quoted}) LIKE LOWER(${sqlLiteral}) ${indexLikeEscape(provider)}`;
	}
	return `${quoted} LIKE ${sqlLiteral} ${indexLikeEscape(provider)}`;
}

function compileIndexSearch(
	quoted: string,
	pattern: unknown,
	mode: "default" | "insensitive",
	provider?: DatabaseProvider,
	tsName?: string,
): string {
	if (typeof pattern !== "string") {
		throw schemaError(
			"invalid_column",
			`Index where "search" on "${tsName ?? quoted}" requires a string`,
		);
	}
	const literal = `'${pattern.replace(/'/g, "''")}'`;
	if (isSqliteProvider(provider)) {
		return mode === "insensitive"
			? `regexp_i(${literal}, ${quoted})`
			: `${quoted} REGEXP ${literal}`;
	}
	return mode === "insensitive"
		? `${quoted} ~* ${literal}`
		: `${quoted} ~ ${literal}`;
}

function compileIndexColumnFilter(
	quoted: string,
	filter: Record<string, unknown>,
	provider?: DatabaseProvider,
	tsName?: string,
): string {
	const mode = indexModeOf(filter);
	const opKeys = Object.keys(filter).filter(
		(key) => filter[key] !== undefined && key !== "mode",
	);
	if (opKeys.length === 0) {
		throw schemaError(
			"invalid_column",
			`Index where on "${tsName ?? quoted}" requires at least one operator`,
		);
	}
	for (const op of opKeys) {
		if (!INDEX_WHERE_OPERATORS.has(op)) {
			const suggestions = suggestIndexOperator(op);
			throw schemaError(
				"unknown_column",
				`Unsupported index where operator "${op}" on "${tsName ?? quoted}"`,
				{},
				suggestions.length > 0
					? [`Did you mean: ${suggestions.join(", ")}?`]
					: [
							"See query where operators: equals, gt, gte, lt, lte, in, notIn, isNull, isNotNull, contains, startsWith, endsWith, search",
						],
			);
		}
	}
	if (
		mode === "insensitive" &&
		!opKeys.some((op) => INDEX_WHERE_STRING_OPS.has(op))
	) {
		throw schemaError(
			"invalid_column",
			`Index where mode "insensitive" on "${tsName ?? quoted}" requires a string operator (equals, contains, startsWith, endsWith, search)`,
		);
	}
	const parts: string[] = [];
	for (const op of opKeys) {
		const value = filter[op];
		switch (op) {
			case "equals": {
				if (value === null) {
					parts.push(`${quoted} IS NULL`);
				} else if (
					typeof value === "boolean" ||
					typeof value === "number" ||
					typeof value === "bigint" ||
					typeof value === "string" ||
					value instanceof Date
				) {
					if (
						mode === "insensitive" &&
						(typeof value === "string" || typeof value === "number")
					) {
						const literal = formatIndexLiteral(
							typeof value === "number" ? String(value) : value,
							provider,
						);
						parts.push(`LOWER(${quoted}) = LOWER(${literal})`);
					} else if (mode === "insensitive") {
						throw schemaError(
							"invalid_column",
							`Index where mode "insensitive" on "${tsName ?? quoted}" requires a string value`,
						);
					} else {
						parts.push(
							`${quoted} = ${formatIndexLiteral(value, provider)}`,
						);
					}
				} else {
					throw schemaError(
						"invalid_column",
						`Index where "equals" on "${tsName ?? quoted}" requires a scalar literal or null`,
					);
				}
				break;
			}
			case "gt":
				parts.push(
					compileIndexComparison(
						quoted,
						">",
						value,
						provider,
						tsName,
					),
				);
				break;
			case "gte":
				parts.push(
					compileIndexComparison(
						quoted,
						">=",
						value,
						provider,
						tsName,
					),
				);
				break;
			case "lt":
				parts.push(
					compileIndexComparison(
						quoted,
						"<",
						value,
						provider,
						tsName,
					),
				);
				break;
			case "lte":
				parts.push(
					compileIndexComparison(
						quoted,
						"<=",
						value,
						provider,
						tsName,
					),
				);
				break;
			case "in":
				parts.push(
					compileIndexInList(quoted, false, value, provider, tsName),
				);
				break;
			case "notIn":
				parts.push(
					compileIndexInList(quoted, true, value, provider, tsName),
				);
				break;
			case "contains":
			case "startsWith":
			case "endsWith":
				parts.push(
					compileIndexPattern(
						quoted,
						op,
						value,
						mode,
						provider,
						tsName,
					),
				);
				break;
			case "search":
				parts.push(
					compileIndexSearch(quoted, value, mode, provider, tsName),
				);
				break;
			case "isNull": {
				if (value !== true) {
					throw schemaError(
						"invalid_column",
						`Index where "isNull" on "${tsName ?? quoted}" requires true`,
					);
				}
				parts.push(`${quoted} IS NULL`);
				break;
			}
			case "isNotNull": {
				if (value !== true) {
					throw schemaError(
						"invalid_column",
						`Index where "isNotNull" on "${tsName ?? quoted}" requires true`,
					);
				}
				parts.push(`${quoted} IS NOT NULL`);
				break;
			}
			default:
				break;
		}
	}
	return parts.join(" AND ");
}

function compileIndexColumnValue(
	quoted: string,
	value: unknown,
	provider?: DatabaseProvider,
	tsName?: string,
): string {
	if (value === null) {
		return `${quoted} IS NULL`;
	}
	if (
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "bigint" ||
		typeof value === "string" ||
		value instanceof Date
	) {
		return `${quoted} = ${formatIndexLiteral(value, provider)}`;
	}
	if (isPlainRecord(value)) {
		return compileIndexColumnFilter(quoted, value, provider, tsName);
	}
	throw schemaError(
		"invalid_column",
		`Index where on "${tsName ?? quoted}" requires a scalar literal, null, or operator object`,
	);
}

function compileIndexCombinator(
	combinator: "AND" | "OR",
	value: unknown,
	columns: Record<string, ColumnDef>,
	columnNaming: ColumnNaming,
	provider?: DatabaseProvider,
): string {
	const items = Array.isArray(value) ? value : [value];
	if (items.length === 0) {
		throw schemaError(
			"invalid_column",
			`Index where "${combinator}" requires at least one where object`,
		);
	}
	const branches = items.map((item) => {
		if (!isPlainRecord(item)) {
			throw schemaError(
				"invalid_column",
				`Index where "${combinator}" items must be where objects`,
			);
		}
		const sql = compileIndexWhereNode(
			item,
			columns,
			columnNaming,
			provider,
		);
		if (!sql) {
			throw schemaError(
				"invalid_column",
				`Index where "${combinator}" items must not be empty`,
			);
		}
		return `(${sql})`;
	});
	const joiner = combinator === "OR" ? " OR " : " AND ";
	return `(${branches.join(joiner)})`;
}

function compileIndexWhereNode(
	where: Record<string, unknown>,
	columns: Record<string, ColumnDef>,
	columnNaming: ColumnNaming,
	provider?: DatabaseProvider,
): string {
	const parts: string[] = [];
	for (const [tsName, value] of Object.entries(where)) {
		if (value === undefined) continue;
		if (tsName === "AND" || tsName === "OR") {
			parts.push(
				compileIndexCombinator(
					tsName,
					value,
					columns,
					columnNaming,
					provider,
				),
			);
			continue;
		}
		if (tsName === "NOT") {
			if (!isPlainRecord(value)) {
				throw schemaError(
					"invalid_column",
					'Index where "NOT" must be a where object',
				);
			}
			const sql = compileIndexWhereNode(
				value,
				columns,
				columnNaming,
				provider,
			);
			if (!sql) {
				throw schemaError(
					"invalid_column",
					'Index where "NOT" must not be empty',
				);
			}
			parts.push(`NOT (${sql})`);
			continue;
		}
		const col = requireColumnDef(columns, tsName);
		const sqlName = resolveSqlName(tsName, col, columnNaming);
		parts.push(
			compileIndexColumnValue(
				quoteIndexColumn(sqlName, provider),
				value,
				provider,
				tsName,
			),
		);
	}
	return parts.join(" AND ");
}

function compileIndexWhere(
	where: IndexWherePredicate,
	columns: Record<string, ColumnDef>,
	columnNaming: ColumnNaming,
	provider?: DatabaseProvider,
): string {
	if (!isPlainRecord(where)) {
		throw schemaError(
			"invalid_column",
			"Index where predicate must be an object",
		);
	}
	const sql = compileIndexWhereNode(
		where as Record<string, unknown>,
		columns,
		columnNaming,
		provider,
	);
	if (!sql) {
		throw schemaError(
			"invalid_column",
			"Index where predicate requires at least one condition",
		);
	}
	return sql;
}

function applyGeneratedExpression(
	tsName: string,
	meta: ColumnMeta,
	result: ManifestColumn,
): void {
	if (meta.generatedExpression === undefined) return;
	const expression = meta.generatedExpression.trim();
	if (expression.length === 0) {
		throw schemaError(
			"invalid_column",
			`Column "${tsName}" generated expression is empty`,
		);
	}
	if (meta.kind === "serial") {
		throw schemaError(
			"invalid_column",
			`Column "${tsName}" cannot be a generated serial`,
		);
	}
	if ("updatedAt" in meta && meta.updatedAt === true) {
		throw schemaError(
			"invalid_column",
			`Column "${tsName}" cannot be generated and updatedAt`,
		);
	}
	if (meta.defaultNow || meta.defaultValue !== undefined) {
		throw schemaError(
			"invalid_column",
			`Column "${tsName}" cannot be generated and have a default`,
		);
	}
	result.generatedExpression = expression;
}

function columnToManifest(
	tsName: string,
	col: ColumnDef,
	columnNaming: ColumnNaming,
	tables: Record<string, TableDef>,
	defaultColumnNaming: ColumnNaming,
	provider?: DatabaseProvider,
): ManifestColumn {
	if (isFkBuilder(col)) {
		const meta = col._meta;
		const fkTarget = resolveFkTargetSql(
			col,
			tables,
			defaultColumnNaming,
			columnNaming,
		);
		const result: ManifestColumn = {
			tsName,
			sqlName: resolveSqlName(tsName, col, columnNaming),
			kind: "fk",
			nullable: meta.nullable,
			unique: meta.unique,
			primary: meta.primary,
			defaultNow: meta.defaultNow,
			...("updatedAt" in meta && meta.updatedAt === true
				? { updatedAt: true as const }
				: {}),
			fkTarget,
			fkAs: meta.as || inferFkAs(tsName),
		};
		if (meta.inverse) {
			result.fkInverse = meta.inverse;
		}
		if (meta.index === true) {
			result.index = true;
		}
		if (meta.onDelete !== undefined) {
			result.onDelete = meta.onDelete;
		}
		if (meta.onUpdate !== undefined) {
			result.onUpdate = meta.onUpdate;
		}
		if (meta.deferrable !== undefined) {
			if (isMysqlFamilyProvider(provider)) {
				throw schemaError(
					"invalid_column",
					`${isMariadbProvider(provider) ? "MariaDB" : "MySQL"} does not support deferrable foreign keys`,
				);
			}
			result.deferrable = meta.deferrable;
		}
		if (meta.hidden === true) {
			result.hidden = true;
		}
		return result;
	}

	if (!isColumnBuilder(col)) {
		throw schemaError(
			"invalid_column",
			`Column "${tsName}" is not a scalar or foreign-key column`,
			{},
			[
				"Table columns must be column builders (text(), uuid(), fk(), etc.) or many() extras",
				"Move indexes, primaryKey(), and check() into the table extras callback: table({ ... }, (t) => ({ ... }))",
			],
		);
	}

	const meta = col._meta;
	if ("updatedAt" in meta && meta.updatedAt === true) {
		validateUpdatedAtColumn(tsName, meta.kind);
	}
	if (
		isMysqlFamilyProvider(provider) &&
		POSTGIS_COLUMN_KINDS.has(meta.kind)
	) {
		throw schemaError(
			"invalid_column",
			`PostGIS column kind "${meta.kind}" is not supported on ${isMariadbProvider(provider) ? "MariaDB" : "MySQL"}`,
		);
	}
	if (
		isMysqlFamilyProvider(provider) &&
		MYSQL_UNSUPPORTED_COLUMN_KINDS.has(meta.kind)
	) {
		throw schemaError(
			"invalid_column",
			mysqlUnsupportedColumnKindMessage(
				meta.kind,
				isMariadbProvider(provider) ? "MariaDB" : "MySQL",
			),
		);
	}
	if (
		isSqliteProvider(provider) &&
		SQLITE_UNSUPPORTED_COLUMN_KINDS.has(meta.kind)
	) {
		throw schemaError(
			"invalid_column",
			sqliteUnsupportedColumnKindMessage(meta.kind),
		);
	}
	const result: ManifestColumn = {
		tsName,
		sqlName: resolveSqlName(tsName, col, columnNaming),
		kind: meta.kind,
		nullable: meta.nullable,
		unique: meta.unique,
		primary: meta.primary,
		defaultNow: meta.defaultNow,
		...("updatedAt" in meta && meta.updatedAt === true
			? { updatedAt: true as const }
			: {}),
	};
	if (meta.index === true) {
		result.index = true;
	}
	if (meta.defaultValue !== undefined) {
		result.defaultValue = meta.defaultValue;
	}
	if (meta.typeOptions !== undefined) {
		result.typeOptions = meta.typeOptions;
	}
	if (meta.kind === "serial") {
		result.generated = true;
	}
	applyGeneratedExpression(tsName, meta, result);
	if (meta.hidden === true) {
		result.hidden = true;
	}
	const compiledCheck = compileColumnCheckConstraints(result, meta, provider);
	if (compiledCheck !== undefined) {
		result.checkExpression = compiledCheck;
	}
	if (
		meta.checkIn !== undefined &&
		meta.defaultValue !== undefined &&
		meta.defaultValue !== null &&
		!(
			typeof meta.defaultValue === "string" &&
			meta.checkIn.includes(meta.defaultValue)
		)
	) {
		throw schemaError(
			SchemaErrorCode.invalid_column,
			`Column "${tsName}": default value ${JSON.stringify(meta.defaultValue)} is not listed in in()`,
		);
	}
	if (
		meta.checkInNumber !== undefined &&
		meta.defaultValue !== undefined &&
		meta.defaultValue !== null &&
		!defaultListedInNumeric(meta.checkInNumber, meta.defaultValue)
	) {
		const shown =
			typeof meta.defaultValue === "bigint"
				? `${meta.defaultValue}n`
				: JSON.stringify(meta.defaultValue);
		throw schemaError(
			SchemaErrorCode.invalid_column,
			`Column "${tsName}": default value ${shown} is not listed in in()`,
		);
	}
	copyStructuredConstraints(result, meta);
	return result;
}

function defaultListedInNumeric(
	values: readonly (number | bigint | string)[],
	value: unknown,
): boolean {
	if (
		typeof value !== "number" &&
		typeof value !== "bigint" &&
		typeof value !== "string"
	) {
		return false;
	}
	const needle = numericLiteralKey(value);
	if (needle === undefined) return false;
	return values.some((entry) => numericLiteralKey(entry) === needle);
}

function jsonSafeConstraint(value: number | bigint | string): number | string {
	return typeof value === "bigint" ? value.toString() : value;
}

function copyStructuredConstraints(
	result: ManifestColumn,
	meta: ColumnMeta,
): void {
	if (meta.checkMin !== undefined) {
		result.checkMin = jsonSafeConstraint(meta.checkMin);
	}
	if (meta.checkMax !== undefined) {
		result.checkMax = jsonSafeConstraint(meta.checkMax);
	}
	if (meta.checkPositive === true) {
		result.checkPositive = true;
	}
	if (meta.checkNonNegative === true) {
		result.checkNonNegative = true;
	}
	if (meta.checkMinLength !== undefined) {
		result.checkMinLength = meta.checkMinLength;
	}
	if (meta.checkMaxLength !== undefined) {
		result.checkMaxLength = meta.checkMaxLength;
	}
	if (meta.checkNotEmpty === true) {
		result.checkNotEmpty = true;
	}
	if (meta.checkIn !== undefined) {
		result.checkIn = [...meta.checkIn];
	}
	if (meta.checkInNumber !== undefined) {
		result.checkInNumber = meta.checkInNumber.map((value) =>
			jsonSafeConstraint(value),
		);
	}
	if (meta.checkEmail === true) {
		result.checkEmail = true;
	}
	if (meta.checkUrl === true) {
		result.checkUrl = true;
	}
	if (meta.validation !== undefined) {
		result.validation = meta.validation;
	}
}

function extraIndexUsing(extra: TableExtra): IndexMethod | undefined {
	if (extra.kind !== "index") return undefined;
	if ("using" in extra && typeof extra.using === "string") {
		return extra.using;
	}
	if ("_using" in extra && typeof extra._using === "string") {
		return extra._using;
	}
	return undefined;
}

function extraIndexOpclass(extra: TableExtra): string | undefined {
	if (extra.kind !== "index") return undefined;
	if ("opclass" in extra && typeof extra.opclass === "string") {
		return extra.opclass;
	}
	if ("_opclass" in extra && typeof extra._opclass === "string") {
		return extra._opclass;
	}
	return undefined;
}

function extraIndexWith(extra: TableExtra): BloomIndexOptions | undefined {
	if (extra.kind !== "index") return undefined;
	if (
		"with" in extra &&
		extra.with !== undefined &&
		typeof extra.with !== "function"
	) {
		return extra.with;
	}
	if ("_with" in extra && extra._with !== undefined) {
		return extra._with;
	}
	return undefined;
}

function extraIndexKeys(extra: TableExtra): readonly IndexKeyInput[] {
	if (extra.kind !== "index") return [];
	if ("keys" in extra && extra.keys) return extra.keys;
	return extra.columns;
}

function sanitizeIndexNamePart(sql: string): string {
	const token = sql
		.replace(/[^A-Za-z0-9]+/g, "_")
		.replace(/^_|_$/g, "")
		.slice(0, 40);
	return token.length > 0 ? token : "expr";
}

const NON_UNIQUE_INDEX_METHODS = new Set<IndexMethod>([
	"gin",
	"gist",
	"brin",
	"bloom",
	"fulltext",
]);

function assertBloomWithOptions(
	withOptions: BloomIndexOptions,
	keyCount: number,
): void {
	if (
		withOptions.length !== undefined &&
		(!Number.isInteger(withOptions.length) || withOptions.length <= 0)
	) {
		throw schemaError(
			"invalid_column",
			`Bloom index WITH length must be a positive integer`,
		);
	}
	if (withOptions.cols !== undefined) {
		if (
			!Array.isArray(withOptions.cols) ||
			withOptions.cols.length === 0 ||
			withOptions.cols.some((n) => !Number.isInteger(n) || n <= 0)
		) {
			throw schemaError(
				"invalid_column",
				`Bloom index WITH cols must be a non-empty array of positive integers`,
			);
		}
		if (withOptions.cols.length !== keyCount) {
			throw schemaError(
				"invalid_column",
				`Bloom index WITH cols length (${withOptions.cols.length}) must match the number of index keys (${keyCount})`,
			);
		}
	}
}

function extrasToManifest(
	extras: readonly TableExtra[],
	columns: Record<string, ColumnDef>,
	tableSqlName: string,
	columnNaming: ColumnNaming,
	provider?: DatabaseProvider,
): {
	indexes: ManifestIndex[];
	primaryKey: string[];
	compositeFks: ForeignKeyDef[];
} {
	const indexes: ManifestIndex[] = [];
	let primaryKey: string[] = [];
	const compositeFks: ForeignKeyDef[] = [];

	for (const extra of extras) {
		if (extra.kind === "index") {
			const using = extraIndexUsing(extra);
			const opclass = extraIndexOpclass(extra);
			const withOptions = extraIndexWith(extra);
			if (extra.unique && using && NON_UNIQUE_INDEX_METHODS.has(using)) {
				throw schemaError(
					"invalid_column",
					`UNIQUE indexes cannot use ${using}`,
				);
			}
			if (withOptions && using !== "bloom") {
				throw schemaError(
					"invalid_column",
					`Index WITH options require using("bloom")`,
				);
			}
			if (using === "fulltext" && !isMysqlFamilyProvider(provider)) {
				throw schemaError(
					"invalid_column",
					`${isSqliteProvider(provider) ? "SQLite" : "PostgreSQL"} does not support fulltext indexes`,
				);
			}
			if (using && using !== "btree" && using !== "fulltext") {
				if (isSqliteProvider(provider)) {
					throw schemaError(
						"invalid_column",
						`SQLite does not support ${using} indexes`,
					);
				}
				if (isMysqlFamilyProvider(provider) && using !== "hash") {
					throw schemaError(
						"invalid_column",
						`${isMariadbProvider(provider) ? "MariaDB" : "MySQL"} does not support ${using} indexes`,
					);
				}
			}

			const wherePredicate =
				"where" in extra &&
				extra.where !== undefined &&
				typeof extra.where !== "function"
					? extra.where
					: undefined;
			const keys = extraIndexKeys(extra).map((key) => {
				if (isIndexExpr(key)) {
					return { expr: key.sql };
				}
				return {
					sqlName: resolveSqlName(
						key,
						requireColumnDef(columns, key),
						columnNaming,
					),
				};
			});
			const sqlColumns = keys
				.map((key) => key.sqlName)
				.filter((name): name is string => name !== undefined);
			if (withOptions) {
				assertBloomWithOptions(withOptions, keys.length);
			}
			const nameParts = keys.map(
				(key) =>
					key.sqlName ?? sanitizeIndexNamePart(key.expr ?? "expr"),
			);
			const index: ManifestIndex = {
				name: nameParts.join("_") || "expr",
				columns: sqlColumns,
				unique: extra.unique,
				keys,
				...(using && using !== "btree" ? { using } : {}),
				...(opclass ? { opclass } : {}),
				...(withOptions ? { with: withOptions } : {}),
			};
			if (wherePredicate) {
				if (isMysqlFamilyProvider(provider)) {
					throw schemaError(
						"invalid_column",
						`${isMariadbProvider(provider) ? "MariaDB" : "MySQL"} does not support partial indexes (index({ where }))`,
					);
				}
				index.whereSql = compileIndexWhere(
					wherePredicate,
					columns,
					columnNaming,
					provider,
				);
			}
			index.sqlName = resolveIndexSqlName(tableSqlName, index);
			indexes.push(index);
		} else if (extra.kind === "primaryKey") {
			primaryKey = extra.columns.map((tsName) =>
				resolveSqlName(
					tsName,
					requireColumnDef(columns, tsName),
					columnNaming,
				),
			);
		} else if (extra.kind === "foreignKey") {
			compositeFks.push(extra);
		}
	}

	return { indexes, primaryKey, compositeFks };
}

function rejectMysqlDeferrable(
	provider: DatabaseProvider | undefined,
	deferrable: string | undefined,
): void {
	if (!deferrable) return;
	if (isMysqlFamilyProvider(provider)) {
		throw schemaError(
			"invalid_column",
			`${isMariadbProvider(provider) ? "MariaDB" : "MySQL"} does not support deferrable foreign keys`,
		);
	}
}

function resolveCompositeForeignKeys(args: {
	accessor: string;
	tableSqlName: string;
	columns: ManifestColumn[];
	extras: ForeignKeyDef[];
	columnNaming: ColumnNaming;
	localDefs: Record<string, ColumnDef>;
	schemaTables: Record<string, TableDef>;
	provider?: DatabaseProvider | undefined;
}): ManifestForeignKey[] {
	const result: ManifestForeignKey[] = [];
	for (const extra of args.extras) {
		if (!extra._as) {
			throw schemaError(
				"invalid_column",
				`foreignKey() on "${args.accessor}" requires .as("relationName")`,
			);
		}
		if (!extra._inverse) {
			throw schemaError(
				"invalid_column",
				`foreignKey() on "${args.accessor}" requires .inverse("relationName")`,
			);
		}
		if (!extra.targetTable) {
			throw schemaError(
				"invalid_column",
				`foreignKey() on "${args.accessor}" requires .references("table", ...)`,
			);
		}
		if (extra.columns.length < 2) {
			throw schemaError(
				"invalid_column",
				`foreignKey() on "${args.accessor}" needs at least two local columns (use fk() for a single-column relation)`,
			);
		}
		if (extra.columns.length !== extra.targetColumns.length) {
			throw schemaError(
				"invalid_column",
				`foreignKey() on "${args.accessor}" local and referenced column counts must match`,
			);
		}
		rejectMysqlDeferrable(args.provider, extra._deferrable);

		const targetDef = args.schemaTables[extra.targetTable];
		if (!targetDef) {
			throw schemaError(
				"unknown_fk_target",
				`foreignKey() on "${args.accessor}" references unknown table accessor "${extra.targetTable}"`,
				{ tableAccessor: args.accessor },
				suggestSchemaTableAccessor(
					extra.targetTable,
					args.schemaTables,
				),
			);
		}

		const localSql: string[] = [];
		for (const tsName of extra.columns) {
			const def = requireColumnDef(args.localDefs, tsName, args.accessor);
			if (isFkBuilder(def)) {
				throw schemaError(
					"invalid_column",
					`foreignKey() column "${tsName}" on "${args.accessor}" must not also be fk()`,
				);
			}
			localSql.push(resolveSqlName(tsName, def, args.columnNaming));
		}

		const targetNaming = targetDef._columnNaming ?? args.columnNaming;
		const targetSql: string[] = [];
		for (const tsName of extra.targetColumns) {
			const def = requireColumnDef(
				targetDef._columns,
				tsName,
				extra.targetTable,
			);
			targetSql.push(resolveSqlName(tsName, def, targetNaming));
		}

		const fk: ManifestForeignKey = {
			name:
				extra.constraintName ??
				`${args.tableSqlName}_${localSql.join("_")}_fkey`,
			columns: localSql,
			targetTable: targetDef._tableName,
			targetColumns: targetSql,
		};
		if (extra._onDelete !== undefined) fk.onDelete = extra._onDelete;
		if (extra._onUpdate !== undefined) fk.onUpdate = extra._onUpdate;
		if (extra._deferrable !== undefined) fk.deferrable = extra._deferrable;
		result.push(fk);
	}
	return result;
}

function uniqueIndexMatchesPrimaryKey(
	index: ManifestIndex,
	primaryKey: readonly string[],
): boolean {
	if (!index.unique || index.whereSql) return false;
	if (index.keys?.some((key) => key.expr)) return false;
	if (primaryKey.length === 0 || index.columns.length !== primaryKey.length) {
		return false;
	}
	return index.columns.every((name) => primaryKey.includes(name));
}

function dropUniqueIndexesMatchingPrimaryKey(
	indexes: readonly ManifestIndex[],
	primaryKey: readonly string[],
): ManifestIndex[] {
	return indexes.filter(
		(index) => !uniqueIndexMatchesPrimaryKey(index, primaryKey),
	);
}

function columnSetIsUnique(
	table: ManifestTable,
	sqlNames: readonly string[],
): boolean {
	if (sqlNames.length === 0) return false;
	if (
		table.primaryKey.length === sqlNames.length &&
		sqlNames.every((name) => table.primaryKey.includes(name))
	) {
		return true;
	}
	if (sqlNames.length === 1) {
		return isUniqueColumn(table, sqlNames[0] ?? "");
	}
	return table.indexes.some(
		(idx) =>
			idx.unique &&
			!idx.whereSql &&
			!(idx.using && idx.using !== "btree") &&
			!(idx.keys?.some((key) => key.expr) ?? false) &&
			idx.columns.length === sqlNames.length &&
			sqlNames.every((name) => idx.columns.includes(name)),
	);
}

function buildRelations(
	columns: ManifestColumn[],
	sourceAccessor: string,
	sqlNameToAccessor: Record<string, string>,
	manifestTables: Record<string, ManifestTable>,
): ManifestRelation[] {
	const relations: ManifestRelation[] = [];

	for (const col of columns) {
		if (col.kind !== "fk" || !col.fkTarget || !col.fkAs) continue;

		const { tableSql: targetSqlName, columnSql: colRef } = parseFkTarget(
			col.fkTarget,
		);
		const targetAccessor =
			sqlNameToAccessor[targetSqlName] ?? targetSqlName;
		const targetTable = manifestTables[targetAccessor];
		const cardinality = "one" as const;

		const rel: ManifestRelation = {
			name: col.fkAs,
			targetTable: targetSqlName,
			targetAccessor,
			fkColumn: col.tsName,
			fkSqlColumn: col.sqlName,
			targetColumn: targetTable
				? resolveFkTargetSqlColumn(targetTable, colRef)
				: (colRef ?? ""),
			cardinality,
			inverse:
				col.fkInverse ??
				(col.unique ? singularize(sourceAccessor) : sourceAccessor),
		};
		if (col.onDelete !== undefined) {
			rel.onDelete = col.onDelete;
		}
		if (col.onUpdate !== undefined) {
			rel.onUpdate = col.onUpdate;
		}
		if (col.deferrable !== undefined) {
			rel.deferrable = col.deferrable;
		}
		relations.push(rel);
	}

	return relations;
}

function extraFkRelations(
	table: ManifestTable,
	schemaTable: TableDef,
): ManifestRelation[] {
	const relations: ManifestRelation[] = [];
	const extras = schemaTable._extras.filter(
		(extra): extra is ForeignKeyDef => extra.kind === "foreignKey",
	);
	const fks = table.foreignKeys ?? [];
	for (let i = 0; i < extras.length; i++) {
		const extra = extras[i];
		const fk = fks[i];
		if (!extra || !fk) continue;
		const targetAccessor = extra.targetTable;
		const localTs = extra.columns;
		const firstLocal = localTs[0];
		const firstSql = fk.columns[0];
		const firstTarget = fk.targetColumns[0];
		if (!firstLocal || !firstSql || !firstTarget) continue;
		const rel: ManifestRelation = {
			name: extra._as,
			targetTable: fk.targetTable,
			targetAccessor,
			fkColumn: firstLocal,
			fkSqlColumn: firstSql,
			targetColumn: firstTarget,
			fkColumns: localTs,
			fkSqlColumns: fk.columns,
			targetColumns: fk.targetColumns,
			referencedSqlColumns: fk.targetColumns,
			cardinality: "one",
			inverse: extra._inverse,
		};
		if (extra._onDelete !== undefined) rel.onDelete = extra._onDelete;
		if (extra._onUpdate !== undefined) rel.onUpdate = extra._onUpdate;
		if (extra._deferrable !== undefined) rel.deferrable = extra._deferrable;
		relations.push(rel);
	}
	return relations;
}

function isUniqueColumn(table: ManifestTable, fkSqlColumn: string): boolean {
	const col = table.columns.find((c) => c.sqlName === fkSqlColumn);
	if (col?.unique || col?.primary) return true;
	return table.indexes.some(
		(idx) =>
			idx.unique &&
			!idx.whereSql &&
			!idx.using &&
			idx.columns.length === 1 &&
			idx.columns[0] === fkSqlColumn &&
			!(idx.keys?.some((key) => key.expr) ?? false),
	);
}

type IncomingM2M = {
	leftTable: string;
	leftAccessor: string;
	rightTable: string;
	rightAccessor: string;
	throughTable: string;
	throughAccessor: string;
	leftFkColumn: string;
	rightFkColumn: string;
	leftRelation: string;
	rightRelation: string;
	as: string;
	inverse: string;
};

function resolveM2M(incoming: IncomingM2M): ManifestManyToMany {
	return {
		leftTable: incoming.leftTable,
		leftAccessor: incoming.leftAccessor,
		rightTable: incoming.rightTable,
		rightAccessor: incoming.rightAccessor,
		throughTable: incoming.throughTable,
		throughAccessor: incoming.throughAccessor,
		leftFkColumn: incoming.leftFkColumn,
		rightFkColumn: incoming.rightFkColumn,
		leftRelation: incoming.leftRelation,
		rightRelation: incoming.rightRelation,
		as: incoming.as,
		inverse: incoming.inverse,
	};
}

/**
 * Compile a schema definition into a migration manifest.
 *
 * @param schema - Result of `defineSchema(...)`.
 * @param plugins - Column type plugins (defaults to built-in registry).
 * @param options - Enum mode and datasource provider hints.
 */
export function schemaToManifest<T extends Record<string, TableDef>>(
	schema: SchemaDef<T>,
	_plugins: readonly NeoOrmPlugin[] = getPluginRegistry(),
	options: SchemaToManifestOptions = {},
): Manifest {
	const enumMode = options.enumMode ?? "check";
	const provider = options.provider;
	const datasourceUrl = options.url;
	const defaultColumnNaming = schema._columnNaming ?? "snakeCase";
	const tables = schema._tables;
	const sqlNameToAccessor: Record<string, string> = {};
	const tableSqlNames = new Map<string, string>();

	const claimTableSqlName = (sqlName: string, accessor: string): void => {
		// Keep the first mapping. A later case-only or exact duplicate is
		// reported by validateManifest instead of replacing this entry.
		if (noteSqlName(tableSqlNames, sqlName)) return;
		sqlNameToAccessor[sqlName] = accessor;
	};

	for (const [accessor, table] of Object.entries(tables)) {
		claimTableSqlName(table._tableName, accessor);
	}

	const manifestTables: Record<string, ManifestTable> = {};
	const inlineM2Ms: {
		sourceAccessor: string;
		extraName: string;
		extra: ManyToManyExtra;
	}[] = [];

	for (const [accessor, tableDef] of Object.entries(tables)) {
		const columnNaming = tableDef._columnNaming ?? defaultColumnNaming;
		const columns = Object.entries(tableDef._columns)
			.filter(([, col]) => !isManyToMany(col))
			.map(([name, col]) =>
				columnToManifest(
					name,
					col,
					columnNaming,
					tables,
					defaultColumnNaming,
					provider,
				),
			);

		const { indexes, primaryKey, compositeFks } = extrasToManifest(
			tableDef._extras,
			tableDef._columns,
			tableDef._tableName,
			columnNaming,
			provider,
		);

		for (const col of columns) {
			if (!col.index) continue;
			const inline: ManifestIndex = {
				name: col.sqlName,
				columns: [col.sqlName],
				unique: false,
				keys: [{ sqlName: col.sqlName }],
			};
			const already = indexes.some(
				(idx) =>
					!idx.unique &&
					idx.columns.length === 1 &&
					idx.columns[0] === col.sqlName,
			);
			if (already) continue;
			inline.sqlName = resolveIndexSqlName(tableDef._tableName, inline);
			indexes.push(inline);
		}

		for (const [colName, col] of Object.entries(tableDef._columns)) {
			if (isManyToMany(col)) {
				inlineM2Ms.push({
					sourceAccessor: accessor,
					extraName: colName,
					extra: col,
				});
			}
		}

		const pk =
			primaryKey.length > 0
				? primaryKey
				: columns.filter((c) => c.primary).map((c) => c.sqlName);

		if (pk.length === 0) {
			throw schemaError(
				"missing_primary_key",
				`Table "${tableDef._tableName}" has no primary key`,
				{ tableAccessor: accessor, tableSqlName: tableDef._tableName },
				[
					"Add a primary key column (e.g. `id: uuid().primary()` or `id: id()`)",
					"Or define a composite key with `primaryKey(t.colA, t.colB)` in the table extras callback",
				],
			);
		}

		manifestTables[accessor] = {
			accessor,
			sqlName: tableDef._tableName,
			columnNaming,
			columns,
			relations: [],
			indexes: dropUniqueIndexesMatchingPrimaryKey(indexes, pk),
			primaryKey: pk,
			...(compositeFks.length > 0
				? {
						foreignKeys: resolveCompositeForeignKeys({
							accessor,
							tableSqlName: tableDef._tableName,
							columns,
							extras: compositeFks,
							columnNaming,
							localDefs: tableDef._columns,
							schemaTables: tables,
							...(provider ? { provider } : {}),
						}),
					}
				: {}),
		};
	}

	const autoJunctionAccessors = new Set<string>();

	const addAutoJunction = (
		accessor: string,
		sqlName: string,
		leftTable: ManifestTable,
		rightTable: ManifestTable,
		leftTsName: string,
		rightTsName: string,
	): ManifestTable => {
		const columnNaming = leftTable.columnNaming ?? "snakeCase";
		const leftFk = fk(leftTable.accessor).primary();
		const rightFk = fk(rightTable.accessor).primary();
		const columns: ManifestColumn[] = [
			columnToManifest(
				leftTsName,
				leftFk,
				columnNaming,
				tables,
				defaultColumnNaming,
			),
			columnToManifest(
				rightTsName,
				rightFk,
				columnNaming,
				tables,
				defaultColumnNaming,
			),
		];
		const leftCol = columns[0];
		const rightCol = columns[1];
		if (!leftCol || !rightCol) {
			throw new Error(
				`M2M junction "${accessor}" must have exactly two FK columns`,
			);
		}
		const table: ManifestTable = {
			accessor,
			sqlName,
			columnNaming,
			columns,
			relations: [],
			indexes: [],
			primaryKey: [leftCol.sqlName, rightCol.sqlName],
		};
		manifestTables[accessor] = table;
		claimTableSqlName(sqlName, accessor);
		autoJunctionAccessors.add(accessor);
		return table;
	};

	const incomingM2Ms: IncomingM2M[] = [];

	for (const { sourceAccessor, extraName, extra } of inlineM2Ms) {
		const sourceTable = manifestTables[sourceAccessor];
		const targetTable = manifestTables[extra.target];
		if (!sourceTable) continue;
		if (!targetTable) {
			throw schemaError(
				"unknown_m2m_target",
				`many("${extra.target}") on table "${sourceAccessor}" references unknown table accessor "${extra.target}"`,
				{ tableAccessor: sourceAccessor },
				suggestSchemaTableAccessor(extra.target, tables),
			);
		}

		const leftTsName = extra.leftKey ?? `${singularize(sourceAccessor)}Id`;
		const rightTsName =
			extra.rightKey ?? `${singularize(targetTable.accessor)}Id`;

		let throughAccessor: string;
		let throughKey: string;
		if (extra.through) {
			const throughTable = manifestTables[extra.through];
			if (!throughTable) {
				throw schemaError(
					"unknown_m2m_through",
					`many("${extra.target}") on table "${sourceAccessor}" references unknown junction table accessor "${extra.through}"`,
					{ tableAccessor: sourceAccessor },
					[
						`Define the junction table first: ${extra.through}: table("...")({ ... })`,
						"Junction table accessors use camelCase, not SQL names",
						...suggestSchemaTableAccessor(extra.through, tables),
					],
				);
			}
			throughAccessor = extra.through;
			throughKey = throughTable.sqlName;
		} else {
			throughKey = autoJunctionName(
				sourceTable.sqlName,
				targetTable.sqlName,
			);
			const autoAccessor = throughKey;
			if (manifestTables[autoAccessor]) {
				throw schemaError(
					"junction_collision",
					`Auto-generated junction table accessor "${autoAccessor}" collides with an existing table`,
					{ tableAccessor: sourceAccessor },
					[
						`Use many("${extra.target}", { through: "yourJunctionAccessor" }) with an explicit junction table`,
						`Define a junction table with a unique accessor before the many() extra`,
					],
				);
			}
			addAutoJunction(
				autoAccessor,
				throughKey,
				sourceTable,
				targetTable,
				leftTsName,
				rightTsName,
			);
			throughAccessor = autoAccessor;
		}

		const throughTable = manifestTables[throughAccessor];
		const leftFk = throughTable?.columns.find(
			(c) => c.tsName === leftTsName,
		);
		const rightFk = throughTable?.columns.find(
			(c) => c.tsName === rightTsName,
		);
		if (!leftFk) {
			throw schemaError(
				"unknown_junction_column",
				`many("${extra.target}") on table "${sourceAccessor}" cannot find junction column "${leftTsName}" on table "${throughKey}"`,
				{ tableAccessor: throughAccessor },
				[
					`Add a FK column named "${leftTsName}" to the junction table, or set leftKey in many options`,
					`Default left key is "${singularize(sourceAccessor)}Id"`,
				],
			);
		}
		if (!rightFk) {
			throw schemaError(
				"unknown_junction_column",
				`many("${extra.target}") on table "${sourceAccessor}" cannot find junction column "${rightTsName}" on table "${throughKey}"`,
				{ tableAccessor: throughAccessor },
				[
					`Add a FK column named "${rightTsName}" to the junction table, or set rightKey in many options`,
					`Default right key is "${singularize(targetTable.accessor)}Id"`,
				],
			);
		}

		incomingM2Ms.push({
			leftTable: sourceTable.sqlName,
			leftAccessor: sourceAccessor,
			rightTable: targetTable.sqlName,
			rightAccessor: targetTable.accessor,
			throughTable: throughKey,
			throughAccessor,
			leftFkColumn: leftFk.sqlName,
			rightFkColumn: rightFk.sqlName,
			leftRelation: leftFk.fkAs ?? leftTsName,
			rightRelation: rightFk.fkAs ?? rightTsName,
			as: extra.as || extraName,
			inverse: extra.inverse || sourceAccessor,
		});
	}

	for (const table of Object.values(manifestTables)) {
		for (const fk of table.foreignKeys ?? []) {
			const target = Object.values(manifestTables).find(
				(item) => item.sqlName === fk.targetTable,
			);
			if (!target) {
				throw schemaError(
					"unknown_fk_target",
					`foreignKey on "${table.accessor}" references unknown table ${fk.targetTable}`,
				);
			}
			if (!columnSetIsUnique(target, fk.targetColumns)) {
				throw schemaError(
					"invalid_column",
					`foreignKey on "${table.accessor}" target (${fk.targetColumns.join(", ")}) must be a primary key or unique index on "${target.accessor}"`,
				);
			}
		}
		const schemaTable = tables[table.accessor];
		table.relations = [
			...buildRelations(
				table.columns,
				table.accessor,
				sqlNameToAccessor,
				manifestTables,
			),
			...(schemaTable ? extraFkRelations(table, schemaTable) : []),
		];
	}

	for (const table of Object.values(manifestTables)) {
		if (autoJunctionAccessors.has(table.accessor)) continue;
		const fkRelations = table.relations.filter((rel) => {
			const names = rel.fkColumns ?? [rel.fkColumn];
			return names.every((name) =>
				table.columns.some(
					(col) => col.tsName === name || col.sqlName === name,
				),
			);
		});

		for (const rel of fkRelations) {
			const inverseTable = manifestTables[rel.targetAccessor];
			if (!inverseTable) continue;

			const existing = inverseTable.relations.find(
				(r) => r.name === rel.inverse,
			);
			if (existing) {
				if (
					existing.fkColumn === rel.fkColumn &&
					existing.fkSqlColumn === rel.fkSqlColumn
				) {
					continue;
				}
				throw schemaError(
					"duplicate_inverse",
					`Relation "${rel.inverse}" on table "${inverseTable.sqlName}" is already used by another foreign key`,
					{
						tableAccessor: inverseTable.accessor,
						tableSqlName: inverseTable.sqlName,
					},
					[
						'Set an explicit `.inverse("uniqueName")` on each fk() to disambiguate',
						"Each inverse relation name must be unique on the target table",
					],
				);
			}

			const localSql = rel.fkSqlColumns ?? [rel.fkSqlColumn];
			const inverseRel: ManifestRelation = {
				name: rel.inverse,
				targetTable: table.sqlName,
				targetAccessor: table.accessor,
				fkColumn: rel.fkColumn,
				fkSqlColumn: rel.fkSqlColumn,
				targetColumn: table.primaryKey[0] ?? rel.targetColumn,
				cardinality: columnSetIsUnique(table, localSql)
					? "one"
					: "many",
				inverse: rel.name,
			};
			if (rel.fkColumns) inverseRel.fkColumns = rel.fkColumns;
			if (rel.fkSqlColumns) inverseRel.fkSqlColumns = rel.fkSqlColumns;
			if (table.primaryKey.length > 1) {
				inverseRel.targetColumns = table.primaryKey;
			}
			inverseRel.referencedSqlColumns = rel.referencedSqlColumns ??
				rel.targetColumns ?? [rel.targetColumn];
			if (rel.onDelete !== undefined) inverseRel.onDelete = rel.onDelete;
			if (rel.onUpdate !== undefined) inverseRel.onUpdate = rel.onUpdate;
			if (rel.deferrable !== undefined) {
				inverseRel.deferrable = rel.deferrable;
			}
			inverseTable.relations.push(inverseRel);
		}
	}

	const manyToMany: ManifestManyToMany[] = incomingM2Ms.map(resolveM2M);

	for (const m2m of manyToMany) {
		const leftTable = manifestTables[m2m.leftAccessor];
		const rightTable = manifestTables[m2m.rightAccessor];

		if (leftTable && rightTable) {
			leftTable.relations.push({
				name: m2m.as,
				targetTable: m2m.rightTable,
				targetAccessor: m2m.rightAccessor,
				fkColumn: m2m.leftFkColumn,
				fkSqlColumn: m2m.leftFkColumn,
				targetColumn: rightTable.primaryKey[0] ?? "",
				cardinality: "many",
				inverse: m2m.inverse,
			});
		}

		if (rightTable && leftTable) {
			rightTable.relations.push({
				name: m2m.inverse,
				targetTable: m2m.leftTable,
				targetAccessor: m2m.leftAccessor,
				fkColumn: m2m.rightFkColumn,
				fkSqlColumn: m2m.rightFkColumn,
				targetColumn: leftTable.primaryKey[0] ?? "",
				cardinality: "many",
				inverse: m2m.as,
			});
		}
	}

	const enumTypes = finalizeEnumColumns(manifestTables, enumMode, provider);

	const pluginExtensions = collectExtensionsForKinds(
		Object.values(manifestTables).flatMap((table) =>
			table.columns.map((col) => col.kind),
		),
	);
	const userExtensions = schema._extensions ?? [];
	const usesBloom = Object.values(manifestTables).some((table) =>
		table.indexes.some((index) => index.using === "bloom"),
	);
	const extensions = [
		...new Set([
			...pluginExtensions,
			...(usesBloom ? ["bloom"] : []),
			...userExtensions,
		]),
	];

	return {
		version: 1,
		...(provider ? { provider } : {}),
		...(datasourceUrl ? { url: datasourceUrl } : {}),
		tables: manifestTables,
		manyToMany,
		enumMode,
		...(enumTypes ? { enumTypes } : {}),
		extensions,
	};
}

/** Validate a manifest and return structured issues (empty when valid). */
export function validateManifest(manifest: Manifest): SchemaValidationIssue[] {
	const errors: SchemaValidationIssue[] = [];
	const tableSqlNames = new Map<string, string>();
	const nativeEnums = new Map<string, { name: string; values: string }>();

	for (const table of Object.values(manifest.tables)) {
		const tableCollision = noteSqlName(tableSqlNames, table.sqlName);
		if (tableCollision) {
			errors.push({
				code: "duplicate_table_sql_name",
				message: duplicateTableSqlMessage(
					table.sqlName,
					tableCollision,
				),
				suggestions: [
					"Each table must have a unique SQL name",
					"Names that differ only by case still collide",
				],
			});
		}

		const columnSqlNames = new Map<string, string>();
		for (const col of table.columns) {
			const columnCollision = noteSqlName(columnSqlNames, col.sqlName);
			if (columnCollision) {
				errors.push({
					code: "invalid_column",
					message: duplicateColumnSqlMessage(
						table.accessor,
						col.sqlName,
						columnCollision,
					),
					suggestions: [
						"Each column on a table must have a distinct SQL name",
						"`.map()` names and snake_case conversion can collapse two fields onto one SQL name",
					],
				});
			}

			const nativeName = col.typeOptions?.nativeTypeName;
			if (typeof nativeName === "string" && nativeName.length > 0) {
				const values = JSON.stringify(col.typeOptions?.values ?? []);
				const fold = nativeName.toLowerCase();
				const prior = nativeEnums.get(fold);
				if (!prior) {
					nativeEnums.set(fold, { name: nativeName, values });
				} else if (
					prior.name !== nativeName ||
					prior.values !== values
				) {
					const message =
						prior.name === nativeName
							? `Native enum "${nativeName}" is declared with different values`
							: `Native enum names "${prior.name}" and "${nativeName}" differ only by case`;
					errors.push({
						code: "invalid_column",
						message,
						suggestions: [
							"Give each distinct value list its own enum name",
							"Names that differ only by case still collide",
						],
					});
				}
			}

			if (col.kind === "fk" && col.fkTarget) {
				const { tableSql: targetTable, columnSql: targetColumn } =
					parseFkTarget(col.fkTarget);
				const target = Object.values(manifest.tables).find(
					(t) => t.sqlName === targetTable,
				);
				if (!target) {
					errors.push({
						code: "unknown_fk_target",
						message: `FK ${table.accessor}.${col.tsName} references unknown table ${targetTable}`,
						suggestions: [
							"Regenerate the client after schema changes (`neoorm generate`)",
							`Valid table accessors: ${formatCandidateList(listTableAccessors(manifest))}`,
						],
					});
					continue;
				}
				const columnExists = target.columns.some(
					(c) =>
						c.sqlName === targetColumn || c.tsName === targetColumn,
				);
				if (!columnExists) {
					errors.push({
						code: "unknown_fk_column",
						message: `FK ${table.accessor}.${col.tsName} references unknown column ${targetTable}.${targetColumn}`,
						suggestions: [
							`Valid columns on "${target.accessor}": ${formatCandidateList(listColumnTsNames(target))}`,
						],
					});
				}
				continue;
			}

			if (col.kind !== "fk" && !getColumnType(col.kind)) {
				errors.push({
					code: "unknown_column_kind",
					message: `Unknown column kind "${col.kind}" on ${table.accessor}.${col.tsName}`,
					suggestions: [
						`Import the plugin that provides the "${col.kind}" column type`,
						"Register plugins in neoorm.config.ts if using a custom type",
					],
				});
			}
		}

		for (const fk of table.foreignKeys ?? []) {
			const target = Object.values(manifest.tables).find(
				(item) => item.sqlName === fk.targetTable,
			);
			if (!target) {
				errors.push({
					code: "unknown_fk_target",
					message: `FK constraint ${fk.name} on ${table.accessor} references unknown table ${fk.targetTable}`,
				});
			}
		}

		for (const issue of checkRelationNames(table)) {
			errors.push(issue);
		}
	}

	// Model names are the PascalCase singular of the accessor and become bare
	// `export const <Model>Schema` identifiers. Two distinct accessors can
	// collapse to one model name (my_tables & myTable → MyTable), which emits
	// duplicate exports that do not compile. Fail fast with the colliding pair.
	const accessorsByModelName = new Map<string, string>();
	for (const table of Object.values(manifest.tables)) {
		const modelName = modelTypeName(table.accessor);
		const prior = accessorsByModelName.get(modelName);
		if (prior !== undefined && prior !== table.accessor) {
			errors.push({
				code: "duplicate_model_name",
				message: `Tables "${prior}" and "${table.accessor}" both map to model name "${modelName}"`,
				suggestions: [
					"Model names are the PascalCase singular of the accessor, so accessors differing only by case or pluralization collide",
					"Rename one of the tables so their singular model names differ",
				],
			});
		}
		accessorsByModelName.set(modelName, table.accessor);
	}

	return errors;
}

/**
 * Relation names must be unique per table and must not collide with a column
 * name: the emitted query types place scalar filters (keyed by `column.tsName`)
 * and relation filters (keyed by `relation.name`) in the same interfaces
 * (`*Where`, create/update input types), so a duplicate identifier does not
 * compile. Duplicate relation names today are silently masked elsewhere —
 * only the first relation with a name wins — which is equally broken.
 */
function checkRelationNames(table: ManifestTable): SchemaValidationIssue[] {
	const errors: SchemaValidationIssue[] = [];
	const columnTsNames = new Set(table.columns.map((c) => c.tsName));

	const seenRelations = new Map<string, ManifestRelation>();
	for (const rel of table.relations) {
		if (columnTsNames.has(rel.name)) {
			errors.push({
				code: "duplicate_relation",
				message: `Relation "${rel.name}" on table "${table.accessor}" collides with the column "${table.accessor}.${rel.name}" — the generated query types emit both under the same property name`,
				suggestions: [
					`Rename the foreign key to end in "Id" (e.g. "${rel.name}Id") so the relation gets the bare name`,
					`Or set an explicit relation name on the fk: fk("<target>").as("someRelation")`,
				],
			});
		}

		const existing = seenRelations.get(rel.name);
		if (existing) {
			const existingFrom = existing.fkColumn || existing.name;
			const relFrom = rel.fkColumn || rel.name;
			errors.push({
				code: "duplicate_relation",
				message: `Relation "${rel.name}" on table "${table.accessor}" is declared for both "${existingFrom}" and "${relFrom}"`,
				suggestions: [
					`Give each fk() a unique relation name via .as("uniqueRelationName")`,
					"Every relation name must be unique on the table",
				],
			});
			continue;
		}
		seenRelations.set(rel.name, rel);
	}

	return errors;
}
