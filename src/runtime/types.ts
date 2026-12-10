import type { TableDef } from "../schema/table.js";
import type {
	AggregateArgs,
	CountArgs,
	CreateArgs,
	CreateManyAndReturnArgs,
	CreateManyArgs,
	DeleteArgs,
	DeleteManyAndReturnArgs,
	DeleteManyArgs,
	ExistsArgs,
	FindManyArgs,
	FindOrCreateArgs,
	FindOrCreateResult,
	FindUniqueArgs,
	GroupByArgs,
	InferAggregateResult,
	InferCountResult,
	InferFindResult,
	InferGroupByResult,
	InferMutationResult,
	InferPkFields,
	InferSelectRow,
	InferWithResult,
	OmitInput,
	OrderByInput,
	PaginateArgs,
	PaginateResult,
	ScalarPkName,
	SelectInput,
	StripCapable,
	UpdateArgs,
	UpdateInput,
	UpdateManyAndReturnArgs,
	UpdateManyArgs,
	UpsertArgs,
	WithInputMap,
} from "../schema/types.js";

type StripSelectKeys<O> = O extends readonly (infer K extends PropertyKey)[]
	? K
	: O extends Record<string, unknown>
		? { [K in keyof O]: O[K] extends true ? K : never }[keyof O]
		: never;

/** Row payload with `.strip()` for generated `*Payload` types. */
export type StripCapablePayload<
	TRow extends object,
	THidden extends keyof TRow & string = never,
> = TRow & {
	strip<
		const O extends
			| readonly (keyof TRow & string)[]
			| Partial<Record<keyof TRow & string, true>>
			| undefined = undefined,
	>(omit?: O): Omit<TRow, THidden | StripSelectKeys<O>>;
};

/** Cursor fields derived from row payload types (matches generated models at runtime). */
export type PaginateCursor<
	TRowPayload extends object,
	TOrderBy extends Record<string, unknown>,
	TPk extends string,
> = Pick<
	TRowPayload,
	(keyof TOrderBy & keyof TRowPayload) | (TPk & keyof TRowPayload)
>;

type IncludeHiddenFlag<IH> = IH extends true ? true : false;

/** Query args with an explicit generated `with` type (better IDE autocomplete) */
export type FindManyArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith,
	TSelect = undefined,
	TOmit = undefined,
> = Omit<FindManyArgs<TSchema, TAccessor>, "with" | "select" | "omit"> & {
	with?: TWith;
	select?: TSelect;
	omit?: TOmit;
};

export type FindFirstArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith,
	TSelect = undefined,
	TOmit = undefined,
> = FindManyArgsWith<TSchema, TAccessor, TWith, TSelect, TOmit>;

export type FindByIdArgsWith<TWith, TSelect = undefined, TOmit = undefined> = {
	with?: TWith;
	select?: TSelect;
	omit?: TOmit;
	includeHidden?: boolean;
};

export type FindUniqueArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith,
	TSelect = undefined,
	TOmit = undefined,
> = Omit<FindUniqueArgs<TSchema, TAccessor>, "with" | "select" | "omit"> & {
	with?: TWith;
	select?: TSelect;
	omit?: TOmit;
};

export type CountArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = CountArgs<TSchema, TAccessor>;

export type ExistsArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
> = ExistsArgs<TSchema, TAccessor>;

export type UpsertArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith,
> = Omit<UpsertArgs<TSchema, TAccessor>, "with"> & {
	with?: TWith;
};

export type FindOrCreateArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith,
	TSelect = undefined,
	TOmit = undefined,
> = Omit<FindOrCreateArgs<TSchema, TAccessor>, "with" | "select" | "omit"> & {
	with?: TWith;
	select?: TSelect;
	omit?: TOmit;
};

export type CreateArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith,
	TReturnCreated extends boolean | undefined = boolean | undefined,
> = Omit<CreateArgs<TSchema, TAccessor>, "with" | "returnCreated"> & {
	with?: TWith;
	returnCreated?: TReturnCreated;
};

export type UpdateArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith,
	TReturnUpdated extends boolean | undefined = boolean | undefined,
> = Omit<UpdateArgs<TSchema, TAccessor>, "with" | "returnUpdated"> & {
	with?: TWith;
	returnUpdated?: TReturnUpdated;
};

export type DeleteArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith,
	TReturnDeleted extends boolean | undefined = boolean | undefined,
> = Omit<DeleteArgs<TSchema, TAccessor>, "with" | "returnDeleted"> & {
	with?: TWith;
	returnDeleted?: TReturnDeleted;
};

export type PaginateArgsWith<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TOrderBy extends OrderByInput<TSchema[TAccessor]["_columns"]>,
	TWith,
	TRowPayload extends object = Record<string, unknown>,
	TSelect = undefined,
	TOmit = undefined,
> = Omit<
	PaginateArgs<TSchema, TAccessor, TOrderBy>,
	"with" | "after" | "before" | "select" | "omit"
> & {
	with?: TWith;
	select?: TSelect;
	omit?: TOmit;
	after?: PaginateCursor<
		TRowPayload,
		TOrderBy,
		ScalarPkName<TSchema[TAccessor]["_columns"]>
	>;
	before?: PaginateCursor<
		TRowPayload,
		TOrderBy,
		ScalarPkName<TSchema[TAccessor]["_columns"]>
	>;
};

export type DefaultWithMap<TTables extends Record<string, TableDef>> = {
	[K in keyof TTables & string]: WithInputMap<TTables, K>;
};

export type DefaultRowPayloadMap<TTables extends Record<string, TableDef>> = {
	[K in keyof TTables & string]: StripCapable<
		TTables[K]["_columns"],
		InferSelectRow<TTables[K]["_columns"], TTables>
	>;
};

export type TransactionIsolationLevel =
	| "ReadUncommitted"
	| "ReadCommitted"
	| "RepeatableRead"
	| "Serializable";

/**
 * Options for the outermost `$transaction`.
 * Nested `$transaction` (savepoints) reject `isolationLevel` and `readOnly`.
 */
export type TransactionOptions = {
	isolationLevel?: TransactionIsolationLevel;
	readOnly?: boolean;
};

/**
 * Client scoped to a single database transaction.
 * Nested `$transaction` uses savepoints and does not accept isolation/readOnly.
 */
export type TransactionClient<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
> = Omit<
	TypedNeoOrmClient<TTables, TIncludes, TRowPayloads>,
	"$transaction"
> & {
	$transaction<T>(
		fn: (
			tx: TransactionClient<TTables, TIncludes, TRowPayloads>,
		) => Promise<T>,
	): Promise<T>;
	$transaction<T extends readonly unknown[]>(
		steps: {
			[K in keyof T]: (
				tx: TransactionClient<TTables, TIncludes, TRowPayloads>,
			) => Promise<T[K]>;
		} & readonly unknown[],
	): Promise<T>;
};

/**
 * Typed repository for one table accessor on a generated client.
 *
 * Method args use schema-inferred `where`, `with`, `select`, and `data` types.
 */
export type TypedTableRepository<
	TSchema extends Record<string, TableDef>,
	TAccessor extends keyof TSchema & string,
	TWith = WithInputMap<TSchema, TAccessor>,
	TRowPayload extends object = DefaultRowPayloadMap<TSchema>[TAccessor],
> = {
	findMany<
		W extends TWith | undefined = undefined,
		const S extends
			| SelectInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const O extends
			| OmitInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const IH extends boolean | undefined = undefined,
	>(
		args?: FindManyArgsWith<TSchema, TAccessor, W, S, O> & {
			includeHidden?: IH;
		},
	): Promise<
		Array<
			InferFindResult<
				TSchema,
				TAccessor,
				W,
				S,
				O,
				TRowPayload,
				IncludeHiddenFlag<IH>
			>
		>
	>;
	findFirst<
		W extends TWith | undefined = undefined,
		const S extends
			| SelectInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const O extends
			| OmitInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const IH extends boolean | undefined = undefined,
	>(
		args?: FindFirstArgsWith<TSchema, TAccessor, W, S, O> & {
			includeHidden?: IH;
		},
	): Promise<InferFindResult<
		TSchema,
		TAccessor,
		W,
		S,
		O,
		TRowPayload,
		IncludeHiddenFlag<IH>
	> | null>;
	findUnique<
		W extends TWith | undefined = undefined,
		const S extends
			| SelectInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const O extends
			| OmitInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const IH extends boolean | undefined = undefined,
	>(
		args: FindUniqueArgsWith<TSchema, TAccessor, W, S, O> & {
			includeHidden?: IH;
		},
	): Promise<InferFindResult<
		TSchema,
		TAccessor,
		W,
		S,
		O,
		TRowPayload,
		IncludeHiddenFlag<IH>
	> | null>;
	findById<
		W extends TWith | undefined = undefined,
		const S extends
			| SelectInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const O extends
			| OmitInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const IH extends boolean | undefined = undefined,
	>(
		id: string | Record<string, unknown>,
		args?: FindByIdArgsWith<W, S, O> & { includeHidden?: IH },
	): Promise<InferFindResult<
		TSchema,
		TAccessor,
		W,
		S,
		O,
		TRowPayload,
		IncludeHiddenFlag<IH>
	> | null>;
	create<
		W extends TWith | undefined = undefined,
		const RC extends boolean | undefined = undefined,
	>(
		args: CreateArgsWith<TSchema, TAccessor, W, RC>,
	): Promise<
		InferMutationResult<
			TSchema,
			TAccessor,
			W,
			RC,
			TRowPayload,
			InferPkFields<TSchema[TAccessor]["_columns"], TRowPayload>
		>
	>;
	createMany(args: CreateManyArgs<TSchema, TAccessor>): Promise<number>;
	createManyAndReturn(
		args: CreateManyAndReturnArgs<TSchema, TAccessor>,
	): Promise<TRowPayload[]>;
	upsert<W extends TWith | undefined = undefined>(
		args: UpsertArgsWith<TSchema, TAccessor, W>,
	): Promise<InferWithResult<TSchema, TAccessor, W, TRowPayload>>;
	findOrCreate<
		W extends TWith | undefined = undefined,
		const S extends
			| SelectInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const O extends
			| OmitInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const IH extends boolean | undefined = undefined,
	>(
		args: FindOrCreateArgsWith<TSchema, TAccessor, W, S, O> & {
			includeHidden?: IH;
		},
	): Promise<
		FindOrCreateResult<
			InferFindResult<
				TSchema,
				TAccessor,
				W,
				S,
				O,
				TRowPayload,
				IncludeHiddenFlag<IH>
			>
		>
	>;
	update<
		W extends TWith | undefined = undefined,
		const RU extends boolean | undefined = undefined,
	>(
		args: UpdateArgsWith<TSchema, TAccessor, W, RU>,
	): Promise<InferMutationResult<
		TSchema,
		TAccessor,
		W,
		RU,
		TRowPayload,
		Record<never, never>
	> | null>;
	updateMany(args: UpdateManyArgs<TSchema, TAccessor>): Promise<number>;
	updateManyAndReturn(
		args: UpdateManyAndReturnArgs<TSchema, TAccessor>,
	): Promise<TRowPayload[]>;
	updateById<
		W extends TWith | undefined = undefined,
		const RU extends boolean | undefined = undefined,
	>(
		id: string | Record<string, unknown>,
		args: {
			data: UpdateInput<
				TSchema[TAccessor]["_columns"],
				TSchema,
				TAccessor
			>;
			with?: W;
			returnUpdated?: RU;
		},
	): Promise<InferMutationResult<
		TSchema,
		TAccessor,
		W,
		RU,
		TRowPayload,
		Record<never, never>
	> | null>;
	delete<
		W extends TWith | undefined = undefined,
		const RD extends boolean | undefined = undefined,
	>(
		args: DeleteArgsWith<TSchema, TAccessor, W, RD>,
	): Promise<InferMutationResult<
		TSchema,
		TAccessor,
		W,
		RD,
		TRowPayload,
		Record<never, never>
	> | null>;
	deleteMany(args?: DeleteManyArgs<TSchema, TAccessor>): Promise<number>;
	deleteManyAndReturn(
		args?: DeleteManyAndReturnArgs<TSchema, TAccessor>,
	): Promise<TRowPayload[]>;
	count<
		const TArgs extends CountArgs<TSchema, TAccessor> = CountArgs<
			TSchema,
			TAccessor
		>,
	>(args?: TArgs): Promise<InferCountResult<TArgs>>;
	exists(args?: ExistsArgsWith<TSchema, TAccessor>): Promise<boolean>;
	aggregate<TArgs extends AggregateArgs<TSchema, TAccessor>>(
		args: TArgs,
	): Promise<InferAggregateResult<TArgs>>;
	groupBy<const TArgs extends GroupByArgs<TSchema, TAccessor>>(
		args: TArgs,
	): Promise<InferGroupByResult<TArgs, TRowPayload>[]>;
	deleteById(
		id: string | Record<string, unknown>,
	): Promise<Record<never, never> | null>;
	paginate<
		TOrderBy extends OrderByInput<TSchema[TAccessor]["_columns"]>,
		W extends TWith | undefined = undefined,
		const S extends
			| SelectInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const O extends
			| OmitInput<TSchema[TAccessor]["_columns"]>
			| undefined = undefined,
		const IH extends boolean | undefined = undefined,
	>(
		args: PaginateArgsWith<
			TSchema,
			TAccessor,
			TOrderBy,
			W,
			TRowPayload,
			S,
			O
		> & { includeHidden?: IH },
	): Promise<
		PaginateResult<
			InferFindResult<
				TSchema,
				TAccessor,
				W,
				S,
				O,
				TRowPayload,
				IncludeHiddenFlag<IH>
			>,
			PaginateCursor<
				TRowPayload,
				TOrderBy,
				ScalarPkName<TSchema[TAccessor]["_columns"]>
			>
		>
	>;
};

/** Generated typed client: one repository per table accessor plus `$transaction`. */
export type TypedNeoOrmClient<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
> = {
	/**
	 * Run a parameterized SQL template. Uses the same compiler as `neoorm/sql`
	 * (`sql`, `sqlId`, nested fragments, `sqlBuilder.compile()`). Use this tag
	 * for HAVING and other raw tails around a compiled builder fragment.
	 * PostgreSQL tenant `schema` qualifies unqualified manifest table names.
	 */
	sql<T = Record<string, unknown>>(
		strings: TemplateStringsArray,
		...values: unknown[]
	): Promise<T[]>;
	/** Dialect-aware identifier quoting for interpolating into {@link TypedNeoOrmClient.sql}. Table names are schema-qualified when PostgreSQL `schema` is set. */
	sqlId(name: string): {
		readonly _kind: "fragment";
		readonly text: string;
		readonly params: readonly unknown[];
	};
	/** Run already-compiled SQL. PostgreSQL tenant `schema` qualifies unqualified manifest table names. */
	execute(query: {
		text: string;
		params: unknown[];
	}): Promise<Record<string, unknown>[]>;
	$connect(): Promise<void>;
	/**
	 * Close the database connection(s) this client created.
	 * No-op for `createNeoOrmClientFromPool` and `createNeoOrmClientFromSqlite`
	 * — the caller still owns the handle(s).
	 */
	$disconnect(): Promise<void>;
	/**
	 * Return a typed client handle pinned to the primary pool (bypassing read
	 * replicas for read-after-write consistency). Inside `$transaction`, returns
	 * the transaction client itself.
	 */
	$primary(): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads>;
	/**
	 * Return a typed client handle whose reads — including raw `sql` and
	 * `execute` — route through the configured read replicas (or primary if no
	 * replicas are configured). Throws inside `$transaction`.
	 */
	$replica(): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads>;
	/**
	 * Return a typed client handle bound to a named pool registered via
	 * `options.pools`. Throws if the pool name is unknown or inside `$transaction`.
	 */
	$pool(name: string): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads>;
	/** List the names of all registered named pools. */
	$pools(): readonly string[];
	$transaction<T>(
		fn: (
			tx: TransactionClient<TTables, TIncludes, TRowPayloads>,
		) => Promise<T>,
		options?: TransactionOptions,
	): Promise<T>;
	$transaction<T extends readonly unknown[]>(
		steps: {
			[K in keyof T]: (
				tx: TransactionClient<TTables, TIncludes, TRowPayloads>,
			) => Promise<T[K]>;
		} & readonly unknown[],
		options?: TransactionOptions,
	): Promise<T>;
} & {
	[K in keyof TTables & string]: TypedTableRepository<
		TTables,
		K,
		TIncludes[K],
		TRowPayloads[K]
	>;
};
