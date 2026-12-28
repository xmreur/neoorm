import type { ValidationType } from "../codegen/validation/types.js";
import type { DatabaseProvider } from "../datasource-provider.js";
import type { BloomIndexOptions } from "../schema/table.js";

export type CoreColumnKind =
	| "id"
	| "text"
	| "bool"
	| "int"
	| "timestamp"
	| "real"
	| "double"
	| "date"
	| "time"
	| "interval"
	| "inet"
	| "cidr"
	| "xml"
	| "money"
	| "int4Range"
	| "int8Range"
	| "numRange"
	| "tsRange"
	| "tstzRange"
	| "dateRange"
	| "uuidArray"
	| "enumArray"
	| "fk";
export type ColumnKindMeta = CoreColumnKind | (string & {});

export type ManifestColumn = {
	tsName: string;
	sqlName: string;
	kind: ColumnKindMeta;
	nullable: boolean;
	unique: boolean;
	primary: boolean;
	index?: boolean;
	hidden?: boolean;
	defaultValue?: unknown;
	defaultNow: boolean;
	updatedAt?: boolean;
	typeOptions?: Record<string, unknown>;
	fkTarget?: string;
	fkAs?: string;
	fkInverse?: string;
	onDelete?: string;
	onUpdate?: string;
	deferrable?: string;
	fkConstraintName?: string;
	uniqueConstraintName?: string;
	storageSqlType?: string;
	checkExpression?: string;
	/** Stored `GENERATED ALWAYS AS` expression. Distinct from serial `generated`. */
	generatedExpression?: string;
	generated?: boolean;
	/** Structured CHECK helper values for validation emit. Ignored by migration diffs. */
	checkMin?: number | string;
	checkMax?: number | string;
	checkPositive?: boolean;
	/** Require `col >= 0`. Stored for validation emit. Ignored by migration diffs. */
	checkNonNegative?: boolean;
	checkMinLength?: number;
	checkMaxLength?: number;
	checkNotEmpty?: boolean;
	/** Allowed strings compiled to `CHECK (col IN (...))`. Stored for validation emit. Ignored by migration diffs. */
	checkIn?: readonly string[];
	/** Allowed numbers compiled to `CHECK (col IN (...))`. Stored for validation emit. Ignored by migration diffs. */
	checkInNumber?: readonly (number | string)[];
	/** Client-side email format for validation emit. Ignored by migration diffs. */
	checkEmail?: boolean;
	/** Client-side URL format for validation emit. Ignored by migration diffs. */
	checkUrl?: boolean;
	/** JSON column validation shape for codegen. Ignored by migration diffs. */
	validation?: ValidationType;
};

export type ManifestEnumType = {
	values: readonly string[];
};

export type ManifestRelation = {
	name: string;
	targetTable: string;
	targetAccessor: string;
	fkColumn: string;
	fkSqlColumn: string;
	targetColumn: string;
	fkColumns?: readonly string[];
	fkSqlColumns?: readonly string[];
	targetColumns?: readonly string[];
	referencedSqlColumns?: readonly string[];
	cardinality: "one" | "many";
	inverse: string;
	onDelete?: string;
	onUpdate?: string;
	deferrable?: string;
};

export type ManifestForeignKey = {
	name: string;
	columns: readonly string[];
	targetTable: string;
	targetColumns: readonly string[];
	onDelete?: string;
	onUpdate?: string;
	deferrable?: string;
};

export type ManifestManyToMany = {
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

export type IndexMethod =
	| "btree"
	| "hash"
	| "gin"
	| "gist"
	| "brin"
	| "bloom"
	| "fulltext";

export type ManifestIndexKey = {
	sqlName?: string;
	expr?: string;
	opclass?: string;
};

export type ManifestIndex = {
	name: string;
	columns: readonly string[];
	unique: boolean;
	sqlName?: string;
	whereSql?: string;
	using?: IndexMethod;
	opclass?: string;
	with?: BloomIndexOptions;
	keys?: readonly ManifestIndexKey[];
};

export type ManifestTable = {
	accessor: string;
	sqlName: string;
	schemaName?: string;
	columnNaming?: "snakeCase" | "camelCase";
	columns: ManifestColumn[];
	relations: ManifestRelation[];
	indexes: ManifestIndex[];
	primaryKey: readonly string[];
	foreignKeys?: ManifestForeignKey[];
};

export type Manifest = {
	version: 1;
	provider?: DatabaseProvider;
	/** In-memory CLI connection string. Never written to generated files. */
	url?: string;
	/** SQLite file path or `:memory:`. Not a connection URL. */
	sqlitePath?: string;
	tables: Record<string, ManifestTable>;
	manyToMany: ManifestManyToMany[];
	extensions?: string[];
	enumMode?: "check" | "union" | "native";
	enumTypes?: Record<string, ManifestEnumType>;
	/** Modules the generated client imports so column plugins register before queries run. */
	pluginModules?: string[];
};

export type CompiledQuery = {
	text: string;
	params: unknown[];
};

export type WhereOperator =
	| "equals"
	| "contains"
	| "startsWith"
	| "endsWith"
	| "search"
	| "gt"
	| "gte"
	| "lt"
	| "lte"
	| "in"
	| "notIn"
	| "isNull"
	| "isNotNull";

export type OperatorMap = Record<
	WhereOperator,
	(sqlColumn: string, paramIndex: number) => string
>;

export type ColumnAlter = {
	sqlName: string;
	setType?: ManifestColumn;
	fromSqlType?: string;
	setNullable?: boolean;
	setDefault?: ManifestColumn | null;
	setUnique?: boolean;
	dropUniqueConstraint?: string;
	setCheckExpression?: string | null;
	/** Next stored expression, or `null` when generation is removed. */
	setGeneratedExpression?: string | null;
	/** Previous column had a check. MySQL/MariaDB drop that named check before replacing it. */
	dropCheck?: boolean;
};

export type FkChange = {
	column: string;
	columns?: readonly string[];
	add?: {
		target: string;
		targetColumns?: readonly string[];
		onDelete?: string;
		onUpdate?: string;
		deferrable?: string;
		constraintName?: string;
	};
	drop?: string;
};

export type TableDiff = {
	table: ManifestTable;
	create?: boolean;
	drop?: boolean;
	addColumns?: ManifestColumn[];
	dropColumns?: string[];
	renameColumns?: Array<{ from: string; to: string }>;
	/** Previous SQL name when the accessor stayed and the table was renamed. */
	renameFromSqlName?: string;
	/** Previous PostgreSQL schema when the table moves with SET SCHEMA. */
	moveFromSchema?: string;
	alterColumns?: ColumnAlter[];
	addIndexes?: ManifestIndex[];
	dropIndexes?: string[];
	/** Same index shape, different SQL name (table renames change `{table}_{keys}_idx`). */
	renameIndexes?: Array<{
		from: string;
		to: string;
		index: ManifestIndex;
	}>;
	fkChanges?: FkChange[];
	manifest?: Manifest;
};

export type DestructiveChangeKind =
	| "drop_table"
	| "drop_column"
	| "alter_column_type"
	| "alter_column_type_manual"
	| "alter_enum_manual"
	| "add_column_not_null"
	| "set_not_null"
	| "drop_index"
	| "drop_fk"
	| "alter_primary_key";

export type DestructiveChange = {
	kind: DestructiveChangeKind;
	table: string;
	detail: string;
	sql: string;
};

export type ManifestDiff = {
	isInitial: boolean;
	sql: string[];
	destructive: DestructiveChange[];
};

export type RenameHints = {
	/** Old table SQL name → new table SQL name (e.g. `{ posts: "articles" }`). */
	tables?: Record<string, string>;
	/** New table SQL name → `{ oldColSqlName: newColSqlName }`. */
	columns?: Record<string, Record<string, string>>;
};

export type DiffManifestOptions = {
	renames?: RenameHints;
};

export type TableRenameCandidates = {
	dropped: ManifestTable[];
	added: ManifestTable[];
};

export type ColumnRenameCandidateGroup = {
	tableSqlName: string;
	prevTableSqlName: string;
	dropped: ManifestColumn[];
	added: ManifestColumn[];
};

export type CreateTableOptions = {
	inlineForeignKeys?: boolean;
	manifest?: Manifest;
};

export type DialectName = "postgresql" | "sqlite" | "mysql" | "mariadb";

export type Dialect = {
	readonly name: DialectName;
	readonly supportsReturning: boolean;
	/** UPDATE … RETURNING. False on MariaDB 10.11 (INSERT/DELETE RETURNING still work). */
	readonly supportsUpdateReturning: boolean;
	/** Postgres-only: xmax is used by findOrCreate to distinguish insert vs conflict. */
	readonly supportsXmax: boolean;
	quoteIdentifier(name: string): string;
	tableRef(table: ManifestTable): string;
	columnType(col: ManifestColumn, manifest?: Manifest): string;
	resolveIndexSqlName(tableSqlName: string, index: ManifestIndex): string;
	emitCreateExtensions(extensions: readonly string[]): string[];
	emitCreateSchema(schema: string | undefined): string;
	emitCreateEnumTypes(
		enumTypes: Record<string, { values: readonly string[] }>,
		schemaName?: string,
	): string[];
	/** Postgres `ALTER TYPE … ADD VALUE`. Null when the dialect has no enum type. */
	emitAddEnumValue(
		typeName: string,
		value: string,
		schemaName?: string,
	): string | null;
	/** Postgres `DROP TYPE`. Null when the dialect has no enum type. */
	emitDropEnumType(typeName: string, schemaName?: string): string | null;
	emitCreateTable(table: ManifestTable, options?: CreateTableOptions): string;
	emitDropTable(table: ManifestTable): string;
	emitCreateIndex(
		table: ManifestTable,
		index: ManifestIndex,
		manifest?: Manifest,
	): string;
	emitDropIndex(
		indexName: string,
		tableSqlName?: string,
		schemaName?: string,
	): string;
	emitDropConstraint(tableSqlName: string, constraintName: string): string;
	emitAlterTable(table: ManifestTable, diff: TableDiff): string[];
	emitAlterColumn(
		table: ManifestTable,
		alter: ColumnAlter,
		manifest?: Manifest,
	): string[];
	emitAddForeignKey(table: ManifestTable, col: ManifestColumn): string;
	emitAddTableForeignKey(
		table: ManifestTable,
		fk: ManifestForeignKey,
	): string;
	whereOperators: OperatorMap;
	/** Bind placeholder for 1-based param `index` (`$1` or `?`). */
	placeholder(index: number): string;
	ilike(sqlColumn: string, paramIndex: number): string;
	regex(sqlColumn: string, paramIndex: number, insensitive: boolean): string;
	/** Prefix between `INSERT` and `INTO`, e.g. `"IGNORE "` on MySQL. */
	insertIgnoreModifier(): string;
	onConflictDoNothing(): string;
	upsertConflictSql(
		conflictCols: string,
		setClauses: string,
		conflictWhere?: string,
	): string;
	excludedRef(quotedCol: string): string;
	defaultNowExpression(): string;
	emitCreateMigrationsTable(tableRef: string): string;
	castToInt(expr: string): string;
	castToNumeric(expr: string): string;
	rowToJsonObject(
		columns: readonly ManifestColumn[],
		refs: string[],
		aliasExpr: string,
	): string;
	jsonBuildObjectExpr(entries: string[]): string;
	jsonAggExpr(expr: string): string;
	/** Aggregate `expr` in `orderBy` order. `orderBy` is the sort list without the ORDER BY keyword. */
	jsonAggOrderedExpr(expr: string, orderBy: string): string;
	jsonAggFilterExpr(expr: string, predicate: string): string;
};
