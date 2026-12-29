import type { ColumnBuilder } from "./column.js";
import type { ColumnWhereInput, InferColumnValue } from "./column-where.js";
import type { ManyToManyExtra } from "./many-to-many.js";
import type { FkBuilder, FkMeta } from "./relation.js";
import type {
	ColumnDef,
	ScalarColumnKeys,
	TableDef,
	TableExtra,
} from "./table.js";

type IsPrimary<T> =
	T extends ColumnBuilder<unknown, infer M>
		? M extends { primary: true }
			? true
			: false
		: false;

type IsGenerated<T> =
	T extends ColumnBuilder<unknown, infer M>
		? M extends { kind: "serial" }
			? true
			: false
		: false;

type IsRequired<T> =
	T extends ColumnBuilder<unknown, infer M>
		? M extends { nullable: false; primary: true }
			? false
			: M extends { defaultNow: true }
				? false
				: M extends { defaultValue: unknown }
					? false
					: M extends { nullable: false }
						? true
						: false
		: T extends FkBuilder
			? false
			: false;

/** Inferred select row shape for a table's scalar columns. */
export type InferSelectRow<
	TColumns extends Record<string, ColumnDef>,
	TSchema extends Record<string, TableDef> = Record<string, TableDef>,
> = {
	[K in ScalarColumnKeys<TColumns>]: InferColumnValue<TColumns[K], TSchema>;
};

/** Default query row — omits schema `.hidden()` columns unless explicitly selected. */
export type InferVisibleRow<
	TColumns extends Record<string, ColumnDef>,
	TSchema extends Record<string, TableDef> = Record<string, TableDef>,
> = Omit<InferSelectRow<TColumns, TSchema>, HiddenKeys<TColumns>>;

/** Inferred create/insert payload for a table (required fields enforced). */
export type InferInsertRow<
	TColumns extends Record<string, ColumnDef>,
	TSchema extends Record<string, TableDef> = Record<string, TableDef>,
> = {
	[K in ScalarColumnKeys<TColumns> as IsPrimary<TColumns[K]> extends true
		? never
		: IsGenerated<TColumns[K]> extends true
			? never
			: K]?: InferColumnValue<TColumns[K], TSchema>;
} & {
	[K in ScalarColumnKeys<TColumns> as IsRequired<TColumns[K]> extends true
		? K
		: never]: InferColumnValue<TColumns[K], TSchema>;
};

/** Primary-key reference for relation `connect` writes (`{ id }` when the PK is `id`). */
export type ExtraPrimaryKeyColumns<TExtras extends readonly TableExtra[]> =
	Extract<
		TExtras[number],
		{ kind: "primaryKey"; columns: readonly string[] }
	> extends { columns: infer C }
		? C extends readonly (infer N)[]
			? [string] extends [N]
				? never
				: N
			: never
		: never;

export type ConnectPkName<
	TColumns extends Record<string, ColumnDef>,
	TExtras extends readonly TableExtra[] = readonly TableExtra[],
> =
	| ScalarPkName<TColumns>
	| (ExtraPrimaryKeyColumns<TExtras> & keyof TColumns & string);

export type ConnectInput<
	TColumns extends Record<string, ColumnDef>,
	TSchema extends Record<string, TableDef> = Record<string, TableDef>,
	TExtras extends readonly TableExtra[] = readonly TableExtra[],
> = [ConnectPkName<TColumns, TExtras>] extends [never]
	? { id: string }
	: {
			[K in ConnectPkName<TColumns, TExtras>]: InferColumnValue<
				TColumns[K],
				TSchema
			>;
		};

type TableConnectInput<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = ConnectInput<
	TSchema[TAccessor]["_columns"],
	TSchema,
	TSchema[TAccessor]["_extras"]
>;

export type ConnectOrCreateItem<
	TColumns extends Record<string, ColumnDef>,
	TSchema extends Record<string, TableDef> = Record<string, TableDef>,
> = {
	where: Partial<InferSelectRow<TColumns, TSchema>>;
	create: InferInsertRow<TColumns, TSchema>;
};

export type OrderDirection = "asc" | "desc";

export type OrderByInput<TColumns extends Record<string, ColumnDef>> = {
	[K in ScalarColumnKeys<TColumns>]?: OrderDirection;
};

export type ScalarPkName<TColumns extends Record<string, ColumnDef>> = {
	[K in keyof TColumns]: TColumns[K] extends ColumnBuilder<unknown, infer M>
		? M extends { primary: true }
			? K
			: never
		: never;
}[keyof TColumns & string];

export type PrimaryKeyColumns<TColumns extends Record<string, ColumnDef>> =
	ScalarPkName<TColumns>;

export type CursorInput<
	TColumns extends Record<string, ColumnDef>,
	TOrderBy extends OrderByInput<TColumns>,
	TSchema extends Record<string, TableDef> = Record<string, TableDef>,
> = Pick<
	InferSelectRow<TColumns, TSchema>,
	| (keyof TOrderBy & keyof TColumns & ScalarColumnKeys<TColumns>)
	| ScalarPkName<TColumns>
>;

/** Expands mapped types so IDEs surface keys for autocomplete */
type Expand<T> = T extends infer O ? { [K in keyof O]: O[K] } : never;

/** Contributes no properties (avoids leaking a `[x: string]: never` index signature) */
type EmptyObject = Record<never, never>;

/** Merge a union of relation maps into one object (avoids unknown from UnionToIntersection). */
type MergeRelationUnion<U> = {
	[K in U extends unknown ? keyof U : never]?: U extends {
		[P in K]?: infer V;
	}
		? V
		: never;
};

/** Merge inverse relation entries without widening literal child accessors. */
type MergeInverseRelationUnion<U> = {
	[K in U extends unknown ? keyof U : never]?: Extract<
		U,
		{ [P in K]: unknown }
	>[K];
};

type FkMetaOf<C> =
	C extends FkBuilder<
		infer TTarget,
		infer TAs,
		infer TInverse,
		infer TUnique,
		infer TNullable
	>
		? FkMeta<TTarget, TAs, TInverse, TUnique, TNullable>
		: never;

/** Mirrors runtime `inferFkAs`: strips a trailing `Id`/`_id` suffix. */
type InferFkAs<C extends string> = C extends `${infer B}Id`
	? B
	: C extends `${infer B}_id`
		? B
		: C;

/** Singularizer matching runtime `singularize()` in `src/utils/inflect.ts`. */
type Uncountable =
	| "news"
	| "series"
	| "species"
	| "means"
	| "barracks"
	| "headquarters"
	| "aircraft"
	| "sheep"
	| "deer"
	| "fish"
	| "moose"
	| "salmon"
	| "trout";

/** Keep in sync with `IRREGULAR_SINGULAR` in `src/utils/inflect.ts`. */
type IrregularSingular = {
	people: "person";
	children: "child";
	men: "man";
	women: "woman";
	mice: "mouse";
	geese: "goose";
	teeth: "tooth";
	feet: "foot";
	cookies: "cookie";
	movies: "movie";
	zombies: "zombie";
	hoodies: "hoodie";
	calories: "calorie";
	selfies: "selfie";
	rookies: "rookie";
	brownies: "brownie";
	smoothies: "smoothie";
};

type ApplyCasing<S extends string, R extends string> =
	S extends Uppercase<S>
		? Uppercase<R>
		: S extends Capitalize<S>
			? Capitalize<R>
			: R;

type Singularize<S extends string> =
	Lowercase<S> extends infer L
		? L extends Uncountable
			? S
			: L extends keyof IrregularSingular
				? ApplyCasing<S, IrregularSingular[L]>
				: S extends `${infer B}sses`
					? `${B}ss`
					: S extends `${infer B}xes`
						? `${B}x`
						: S extends `${infer B}zes`
							? `${B}z`
							: S extends `${infer B}ches`
								? `${B}ch`
								: S extends `${infer B}shes`
									? `${B}sh`
									: S extends `${infer B}ies`
										? `${B}y`
										: S extends `${string}${"ss" | "us" | "is"}`
											? S
											: S extends `${infer B}s`
												? B
												: S
		: S;

export type FkRelationName<
	As extends string,
	K extends string,
> = string extends As ? InferFkAs<K> : As extends "" ? InferFkAs<K> : As;

export type FkInverseName<
	Inv extends string,
	TSourceAccessor extends string,
	TUnique extends boolean,
> = string extends Inv
	? TUnique extends true
		? Singularize<TSourceAccessor>
		: TSourceAccessor
	: Inv extends ""
		? TUnique extends true
			? Singularize<TSourceAccessor>
			: TSourceAccessor
		: Inv;

type FkColumnNames<TColumns extends Record<string, ColumnDef>> = {
	[K in keyof TColumns]: TColumns[K] extends FkBuilder ? K : never;
}[keyof TColumns & string];

type HasExactlyTwoFks<TColumns extends Record<string, ColumnDef>> =
	FkColumnNames<TColumns> extends infer First extends keyof TColumns & string
		? Exclude<FkColumnNames<TColumns>, First> extends infer Second extends
				keyof TColumns & string
			? Exclude<FkColumnNames<TColumns>, First | Second> extends never
				? true
				: false
			: false
		: false;

type HasPrimaryIdColumn<TColumns extends Record<string, ColumnDef>> = {
	[K in keyof TColumns]: TColumns[K] extends ColumnBuilder<unknown, infer M>
		? M extends { primary: true }
			? K
			: M extends { kind: "id" }
				? K
				: never
		: never;
}[keyof TColumns & string];

/** Junction / through tables: two FKs and no primary id column (e.g. post_tags). */
type IsThroughTable<TColumns extends Record<string, ColumnDef>> = [
	HasPrimaryIdColumn<TColumns>,
] extends [never]
	? HasExactlyTwoFks<TColumns>
	: false;

/** Map SQL table name (e.g. "users") to schema accessor (e.g. "users") */
export type SqlNameToAccessor<
	TSchema extends Record<string, TableDef>,
	TSqlName extends string,
> = {
	[K in keyof TSchema & string]: TSchema[K]["_tableName"] extends TSqlName
		? K
		: never;
}[keyof TSchema & string];

/** FK relations defined on this table's columns (as name -> target accessor) */
type OutgoingFkRelationEntry<
	TSchema extends Record<string, TableDef>,
	C extends ColumnDef,
	K extends string,
> =
	FkMetaOf<C> extends {
		target: infer TTarget extends string;
		as: infer As extends string;
	}
		? TTarget extends `${infer Acc}.${string}`
			? Acc extends keyof TSchema & string
				? IsThroughTable<TSchema[Acc]["_columns"]> extends true
					? never
					: { [P in FkRelationName<As, K>]: Acc }
				: never
			: TTarget extends keyof TSchema & string
				? IsThroughTable<TSchema[TTarget]["_columns"]> extends true
					? never
					: { [P in FkRelationName<As, K>]: TTarget }
				: never
		: never;

export type OutgoingFkRelations<
	TSchema extends Record<string, TableDef>,
	TColumns extends Record<string, ColumnDef>,
> = MergeRelationUnion<
	{
		[K in keyof TColumns]: OutgoingFkRelationEntry<
			TSchema,
			TColumns[K],
			K & string
		>;
	}[keyof TColumns]
>;

type ExtraFkRelationEntry<
	TSchema extends Record<string, TableDef>,
	E,
> = E extends {
	kind: "foreignKey";
	_as: infer As extends string;
	targetTable: infer T extends string;
}
	? As extends ""
		? never
		: T extends keyof TSchema & string
			? { [P in As]: T }
			: never
	: never;

export type ExtraOutgoingFkRelations<
	TSchema extends Record<string, TableDef>,
	TExtras extends readonly TableExtra[],
> = MergeRelationUnion<ExtraFkRelationEntry<TSchema, TExtras[number]>>;

type ExtraInverseFkRelationEntry<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TSourceAccessor extends keyof TSchema & string,
	E,
> = E extends {
	kind: "foreignKey";
	_inverse: infer Inv extends string;
	targetTable: infer T extends string;
}
	? Inv extends ""
		? never
		: T extends TAccessor
			? { [P in Inv]: TSourceAccessor }
			: never
	: never;

export type ExtraInverseFkRelations<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[S in keyof TSchema & string]: ExtraInverseFkRelationEntry<
			TSchema,
			TAccessor,
			S,
			TSchema[S]["_extras"][number]
		>;
	}[keyof TSchema & string]
>;

/** Inverse relations from other tables pointing at this table (inverse name -> source accessor) */
export type InverseRelationEntryForSource<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
	TSourceAccessor extends keyof TSchema & string,
	C extends ColumnDef,
	_K extends string,
> =
	IsThroughTable<TSchema[TSourceAccessor]["_columns"]> extends true
		? never
		: FkMetaOf<C> extends {
					target: infer TTarget extends string;
					inverse: infer Inv extends string;
					unique: infer TUnique extends boolean;
				}
			? [TTarget] extends [`${TTargetAccessor & string}.${string}`]
				? {
						[P in FkInverseName<
							Inv,
							TSourceAccessor,
							TUnique
						>]: TSourceAccessor;
					}
				: [TTarget] extends [TTargetAccessor]
					? {
							[P in FkInverseName<
								Inv,
								TSourceAccessor,
								TUnique
							>]: TSourceAccessor;
						}
					: never
			: never;

export type InverseRelationEntriesForTable<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TSourceAccessor extends keyof TSchema & string,
> = {
	[K in FkColumnNames<
		TSchema[TSourceAccessor]["_columns"]
	>]: InverseRelationEntryForSource<
		TSchema,
		TAccessor,
		TSourceAccessor,
		TSchema[TSourceAccessor]["_columns"][K],
		K
	>;
}[FkColumnNames<TSchema[TSourceAccessor]["_columns"]>];

export type InverseRelations<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeInverseRelationUnion<
	{
		[K in keyof TSchema & string]: MergeInverseRelationUnion<
			InverseRelationEntriesForTable<TSchema, TAccessor, K>
		>;
	}[keyof TSchema & string]
>;

type FkTargetMatchesAccessor<
	TSchema extends Record<string, TableDef>,
	TTarget extends string,
	TAccessor extends keyof TSchema & string,
> = [TTarget] extends [`${TAccessor}.${string}`]
	? true
	: [TTarget] extends [TAccessor]
		? true
		: false;

type OtherFkTarget<
	TSchema extends Record<string, TableDef>,
	TThroughAccessor extends keyof TSchema & string,
	TCurrentAccessor extends keyof TSchema & string,
	TFkCol extends FkColumnNames<TSchema[TThroughAccessor]["_columns"]>,
> =
	FkMetaOf<TSchema[TThroughAccessor]["_columns"][TFkCol]> extends {
		target: infer TTarget extends string;
	}
		? FkTargetMatchesAccessor<
				TSchema,
				TTarget,
				TCurrentAccessor
			> extends true
			? never
			: TTarget extends `${infer Acc}.${string}`
				? Acc extends keyof TSchema & string
					? Acc
					: never
				: TTarget extends keyof TSchema & string
					? TTarget
					: never
		: never;

/** M2M via junction tables: relation name = target table accessor */
type JunctionM2MEntry<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TThroughAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[C in FkColumnNames<
			TSchema[TThroughAccessor]["_columns"]
		>]: OtherFkTarget<
			TSchema,
			TThroughAccessor,
			TAccessor,
			C
		> extends infer Target extends keyof TSchema & string
			? { [P in Target]: Target }
			: never;
	}[FkColumnNames<TSchema[TThroughAccessor]["_columns"]>]
>;

type HasFkToEntries<
	TSchema extends Record<string, TableDef>,
	TThroughAccessor extends keyof TSchema & string,
	TAccessor extends keyof TSchema & string,
> = {
	[K in FkColumnNames<TSchema[TThroughAccessor]["_columns"]>]: FkMetaOf<
		TSchema[TThroughAccessor]["_columns"][K]
	> extends { target: infer TTarget extends string }
		? FkTargetMatchesAccessor<TSchema, TTarget, TAccessor> extends true
			? true
			: never
		: never;
}[FkColumnNames<TSchema[TThroughAccessor]["_columns"]>];

type HasFkTo<
	TSchema extends Record<string, TableDef>,
	TThroughAccessor extends keyof TSchema & string,
	TAccessor extends keyof TSchema & string,
> =
	HasFkToEntries<TSchema, TThroughAccessor, TAccessor> extends infer R
		? [R] extends [never]
			? false
			: true
		: false;

export type JunctionM2MRelations<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[K in keyof TSchema & string]: K extends TAccessor
			? never
			: IsThroughTable<TSchema[K]["_columns"]> extends true
				? HasFkTo<TSchema, K, TAccessor> extends true
					? JunctionM2MEntry<TSchema, TAccessor, K>
					: never
				: never;
	}[keyof TSchema & string]
>;

type M2MTargetOf<C> =
	C extends ManyToManyExtra<infer TTarget, infer _AAs, infer _AInv>
		? TTarget
		: never;

/** Relation name for an inline m2m on the source table (defaults to the column key). */
type M2MNameOf<K extends string, C> =
	C extends ManyToManyExtra<infer _TTarget, infer AAs, infer _AInv>
		? AAs extends ""
			? K
			: AAs
		: K;

/** Relation name for an inline m2m on the target table (defaults to the source accessor). */
type M2MInverseOf<TSource extends string, C> =
	C extends ManyToManyExtra<infer _TTarget, infer _AAs, infer AInv>
		? AInv extends ""
			? TSource
			: AInv
		: TSource;

type InlineM2MRelationEntry<
	TSchema extends Record<string, TableDef>,
	C extends ColumnDef,
	K extends string,
> = [C] extends [ManyToManyExtra]
	? M2MTargetOf<C> extends infer TTarget extends keyof TSchema & string
		? { [P in M2MNameOf<K, C>]: TTarget }
		: never
	: never;

/** Forward inline m2m relations (virtual manyToMany columns) on the source table. */
export type InlineM2MRelations<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeInverseRelationUnion<
	{
		[K in keyof TSchema[TAccessor]["_columns"]]: InlineM2MRelationEntry<
			TSchema,
			TSchema[TAccessor]["_columns"][K],
			K & string
		>;
	}[keyof TSchema[TAccessor]["_columns"]]
>;

type InlineM2MInverseRelationEntry<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TSourceAccessor extends keyof TSchema & string,
	C extends ColumnDef,
	_K extends string,
> = [C] extends [ManyToManyExtra]
	? M2MTargetOf<C> extends TAccessor
		? { [P in M2MInverseOf<TSourceAccessor, C>]: TSourceAccessor }
		: never
	: never;

/** Inverse inline m2m relations on the target table (name defaults to the source accessor). */
export type InlineM2MInverseRelations<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeInverseRelationUnion<
	{
		[S in keyof TSchema & string]: {
			[K in keyof TSchema[S]["_columns"]]: InlineM2MInverseRelationEntry<
				TSchema,
				TAccessor,
				S,
				TSchema[S]["_columns"][K],
				K & string
			>;
		}[keyof TSchema[S]["_columns"]];
	}[keyof TSchema & string]
>;

/** All relation names on a table -> target schema accessor */
export type RelationAccessors<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = OutgoingFkRelations<TSchema, TSchema[TAccessor]["_columns"]> &
	ExtraOutgoingFkRelations<TSchema, TSchema[TAccessor]["_extras"]> &
	InverseRelations<TSchema, TAccessor> &
	ExtraInverseFkRelations<TSchema, TAccessor> &
	JunctionM2MRelations<TSchema, TAccessor> &
	InlineM2MRelations<TSchema, TAccessor> &
	InlineM2MInverseRelations<TSchema, TAccessor>;

export type ColumnNames<TColumns extends Record<string, ColumnDef>> =
	ScalarColumnKeys<TColumns>;

/** Target schema accessor for a relation name on a table */
export type RelationTarget<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TRelation extends keyof RelationAccessors<TSchema, TAccessor> & string,
> = RelationAccessors<TSchema, TAccessor>[TRelation];

type TargetColumns<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
> = TSchema[TTargetAccessor]["_columns"];

/** Column pick — array (`["id", "email"]`) or object (`{ id: true, email: true }`) */
export type SelectInput<TColumns extends Record<string, ColumnDef>> =
	| readonly ColumnNames<TColumns>[]
	| Expand<{ [K in ColumnNames<TColumns>]?: true }>;

/** Column omit — same shape as SelectInput (`true` means drop the field) */
export type OmitInput<TColumns extends Record<string, ColumnDef>> =
	SelectInput<TColumns>;

/** Options for a single relation include (select, omit, where, orderBy, take, skip, nested with) */
export type WithRelationOptions<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
> = {
	select?: SelectInput<TargetColumns<TSchema, TTargetAccessor>>;
	omit?: OmitInput<TargetColumns<TSchema, TTargetAccessor>>;
	where?: WhereInput<
		TargetColumns<TSchema, TTargetAccessor>,
		TSchema,
		TTargetAccessor
	>;
	orderBy?: OrderByInput<TargetColumns<TSchema, TTargetAccessor>>;
	take?: number;
	skip?: number;
	with?: WithInputMap<TSchema, TTargetAccessor>;
	/** Include schema `.hidden()` columns in the default output for this relation. */
	includeHidden?: boolean;
};

export type WithInclude<
	TSchema extends Record<string, TableDef>,
	TRelation extends keyof RelationAccessors<TSchema, TAccessor> & string,
	TAccessor extends keyof TSchema & string,
> =
	| boolean
	| WithRelationOptions<
			TSchema,
			RelationTarget<TSchema, TAccessor, TRelation> &
				keyof TSchema &
				string
	  >;

/**
 * Typed `with` map for a table.
 * Uses required keys + `| undefined` (not `?`) so IDEs always suggest relation names.
 */
export type WithInputMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = Expand<
	{
		[R in keyof RelationAccessors<TSchema, TAccessor> & string]:
			| WithInclude<TSchema, R, TAccessor>
			| undefined;
	} & {
		_count?: RelationCountInput<TSchema, TAccessor>;
	}
>;

export type RelationCountSpec<
	TSchema extends Record<string, TableDef>,
	TRelation extends keyof RelationAccessors<TSchema, TAccessor> & string,
	TAccessor extends keyof TSchema & string,
> =
	| true
	| {
			where?: WhereInput<
				TargetColumns<
					TSchema,
					RelationTarget<TSchema, TAccessor, TRelation> &
						keyof TSchema &
						string
				>,
				TSchema,
				RelationTarget<TSchema, TAccessor, TRelation> &
					keyof TSchema &
					string
			>;
	  };

export type RelationCountInput<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = Expand<{
	[R in keyof RelationAccessors<TSchema, TAccessor> &
		string]?: RelationCountSpec<TSchema, R, TAccessor>;
}>;

type SelectKeys<S> = S extends readonly (infer K extends PropertyKey)[]
	? K
	: S extends Record<string, unknown>
		? { [K in keyof S]: S[K] extends true ? K : never }[keyof S]
		: never;

/** Keys removed by `strip()` — schema `.hidden()` columns plus optional extra omit. */
export type StripOmitKeys<
	TColumns extends Record<string, ColumnDef>,
	O = undefined,
> = HiddenKeys<TColumns> | (O extends undefined ? never : SelectKeys<O>);

export type ApplySelect<Row extends object, S> = Pick<
	Row,
	SelectKeys<S> & keyof Row
>;

export type ApplyOmit<Row extends object, O> = Omit<
	Row,
	SelectKeys<O> & keyof Row
>;

/** Column names marked `.hidden()` in the schema. */
export type HiddenKeys<TColumns extends Record<string, ColumnDef>> = {
	[K in ScalarColumnKeys<TColumns>]: TColumns[K] extends {
		readonly _meta: infer M;
	}
		? M extends { hidden: true }
			? K
			: never
		: never;
}[ScalarColumnKeys<TColumns>];

/** Result of `strip()` — removes hidden and extra omitted keys; preserves null/undefined and maps arrays. */
export type StripResult<T, Keys extends PropertyKey = never> = T extends
	| null
	| undefined
	? T
	: T extends readonly (infer Item extends Record<string, unknown>)[]
		? Array<StripResult<Item, Keys>>
		: T extends Record<string, unknown>
			? Omit<T, Keys>
			: T;

/** Row payload with `.strip()` — removes `.hidden()` columns and optional extra fields. */
export type StripCapable<
	TColumns extends Record<string, ColumnDef>,
	TRow extends object,
> = TRow & {
	strip<const O extends OmitInput<TColumns> | undefined = undefined>(
		omit?: O,
	): StripResult<TRow, StripOmitKeys<TColumns, O>>;
};

type RelationTargetModel<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
> = InferVisibleRow<TSchema[TTargetAccessor]["_columns"], TSchema>;

type InferNestedWithResult<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
	TInclude,
> = TInclude extends {
	select?: infer S;
	with?: infer NW;
	includeHidden?: infer _IncludeHidden;
}
	? ApplySelect<
			InferSelectRow<TSchema[TTargetAccessor]["_columns"], TSchema>,
			S
		> &
			(NW extends Record<string, unknown>
				? InferWithRelations<TSchema, TTargetAccessor, NW>
				: EmptyObject)
	: TInclude extends { includeHidden: true }
		? InferSelectRow<TSchema[TTargetAccessor]["_columns"], TSchema>
		: InferVisibleRow<TSchema[TTargetAccessor]["_columns"], TSchema>;

export type InferRelationIncludeResult<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TRelation extends keyof RelationAccessors<TSchema, TAccessor> & string,
	TInclude,
> = TRelation extends keyof RelationAccessors<TSchema, TAccessor> & string
	? [NonNullable<RelationAccessors<TSchema, TAccessor>[TRelation]>] extends [
			never,
		]
		? never
		: NonNullable<
					RelationAccessors<TSchema, TAccessor>[TRelation]
				> extends infer TTarget extends keyof TSchema & string
			? TInclude extends {
					select?: unknown;
					with?: unknown;
					where?: unknown;
					orderBy?: unknown;
					take?: unknown;
					skip?: unknown;
					includeHidden?: unknown;
				}
				? InferNestedWithResult<TSchema, TTarget, TInclude>
				: TInclude extends true
					? RelationTargetModel<TSchema, TTarget>
					: TInclude extends false | undefined
						? never
						: RelationTargetModel<TSchema, TTarget>
			: never
	: never;

type OutgoingFkRequiredRelationName<
	TSchema extends Record<string, TableDef>,
	C extends ColumnDef,
	K extends string,
> =
	FkMetaOf<C> extends {
		target: infer TTarget extends string;
		as: infer As extends string;
		nullable: false;
	}
		? TTarget extends `${infer Acc}.${string}`
			? Acc extends keyof TSchema & string
				? IsThroughTable<TSchema[Acc]["_columns"]> extends true
					? never
					: FkRelationName<As, K>
				: never
			: TTarget extends keyof TSchema & string
				? IsThroughTable<TSchema[TTarget]["_columns"]> extends true
					? never
					: FkRelationName<As, K>
				: never
		: never;

type RequiredOneRelationNames<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = {
	[K in keyof TSchema[TAccessor]["_columns"]]: OutgoingFkRequiredRelationName<
		TSchema,
		TSchema[TAccessor]["_columns"][K],
		K & string
	>;
}[keyof TSchema[TAccessor]["_columns"]];

type IncludeHasWhere<T> = T extends { where?: infer Wh }
	? [Exclude<Wh, undefined>] extends [never]
		? false
		: unknown extends Wh
			? false
			: true
	: false;

type IsManyRelation<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TRelation extends keyof RelationAccessors<TSchema, TAccessor> & string,
> = TRelation extends keyof InverseRelations<TSchema, TAccessor>
	? true
	: TRelation extends keyof JunctionM2MRelations<TSchema, TAccessor>
		? true
		: TRelation extends keyof InlineM2MRelations<TSchema, TAccessor>
			? true
			: TRelation extends keyof InlineM2MInverseRelations<
						TSchema,
						TAccessor
					>
				? true
				: false;

type InferWithRelations<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	W,
> = {
	[R in keyof W & keyof RelationAccessors<TSchema, TAccessor> & string]: [
		NonNullable<RelationAccessors<TSchema, TAccessor>[R]>,
	] extends [never]
		? never
		: NonNullable<
					RelationAccessors<TSchema, TAccessor>[R]
				> extends infer _TTarget extends keyof TSchema & string
			? InferRelationIncludeResult<
					TSchema,
					TAccessor,
					R,
					W[R]
				> extends infer Row
				? [Row] extends [never]
					? never
					: IsManyRelation<TSchema, TAccessor, R> extends true
						? Row[]
						: R extends RequiredOneRelationNames<TSchema, TAccessor>
							? IncludeHasWhere<W[R]> extends false
								? Row
								: Row | null
							: Row | null
				: never
			: never;
};

type InferCountResult<
	TSchema extends Record<string, TableDef>,
	_TAccessor extends keyof TSchema & string,
	W,
> = W extends { _count: infer C }
	? C extends Record<string, unknown>
		? { _count: { [K in keyof C & string]: number } }
		: EmptyObject
	: EmptyObject;

export type InferWithResult<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	W,
	TBase extends object = InferVisibleRow<
		TSchema[TAccessor]["_columns"],
		TSchema
	>,
> = W extends undefined
	? TBase
	: Expand<
			TBase &
				InferWithRelations<TSchema, TAccessor, W> &
				InferCountResult<TSchema, TAccessor, W>
		>;

/** Query result type after applying `select`, `omit`, `includeHidden`, and `with`. */
export type InferFindResult<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	W,
	S = undefined,
	O = undefined,
	TRowPayload extends object = InferVisibleRow<
		TSchema[TAccessor]["_columns"],
		TSchema
	>,
	IncludeHidden extends boolean = false,
> = [S] extends [undefined]
	? [O] extends [undefined]
		? InferWithResult<
				TSchema,
				TAccessor,
				W,
				IncludeHidden extends true
					? TRowPayload
					: Omit<
							TRowPayload,
							HiddenKeys<TSchema[TAccessor]["_columns"]>
						>
			>
		: InferWithResult<
				TSchema,
				TAccessor,
				W,
				ApplyOmit<
					IncludeHidden extends true
						? TRowPayload
						: Omit<
								TRowPayload,
								HiddenKeys<TSchema[TAccessor]["_columns"]>
							>,
					O
				>
			>
	: [O] extends [undefined]
		? InferWithResult<TSchema, TAccessor, W, ApplySelect<TRowPayload, S>>
		: never;

/** Column + logical filters without relation nesting (breaks self-ref cycles). */
type ShallowWhereInput<
	TColumns extends Record<string, ColumnDef>,
	TSchema extends Record<string, TableDef> = Record<string, TableDef>,
	TAccessor extends keyof TSchema & string = keyof TSchema & string,
> = {
	AND?: ShallowWhereInput<TColumns, TSchema, TAccessor>[];
	OR?: ShallowWhereInput<TColumns, TSchema, TAccessor>[];
	NOT?: ShallowWhereInput<TColumns, TSchema, TAccessor>;
} & ColumnWhereInput<TColumns, TSchema>;

type RelationCountCompare = {
	equals?: number;
	gt?: number;
	gte?: number;
	lt?: number;
	lte?: number;
};

type ShallowManyRelationFilter<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
> = {
	some?: ShallowWhereInput<
		TSchema[TTargetAccessor]["_columns"],
		TSchema,
		TTargetAccessor
	>;
	every?: ShallowWhereInput<
		TSchema[TTargetAccessor]["_columns"],
		TSchema,
		TTargetAccessor
	>;
	none?: ShallowWhereInput<
		TSchema[TTargetAccessor]["_columns"],
		TSchema,
		TTargetAccessor
	>;
	_count?: RelationCountCompare & {
		where?: ShallowWhereInput<
			TSchema[TTargetAccessor]["_columns"],
			TSchema,
			TTargetAccessor
		>;
	};
};

export type ManyRelationFilter<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
> = {
	some?: WhereInput<
		TSchema[TTargetAccessor]["_columns"],
		TSchema,
		TTargetAccessor
	>;
	every?: WhereInput<
		TSchema[TTargetAccessor]["_columns"],
		TSchema,
		TTargetAccessor
	>;
	none?: WhereInput<
		TSchema[TTargetAccessor]["_columns"],
		TSchema,
		TTargetAccessor
	>;
	_count?: RelationCountCompare & {
		where?: WhereInput<
			TSchema[TTargetAccessor]["_columns"],
			TSchema,
			TTargetAccessor
		>;
	};
};

type OutgoingFkRelationWhereEntry<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	C extends ColumnDef,
	K extends string,
> =
	FkMetaOf<C> extends {
		target: infer TTarget extends string;
		as: infer As extends string;
	}
		? TTarget extends `${infer Acc}.${string}`
			? Acc extends keyof TSchema & string
				? IsThroughTable<TSchema[Acc]["_columns"]> extends true
					? never
					: {
							[P in FkRelationName<
								As,
								K
							>]?: FkTargetMatchesAccessor<
								TSchema,
								TTarget,
								TAccessor
							> extends true
								? ShallowWhereInput<
										TSchema[Acc]["_columns"],
										TSchema,
										Acc
									>
								: WhereInput<
										TSchema[Acc]["_columns"],
										TSchema,
										Acc
									>;
						}
				: never
			: TTarget extends keyof TSchema & string
				? IsThroughTable<TSchema[TTarget]["_columns"]> extends true
					? never
					: {
							[P in FkRelationName<
								As,
								K
							>]?: FkTargetMatchesAccessor<
								TSchema,
								TTarget,
								TAccessor
							> extends true
								? ShallowWhereInput<
										TSchema[TTarget]["_columns"],
										TSchema,
										TTarget
									>
								: WhereInput<
										TSchema[TTarget]["_columns"],
										TSchema,
										TTarget
									>;
						}
				: never
		: never;

type InverseRelationWhereEntry<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
	TSourceAccessor extends keyof TSchema & string,
	C extends ColumnDef,
	_K extends string,
> =
	IsThroughTable<TSchema[TSourceAccessor]["_columns"]> extends true
		? never
		: FkMetaOf<C> extends {
					target: infer TTarget extends string;
					inverse: infer Inv extends string;
					unique: infer TUnique extends boolean;
				}
			? [TTarget] extends [`${TTargetAccessor & string}.${string}`]
				? {
						[P in FkInverseName<Inv, TSourceAccessor, TUnique>]?: [
							TSourceAccessor,
						] extends [TTargetAccessor]
							? ShallowManyRelationFilter<
									TSchema,
									TSourceAccessor
								>
							: ManyRelationFilter<TSchema, TSourceAccessor>;
					}
				: [TTarget] extends [TTargetAccessor]
					? {
							[P in FkInverseName<
								Inv,
								TSourceAccessor,
								TUnique
							>]?: [TSourceAccessor] extends [TTargetAccessor]
								? ShallowManyRelationFilter<
										TSchema,
										TSourceAccessor
									>
								: ManyRelationFilter<TSchema, TSourceAccessor>;
						}
					: never
			: never;

type JunctionM2MWhereEntry<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TThroughAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[C in FkColumnNames<
			TSchema[TThroughAccessor]["_columns"]
		>]: OtherFkTarget<
			TSchema,
			TThroughAccessor,
			TAccessor,
			C
		> extends infer Target extends keyof TSchema & string
			? { [P in Target]?: ManyRelationFilter<TSchema, Target> }
			: never;
	}[FkColumnNames<TSchema[TThroughAccessor]["_columns"]>]
>;

type InverseRelationWhereEntriesForTable<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TSourceAccessor extends keyof TSchema & string,
> = {
	[K in FkColumnNames<
		TSchema[TSourceAccessor]["_columns"]
	>]: InverseRelationWhereEntry<
		TSchema,
		TAccessor,
		TSourceAccessor,
		TSchema[TSourceAccessor]["_columns"][K],
		K
	>;
}[FkColumnNames<TSchema[TSourceAccessor]["_columns"]>];

type InlineM2MWhereRelationEntry<
	TSchema extends Record<string, TableDef>,
	C extends ColumnDef,
	K extends string,
> = [C] extends [ManyToManyExtra]
	? M2MTargetOf<C> extends infer TTarget extends keyof TSchema & string
		? {
				[P in M2MNameOf<K, C>]?: ManyRelationFilter<TSchema, TTarget>;
			}
		: never
	: never;

export type InlineM2MWhereMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[K in keyof TSchema[TAccessor]["_columns"]]: InlineM2MWhereRelationEntry<
			TSchema,
			TSchema[TAccessor]["_columns"][K],
			K & string
		>;
	}[keyof TSchema[TAccessor]["_columns"]]
>;

type InlineM2MInverseWhereRelationEntry<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TSourceAccessor extends keyof TSchema & string,
	C extends ColumnDef,
	_K extends string,
> = [C] extends [ManyToManyExtra]
	? M2MTargetOf<C> extends TAccessor
		? {
				[P in M2MInverseOf<TSourceAccessor, C>]?: ManyRelationFilter<
					TSchema,
					TSourceAccessor
				>;
			}
		: never
	: never;

export type InlineM2MInverseWhereMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[S in keyof TSchema & string]: MergeRelationUnion<
			{
				[K in keyof TSchema[S]["_columns"]]: InlineM2MInverseWhereRelationEntry<
					TSchema,
					TAccessor,
					S,
					TSchema[S]["_columns"][K],
					K & string
				>;
			}[keyof TSchema[S]["_columns"]]
		>;
	}[keyof TSchema & string]
>;

export type ExtraOutgoingFkWhereMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	TSchema[TAccessor]["_extras"][number] extends infer E
		? E extends {
				kind: "foreignKey";
				_as: infer As extends string;
				targetTable: infer T extends string;
			}
			? As extends ""
				? never
				: T extends keyof TSchema & string
					? {
							[P in As]?: [T] extends [TAccessor]
								? ShallowWhereInput<
										TSchema[T]["_columns"],
										TSchema,
										T
									>
								: WhereInput<
										TSchema[T]["_columns"],
										TSchema,
										T
									>;
						}
					: never
			: never
		: never
>;

export type ExtraInverseFkWhereMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[S in keyof TSchema &
			string]: TSchema[S]["_extras"][number] extends infer E
			? E extends {
					kind: "foreignKey";
					_inverse: infer Inv extends string;
					targetTable: infer T extends string;
				}
				? Inv extends ""
					? never
					: T extends TAccessor
						? {
								[P in Inv]?: [S] extends [TAccessor]
									? ShallowManyRelationFilter<TSchema, S>
									: ManyRelationFilter<TSchema, S>;
							}
						: never
				: never
			: never;
	}[keyof TSchema & string]
>;

type ExtraOutgoingFkWriteMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	TSchema[TAccessor]["_extras"][number] extends infer E
		? E extends {
				kind: "foreignKey";
				_as: infer As extends string;
				targetTable: infer T extends string;
			}
			? As extends ""
				? never
				: T extends keyof TSchema & string
					? {
							[P in As]?: ToOneRelationWriteForAccessor<
								TSchema,
								T,
								ColumnDef
							> & { disconnect?: true };
						}
					: never
			: never
		: never
>;

type ExtraInverseFkWriteMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[S in keyof TSchema &
			string]: TSchema[S]["_extras"][number] extends infer E
			? E extends {
					kind: "foreignKey";
					_inverse: infer Inv extends string;
					targetTable: infer T extends string;
				}
				? Inv extends ""
					? never
					: T extends TAccessor
						? {
								[P in Inv]?: import("./nested-relation-types.js").ToManyRelationWrite<
									TSchema,
									TAccessor,
									S
								>;
							}
						: never
				: never
			: never;
	}[keyof TSchema & string]
>;

export type RelationWhereMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[K in keyof TSchema[TAccessor]["_columns"]]: OutgoingFkRelationWhereEntry<
			TSchema,
			TAccessor,
			TSchema[TAccessor]["_columns"][K],
			K & string
		>;
	}[keyof TSchema[TAccessor]["_columns"]]
> &
	MergeRelationUnion<
		{
			[K in keyof TSchema & string]: MergeRelationUnion<
				InverseRelationWhereEntriesForTable<TSchema, TAccessor, K>
			>;
		}[keyof TSchema & string]
	> &
	MergeRelationUnion<
		{
			[K in keyof TSchema & string]: K extends TAccessor
				? never
				: IsThroughTable<TSchema[K]["_columns"]> extends true
					? HasFkTo<TSchema, K, TAccessor> extends true
						? JunctionM2MWhereEntry<TSchema, TAccessor, K>
						: never
					: never;
		}[keyof TSchema & string]
	> &
	InlineM2MWhereMap<TSchema, TAccessor> &
	InlineM2MInverseWhereMap<TSchema, TAccessor> &
	ExtraOutgoingFkWhereMap<TSchema, TAccessor> &
	ExtraInverseFkWhereMap<TSchema, TAccessor>;

export type LogicalWhereInput<
	TColumns extends Record<string, ColumnDef>,
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = {
	AND?: WhereInput<TColumns, TSchema, TAccessor>[];
	OR?: WhereInput<TColumns, TSchema, TAccessor>[];
	NOT?: WhereInput<TColumns, TSchema, TAccessor>;
};

/** Filter and sort operators for `where` clauses on a table. */
export type WhereInput<
	TColumns extends Record<string, ColumnDef>,
	TSchema extends Record<string, TableDef> = Record<string, TableDef>,
	TAccessor extends keyof TSchema & string = keyof TSchema & string,
> = LogicalWhereInput<TColumns, TSchema, TAccessor> &
	ColumnWhereInput<TColumns, TSchema> &
	RelationWhereMap<TSchema, TAccessor>;

type DisconnectWriteForFk<C extends ColumnDef> = C extends FkBuilder
	? C["_meta"] extends { nullable: true }
		? { disconnect?: true }
		: Record<never, never>
	: Record<never, never>;

type ToOneRelationWriteForAccessor<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TFkColumn extends ColumnDef,
> = TAccessor extends keyof TSchema & string
	? {
			connect?: TableConnectInput<TSchema, TAccessor>;
			create?: InferInsertRow<TSchema[TAccessor]["_columns"], TSchema>;
			connectOrCreate?: ConnectOrCreateItem<
				TSchema[TAccessor]["_columns"],
				TSchema
			>;
		} & DisconnectWriteForFk<TFkColumn>
	: never;

type FkTargetAccessor<
	TSchema extends Record<string, TableDef>,
	TTarget extends string,
> = TTarget extends `${infer Acc}.${string}`
	? Acc extends keyof TSchema & string
		? Acc
		: never
	: TTarget extends keyof TSchema & string
		? TTarget
		: never;

type OutgoingFkRelationWriteMap<
	TSchema extends Record<string, TableDef>,
	TColumns extends Record<string, ColumnDef>,
> = {
	[K in keyof TColumns & string as TColumns[K] extends FkBuilder
		? TColumns[K]["_meta"] extends FkMeta
			? TColumns[K]["_meta"] extends { as: infer As extends string }
				? FkTargetAccessor<
						TSchema,
						TColumns[K]["_meta"]["target"]
					> extends keyof TSchema & string
					? FkRelationName<As, K>
					: never
				: never
			: never
		: never]?: TColumns[K] extends FkBuilder
		? TColumns[K]["_meta"] extends FkMeta
			? FkTargetAccessor<
					TSchema,
					TColumns[K]["_meta"]["target"]
				> extends infer Acc extends keyof TSchema & string
				? ToOneRelationWriteForAccessor<TSchema, Acc, TColumns[K]>
				: never
			: never
		: never;
};

type M2MRelationWriteForAccessor<
	TSchema extends Record<string, TableDef>,
	TTargetAccessor extends keyof TSchema & string,
> = TTargetAccessor extends keyof TSchema & string
	? {
			connect?: TableConnectInput<TSchema, TTargetAccessor>[];
			disconnect?: true | TableConnectInput<TSchema, TTargetAccessor>[];
			delete?: true | TableConnectInput<TSchema, TTargetAccessor>[];
			set?: TableConnectInput<TSchema, TTargetAccessor>[];
			connectOrCreate?: ConnectOrCreateItem<
				TSchema[TTargetAccessor]["_columns"],
				TSchema
			>[];
		}
	: never;

type InlineM2MWriteRelationEntry<
	TSchema extends Record<string, TableDef>,
	C extends ColumnDef,
	K extends string,
> = [C] extends [ManyToManyExtra]
	? M2MTargetOf<C> extends infer TTarget extends keyof TSchema & string
		? {
				[P in M2MNameOf<K, C>]?: M2MRelationWriteForAccessor<
					TSchema,
					TTarget
				>;
			}
		: never
	: never;

export type InlineM2MWriteMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[K in keyof TSchema[TAccessor]["_columns"]]: InlineM2MWriteRelationEntry<
			TSchema,
			TSchema[TAccessor]["_columns"][K],
			K & string
		>;
	}[keyof TSchema[TAccessor]["_columns"]]
>;

type InlineM2MInverseWriteRelationEntry<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TSourceAccessor extends keyof TSchema & string,
	C extends ColumnDef,
	_K extends string,
> = [C] extends [ManyToManyExtra]
	? M2MTargetOf<C> extends TAccessor
		? {
				[P in M2MInverseOf<
					TSourceAccessor,
					C
				>]?: M2MRelationWriteForAccessor<TSchema, TSourceAccessor>;
			}
		: never
	: never;

export type InlineM2MInverseWriteMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[S in keyof TSchema & string]: MergeRelationUnion<
			{
				[K in keyof TSchema[S]["_columns"]]: InlineM2MInverseWriteRelationEntry<
					TSchema,
					TAccessor,
					S,
					TSchema[S]["_columns"][K],
					K & string
				>;
			}[keyof TSchema[S]["_columns"]]
		>;
	}[keyof TSchema & string]
>;

type JunctionM2MWriteEntryForFk<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TThroughAccessor extends keyof TSchema & string,
	TFkCol extends FkColumnNames<TSchema[TThroughAccessor]["_columns"]>,
> =
	OtherFkTarget<
		TSchema,
		TThroughAccessor,
		TAccessor,
		TFkCol
	> extends infer Target extends keyof TSchema & string
		? { [P in Target]?: M2MRelationWriteForAccessor<TSchema, Target> }
		: never;

type JunctionM2MWriteEntry<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TThroughAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[C in FkColumnNames<
			TSchema[TThroughAccessor]["_columns"]
		>]: JunctionM2MWriteEntryForFk<TSchema, TAccessor, TThroughAccessor, C>;
	}[FkColumnNames<TSchema[TThroughAccessor]["_columns"]>]
>;

type JunctionM2MRelationWriteMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = MergeRelationUnion<
	{
		[K in keyof TSchema & string]: K extends TAccessor
			? never
			: [IsThroughTable<TSchema[K]["_columns"]>] extends [true]
				? [HasFkTo<TSchema, K, TAccessor>] extends [true]
					? JunctionM2MWriteEntry<TSchema, TAccessor, K>
					: never
				: never;
	}[keyof TSchema & string]
>;

/** Typed relation writes for create. */
export type RelationCreateMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = Expand<
	OutgoingFkRelationWriteMap<TSchema, TSchema[TAccessor]["_columns"]> &
		ExtraOutgoingFkWriteMap<TSchema, TAccessor> &
		import("./nested-relation-types.js").InverseRelationWriteMap<
			TSchema,
			TAccessor
		> &
		ExtraInverseFkWriteMap<TSchema, TAccessor> &
		JunctionM2MRelationWriteMap<TSchema, TAccessor> &
		InlineM2MWriteMap<TSchema, TAccessor> &
		InlineM2MInverseWriteMap<TSchema, TAccessor>
>;

/** Typed relation writes for update. */
export type RelationUpdateMap<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = Expand<
	OutgoingFkRelationWriteMap<TSchema, TSchema[TAccessor]["_columns"]> &
		ExtraOutgoingFkWriteMap<TSchema, TAccessor> &
		import("./nested-relation-types.js").InverseRelationWriteMap<
			TSchema,
			TAccessor
		> &
		ExtraInverseFkWriteMap<TSchema, TAccessor> &
		JunctionM2MRelationWriteMap<TSchema, TAccessor> &
		InlineM2MWriteMap<TSchema, TAccessor> &
		InlineM2MInverseWriteMap<TSchema, TAccessor>
>;

export type { NestedCreateInput } from "./nested-relation-types.js";
