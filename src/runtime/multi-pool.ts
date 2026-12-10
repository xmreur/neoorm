import { schemaError } from "./error-builders.js";
import { SchemaErrorCode } from "./error-codes.js";
import { NeoOrmDriverError } from "./errors.js";
import type { Executor } from "./executor.js";

/** Selection strategy across read replicas. */
export type ReplicaRoutingStrategy = "round-robin" | "random";

/** Options controlling how read queries are routed across read replicas. */
export type ReplicaRoutingOptions = {
	/**
	 * How replicas are selected for each read query.
	 * @default "round-robin"
	 */
	strategy?: ReplicaRoutingStrategy;
	/**
	 * When true, if a replica read fails with a connection or availability
	 * error, retry once against the primary pool.
	 * @default true
	 */
	fallbackToPrimary?: boolean;
	/** Optional callback invoked whenever a replica read falls back to primary. */
	onFallback?: (info: { replicaName: string; error: unknown }) => void;
};

export type NamedReplicaExecutor = {
	name: string;
	executor: Executor;
	/** Positive integer relative weight. @default 1 */
	weight?: number;
};

const NETWORK_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENOTFOUND",
	"ENETUNREACH",
	"EPIPE",
	"ERR_SOCKET_CLOSED",
	"CONNECTION_CLOSED",
	// mysql2 / mariadb transient connection errors
	"PROTOCOL_CONNECTION_LOST",
	"PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR",
	"ER_CON_COUNT_ERROR",
	"ER_SERVER_SHUTDOWN",
	"ER_GET_CONNECTION_TIMEOUT",
	"ER_SOCKET_UNEXPECTED_CLOSE",
	"ER_CONNECTION_TIMEOUT",
	// sqlite transient/unavailable errors
	"SQLITE_BUSY",
	"SQLITE_LOCKED",
	"SQLITE_CANTOPEN",
	"SQLITE_IOERR",
	"SQLITE_PROTOCOL",
]);

const PG_FALLBACK_CODES = new Set([
	"57P01", // admin_shutdown
	"57P02", // crash_shutdown
	"57P03", // cannot_connect_now
	"53300", // too_many_connections
]);

const FALLBACK_MESSAGE_PATTERNS = [
	/connection terminated/i,
	/connection refused/i,
	/connection reset/i,
	/connection closed/i,
	/client has encountered a connection error/i,
	/cannot use a pool after calling end/i,
	/pool is closed/i,
	/database is closed/i,
	/database is not open/i,
	/closed database/i,
	/timeout expired/i,
];

function extractCode(err: unknown): string | undefined {
	if (typeof err !== "object" || err === null) return undefined;
	const record = err as Record<string, unknown>;
	if (typeof record.code === "string" && record.code.length > 0) {
		return record.code;
	}
	return undefined;
}

/**
 * Determine whether a replica error represents a connection or availability
 * failure eligible for fallback to the primary pool.
 *
 * Genuine SQL / schema / constraint errors return `false` so bugs surface
 * instead of being silently retried against primary.
 */
export function isReplicaFallbackError(err: unknown): boolean {
	const visited = new Set<unknown>();
	let current: unknown = err;

	while (current !== undefined && current !== null && !visited.has(current)) {
		visited.add(current);

		const code = extractCode(current);
		if (code !== undefined) {
			if (NETWORK_ERROR_CODES.has(code)) return true;
			if (code.startsWith("08") || PG_FALLBACK_CODES.has(code))
				return true;
		}

		if (current instanceof Error) {
			for (const pattern of FALLBACK_MESSAGE_PATTERNS) {
				if (pattern.test(current.message)) return true;
			}
		}

		if (
			current instanceof NeoOrmDriverError &&
			current.cause !== undefined
		) {
			current = current.cause;
			continue;
		}

		if (
			typeof current === "object" &&
			"cause" in (current as Record<string, unknown>)
		) {
			current = (current as { cause?: unknown }).cause;
			continue;
		}
		break;
	}

	return false;
}

/**
 * Deterministic weighted round-robin or weighted random selector.
 */
export class WeightedPoolRouter<T extends { weight?: number }> {
	private readonly schedule: T[];
	private readonly strategy: ReplicaRoutingStrategy;
	private cursor = 0;

	constructor(
		entries: readonly T[],
		strategy: ReplicaRoutingStrategy = "round-robin",
	) {
		if (entries.length === 0) {
			throw schemaError(
				SchemaErrorCode.invalid_config,
				"WeightedPoolRouter requires at least one entry",
			);
		}
		const schedule: T[] = [];
		for (const entry of entries) {
			const weight = entry.weight ?? 1;
			if (!Number.isInteger(weight) || weight < 1) {
				throw schemaError(
					SchemaErrorCode.invalid_config,
					`Replica pool weight must be a positive integer, got ${String(weight)}`,
				);
			}
			for (let i = 0; i < weight; i++) {
				schedule.push(entry);
			}
		}
		this.schedule = schedule;
		this.strategy = strategy;
	}

	next(): T {
		if (this.strategy === "random") {
			const idx = Math.floor(Math.random() * this.schedule.length);
			return this.schedule[idx] as T;
		}
		const entry = this.schedule[this.cursor] as T;
		this.cursor = (this.cursor + 1) % this.schedule.length;
		return entry;
	}
}

/**
 * Create a read-routing {@link Executor} that distributes `query` and
 * `queryOne` calls across `replicas`, falling back to `primary` on connection
 * or availability failures.
 *
 * `execute` and `transaction` always delegate directly to `primary`.
 */
export function createReplicaReadExecutor(
	primary: Executor,
	replicas: readonly NamedReplicaExecutor[],
	options?: ReplicaRoutingOptions,
): Executor {
	if (replicas.length === 0) return primary;

	const strategy = options?.strategy ?? "round-robin";
	const fallbackToPrimary = options?.fallbackToPrimary ?? true;
	const onFallback = options?.onFallback;
	const router = new WeightedPoolRouter(replicas, strategy);

	const notifyFallback = (replicaName: string, error: unknown): void => {
		if (!onFallback) return;
		try {
			onFallback({ replicaName, error });
		} catch {
			// Never let observability callbacks mask fallback recovery.
		}
	};

	return {
		async query<T = Record<string, unknown>>(
			text: string,
			params?: unknown[],
		): Promise<T[]> {
			const target = router.next();
			try {
				return await target.executor.query<T>(text, params);
			} catch (err) {
				if (fallbackToPrimary && isReplicaFallbackError(err)) {
					notifyFallback(target.name, err);
					return primary.query<T>(text, params);
				}
				throw err;
			}
		},

		async queryOne<T = Record<string, unknown>>(
			text: string,
			params?: unknown[],
		): Promise<T | null> {
			const target = router.next();
			try {
				return await target.executor.queryOne<T>(text, params);
			} catch (err) {
				if (fallbackToPrimary && isReplicaFallbackError(err)) {
					notifyFallback(target.name, err);
					return primary.queryOne<T>(text, params);
				}
				throw err;
			}
		},

		execute<T = Record<string, unknown>>(text: string, params?: unknown[]) {
			return primary.execute<T>(text, params);
		},

		transaction<T>(
			fn: (tx: Executor) => Promise<T>,
			txOptions?: Parameters<Executor["transaction"]>[1],
		) {
			return primary.transaction(fn, txOptions);
		},
	};
}
