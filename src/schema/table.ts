import { schemaError } from "../runtime/error-builders.js";
import { SchemaErrorCode } from "../runtime/error-codes.js";
import type { ColumnBuilder, ColumnMeta } from "./column.js";
import type { InferColumnValue } from "./column-where.js";
import type { ManyToManyExtra } from "./many-to-many.js";
import type {
	FkBuilder,
	FkDeferrable,
	OnDeleteAction,
	OnUpdateAction,
} from "./relation.js";
import { registerTable } from "./table-registry.js";

export type ColumnDef = ColumnBuilder<unknown> | FkBuilder | ManyToManyExtra;

/** Runtime `_meta` on scalar and FK column builders (`many()` has none). */
export function getColumnMeta(col: ColumnDef): ColumnMeta | undefined {
	if (!("_meta" in col)) return undefined;
	return col._meta;
}

/**
 * Keys of a table's columns object that are real scalar/FK columns, excluding
 * virtual many-to-many relation columns (which are typed as relations, not
 * columns, in select/where/create/update payloads).
 */
export type ScalarColumnKeys<TColumns extends Record<string, ColumnDef>> = {
	[K in keyof TColumns]: TColumns[K] extends ManyToManyExtra ? never : K;
}[keyof TColumns & string];

export type OwnedColumn<TName extends string, TCol extends string> = {
	tableName: TName;
	columnName: TCol;
};

/** Re-type a column so its meta records the owning table + column name. */
export type AttachOwner<
	C extends ColumnDef,
	TName extends string,
	TCol extends string,
> =
	C extends ColumnBuilder<infer V, infer M>
		? ColumnBuilder<V, M & OwnedColumn<TName, TCol>>
		: C;

type TableColumnKeys<TColumns extends Record<string, ColumnDef>> = {
	[K in keyof TColumns]: K extends
		| "_tableName"
		| "_columns"
		| "_extras"
		| "_columnNaming"
		| "_targetRef"
		| "_accessor"
		? never
		: K;
}[keyof TColumns & string];

/** Owner-typed column accessors mixed onto `table()` results. */
export type TableColumns<
	TName extends string,
	TColumns extends Record<string, ColumnDef>,
> = {
	[K in TableColumnKeys<TColumns>]: AttachOwner<
		TColumns[K],
		TName,
		K & string
	>;
};

/** Name of the primary-key column (falls back to an `id` column). */
export type PkColumnName<TColumns> = {
	[K in keyof TColumns]: TColumns[K] extends ColumnBuilder<unknown, infer M>
		? M extends { primary: true }
			? K
			: M extends { kind: "id" }
				? K
				: never
		: never;
}[keyof TColumns & string];

export type IndexWherePredicate = Record<
	string,
	boolean | number | string | null
>;

/** Scalar literal accepted in a partial-index predicate. */
export type IndexWhereLiteral =
	| boolean
	| number
	| bigint
	| string
	| Date
	| null;

/**
 * Per-column operator bag for a partial-index predicate.
 * Mirrors the scalar operators `compileIndexWhere` supports at runtime;
 * multiple operators on one column are ANDed (`{ gt: 5, lt: 10 }`).
 */
export type IndexWhereColumnFilter<
	TValue extends boolean | number | bigint | string | Date =
		| boolean
		| number
		| bigint
		| string
		| Date,
> = {
	equals?: TValue | null;
	gt?: TValue;
	gte?: TValue;
	lt?: TValue;
	lte?: TValue;
	in?: readonly TValue[];
	notIn?: readonly TValue[];
	contains?: string;
	startsWith?: string;
	endsWith?: string;
	search?: string;
	mode?: "default" | "insensitive";
	isNull?: true;
	isNotNull?: true;
};

export type IndexWhereColumnValue = IndexWhereLiteral | IndexWhereColumnFilter;

type IndexFilterValue<TCol extends ColumnDef> =
	| NonNullable<IndexWhereValue<TCol>>
	| Date;

export type IndexMethod =
	| "btree"
	| "hash"
	| "gin"
	| "gist"
	| "brin"
	| "bloom"
	| "fulltext";

export type IndexExpr = {
	readonly kind: "indexExpr";
	readonly sql: string;
};

export type IndexKeyInput = string | IndexExpr;

export type IndexDef = {
	kind: "index";
	keys: readonly IndexKeyInput[];
	columns: readonly string[];
	unique: boolean;
	using?: IndexMethod;
	opclass?: string;
	with?: BloomIndexOptions;
	where?: IndexWherePredicate;
};

export type PrimaryKeyDef = {
	kind: "primaryKey";
	columns: readonly string[];
};

export type ForeignKeyDef<
	TAs extends string = string,
	TInverse extends string = string,
	TTarget extends string = string,
> = {
	kind: "foreignKey";
	columns: readonly string[];
	targetTable: TTarget;
	targetColumns: readonly string[];
	_as: TAs;
	_inverse: TInverse;
	_onDelete?: OnDeleteAction;
	_onUpdate?: OnUpdateAction;
	_deferrable?: FkDeferrable;
	constraintName?: string;
};

export type ForeignKeyBuilder<
	TAs extends string = string,
	TInverse extends string = string,
	TTarget extends string = string,
> = {
	readonly kind: "foreignKey";
	readonly columns: readonly string[];
	readonly targetTable: TTarget;
	readonly targetColumns: readonly string[];
	readonly _as: TAs;
	readonly _inverse: TInverse;
	readonly _onDelete?: OnDeleteAction;
	readonly _onUpdate?: OnUpdateAction;
	readonly _deferrable?: FkDeferrable;
	readonly constraintName?: string;
	/** Target table accessor and referenced column names. */
	references<TNext extends string>(
		table: TNext,
		...targetColumns: readonly string[]
	): ForeignKeyBuilder<TAs, TInverse, TNext>;
	/** Relation name on this table. */
	as<TNext extends string>(
		name: TNext,
	): ForeignKeyBuilder<TNext, TInverse, TTarget>;
	/** Relation name on the target table. */
	inverse<TNext extends string>(
		name: TNext,
	): ForeignKeyBuilder<TAs, TNext, TTarget>;
	/** `ON DELETE` action for the composite foreign-key constraint. */
	onDelete(action: OnDeleteAction): ForeignKeyBuilder<TAs, TInverse, TTarget>;
	/** `ON UPDATE` action for the composite foreign-key constraint. */
	onUpdate(action: OnUpdateAction): ForeignKeyBuilder<TAs, TInverse, TTarget>;
	/** Mark the constraint `DEFERRABLE` (Postgres and SQLite). */
	deferrable(
		timing?: FkDeferrable,
	): ForeignKeyBuilder<TAs, TInverse, TTarget>;
	/** Map to a database constraint name. */
	map(name: string): ForeignKeyBuilder<TAs, TInverse, TTarget>;
};

export type TableExtra =
	| IndexDef
	| PrimaryKeyDef
	| IndexBuilder
	| ForeignKeyDef
	| ForeignKeyBuilder;

export type ColumnNaming = "snakeCase" | "camelCase";

/** Options for {@link table}. */
export type TableOptions<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
	TExtras extends readonly TableExtra[] = readonly TableExtra[],
> = {
	columnNaming?: ColumnNaming;
	extras?: (t: TableScope<TColumns>) => TExtras;
};

export type TableDef<
	TName extends string = string,
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
	TTargetRef extends string = string,
	TExtras extends readonly TableExtra[] = readonly TableExtra[],
> = {
	readonly _tableName: TName;
	readonly _accessor?: string;
	readonly _columns: TColumns;
	readonly _extras: TExtras;
	readonly _targetRef: TTargetRef;
	readonly _columnNaming?: ColumnNaming;
};

export type ColumnRefs<TColumns extends Record<string, ColumnDef>> = {
	readonly [K in keyof TColumns]: K &
		string & {
			readonly __colName?: K & string;
			readonly __tableCols?: TColumns;
		};
};

/**
 * Branded column-name ref. Runtime is still a plain string; the phantom
 * `__tableCols` lets top-level `index()` / `unique()` infer the table's
 * columns from `t.col` args so `.where()` gets key completion.
 */
export type ColumnRef<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
> = string & {
	readonly __tableCols?: TColumns;
};

/**
 * Column-name key for index/PK/FK declarations. Without table context
 * (default columns) any string is accepted; once `TColumns` is inferred
 * from `t.col` refs, only real column names validate so typos error.
 * Expression keys stay separate (`IndexExpr` in each signature).
 */
export type ColumnKey<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
> = Extract<keyof TColumns & string, string> & {
	readonly __tableCols?: TColumns;
};

/**
 * Per-column value for a partial-index predicate.
 * Scalar columns keep their precise types (including string-literal unions
 * for enums) so IDEs autocomplete values; anything else (dates, json,
 * bigint, …) falls back to the primitive union `compileIndexWhere`
 * supports at runtime.
 */
export type IndexWhereValue<TCol extends ColumnDef> =
	InferColumnValue<TCol, Record<string, TableDef>> extends infer V
		? [V] extends [boolean | number | string | null]
			? V | null
			: boolean | number | string | null
		: never;

/**
 * Predicate for partial indexes (`index(...).where()` / `unique(...).where()`).
 * Keys come from the table's columns, so IDEs get autocomplete; values are
 * flat scalars (`null` → `IS NULL`) or operator bags (`gt`, `in`, `isNull`,
 * `contains`, …), plus `AND` / `OR` / `NOT` combinators like query `where`.
 * Matches what `compileIndexWhere` supports at runtime.
 */
export type IndexWhereInput<TColumns extends Record<string, ColumnDef>> = {
	[K in ScalarColumnKeys<TColumns> | "AND" | "OR" | "NOT"]?: K extends
		| "AND"
		| "OR"
		? IndexWhereInput<TColumns> | readonly IndexWhereInput<TColumns>[]
		: K extends "NOT"
			? IndexWhereInput<TColumns>
			: K extends ScalarColumnKeys<TColumns>
				?
						| IndexWhereValue<TColumns[K]>
						| IndexWhereColumnFilter<IndexFilterValue<TColumns[K]>>
				: never;
};

type IndexScopeKeys<TColumns extends Record<string, ColumnDef>> = readonly (
	| Extract<keyof TColumns & string, string>
	| IndexExpr
)[];

/**
 * `index()` / `unique()` bound to the enclosing `table()` so `.where()`
 * is typed. Exposed as `t.index` / `t.unique` on the extras scope.
 * Omitted when the table has a column with the same name (use the
 * top-level `index()` / `unique()` instead, which infers the same typed
 * predicate from `t.col` keys).
 */
export type IndexScopeHelpers<TColumns extends Record<string, ColumnDef>> =
	("index" extends Extract<keyof TColumns, string>
		? Record<never, never>
		: {
				index(
					...keys: IndexScopeKeys<TColumns>
				): IndexBuilder<TColumns>;
			}) &
		("unique" extends Extract<keyof TColumns, string>
			? Record<never, never>
			: {
					unique(
						...keys: IndexScopeKeys<TColumns>
					): IndexBuilder<TColumns>;
				});

/** Extras-callback scope: column refs plus typed `t.index` / `t.unique`. */
export type TableScope<TColumns extends Record<string, ColumnDef>> =
	ColumnRefs<TColumns> & IndexScopeHelpers<TColumns>;

/**
 * `WITH` storage options for `USING bloom` indexes.
 *
 * `cols` maps positionally to the index keys (`col1`, `col2`, … in DDL),
 * so its length must match the number of keys. `length` is the bloom
 * signature length. Omit `.with()` entirely for server defaults.
 */
export type BloomIndexOptions = {
	length?: number;
	cols?: readonly number[];
};

export type IndexBuilder<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
> = {
	readonly kind: "index";
	readonly keys: readonly IndexKeyInput[];
	readonly columns: readonly string[];
	readonly unique: boolean;
	readonly _using?: IndexMethod;
	readonly _opclass?: string;
	readonly _with?: BloomIndexOptions;
	using(method: IndexMethod): IndexBuilder<TColumns>;
	ops(opclass: string): IndexBuilder<TColumns>;
	/** Bloom `WITH` options (requires `.using("bloom")`). */
	with(options: BloomIndexOptions): IndexBuilder<TColumns>;
	/**
	 * Partial index: only index rows matching the predicate.
	 * Flat equality plus `AND` / `OR` / `NOT` and per-column operators
	 * (`gt`, `in`, `isNull`, `contains`, …), like query `where`.
	 */
	where(predicate: IndexWhereInput<TColumns>): IndexDef;
};

function identifierTsNames(keys: readonly IndexKeyInput[]): string[] {
	return keys.filter((key): key is string => typeof key === "string");
}

export function isIndexExpr(value: unknown): value is IndexExpr {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { kind?: string }).kind === "indexExpr" &&
		typeof (value as { sql?: unknown }).sql === "string"
	);
}

/** SQL expression index key (`lower(email)`), not a column identifier. */
export function expr(sql: string): IndexExpr {
	return { kind: "indexExpr", sql };
}

function createIndexBuilder<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
>(state: {
	keys: readonly IndexKeyInput[];
	unique: boolean;
	using?: IndexMethod;
	opclass?: string;
	with?: BloomIndexOptions;
}): IndexBuilder<TColumns> {
	const def: IndexDef = {
		kind: "index",
		keys: state.keys,
		columns: identifierTsNames(state.keys),
		unique: state.unique,
		...(state.using ? { using: state.using } : {}),
		...(state.opclass ? { opclass: state.opclass } : {}),
		...(state.with ? { with: state.with } : {}),
	};
	return {
		kind: "index",
		keys: state.keys,
		columns: def.columns,
		unique: state.unique,
		...(state.using ? { _using: state.using } : {}),
		...(state.opclass ? { _opclass: state.opclass } : {}),
		...(state.with ? { _with: state.with } : {}),
		using(method: IndexMethod) {
			return createIndexBuilder({ ...state, using: method });
		},
		ops(opclass: string) {
			return createIndexBuilder({ ...state, opclass });
		},
		with(options: BloomIndexOptions) {
			return createIndexBuilder({ ...state, with: options });
		},
		where(predicate: IndexWhereInput<TColumns>) {
			return { ...def, where: predicate as IndexWherePredicate };
		},
	};
}

/**
 * Create a non-unique index on one or more columns (use in table extras).
 * When keys come from the extras scope (`t.col`), the table's columns are
 * inferred: `.where()` gets key completion and unknown key names error.
 * Raw strings stay untyped.
 */
export function index<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
>(
	...keys: readonly (ColumnKey<TColumns> | IndexExpr)[]
): IndexBuilder<TColumns> {
	return createIndexBuilder<TColumns>({ keys, unique: false });
}

/**
 * Create a unique index on one or more columns (use in table extras).
 * Supports `.where()` for partial uniques; when keys come from the extras
 * scope (`t.col`), the predicate is typed and unknown key names error.
 * Raw strings stay untyped.
 */
export function unique<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
>(
	...keys: readonly (ColumnKey<TColumns> | IndexExpr)[]
): IndexBuilder<TColumns> {
	return createIndexBuilder<TColumns>({ keys, unique: true });
}

/** Strip column-ref brands back to plain string literals. */
type UnbrandColumnNames<T extends readonly string[]> = {
	[I in keyof T]: T[I] extends { readonly __colName?: infer N extends string }
		? N
		: T[I];
};

/** Declare a composite primary key (use in table extras). */
export function primaryKey<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
	const T extends readonly string[] = readonly [],
>(
	...columns: T & readonly ColumnKey<TColumns>[]
): { kind: "primaryKey"; columns: UnbrandColumnNames<T> } {
	return {
		kind: "primaryKey",
		columns: columns as unknown as UnbrandColumnNames<T>,
	};
}

function createForeignKeyBuilder<
	TAs extends string,
	TInverse extends string,
	TTarget extends string,
>(
	state: ForeignKeyDef<TAs, TInverse, TTarget>,
): ForeignKeyBuilder<TAs, TInverse, TTarget> {
	return {
		kind: "foreignKey",
		columns: state.columns,
		targetTable: state.targetTable,
		targetColumns: state.targetColumns,
		_as: state._as,
		_inverse: state._inverse,
		...(state._onDelete ? { _onDelete: state._onDelete } : {}),
		...(state._onUpdate ? { _onUpdate: state._onUpdate } : {}),
		...(state._deferrable ? { _deferrable: state._deferrable } : {}),
		...(state.constraintName
			? { constraintName: state.constraintName }
			: {}),
		references<TNext extends string>(
			table: TNext,
			...targetColumns: readonly string[]
		) {
			return createForeignKeyBuilder({
				...state,
				targetTable: table,
				targetColumns,
			});
		},
		as<TNext extends string>(name: TNext) {
			return createForeignKeyBuilder({ ...state, _as: name });
		},
		inverse<TNext extends string>(name: TNext) {
			return createForeignKeyBuilder({ ...state, _inverse: name });
		},
		onDelete(action: OnDeleteAction) {
			return createForeignKeyBuilder({ ...state, _onDelete: action });
		},
		onUpdate(action: OnUpdateAction) {
			return createForeignKeyBuilder({ ...state, _onUpdate: action });
		},
		deferrable(timing: FkDeferrable = "immediate") {
			return createForeignKeyBuilder({ ...state, _deferrable: timing });
		},
		map(name: string) {
			return createForeignKeyBuilder({ ...state, constraintName: name });
		},
	};
}

/**
 * Declare a composite foreign-key constraint as a first-class relation
 * (use in table extras). Local columns must not also be `fk()`.
 * Keys from the extras scope (`t.col`) are validated against the table.
 */
export function foreignKey<
	TColumns extends Record<string, ColumnDef> = Record<string, ColumnDef>,
>(...columns: readonly ColumnKey<TColumns>[]): ForeignKeyBuilder<"", "", ""> {
	return createForeignKeyBuilder({
		kind: "foreignKey",
		columns,
		targetTable: "",
		targetColumns: [],
		_as: "",
		_inverse: "",
	});
}

function isColumnMap(value: unknown): value is Record<string, ColumnDef> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	// Extras (`foreignKey()`, indexes) are tagged with a string `kind`.
	// A column literally named `kind` is a builder, not that tag.
	if (!("kind" in value)) return true;
	const tagged = value.kind;
	return (
		typeof tagged === "object" &&
		tagged !== null &&
		"_meta" in tagged &&
		"_type" in tagged
	);
}

function resolveExtras<TColumns extends Record<string, ColumnDef>>(
	refs: TableScope<TColumns>,
	config?:
		| ((t: TableScope<TColumns>) => readonly TableExtra[])
		| TableOptions<TColumns>,
): readonly TableExtra[] {
	if (!config) {
		return [];
	}
	if (typeof config === "function") {
		return config(refs);
	}
	return config.extras ? config.extras(refs) : [];
}

function configColumnNaming(
	config:
		| ((t: TableScope<Record<string, ColumnDef>>) => readonly TableExtra[])
		| TableOptions<Record<string, ColumnDef>>
		| Record<string, ColumnDef>
		| undefined,
): ColumnNaming | undefined {
	if (
		typeof config !== "object" ||
		config === null ||
		Array.isArray(config)
	) {
		return undefined;
	}
	if (!("columnNaming" in config)) return undefined;
	const naming = config.columnNaming;
	if (naming === "snakeCase" || naming === "camelCase") return naming;
	return undefined;
}

function buildTableDef<
	TName extends string,
	TColumns extends Record<string, ColumnDef>,
	TExtras extends readonly TableExtra[],
>(
	sqlName: TName,
	columns: TColumns,
	extras: TExtras,
	columnNaming?: ColumnNaming,
): TableDef<TName, TColumns, `${TName}.${PkColumnName<TColumns>}`, TExtras> &
	TableColumns<TName, TColumns> {
	const pkColumnName = findPrimaryKeyColumn(columns);

	const def = {
		_tableName: sqlName,
		_columns: columns,
		_extras: extras,
		_targetRef: pkColumnName ? `${sqlName}.${pkColumnName}` : `${sqlName}.`,
		...(columnNaming ? { _columnNaming: columnNaming } : {}),
	} as unknown as TableDef<
		TName,
		TColumns,
		`${TName}.${PkColumnName<TColumns>}`,
		TExtras
	> &
		TableColumns<TName, TColumns>;

	registerTable(def, columns as unknown as Record<string, unknown>);

	return Object.assign(def, columns) as TableDef<
		TName,
		TColumns,
		`${TName}.${PkColumnName<TColumns>}`,
		TExtras
	> &
		TableColumns<TName, TColumns>;
}

/**
 * Define a table and its columns.
 *
 * @param columns - Column map (`text()`, `fk()`, `many()`, etc.).
 * @param config - Extras callback for indexes/constraints, or `{ columnNaming, extras }`.
 *
 * @example
 * ```ts
 * users: table({ id: uuid().primary(), email: text().notNull() }),
 * postTags: table("post_tags", {
 *   postId: fk("posts").primary(),
 *   tagId: fk("tags").primary(),
 * }),
 * ```
 */
export function table<
	TColumns extends Record<string, ColumnDef>,
	TExtras extends readonly TableExtra[] = readonly [],
>(
	columns: TColumns,
	config?:
		| ((t: TableScope<TColumns>) => TExtras)
		| TableOptions<TColumns, TExtras>,
): TableDef<"", TColumns, `.${PkColumnName<TColumns>}`, TExtras> &
	TableColumns<"", TColumns>;
export function table<
	TName extends string,
	TColumns extends Record<string, ColumnDef>,
	TExtras extends readonly TableExtra[] = readonly [],
>(
	sqlName: TName,
	columns: TColumns,
	config?:
		| ((t: TableScope<TColumns>) => TExtras)
		| TableOptions<TColumns, TExtras>,
): TableDef<TName, TColumns, `${TName}.${PkColumnName<TColumns>}`, TExtras> &
	TableColumns<TName, TColumns>;
export function table(
	first: string | Record<string, ColumnDef>,
	second?:
		| Record<string, ColumnDef>
		| ((t: TableScope<Record<string, ColumnDef>>) => readonly TableExtra[])
		| TableOptions<Record<string, ColumnDef>>,
	third?:
		| ((t: TableScope<Record<string, ColumnDef>>) => readonly TableExtra[])
		| TableOptions<Record<string, ColumnDef>>,
): TableDef & TableColumns<string, Record<string, ColumnDef>> {
	// Extras scope: column-name refs plus `t.index` / `t.unique` helpers that
	// return table-typed builders (typed `.where()`). The helpers are only
	// attached when they don't shadow a same-named column.
	const toScope = (
		columnMap: Record<string, ColumnDef>,
	): TableScope<Record<string, ColumnDef>> => {
		const scope = Object.fromEntries(
			Object.keys(columnMap).map((k) => [k, k]),
		) as TableScope<Record<string, ColumnDef>>;
		if (!("index" in scope)) {
			(scope as Record<string, unknown>).index = index;
		}
		if (!("unique" in scope)) {
			(scope as Record<string, unknown>).unique = unique;
		}
		return scope;
	};
	if (typeof first === "string" && isColumnMap(second)) {
		const extras = resolveExtras(toScope(second), third);
		return buildTableDef(first, second, extras, configColumnNaming(third));
	}

	if (!isColumnMap(first)) {
		throw schemaError(
			SchemaErrorCode.invalid_column,
			"table() expects a column map as the first argument, or a SQL name followed by a column map",
		);
	}

	const extras = resolveExtras(toScope(first), second);
	return buildTableDef("", first, extras, configColumnNaming(second));
}

export function findPrimaryKeyColumn(
	columns: Record<string, ColumnDef>,
): string | undefined {
	for (const [tsName, col] of Object.entries(columns)) {
		if (getColumnMeta(col)?.primary === true) return tsName;
	}
	for (const [tsName, col] of Object.entries(columns)) {
		if (getColumnMeta(col)?.kind === "id") return tsName;
	}
	return undefined;
}
