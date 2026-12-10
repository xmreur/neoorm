import { createHash } from "node:crypto";
import type { Pool, PoolClient, QueryResult } from "pg";
import type { CompiledQuery } from "../dialect/types.js";
import { compile, sqlTag } from "../sql/template.js";
import {
	type DatabaseClient,
	type SqliteDatabaseLike,
	sqliteClient,
} from "./driver.js";
import { CappedMap } from "./query/table-index.js";
import {
	assertNoSavepointOptions,
	assertSavepointStackOpen,
	buildBeginSql,
	buildSavepointName,
	rollbackIgnoringFailure,
	runInSavepoint,
} from "./transaction.js";
import type { TransactionOptions } from "./types.js";

export type ExecuteResult<T = Record<string, unknown>> = {
	rows: T[];
	rowCount: number;
	insertId?: number | bigint;
};

export type QueryMethod = "query" | "queryOne" | "execute";

/** Fired immediately before a data query runs (not BEGIN/COMMIT/SAVEPOINT). */
export type QueryEvent = {
	sql: string;
	params: unknown[];
	method: QueryMethod;
	inTransaction: boolean;
	/** Pool label when running on a multi-pool client (e.g. `"primary"`, `"replica-0"`, `"analytics"`). */
	pool?: string;
};

/** Fired after a data query succeeds or fails. */
export type QueryResultEvent = QueryEvent & {
	durationMs: number;
	rowCount?: number;
	error?: unknown;
};

export type QueryHooks = {
	beforeQuery?: (event: QueryEvent) => void | Promise<void>;
	afterQuery?: (event: QueryResultEvent) => void | Promise<void>;
};

export type Executor = {
	readonly inTransaction?: boolean;
	query<T = Record<string, unknown>>(
		text: string,
		params?: unknown[],
	): Promise<T[]>;
	queryOne<T = Record<string, unknown>>(
		text: string,
		params?: unknown[],
	): Promise<T | null>;
	execute<T = Record<string, unknown>>(
		text: string,
		params?: unknown[],
	): Promise<ExecuteResult<T>>;
	transaction<T>(
		fn: (tx: Executor) => Promise<T>,
		options?: TransactionOptions,
	): Promise<T>;
};

export type ExecutorOptions = {
	/** @default true */
	preparedStatements?: boolean;
	/** Optional pool label attached to {@link QueryEvent.pool}. */
	pool?: string;
} & QueryHooks;

function hasQueryHooks(hooks: QueryHooks | undefined): hooks is QueryHooks {
	return hooks?.beforeQuery !== undefined || hooks?.afterQuery !== undefined;
}

async function runWithQueryHooks<T>(
	hooks: QueryHooks,
	event: QueryEvent,
	run: () => Promise<{ value: T; rowCount?: number }>,
): Promise<T> {
	await hooks.beforeQuery?.(event);
	const started = performance.now();
	try {
		const { value, rowCount } = await run();
		await hooks.afterQuery?.({
			...event,
			durationMs: performance.now() - started,
			...(rowCount !== undefined ? { rowCount } : {}),
		});
		return value;
	} catch (error) {
		try {
			await hooks.afterQuery?.({
				...event,
				durationMs: performance.now() - started,
				error,
			});
		} catch {
			// Keep the original query error.
		}
		throw error;
	}
}

function wrapQueryMethods(
	methods: Pick<Executor, "query" | "queryOne" | "execute">,
	hooks: QueryHooks | undefined,
	inTransaction: boolean,
	pool?: string,
): Pick<Executor, "query" | "queryOne" | "execute"> {
	if (!hasQueryHooks(hooks)) return methods;
	const poolTag = pool !== undefined ? { pool } : {};

	return {
		async query<T = Record<string, unknown>>(
			text: string,
			params: unknown[] = [],
		): Promise<T[]> {
			return runWithQueryHooks(
				hooks,
				{
					sql: text,
					params,
					method: "query",
					inTransaction,
					...poolTag,
				},
				async () => {
					const value = await methods.query<T>(text, params);
					return { value, rowCount: value.length };
				},
			);
		},
		async queryOne<T = Record<string, unknown>>(
			text: string,
			params: unknown[] = [],
		): Promise<T | null> {
			return runWithQueryHooks(
				hooks,
				{
					sql: text,
					params,
					method: "queryOne",
					inTransaction,
					...poolTag,
				},
				async () => {
					const value = await methods.queryOne<T>(text, params);
					return { value, rowCount: value === null ? 0 : 1 };
				},
			);
		},
		async execute<T = Record<string, unknown>>(
			text: string,
			params: unknown[] = [],
		): Promise<ExecuteResult<T>> {
			return runWithQueryHooks(
				hooks,
				{
					sql: text,
					params,
					method: "execute",
					inTransaction,
					...poolTag,
				},
				async () => {
					const value = await methods.execute<T>(text, params);
					return { value, rowCount: value.rowCount };
				},
			);
		},
	};
}

function rowsFromResult(result: QueryResult): Record<string, unknown>[] {
	return result.rows as Record<string, unknown>[];
}

function executeFromResult<T = Record<string, unknown>>(
	result: QueryResult,
): ExecuteResult<T> {
	return {
		rows: rowsFromResult(result) as T[],
		rowCount: result.rowCount ?? 0,
	};
}

type Queryable = Pick<Pool, "query">;

const statementNameCache = new CappedMap<string, string>(500);

function statementName(text: string): string {
	const cached = statementNameCache.get(text);
	if (cached !== undefined) return cached;
	const name = `neoorm_${createHash("sha256").update(text).digest("hex").slice(0, 32)}`;
	statementNameCache.set(text, name);
	return name;
}

async function runQuery(
	client: Queryable,
	text: string,
	params: unknown[],
	usePrepared: boolean,
): Promise<QueryResult> {
	if (usePrepared) {
		return client.query({
			name: statementName(text),
			text,
			values: params,
		});
	}
	return client.query(text, params);
}

type TransactionState = {
	client: PoolClient;
	savepointCounter: number;
	poisoned: boolean;
};

function createQueryMethods(
	client: Queryable,
	usePrepared: boolean,
	hooks: QueryHooks | undefined,
	inTransaction: boolean,
	assertOpen?: () => void,
	pool?: string,
): Pick<Executor, "query" | "queryOne" | "execute"> {
	return wrapQueryMethods(
		{
			async query<T = Record<string, unknown>>(
				text: string,
				params: unknown[] = [],
			): Promise<T[]> {
				assertOpen?.();
				const result = await runQuery(
					client,
					text,
					params,
					usePrepared,
				);
				return rowsFromResult(result) as T[];
			},

			async queryOne<T = Record<string, unknown>>(
				text: string,
				params: unknown[] = [],
			): Promise<T | null> {
				assertOpen?.();
				const result = await runQuery(
					client,
					text,
					params,
					usePrepared,
				);
				const rows = rowsFromResult(result);
				return (rows[0] as T | undefined) ?? null;
			},

			async execute<T = Record<string, unknown>>(
				text: string,
				params: unknown[] = [],
			): Promise<ExecuteResult<T>> {
				assertOpen?.();
				const result = await runQuery(
					client,
					text,
					params,
					usePrepared,
				);
				return executeFromResult<T>(result);
			},
		},
		hooks,
		inTransaction,
		pool,
	);
}

export function createExecutor(
	pool: Pool,
	options?: ExecutorOptions,
): Executor {
	const usePrepared = options?.preparedStatements ?? true;
	const hooks: QueryHooks | undefined = options;
	const poolName = options?.pool;
	const queryMethods = createQueryMethods(
		pool,
		usePrepared,
		hooks,
		false,
		undefined,
		poolName,
	);

	return {
		...queryMethods,

		async transaction<T>(
			fn: (tx: Executor) => Promise<T>,
			options?: TransactionOptions,
		): Promise<T> {
			const client = await pool.connect();
			try {
				await client.query(buildBeginSql(options));
				const state: TransactionState = {
					client,
					savepointCounter: 0,
					poisoned: false,
				};
				const tx = createClientExecutor(
					state,
					usePrepared,
					hooks,
					poolName,
				);
				const result = await fn(tx);
				assertSavepointStackOpen(state.poisoned);
				await client.query("COMMIT");
				return result;
			} catch (err) {
				await rollbackIgnoringFailure(() => client.query("ROLLBACK"));
				throw err;
			} finally {
				client.release();
			}
		},
	};
}

function createClientExecutor(
	state: TransactionState,
	usePrepared: boolean,
	hooks: QueryHooks | undefined,
	pool?: string,
): Executor {
	const { client } = state;
	const queryMethods = createQueryMethods(
		client,
		usePrepared,
		hooks,
		true,
		() => assertSavepointStackOpen(state.poisoned),
		pool,
	);

	const executor: Executor = {
		inTransaction: true,
		...queryMethods,

		async transaction<T>(
			fn: (tx: Executor) => Promise<T>,
			options?: TransactionOptions,
		): Promise<T> {
			assertNoSavepointOptions(options);
			assertSavepointStackOpen(state.poisoned);

			const savepointId = ++state.savepointCounter;
			const savepointName = buildSavepointName(savepointId);

			return runInSavepoint(
				(sql) => client.query(sql),
				savepointName,
				() => fn(executor),
				() => {
					state.poisoned = true;
				},
			);
		},
	};
	return executor;
}

/** Same compiler as `neoorm/sql` (`sqlTag`): values, fragments, and `sqlId`. */
export function compileQuery(
	parts: TemplateStringsArray,
	values: unknown[],
): CompiledQuery {
	return compile(sqlTag(parts, ...values));
}

function createExecutorFromDriver(
	driver: DatabaseClient,
	inTransaction: boolean,
	hooks: QueryHooks | undefined,
	pool?: string,
): Executor {
	const executor: Executor = {
		inTransaction,
		...wrapQueryMethods(
			{
				async query<T = Record<string, unknown>>(
					text: string,
					params: unknown[] = [],
				): Promise<T[]> {
					const result = await driver.query<T>(text, params);
					return result.rows;
				},
				async queryOne<T = Record<string, unknown>>(
					text: string,
					params: unknown[] = [],
				): Promise<T | null> {
					const result = await driver.query<T>(text, params);
					return result.rows[0] ?? null;
				},
				async execute<T = Record<string, unknown>>(
					text: string,
					params: unknown[] = [],
				): Promise<ExecuteResult<T>> {
					const result = await driver.query<T>(text, params);
					return {
						rows: result.rows,
						rowCount: result.rowCount,
						...(result.insertId !== undefined
							? { insertId: result.insertId }
							: {}),
					};
				},
			},
			hooks,
			inTransaction,
			pool,
		),
		async transaction<T>(
			fn: (tx: Executor) => Promise<T>,
			options?: TransactionOptions,
		): Promise<T> {
			return driver.transaction((txDriver) => {
				const tx = inTransaction
					? executor
					: createExecutorFromDriver(txDriver, true, hooks, pool);
				return fn(tx);
			}, options);
		},
	};
	return executor;
}

function isSqliteDatabaseLike(
	value: SqliteDatabaseLike | DatabaseClient,
): value is SqliteDatabaseLike {
	return "prepare" in value && typeof value.prepare === "function";
}

export function createSqliteExecutor(
	db: SqliteDatabaseLike | DatabaseClient,
	options?: ExecutorOptions,
): Executor {
	const driver = isSqliteDatabaseLike(db) ? sqliteClient(db) : db;
	return createExecutorFromDriver(driver, false, options, options?.pool);
}
