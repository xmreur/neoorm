import { Pool, type PoolConfig } from "pg";
import {
	type DatabaseProvider,
	isMariadbProvider,
	isMysqlProvider,
	isSqliteProvider,
} from "../datasource-provider.js";
import { mariadbDialect } from "../dialect/mariadb.js";
import { mysqlDialect } from "../dialect/mysql.js";
import {
	applySchemaToManifest,
	DEFAULT_PG_SCHEMA,
	postgresDialect,
	quoteQualifiedIdentifier,
	resolvePgSchemaName,
} from "../dialect/postgres.js";
import { sqliteDialect } from "../dialect/sqlite.js";
import type { Manifest } from "../dialect/types.js";
import { ensurePlugins } from "../plugins/ensure-plugins.js";
import type { TableDef } from "../schema/table.js";
import { qualifyTableIdentifiers } from "../sql/qualify-tables.js";
import { sqlFragment } from "../sql/template.js";
import { loadDotEnvSync } from "../utils/dotenv.js";
import type {
	DatabaseClient,
	SqliteClientOptions,
	SqliteDatabaseLike,
} from "./driver.js";
import { pgClient, sqliteClient } from "./driver.js";
import { queryError, schemaError } from "./error-builders.js";
import { QueryErrorCode, SchemaErrorCode } from "./error-codes.js";
import {
	compileQuery,
	createExecutor,
	createSqliteExecutor,
	type Executor,
	type ExecutorOptions,
	type QueryHooks,
} from "./executor.js";
import {
	createMariadbPoolFromUrl,
	MARIADB_PEER_MISSING,
	type MariadbPoolLike,
	mariadbClient,
} from "./mariadb-driver.js";
import {
	createReplicaReadExecutor,
	type NamedReplicaExecutor,
	type ReplicaRoutingOptions,
} from "./multi-pool.js";
import {
	createMysqlPoolFromUrl,
	MYSQL2_PEER_MISSING,
	type MysqlPoolLike,
	mysqlClient,
} from "./mysql-driver.js";
import { aggregateRecords } from "./query/aggregate.js";
import type { OrderByInput } from "./query/compile.js";
import { countRecords, existsRecords, findUnique } from "./query/count.js";
import {
	createManyAndReturnRecords,
	createManyRecords,
	createRecord,
} from "./query/create.js";
import {
	deleteById,
	deleteManyAndReturnRecords,
	deleteManyRecords,
	deleteRecord,
} from "./query/delete.js";
import { type QueryRuntime, runQuery } from "./query/execute.js";
import type { WithInput } from "./query/find.js";
import { findById, findFirst, findMany } from "./query/find.js";
import { findOrCreateRecord } from "./query/find-or-create.js";
import { groupByRecords } from "./query/group-by.js";
import { paginateRecords } from "./query/paginate.js";
import { buildManifestIndex, requireTable } from "./query/table-index.js";
import {
	updateById,
	updateManyAndReturnRecords,
	updateManyRecords,
	updateRecord,
} from "./query/update.js";
import { upsertRecord } from "./query/upsert.js";
import {
	openSqliteDatabase,
	resolveSqliteDatabasePath,
} from "./sqlite-open.js";
import type {
	DefaultRowPayloadMap,
	DefaultWithMap,
	TransactionClient,
	TransactionOptions,
	TypedNeoOrmClient,
} from "./types.js";

/**
 * Options for {@link createNeoOrmClient}, {@link createNeoOrmClientFromPool},
 * and {@link createNeoOrmClientFromSqlite}.
 */
export type NeoOrmClientOptions = {
	/** PostgreSQL connection string. Falls back to `DATABASE_URL`. */
	connectionString?: string;
	/** Database provider. `"postgres"` is accepted as an alias of `"postgresql"`. Inferred from manifest when omitted. */
	provider?: DatabaseProvider;
	/** SQLite database handle (Bun or Node 22.5+). */
	db?: SqliteDatabaseLike;
	/** SQLite file path when `db` is not provided. */
	databasePath?: string;
	/** SQLite PRAGMAs applied when wrapping a connection. */
	sqlite?: SqliteClientOptions;
	/** Directory containing migration SQL files. */
	migrationsDir?: string;
	/** PostgreSQL schema name. @default "public" */
	schema?: string;
	/**
	 * When true, use PostgreSQL named prepared statements (best for repeated
	 * identical queries on a warm connection). Set to `false` for
	 * transaction-mode PgBouncer, which does not support named prepares.
	 * @default true
	 */
	preparedStatements?: boolean;
	/**
	 * Called before each data query (`query` / `queryOne` / `execute`).
	 * Transaction control statements (BEGIN/COMMIT/SAVEPOINT) are not included.
	 */
	beforeQuery?: QueryHooks["beforeQuery"];
	/**
	 * Called after each data query with duration, optional `rowCount`, and `error` on failure.
	 * Use this for slow-query logs.
	 */
	afterQuery?: QueryHooks["afterQuery"];
	/**
	 * Pool sizing and timeouts. Connection identity stays on
	 * {@link NeoOrmClientOptions.connectionString} (or `DATABASE_URL` /
	 * the manifest URL).
	 *
	 * Shared fields (`max`, `min`, `idleTimeoutMillis`,
	 * `connectionTimeoutMillis`, `keepAlive`, `keepAliveInitialDelayMillis`)
	 * apply to PostgreSQL, MySQL, and MariaDB. PostgreSQL-only keys (`ssl`,
	 * `statement_timeout`, …) are ignored for MySQL/MariaDB.
	 *
	 * Defaults: PostgreSQL `max` 20; MySQL/MariaDB `connectionLimit` 10 with
	 * TCP keep-alive. MySQL data queries use prepared `execute`. MariaDB
	 * uses prepared `execute` only for singleton DML; reads use text `query`.
	 */
	pool?: NeoOrmPoolConfig;
	/**
	 * Read replica pool targets. When provided, read repository methods
	 * (`findMany`, `findFirst`, `findUnique`, `findById`, `count`, `exists`,
	 * `aggregate`, `groupBy`, `paginate`) automatically route across replicas
	 * while writes, `$transaction`, and raw `sql`/`execute` stay on primary.
	 */
	replicas?: readonly ReplicaPoolTarget[];
	/**
	 * Replica selection strategy (`"round-robin"` or `"random"`) and automatic
	 * fallback-to-primary behavior.
	 */
	replicaRouting?: ReplicaRoutingOptions;
	/**
	 * Additional named pools sharing the same compiled manifest, accessible via
	 * `db.$pool(name)`.
	 */
	pools?: Record<string, NamedPoolTarget>;
};

/**
 * Target configuration for a read replica pool passed to
 * {@link NeoOrmClientOptions.replicas}.
 */
export type ReplicaPoolTarget =
	| string
	| {
			/** Connection string (PostgreSQL / MySQL / MariaDB) or SQLite file path. */
			connectionString?: string;
			/** SQLite file path when provider is sqlite. */
			databasePath?: string;
			/** Existing SQLite handle when provider is sqlite (not closed by `$disconnect()`). */
			db?: SqliteDatabaseLike;
			/** Pool sizing/timeout overrides (merged on top of primary `pool` defaults). */
			pool?: NeoOrmPoolConfig;
			/** Positive integer relative weight for routing. @default 1 */
			weight?: number;
			/** Optional label surfaced in `QueryEvent.pool`. @default "replica-<index>" */
			name?: string;
	  };

/**
 * Target configuration for a named pool passed to
 * {@link NeoOrmClientOptions.pools}.
 */
export type NamedPoolTarget =
	| string
	| {
			/** Connection string (PostgreSQL / MySQL / MariaDB) or SQLite file path. */
			connectionString?: string;
			/** SQLite file path when provider is sqlite. */
			databasePath?: string;
			/** Existing SQLite handle when provider is sqlite (not closed by `$disconnect()`). */
			db?: SqliteDatabaseLike;
			/** Pool sizing/timeout overrides (merged on top of primary `pool` defaults). */
			pool?: NeoOrmPoolConfig;
			/** Optional PostgreSQL schema override for this named pool. */
			schema?: string;
	  };

/**
 * Caller-owned replica pool entry for `createNeoOrmClientFromPool`,
 * `createNeoOrmClientFromMysql`, `createNeoOrmClientFromMariadb`, and
 * `createNeoOrmClientFromSqlite`.
 */
export type ExistingPoolReplica<TPool> =
	| TPool
	| {
			pool: TPool;
			/** Positive integer relative weight for routing. @default 1 */
			weight?: number;
			/** Optional label surfaced in `QueryEvent.pool`. @default "replica-<index>" */
			name?: string;
	  };

/**
 * Pool settings for {@link NeoOrmClientOptions.pool}.
 * Host/user/password/`connectionString` are omitted so the client URL remains
 * the single connection source.
 *
 * Shared keys map to `pg.Pool`, mysql2 (`connectionLimit`, `idleTimeout`,
 * `enableKeepAlive`), and the MariaDB connector (`connectionLimit`,
 * `idleTimeout` in seconds, `pipelining`). Extra PostgreSQL keys are ignored
 * on MySQL/MariaDB.
 */
export type NeoOrmPoolConfig = Pick<
	PoolConfig,
	| "max"
	| "min"
	| "idleTimeoutMillis"
	| "connectionTimeoutMillis"
	| "maxLifetimeSeconds"
	| "maxUses"
	| "allowExitOnIdle"
	| "ssl"
	| "sslnegotiation"
	| "enableChannelBinding"
	| "statement_timeout"
	| "query_timeout"
	| "lock_timeout"
	| "idle_in_transaction_session_timeout"
	| "application_name"
	| "fallback_application_name"
	| "keepAlive"
	| "keepAliveInitialDelayMillis"
>;

function pickExecutorOptions(
	options:
		| Pick<
				NeoOrmClientOptions,
				"preparedStatements" | "beforeQuery" | "afterQuery"
		  >
		| undefined,
	poolName?: string,
): ExecutorOptions | undefined {
	if (!options && poolName === undefined) return undefined;
	const next: ExecutorOptions = {};
	if (options?.preparedStatements !== undefined) {
		next.preparedStatements = options.preparedStatements;
	}
	if (options?.beforeQuery) next.beforeQuery = options.beforeQuery;
	if (options?.afterQuery) next.afterQuery = options.afterQuery;
	if (poolName !== undefined) next.pool = poolName;
	return Object.keys(next).length > 0 ? next : undefined;
}

function isWrappedPoolReplica<TPool>(
	entry: ExistingPoolReplica<TPool>,
): entry is { pool: TPool; weight?: number; name?: string } {
	return (
		typeof entry === "object" &&
		entry !== null &&
		"pool" in (entry as Record<string, unknown>) &&
		(entry as { pool?: unknown }).pool !== undefined
	);
}

function hasMultiPoolConfig(options?: {
	replicas?: readonly unknown[];
	pools?: Record<string, unknown>;
}): boolean {
	return (
		(options?.replicas !== undefined && options.replicas.length > 0) ||
		(options?.pools !== undefined && Object.keys(options.pools).length > 0)
	);
}

async function runAllCleanups(
	cleanups: readonly (() => Promise<void>)[],
): Promise<void> {
	if (cleanups.length === 0) return;
	const results = await Promise.allSettled(cleanups.map((fn) => fn()));
	const errors = results
		.filter((r): r is PromiseRejectedResult => r.status === "rejected")
		.map((r) => r.reason as unknown);
	if (errors.length === 1) throw errors[0];
	if (errors.length > 1) {
		throw new AggregateError(
			errors,
			`Failed to close ${errors.length} database pools`,
		);
	}
}

function toPgPoolConfig(
	connectionString: string,
	pool?: NeoOrmPoolConfig,
): PoolConfig {
	return {
		connectionString,
		max: 20,
		...pool,
	};
}

/**
 * Untyped table repository. Prefer the generated typed client from `neoorm generate`.
 *
 * Shared args: `where`, `select`/`omit`, and `with` for relation includes.
 */
export type TableRepository = {
	findMany(args?: {
		where?: Record<string, unknown>;
		orderBy?: OrderByInput;
		take?: number;
		skip?: number;
		distinct?: readonly string[] | Record<string, boolean | undefined>;
		select?: readonly string[] | Record<string, boolean | undefined>;
		omit?: readonly string[] | Record<string, boolean | undefined>;
		with?: Record<string, WithInput>;
		includeHidden?: boolean;
	}): Promise<Record<string, unknown>[]>;
	findFirst(args?: {
		where?: Record<string, unknown>;
		orderBy?: OrderByInput;
		skip?: number;
		distinct?: readonly string[] | Record<string, boolean | undefined>;
		select?: readonly string[] | Record<string, boolean | undefined>;
		omit?: readonly string[] | Record<string, boolean | undefined>;
		with?: Record<string, WithInput>;
		includeHidden?: boolean;
	}): Promise<Record<string, unknown> | null>;
	findUnique(args: {
		where: Record<string, unknown>;
		select?: readonly string[] | Record<string, boolean | undefined>;
		omit?: readonly string[] | Record<string, boolean | undefined>;
		with?: Record<string, WithInput>;
		includeHidden?: boolean;
	}): Promise<Record<string, unknown> | null>;
	findById(
		id: string | Record<string, unknown>,
		args?: {
			select?: readonly string[] | Record<string, boolean | undefined>;
			omit?: readonly string[] | Record<string, boolean | undefined>;
			with?: Record<string, WithInput>;
			includeHidden?: boolean;
		},
	): Promise<Record<string, unknown> | null>;
	create(args: {
		data: Record<string, unknown>;
		with?: Record<string, WithInput>;
		returnCreated?: boolean;
	}): Promise<Record<string, unknown>>;
	createMany(args: {
		data: Record<string, unknown>[];
		skipDuplicates?: boolean;
	}): Promise<number>;
	createManyAndReturn(args: {
		data: Record<string, unknown>[];
		skipDuplicates?: boolean;
	}): Promise<Record<string, unknown>[]>;
	upsert(args: {
		where: Record<string, unknown>;
		create: Record<string, unknown>;
		update: Record<string, unknown>;
		with?: Record<string, WithInput>;
	}): Promise<Record<string, unknown>>;
	findOrCreate(args: {
		where: Record<string, unknown>;
		create: Record<string, unknown>;
		select?: readonly string[] | Record<string, boolean | undefined>;
		omit?: readonly string[] | Record<string, boolean | undefined>;
		with?: Record<string, WithInput>;
		includeHidden?: boolean;
	}): Promise<{ record: Record<string, unknown>; created: boolean }>;
	update(args: {
		where: Record<string, unknown>;
		data: Record<string, unknown>;
		with?: Record<string, WithInput>;
		returnUpdated?: boolean;
	}): Promise<Record<string, unknown> | null>;
	updateMany(args: {
		where?: Record<string, unknown>;
		data: Record<string, unknown>;
	}): Promise<number>;
	updateManyAndReturn(args: {
		where?: Record<string, unknown>;
		data: Record<string, unknown>;
	}): Promise<Record<string, unknown>[]>;
	updateById(
		id: string | Record<string, unknown>,
		args: {
			data: Record<string, unknown>;
			with?: Record<string, WithInput>;
			returnUpdated?: boolean;
		},
	): Promise<Record<string, unknown> | null>;
	delete(args: {
		where: Record<string, unknown>;
		with?: Record<string, WithInput>;
		returnDeleted?: boolean;
	}): Promise<Record<string, unknown> | null>;
	deleteMany(args?: { where?: Record<string, unknown> }): Promise<number>;
	deleteManyAndReturn(args?: {
		where?: Record<string, unknown>;
	}): Promise<Record<string, unknown>[]>;
	count(args?: {
		where?: Record<string, unknown>;
		distinct?: string;
		select?: Record<string, boolean | undefined>;
	}): Promise<number | Record<string, number>>;
	exists(args?: { where?: Record<string, unknown> }): Promise<boolean>;
	aggregate(args: {
		where?: Record<string, unknown>;
		_count?: true | Record<string, true>;
		_avg?: Record<string, true>;
		_sum?: Record<string, true>;
		_min?: Record<string, true>;
		_max?: Record<string, true>;
	}): Promise<Record<string, unknown>>;
	groupBy(args: {
		by: readonly string[] | Record<string, boolean | undefined>;
		where?: Record<string, unknown>;
		having?: Record<string, unknown>;
		orderBy?: Record<string, string | Record<string, string>>;
		take?: number;
		skip?: number;
		_count?: true | Record<string, true>;
		_avg?: Record<string, true>;
		_sum?: Record<string, true>;
		_min?: Record<string, true>;
		_max?: Record<string, true>;
	}): Promise<Record<string, unknown>[]>;
	deleteById(
		id: string | Record<string, unknown>,
	): Promise<Record<string, unknown> | null>;
	paginate(args: {
		where?: Record<string, unknown>;
		orderBy: Record<string, string>;
		take: number;
		after?: Record<string, unknown>;
		before?: Record<string, unknown>;
		select?: readonly string[] | Record<string, boolean | undefined>;
		omit?: readonly string[] | Record<string, boolean | undefined>;
		with?: Record<string, WithInput>;
		includeHidden?: boolean;
	}): Promise<{
		items: Record<string, unknown>[];
		nextCursor: Record<string, unknown> | null;
		prevCursor: Record<string, unknown> | null;
		hasMore: boolean;
		hasPrevious: boolean;
	}>;
};

/** @deprecated Use TypedNeoOrmClient with createNeoOrmClient generic instead */
export interface NeoOrmClient {
	sql<T = Record<string, unknown>>(
		strings: TemplateStringsArray,
		...values: unknown[]
	): Promise<T[]>;
	execute(query: {
		text: string;
		params: unknown[];
	}): Promise<Record<string, unknown>[]>;
	$connect(): Promise<void>;
	$disconnect(): Promise<void>;
	[tableAccessor: string]:
		| TableRepository
		| NeoOrmClient["sql"]
		| NeoOrmClient["execute"]
		| NeoOrmClient["$connect"]
		| NeoOrmClient["$disconnect"];
}

function createTableRepository(
	readExecutor: Executor,
	writeExecutor: Executor,
	runtime: QueryRuntime,
	accessor: string,
): TableRepository {
	const _table = requireTable(runtime.manifest, accessor, "select");

	return {
		findMany: (args) => findMany(readExecutor, runtime, accessor, args),
		findFirst: (args) => findFirst(readExecutor, runtime, accessor, args),
		findUnique: (args) => findUnique(readExecutor, runtime, accessor, args),
		findById: (id, args) =>
			findById(readExecutor, runtime, accessor, id, args),
		create: (args) => createRecord(writeExecutor, runtime, accessor, args),
		createMany: (args) =>
			createManyRecords(writeExecutor, runtime, accessor, args),
		createManyAndReturn: (args) =>
			createManyAndReturnRecords(writeExecutor, runtime, accessor, args),
		upsert: (args) => upsertRecord(writeExecutor, runtime, accessor, args),
		findOrCreate: (args) =>
			findOrCreateRecord(writeExecutor, runtime, accessor, args),
		update: (args) => updateRecord(writeExecutor, runtime, accessor, args),
		updateMany: (args) =>
			updateManyRecords(writeExecutor, runtime, accessor, args),
		updateManyAndReturn: (args) =>
			updateManyAndReturnRecords(writeExecutor, runtime, accessor, args),
		updateById: (id, args) =>
			updateById(writeExecutor, runtime, accessor, id, args),
		delete: (args) => deleteRecord(writeExecutor, runtime, accessor, args),
		deleteMany: (args) =>
			deleteManyRecords(writeExecutor, runtime, accessor, args),
		deleteManyAndReturn: (args) =>
			deleteManyAndReturnRecords(writeExecutor, runtime, accessor, args),
		count: (args) => countRecords(readExecutor, runtime, accessor, args),
		exists: (args) => existsRecords(readExecutor, runtime, accessor, args),
		aggregate: (args) =>
			aggregateRecords(readExecutor, runtime, accessor, args),
		groupBy: (args) =>
			groupByRecords(readExecutor, runtime, accessor, args),
		deleteById: (id) => deleteById(writeExecutor, runtime, accessor, id),
		paginate: (args) =>
			paginateRecords(readExecutor, runtime, accessor, args),
	};
}

type PoolBundle = {
	executor: Executor;
	runtime: QueryRuntime;
};

type BuildClientOptions = {
	transactional?: boolean;
	readExecutor?: Executor;
	namedPools?: ReadonlyMap<string, PoolBundle>;
	allDrivers?: readonly { name: string; driver: DatabaseClient }[];
	rawOnReadExecutor?: boolean;
};

function buildClient<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	executor: Executor,
	runtime: QueryRuntime,
	disconnect: () => Promise<void>,
	options?: BuildClientOptions,
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	const transactional = options?.transactional ?? false;
	const writeExecutor = executor;
	const readExecutor = transactional
		? executor
		: (options?.readExecutor ?? executor);
	const rawExecutor = options?.rawOnReadExecutor
		? readExecutor
		: writeExecutor;
	const namedPools = options?.namedPools;
	const allDrivers = options?.allDrivers;

	const tableSqlNames = new Set(
		Object.values(runtime.manifest.tables).map((table) => table.sqlName),
	);
	const tenantSchema =
		runtime.schema &&
		runtime.schema !== DEFAULT_PG_SCHEMA &&
		(runtime.dialect === undefined || runtime.dialect === postgresDialect)
			? runtime.schema
			: undefined;

	const rewriteRawSql = (text: string): string => {
		if (!tenantSchema) return text;
		return qualifyTableIdentifiers(text, {
			tableNames: tableSqlNames,
			qualify: (sqlName) =>
				quoteQualifiedIdentifier(tenantSchema, sqlName),
		});
	};

	let primaryClientCache:
		| TypedNeoOrmClient<TTables, TIncludes, TRowPayloads>
		| undefined;
	let replicaClientCache:
		| TypedNeoOrmClient<TTables, TIncludes, TRowPayloads>
		| undefined;
	const namedClientCache = new Map<
		string,
		TypedNeoOrmClient<TTables, TIncludes, TRowPayloads>
	>();
	const poolNamesList = Object.freeze([...(namedPools?.keys() ?? [])]);

	const client = {
		sql<T = Record<string, unknown>>(
			strings: TemplateStringsArray,
			...values: unknown[]
		): Promise<T[]> {
			const { text, params } = compileQuery(strings, values);
			return runQuery<T>(
				rawExecutor,
				runtime,
				{ operation: "raw" },
				rewriteRawSql(text),
				params,
			);
		},

		sqlId(name: string) {
			const dialect = runtime.dialect ?? postgresDialect;
			if (tenantSchema && tableSqlNames.has(name)) {
				return sqlFragment(
					quoteQualifiedIdentifier(tenantSchema, name),
					[],
				);
			}
			return sqlFragment(dialect.quoteIdentifier(name), []);
		},

		execute(query: { text: string; params: unknown[] }) {
			return runQuery(
				rawExecutor,
				runtime,
				{ operation: "raw" },
				rewriteRawSql(query.text),
				query.params,
			);
		},

		$connect: transactional
			? async () => {
					throw queryError(
						QueryErrorCode.invalid_args,
						"Cannot connect inside a transaction",
						{ operation: "raw", phase: "runtime" },
					);
				}
			: async () => {
					const drivers =
						allDrivers && allDrivers.length > 0
							? allDrivers
							: runtime.driver
								? [{ name: "primary", driver: runtime.driver }]
								: [];
					await Promise.all(
						drivers.map(async ({ name, driver }) => {
							try {
								await driver.query("SELECT 1");
							} catch (err) {
								throw queryError(
									QueryErrorCode.connection_error,
									drivers.length > 1
										? `Failed to connect to database pool "${name}"`
										: "Failed to connect to the database",
									{
										operation: "raw",
										phase: "runtime",
										sql: "SELECT 1",
									},
									undefined,
									err,
								);
							}
						}),
					);
				},

		$disconnect: transactional
			? async () => {
					throw queryError(
						QueryErrorCode.invalid_args,
						"Cannot disconnect inside a transaction",
						{ operation: "raw", phase: "runtime" },
					);
				}
			: disconnect,

		$primary() {
			if (transactional) return client;
			if (!primaryClientCache) {
				primaryClientCache = buildClient<
					TTables,
					TIncludes,
					TRowPayloads
				>(writeExecutor, runtime, disconnect, {
					...(namedPools ? { namedPools } : {}),
					...(allDrivers ? { allDrivers } : {}),
				});
			}
			return primaryClientCache;
		},

		$replica() {
			if (transactional) {
				throw queryError(
					QueryErrorCode.invalid_args,
					"Cannot route to a replica inside a transaction",
					{ operation: "raw", phase: "runtime" },
				);
			}
			if (!replicaClientCache) {
				replicaClientCache = buildClient<
					TTables,
					TIncludes,
					TRowPayloads
				>(writeExecutor, runtime, disconnect, {
					readExecutor,
					rawOnReadExecutor: true,
					...(namedPools ? { namedPools } : {}),
					...(allDrivers ? { allDrivers } : {}),
				});
			}
			return replicaClientCache;
		},

		$pool(name: string) {
			if (transactional) {
				throw queryError(
					QueryErrorCode.invalid_args,
					"Cannot switch pools inside a transaction",
					{ operation: "raw", phase: "runtime" },
				);
			}
			const bundle = namedPools?.get(name);
			if (!bundle) {
				const available =
					poolNamesList.length > 0
						? `Available pools: ${poolNamesList.join(", ")}`
						: "No named pools are configured";
				throw queryError(
					QueryErrorCode.invalid_args,
					`Unknown pool "${name}". ${available}`,
					{ operation: "raw", phase: "runtime" },
				);
			}
			let cached = namedClientCache.get(name);
			if (!cached) {
				cached = buildClient<TTables, TIncludes, TRowPayloads>(
					bundle.executor,
					bundle.runtime,
					disconnect,
					{
						...(namedPools ? { namedPools } : {}),
						...(allDrivers ? { allDrivers } : {}),
					},
				);
				namedClientCache.set(name, cached);
			}
			return cached;
		},

		$pools() {
			return poolNamesList;
		},

		$transaction<T>(
			fnOrSteps:
				| ((
						tx: TransactionClient<TTables, TIncludes, TRowPayloads>,
				  ) => Promise<T>)
				| ReadonlyArray<
						(
							tx: TransactionClient<
								TTables,
								TIncludes,
								TRowPayloads
							>,
						) => Promise<unknown>
				  >,
			txOptions?: TransactionOptions,
		): Promise<T> {
			const runWithExecutor = async (txExecutor: Executor) => {
				const tx = transactional
					? (client as TypedNeoOrmClient<
							TTables,
							TIncludes,
							TRowPayloads
						>)
					: buildClient<TTables, TIncludes, TRowPayloads>(
							txExecutor,
							runtime,
							disconnect,
							{ transactional: true },
						);

				if (typeof fnOrSteps === "function") {
					return fnOrSteps(tx);
				}

				const results: unknown[] = [];
				for (const step of fnOrSteps) {
					results.push(await step(tx));
				}
				return results as T;
			};

			return writeExecutor.transaction(runWithExecutor, txOptions);
		},
	} as TypedNeoOrmClient<TTables, TIncludes, TRowPayloads>;

	for (const accessor of Object.keys(runtime.manifest.tables)) {
		(client as Record<string, TableRepository>)[accessor] =
			createTableRepository(
				readExecutor,
				writeExecutor,
				runtime,
				accessor,
			);
	}

	return client;
}

/**
 * Create a typed NeoOrm client from a compiled manifest.
 *
 * `$disconnect()` ends the `pg` pool this function creates. Pass an existing
 * pool to {@link createNeoOrmClientFromPool} if other code must keep using it.
 *
 * @param manifest - Manifest emitted by `neoorm generate`.
 * @param connectionStringOrOptions - PostgreSQL URL or connection options.
 */
export function createNeoOrmClient<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	manifest: Manifest,
	connectionStringOrOptions?: string | NeoOrmClientOptions,
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	loadDotEnvSync(process.cwd());
	ensurePlugins(manifest);

	const options =
		typeof connectionStringOrOptions === "string"
			? { connectionString: connectionStringOrOptions }
			: (connectionStringOrOptions ?? {});

	if (
		isSqliteProvider(options.provider) ||
		isSqliteProvider(manifest.provider) ||
		options.db !== undefined ||
		options.databasePath !== undefined
	) {
		const multi = hasMultiPoolConfig(options);
		const cleanups: (() => Promise<void>)[] = [];
		const allDrivers: { name: string; driver: DatabaseClient }[] = [];

		const primaryDb =
			options.db ??
			openSqliteDatabase(
				resolveSqliteDatabasePath(
					options.databasePath,
					manifest.sqlitePath,
				),
			);
		const ownsPrimary = options.db === undefined;
		const primaryDriver = sqliteClient(primaryDb, options.sqlite);
		allDrivers.push({ name: "primary", driver: primaryDriver });
		if (ownsPrimary) {
			cleanups.push(async () => {
				await primaryDriver.close();
			});
		}

		const appliedManifest = applySchemaToManifest(manifest, undefined);
		const tableIndex = buildManifestIndex(appliedManifest, sqliteDialect);
		const runtime: QueryRuntime = {
			manifest: appliedManifest,
			tableIndex,
			driver: primaryDriver,
			dialect: sqliteDialect,
			...(options.migrationsDir !== undefined
				? { migrationsDir: options.migrationsDir }
				: {}),
		};
		const primaryExecutor = createSqliteExecutor(
			primaryDriver,
			pickExecutorOptions(options, multi ? "primary" : undefined),
		);

		const replicaExecutors: NamedReplicaExecutor[] = [];
		for (const [idx, target] of (options.replicas ?? []).entries()) {
			const name =
				typeof target === "string"
					? `replica-${idx}`
					: (target.name ?? `replica-${idx}`);
			const weight =
				typeof target === "string" ? undefined : target.weight;
			const targetDb =
				typeof target !== "string" && target.db !== undefined
					? target.db
					: openSqliteDatabase(
							typeof target === "string"
								? target
								: (target.databasePath ??
										target.connectionString ??
										":memory:"),
						);
			const ownsTarget =
				typeof target === "string" || target.db === undefined;
			const driver = sqliteClient(targetDb, options.sqlite);
			allDrivers.push({ name, driver });
			if (ownsTarget) {
				cleanups.push(async () => {
					await driver.close();
				});
			}
			replicaExecutors.push({
				name,
				executor: createSqliteExecutor(
					driver,
					pickExecutorOptions(options, name),
				),
				...(weight !== undefined ? { weight } : {}),
			});
		}

		const namedPools = new Map<string, PoolBundle>();
		for (const [poolName, target] of Object.entries(options.pools ?? {})) {
			const targetDb =
				typeof target !== "string" && target.db !== undefined
					? target.db
					: openSqliteDatabase(
							typeof target === "string"
								? target
								: (target.databasePath ??
										target.connectionString ??
										":memory:"),
						);
			const ownsTarget =
				typeof target === "string" || target.db === undefined;
			const driver = sqliteClient(targetDb, options.sqlite);
			allDrivers.push({ name: poolName, driver });
			if (ownsTarget) {
				cleanups.push(async () => {
					await driver.close();
				});
			}
			namedPools.set(poolName, {
				executor: createSqliteExecutor(
					driver,
					pickExecutorOptions(options, poolName),
				),
				runtime: {
					manifest: appliedManifest,
					tableIndex,
					driver,
					dialect: sqliteDialect,
					...(options.migrationsDir !== undefined
						? { migrationsDir: options.migrationsDir }
						: {}),
				},
			});
		}

		const readExecutor =
			replicaExecutors.length > 0
				? createReplicaReadExecutor(
						primaryExecutor,
						replicaExecutors,
						options.replicaRouting,
					)
				: primaryExecutor;

		return buildClient<TTables, TIncludes, TRowPayloads>(
			primaryExecutor,
			runtime,
			cleanups.length > 0
				? () => runAllCleanups(cleanups)
				: noopDisconnect,
			{
				readExecutor,
				...(namedPools.size > 0 ? { namedPools } : {}),
				...(multi ? { allDrivers } : {}),
			},
		);
	}

	if (
		isMysqlProvider(options.provider) ||
		isMysqlProvider(manifest.provider)
	) {
		const url =
			options.connectionString ??
			process.env.MYSQL_URL ??
			process.env.DATABASE_URL;
		if (!url) {
			throw schemaError(
				SchemaErrorCode.invalid_config,
				"MYSQL_URL or DATABASE_URL is required for MySQL",
			);
		}
		const openMysqlPool = (
			targetUrl: string,
			poolCfg?: NeoOrmPoolConfig,
		): MysqlPoolLike => {
			try {
				return createMysqlPoolFromUrl(targetUrl, poolCfg);
			} catch (err) {
				if (
					err instanceof Error &&
					err.message === MYSQL2_PEER_MISSING
				) {
					throw schemaError(
						SchemaErrorCode.invalid_config,
						MYSQL2_PEER_MISSING,
					);
				}
				throw err;
			}
		};
		const pool = openMysqlPool(url, options.pool);
		const replicas: ExistingPoolReplica<MysqlPoolLike>[] = (
			options.replicas ?? []
		).map((target, idx) => {
			const targetUrl =
				typeof target === "string" ? target : target.connectionString;
			if (!targetUrl) {
				throw schemaError(
					SchemaErrorCode.invalid_config,
					`MySQL replica ${idx} requires connectionString`,
				);
			}
			const replicaPool = openMysqlPool(targetUrl, {
				...options.pool,
				...(typeof target === "string" ? {} : target.pool),
			});
			return {
				pool: replicaPool,
				...(typeof target !== "string" && target.weight !== undefined
					? { weight: target.weight }
					: {}),
				...(typeof target !== "string" && target.name !== undefined
					? { name: target.name }
					: {}),
			};
		});
		const pools: Record<string, MysqlPoolLike> = {};
		for (const [poolName, target] of Object.entries(options.pools ?? {})) {
			const targetUrl =
				typeof target === "string" ? target : target.connectionString;
			if (!targetUrl) {
				throw schemaError(
					SchemaErrorCode.invalid_config,
					`MySQL named pool "${poolName}" requires connectionString`,
				);
			}
			pools[poolName] = openMysqlPool(targetUrl, {
				...options.pool,
				...(typeof target === "string" ? {} : target.pool),
			});
		}
		return createNeoOrmMysqlClient(
			manifest,
			pool,
			{
				...(options.migrationsDir !== undefined
					? { migrationsDir: options.migrationsDir }
					: {}),
				...(options.beforeQuery !== undefined
					? { beforeQuery: options.beforeQuery }
					: {}),
				...(options.afterQuery !== undefined
					? { afterQuery: options.afterQuery }
					: {}),
				...(options.replicaRouting !== undefined
					? { replicaRouting: options.replicaRouting }
					: {}),
				...(replicas.length > 0 ? { replicas } : {}),
				...(Object.keys(pools).length > 0 ? { pools } : {}),
			},
			true,
		);
	}

	if (
		isMariadbProvider(options.provider) ||
		isMariadbProvider(manifest.provider)
	) {
		const url =
			options.connectionString ??
			process.env.MARIADB_URL ??
			process.env.DATABASE_URL;
		if (!url) {
			throw schemaError(
				SchemaErrorCode.invalid_config,
				"MARIADB_URL or DATABASE_URL is required for MariaDB",
			);
		}
		const openMariadbPool = (
			targetUrl: string,
			poolCfg?: NeoOrmPoolConfig,
		): MariadbPoolLike => {
			try {
				return createMariadbPoolFromUrl(targetUrl, poolCfg);
			} catch (err) {
				if (
					err instanceof Error &&
					err.message === MARIADB_PEER_MISSING
				) {
					throw schemaError(
						SchemaErrorCode.invalid_config,
						MARIADB_PEER_MISSING,
					);
				}
				throw err;
			}
		};
		const pool = openMariadbPool(url, options.pool);
		const replicas: ExistingPoolReplica<MariadbPoolLike>[] = (
			options.replicas ?? []
		).map((target, idx) => {
			const targetUrl =
				typeof target === "string" ? target : target.connectionString;
			if (!targetUrl) {
				throw schemaError(
					SchemaErrorCode.invalid_config,
					`MariaDB replica ${idx} requires connectionString`,
				);
			}
			const replicaPool = openMariadbPool(targetUrl, {
				...options.pool,
				...(typeof target === "string" ? {} : target.pool),
			});
			return {
				pool: replicaPool,
				...(typeof target !== "string" && target.weight !== undefined
					? { weight: target.weight }
					: {}),
				...(typeof target !== "string" && target.name !== undefined
					? { name: target.name }
					: {}),
			};
		});
		const pools: Record<string, MariadbPoolLike> = {};
		for (const [poolName, target] of Object.entries(options.pools ?? {})) {
			const targetUrl =
				typeof target === "string" ? target : target.connectionString;
			if (!targetUrl) {
				throw schemaError(
					SchemaErrorCode.invalid_config,
					`MariaDB named pool "${poolName}" requires connectionString`,
				);
			}
			pools[poolName] = openMariadbPool(targetUrl, {
				...options.pool,
				...(typeof target === "string" ? {} : target.pool),
			});
		}
		return createNeoOrmMariadbClient(
			manifest,
			pool,
			{
				...(options.migrationsDir !== undefined
					? { migrationsDir: options.migrationsDir }
					: {}),
				...(options.beforeQuery !== undefined
					? { beforeQuery: options.beforeQuery }
					: {}),
				...(options.afterQuery !== undefined
					? { afterQuery: options.afterQuery }
					: {}),
				...(options.replicaRouting !== undefined
					? { replicaRouting: options.replicaRouting }
					: {}),
				...(replicas.length > 0 ? { replicas } : {}),
				...(Object.keys(pools).length > 0 ? { pools } : {}),
			},
			true,
		);
	}

	const url = options.connectionString ?? process.env.DATABASE_URL;
	if (!url) {
		throw schemaError(
			SchemaErrorCode.invalid_config,
			"DATABASE_URL is required",
		);
	}

	const multi = hasMultiPoolConfig(options);
	const cleanups: (() => Promise<void>)[] = [];
	const allDrivers: { name: string; driver: DatabaseClient }[] = [];

	const pool = new Pool(toPgPoolConfig(url, options.pool));
	cleanups.push(async () => {
		await pool.end();
	});
	const schema = resolvePgSchemaName(options.schema);
	const primaryExecutor = createExecutor(
		pool,
		pickExecutorOptions(options, multi ? "primary" : undefined),
	);
	const appliedManifest = applySchemaToManifest(manifest, schema);
	const primaryDriver = pgClient(pool);
	allDrivers.push({ name: "primary", driver: primaryDriver });
	const runtime: QueryRuntime = {
		manifest: appliedManifest,
		tableIndex: buildManifestIndex(appliedManifest, postgresDialect),
		schema,
		driver: primaryDriver,
		dialect: postgresDialect,
		...(options.migrationsDir !== undefined
			? { migrationsDir: options.migrationsDir }
			: {}),
	};

	const replicaExecutors: NamedReplicaExecutor[] = [];
	for (const [idx, target] of (options.replicas ?? []).entries()) {
		const targetUrl =
			typeof target === "string" ? target : target.connectionString;
		if (!targetUrl) {
			throw schemaError(
				SchemaErrorCode.invalid_config,
				`PostgreSQL replica ${idx} requires connectionString`,
			);
		}
		const name =
			typeof target === "string"
				? `replica-${idx}`
				: (target.name ?? `replica-${idx}`);
		const weight = typeof target === "string" ? undefined : target.weight;
		const replicaPool = new Pool(
			toPgPoolConfig(targetUrl, {
				...options.pool,
				...(typeof target === "string" ? {} : target.pool),
			}),
		);
		cleanups.push(async () => {
			await replicaPool.end();
		});
		allDrivers.push({ name, driver: pgClient(replicaPool) });
		replicaExecutors.push({
			name,
			executor: createExecutor(
				replicaPool,
				pickExecutorOptions(options, name),
			),
			...(weight !== undefined ? { weight } : {}),
		});
	}

	const namedPools = new Map<string, PoolBundle>();
	for (const [poolName, target] of Object.entries(options.pools ?? {})) {
		const targetUrl =
			typeof target === "string" ? target : target.connectionString;
		if (!targetUrl) {
			throw schemaError(
				SchemaErrorCode.invalid_config,
				`PostgreSQL named pool "${poolName}" requires connectionString`,
			);
		}
		const namedSchema =
			typeof target !== "string" && target.schema !== undefined
				? resolvePgSchemaName(target.schema)
				: schema;
		const namedManifest =
			namedSchema === schema
				? appliedManifest
				: applySchemaToManifest(manifest, namedSchema);
		const namedPool = new Pool(
			toPgPoolConfig(targetUrl, {
				...options.pool,
				...(typeof target === "string" ? {} : target.pool),
			}),
		);
		cleanups.push(async () => {
			await namedPool.end();
		});
		const driver = pgClient(namedPool);
		allDrivers.push({ name: poolName, driver });
		namedPools.set(poolName, {
			executor: createExecutor(
				namedPool,
				pickExecutorOptions(options, poolName),
			),
			runtime: {
				manifest: namedManifest,
				tableIndex: buildManifestIndex(namedManifest, postgresDialect),
				schema: namedSchema,
				driver,
				dialect: postgresDialect,
				...(options.migrationsDir !== undefined
					? { migrationsDir: options.migrationsDir }
					: {}),
			},
		});
	}

	const readExecutor =
		replicaExecutors.length > 0
			? createReplicaReadExecutor(
					primaryExecutor,
					replicaExecutors,
					options.replicaRouting,
				)
			: primaryExecutor;

	return buildClient<TTables, TIncludes, TRowPayloads>(
		primaryExecutor,
		runtime,
		() => runAllCleanups(cleanups),
		{
			readExecutor,
			...(namedPools.size > 0 ? { namedPools } : {}),
			...(multi ? { allDrivers } : {}),
		},
	);
}

async function noopDisconnect(): Promise<void> {
	return;
}

/**
 * Create a typed NeoOrm client from an existing `pg` connection pool.
 *
 * `$disconnect()` does not call `pool.end()`. The caller owns the pool(s) and
 * must close them.
 *
 * @param manifest - Manifest emitted by `neoorm generate`.
 * @param pool - Node `pg` Pool instance.
 */
export function createNeoOrmClientFromPool<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	manifest: Manifest,
	pool: Pool,
	options?: Pick<
		NeoOrmClientOptions,
		| "migrationsDir"
		| "schema"
		| "preparedStatements"
		| "beforeQuery"
		| "afterQuery"
		| "replicaRouting"
	> & {
		replicas?: readonly ExistingPoolReplica<Pool>[];
		pools?: Record<string, Pool>;
	},
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	ensurePlugins(manifest);

	const multi = hasMultiPoolConfig(options);
	const schema = resolvePgSchemaName(options?.schema);
	const primaryExecutor = createExecutor(
		pool,
		pickExecutorOptions(options, multi ? "primary" : undefined),
	);
	const appliedManifest = applySchemaToManifest(manifest, schema);
	const tableIndex = buildManifestIndex(appliedManifest, postgresDialect);
	const primaryDriver = pgClient(pool);
	const allDrivers: { name: string; driver: DatabaseClient }[] = [
		{ name: "primary", driver: primaryDriver },
	];
	const runtime: QueryRuntime = {
		manifest: appliedManifest,
		tableIndex,
		schema,
		driver: primaryDriver,
		dialect: postgresDialect,
		...(options?.migrationsDir !== undefined
			? { migrationsDir: options.migrationsDir }
			: {}),
	};

	const replicaExecutors: NamedReplicaExecutor[] = [];
	for (const [idx, entry] of (options?.replicas ?? []).entries()) {
		const replicaPool = isWrappedPoolReplica(entry) ? entry.pool : entry;
		const name = isWrappedPoolReplica(entry)
			? (entry.name ?? `replica-${idx}`)
			: `replica-${idx}`;
		const weight = isWrappedPoolReplica(entry) ? entry.weight : undefined;
		allDrivers.push({ name, driver: pgClient(replicaPool) });
		replicaExecutors.push({
			name,
			executor: createExecutor(
				replicaPool,
				pickExecutorOptions(options, name),
			),
			...(weight !== undefined ? { weight } : {}),
		});
	}

	const namedPools = new Map<string, PoolBundle>();
	for (const [poolName, namedPool] of Object.entries(options?.pools ?? {})) {
		const driver = pgClient(namedPool);
		allDrivers.push({ name: poolName, driver });
		namedPools.set(poolName, {
			executor: createExecutor(
				namedPool,
				pickExecutorOptions(options, poolName),
			),
			runtime: {
				manifest: appliedManifest,
				tableIndex,
				schema,
				driver,
				dialect: postgresDialect,
				...(options?.migrationsDir !== undefined
					? { migrationsDir: options.migrationsDir }
					: {}),
			},
		});
	}

	const readExecutor =
		replicaExecutors.length > 0
			? createReplicaReadExecutor(
					primaryExecutor,
					replicaExecutors,
					options?.replicaRouting,
				)
			: primaryExecutor;

	return buildClient<TTables, TIncludes, TRowPayloads>(
		primaryExecutor,
		runtime,
		noopDisconnect,
		{
			readExecutor,
			...(namedPools.size > 0 ? { namedPools } : {}),
			...(multi ? { allDrivers } : {}),
		},
	);
}

/**
 * Create a typed NeoOrm client from an existing SQLite database handle.
 *
 * `$disconnect()` does not call `db.close()`. The caller owns the handle(s)
 * and must close them.
 *
 * @param manifest - Manifest emitted by `neoorm generate`.
 * @param db - `node:sqlite` / `bun:sqlite` database, or any `SqliteDatabaseLike`.
 */
export function createNeoOrmClientFromSqlite<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	manifest: Manifest,
	db: SqliteDatabaseLike,
	options?: Pick<
		NeoOrmClientOptions,
		| "migrationsDir"
		| "sqlite"
		| "beforeQuery"
		| "afterQuery"
		| "replicaRouting"
	> & {
		replicas?: readonly ExistingPoolReplica<SqliteDatabaseLike>[];
		pools?: Record<string, SqliteDatabaseLike>;
	},
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	return createNeoOrmSqliteClient(manifest, db, options, false);
}

/**
 * Create a typed NeoOrm client from an existing mysql2 promise pool.
 *
 * `$disconnect()` does not call `pool.end()`. The caller owns the pool(s).
 */
export function createNeoOrmClientFromMysql<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	manifest: Manifest,
	pool: MysqlPoolLike,
	options?: Pick<
		NeoOrmClientOptions,
		"migrationsDir" | "beforeQuery" | "afterQuery" | "replicaRouting"
	> & {
		replicas?: readonly ExistingPoolReplica<MysqlPoolLike>[];
		pools?: Record<string, MysqlPoolLike>;
	},
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	return createNeoOrmMysqlClient(manifest, pool, options, false);
}

/**
 * Create a typed NeoOrm client from an existing `mariadb` pool.
 *
 * `$disconnect()` does not call `pool.end()`. The caller owns the pool(s).
 */
export function createNeoOrmClientFromMariadb<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	manifest: Manifest,
	pool: MariadbPoolLike,
	options?: Pick<
		NeoOrmClientOptions,
		"migrationsDir" | "beforeQuery" | "afterQuery" | "replicaRouting"
	> & {
		replicas?: readonly ExistingPoolReplica<MariadbPoolLike>[];
		pools?: Record<string, MariadbPoolLike>;
	},
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	return createNeoOrmMariadbClient(manifest, pool, options, false);
}

function createNeoOrmMysqlClient<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	manifest: Manifest,
	pool: MysqlPoolLike,
	options:
		| (Pick<
				NeoOrmClientOptions,
				| "migrationsDir"
				| "beforeQuery"
				| "afterQuery"
				| "replicaRouting"
		  > & {
				replicas?: readonly ExistingPoolReplica<MysqlPoolLike>[];
				pools?: Record<string, MysqlPoolLike>;
		  })
		| undefined,
	ownsPool: boolean,
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	ensurePlugins(manifest);

	const multi = hasMultiPoolConfig(options);
	const cleanups: (() => Promise<void>)[] = [];
	const driver = mysqlClient(pool, { ownsPool });
	const allDrivers: { name: string; driver: DatabaseClient }[] = [
		{ name: "primary", driver },
	];
	if (ownsPool) {
		cleanups.push(async () => {
			await driver.close();
		});
	}
	const appliedManifest = applySchemaToManifest(manifest, undefined);
	const tableIndex = buildManifestIndex(appliedManifest, mysqlDialect);
	const runtime: QueryRuntime = {
		manifest: appliedManifest,
		tableIndex,
		driver,
		dialect: mysqlDialect,
		...(options?.migrationsDir !== undefined
			? { migrationsDir: options.migrationsDir }
			: {}),
	};

	const primaryExecutor = createSqliteExecutor(
		driver,
		pickExecutorOptions(options, multi ? "primary" : undefined),
	);

	const replicaExecutors: NamedReplicaExecutor[] = [];
	for (const [idx, entry] of (options?.replicas ?? []).entries()) {
		const replicaPool = isWrappedPoolReplica(entry) ? entry.pool : entry;
		const name = isWrappedPoolReplica(entry)
			? (entry.name ?? `replica-${idx}`)
			: `replica-${idx}`;
		const weight = isWrappedPoolReplica(entry) ? entry.weight : undefined;
		const rDriver = mysqlClient(replicaPool, { ownsPool });
		allDrivers.push({ name, driver: rDriver });
		if (ownsPool) {
			cleanups.push(async () => {
				await rDriver.close();
			});
		}
		replicaExecutors.push({
			name,
			executor: createSqliteExecutor(
				rDriver,
				pickExecutorOptions(options, name),
			),
			...(weight !== undefined ? { weight } : {}),
		});
	}

	const namedPools = new Map<string, PoolBundle>();
	for (const [poolName, namedPool] of Object.entries(options?.pools ?? {})) {
		const nDriver = mysqlClient(namedPool, { ownsPool });
		allDrivers.push({ name: poolName, driver: nDriver });
		if (ownsPool) {
			cleanups.push(async () => {
				await nDriver.close();
			});
		}
		namedPools.set(poolName, {
			executor: createSqliteExecutor(
				nDriver,
				pickExecutorOptions(options, poolName),
			),
			runtime: {
				manifest: appliedManifest,
				tableIndex,
				driver: nDriver,
				dialect: mysqlDialect,
				...(options?.migrationsDir !== undefined
					? { migrationsDir: options.migrationsDir }
					: {}),
			},
		});
	}

	const readExecutor =
		replicaExecutors.length > 0
			? createReplicaReadExecutor(
					primaryExecutor,
					replicaExecutors,
					options?.replicaRouting,
				)
			: primaryExecutor;

	return buildClient<TTables, TIncludes, TRowPayloads>(
		primaryExecutor,
		runtime,
		cleanups.length > 0 ? () => runAllCleanups(cleanups) : noopDisconnect,
		{
			readExecutor,
			...(namedPools.size > 0 ? { namedPools } : {}),
			...(multi ? { allDrivers } : {}),
		},
	);
}

function createNeoOrmMariadbClient<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	manifest: Manifest,
	pool: MariadbPoolLike,
	options:
		| (Pick<
				NeoOrmClientOptions,
				| "migrationsDir"
				| "beforeQuery"
				| "afterQuery"
				| "replicaRouting"
		  > & {
				replicas?: readonly ExistingPoolReplica<MariadbPoolLike>[];
				pools?: Record<string, MariadbPoolLike>;
		  })
		| undefined,
	ownsPool: boolean,
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	ensurePlugins(manifest);

	const multi = hasMultiPoolConfig(options);
	const cleanups: (() => Promise<void>)[] = [];
	const driver = mariadbClient(pool, { ownsPool });
	const allDrivers: { name: string; driver: DatabaseClient }[] = [
		{ name: "primary", driver },
	];
	if (ownsPool) {
		cleanups.push(async () => {
			await driver.close();
		});
	}
	const appliedManifest = applySchemaToManifest(manifest, undefined);
	const tableIndex = buildManifestIndex(appliedManifest, mariadbDialect);
	const runtime: QueryRuntime = {
		manifest: appliedManifest,
		tableIndex,
		driver,
		dialect: mariadbDialect,
		...(options?.migrationsDir !== undefined
			? { migrationsDir: options.migrationsDir }
			: {}),
	};

	const primaryExecutor = createSqliteExecutor(
		driver,
		pickExecutorOptions(options, multi ? "primary" : undefined),
	);

	const replicaExecutors: NamedReplicaExecutor[] = [];
	for (const [idx, entry] of (options?.replicas ?? []).entries()) {
		const replicaPool = isWrappedPoolReplica(entry) ? entry.pool : entry;
		const name = isWrappedPoolReplica(entry)
			? (entry.name ?? `replica-${idx}`)
			: `replica-${idx}`;
		const weight = isWrappedPoolReplica(entry) ? entry.weight : undefined;
		const rDriver = mariadbClient(replicaPool, { ownsPool });
		allDrivers.push({ name, driver: rDriver });
		if (ownsPool) {
			cleanups.push(async () => {
				await rDriver.close();
			});
		}
		replicaExecutors.push({
			name,
			executor: createSqliteExecutor(
				rDriver,
				pickExecutorOptions(options, name),
			),
			...(weight !== undefined ? { weight } : {}),
		});
	}

	const namedPools = new Map<string, PoolBundle>();
	for (const [poolName, namedPool] of Object.entries(options?.pools ?? {})) {
		const nDriver = mariadbClient(namedPool, { ownsPool });
		allDrivers.push({ name: poolName, driver: nDriver });
		if (ownsPool) {
			cleanups.push(async () => {
				await nDriver.close();
			});
		}
		namedPools.set(poolName, {
			executor: createSqliteExecutor(
				nDriver,
				pickExecutorOptions(options, poolName),
			),
			runtime: {
				manifest: appliedManifest,
				tableIndex,
				driver: nDriver,
				dialect: mariadbDialect,
				...(options?.migrationsDir !== undefined
					? { migrationsDir: options.migrationsDir }
					: {}),
			},
		});
	}

	const readExecutor =
		replicaExecutors.length > 0
			? createReplicaReadExecutor(
					primaryExecutor,
					replicaExecutors,
					options?.replicaRouting,
				)
			: primaryExecutor;

	return buildClient<TTables, TIncludes, TRowPayloads>(
		primaryExecutor,
		runtime,
		cleanups.length > 0 ? () => runAllCleanups(cleanups) : noopDisconnect,
		{
			readExecutor,
			...(namedPools.size > 0 ? { namedPools } : {}),
			...(multi ? { allDrivers } : {}),
		},
	);
}

function createNeoOrmSqliteClient<
	TTables extends Record<string, TableDef>,
	TIncludes extends Record<
		keyof TTables & string,
		unknown
	> = DefaultWithMap<TTables>,
	TRowPayloads extends Record<
		keyof TTables & string,
		object
	> = DefaultRowPayloadMap<TTables>,
>(
	manifest: Manifest,
	db: SqliteDatabaseLike,
	options:
		| (Pick<
				NeoOrmClientOptions,
				| "migrationsDir"
				| "sqlite"
				| "beforeQuery"
				| "afterQuery"
				| "replicaRouting"
		  > & {
				replicas?: readonly ExistingPoolReplica<SqliteDatabaseLike>[];
				pools?: Record<string, SqliteDatabaseLike>;
		  })
		| undefined,
	ownsDatabase: boolean,
): TypedNeoOrmClient<TTables, TIncludes, TRowPayloads> {
	ensurePlugins(manifest);

	const multi = hasMultiPoolConfig(options);
	const cleanups: (() => Promise<void>)[] = [];
	const driver = sqliteClient(db, options?.sqlite);
	const allDrivers: { name: string; driver: DatabaseClient }[] = [
		{ name: "primary", driver },
	];
	if (ownsDatabase) {
		cleanups.push(async () => {
			await driver.close();
		});
	}
	const appliedManifest = applySchemaToManifest(manifest, undefined);
	const tableIndex = buildManifestIndex(appliedManifest, sqliteDialect);
	const runtime: QueryRuntime = {
		manifest: appliedManifest,
		tableIndex,
		driver,
		dialect: sqliteDialect,
		...(options?.migrationsDir !== undefined
			? { migrationsDir: options.migrationsDir }
			: {}),
	};

	const primaryExecutor = createSqliteExecutor(
		driver,
		pickExecutorOptions(options, multi ? "primary" : undefined),
	);

	const replicaExecutors: NamedReplicaExecutor[] = [];
	for (const [idx, entry] of (options?.replicas ?? []).entries()) {
		const replicaDb = isWrappedPoolReplica(entry) ? entry.pool : entry;
		const name = isWrappedPoolReplica(entry)
			? (entry.name ?? `replica-${idx}`)
			: `replica-${idx}`;
		const weight = isWrappedPoolReplica(entry) ? entry.weight : undefined;
		const rDriver = sqliteClient(replicaDb, options?.sqlite);
		allDrivers.push({ name, driver: rDriver });
		if (ownsDatabase) {
			cleanups.push(async () => {
				await rDriver.close();
			});
		}
		replicaExecutors.push({
			name,
			executor: createSqliteExecutor(
				rDriver,
				pickExecutorOptions(options, name),
			),
			...(weight !== undefined ? { weight } : {}),
		});
	}

	const namedPools = new Map<string, PoolBundle>();
	for (const [poolName, namedDb] of Object.entries(options?.pools ?? {})) {
		const nDriver = sqliteClient(namedDb, options?.sqlite);
		allDrivers.push({ name: poolName, driver: nDriver });
		if (ownsDatabase) {
			cleanups.push(async () => {
				await nDriver.close();
			});
		}
		namedPools.set(poolName, {
			executor: createSqliteExecutor(
				nDriver,
				pickExecutorOptions(options, poolName),
			),
			runtime: {
				manifest: appliedManifest,
				tableIndex,
				driver: nDriver,
				dialect: sqliteDialect,
				...(options?.migrationsDir !== undefined
					? { migrationsDir: options.migrationsDir }
					: {}),
			},
		});
	}

	const readExecutor =
		replicaExecutors.length > 0
			? createReplicaReadExecutor(
					primaryExecutor,
					replicaExecutors,
					options?.replicaRouting,
				)
			: primaryExecutor;

	return buildClient<TTables, TIncludes, TRowPayloads>(
		primaryExecutor,
		runtime,
		cleanups.length > 0 ? () => runAllCleanups(cleanups) : noopDisconnect,
		{
			readExecutor,
			...(namedPools.size > 0 ? { namedPools } : {}),
			...(multi ? { allDrivers } : {}),
		},
	);
}

export type { SqliteClientOptions, SqliteDatabaseLike } from "./driver.js";
export type {
	QueryEvent,
	QueryHooks,
	QueryMethod,
	QueryResultEvent,
} from "./executor.js";
export type {
	ReplicaRoutingOptions,
	ReplicaRoutingStrategy,
} from "./multi-pool.js";
export type {
	DefaultRowPayloadMap,
	DefaultWithMap,
	PaginateCursor,
	TransactionClient,
	TransactionIsolationLevel,
	TransactionOptions,
	TypedNeoOrmClient,
	TypedTableRepository,
} from "./types.js";
