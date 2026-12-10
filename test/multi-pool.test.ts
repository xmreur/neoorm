import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { schemaToManifest } from "../src/codegen/schema-to-manifest.js";
import {
	createNeoOrmClient,
	createNeoOrmClientFromSqlite,
	type QueryEvent,
} from "../src/runtime/client.js";
import { NeoOrmDriverError, NeoOrmQueryError } from "../src/runtime/errors.js";
import type { Executor } from "../src/runtime/executor.js";
import {
	createReplicaReadExecutor,
	isReplicaFallbackError,
	WeightedPoolRouter,
} from "../src/runtime/multi-pool.js";
import { defineSchema, id, int, table, text } from "../src/schema/index.js";

const testSchema = defineSchema({
	users: table({
		id: id(),
		email: text().notNull().unique(),
		name: text().notNull(),
		score: int().notNull().default(0),
	}),
});

const manifest = schemaToManifest(testSchema);

function createSeededSqlite(
	rows: { id: string; email: string; name: string; score?: number }[],
): DatabaseSync {
	const db = new DatabaseSync(":memory:");
	db.exec(`
		CREATE TABLE "users" (
			"id" TEXT PRIMARY KEY NOT NULL,
			"email" TEXT NOT NULL UNIQUE,
			"name" TEXT NOT NULL,
			"score" INTEGER NOT NULL DEFAULT 0
		);
	`);
	const insert = db.prepare(
		'INSERT INTO "users" ("id", "email", "name", "score") VALUES (?, ?, ?, ?)',
	);
	for (const r of rows) {
		insert.run(r.id, r.email, r.name, r.score ?? 0);
	}
	return db;
}

describe("WeightedPoolRouter", () => {
	it("cycles in deterministic weighted round-robin order", () => {
		const router = new WeightedPoolRouter([
			{ name: "r0", weight: 2 },
			{ name: "r1", weight: 1 },
		]);
		const picks = Array.from({ length: 6 }, () => router.next().name);
		expect(picks).toEqual(["r0", "r0", "r1", "r0", "r0", "r1"]);
	});

	it("supports random selection across weighted entries", () => {
		const router = new WeightedPoolRouter(
			[
				{ name: "r0", weight: 1 },
				{ name: "r1", weight: 1 },
			],
			"random",
		);
		for (let i = 0; i < 20; i++) {
			expect(["r0", "r1"]).toContain(router.next().name);
		}
	});

	it("rejects empty entries or invalid weights", () => {
		expect(() => new WeightedPoolRouter([])).toThrow(/at least one entry/i);
		expect(() => new WeightedPoolRouter([{ weight: 0 }])).toThrow(
			/positive integer/i,
		);
		expect(() => new WeightedPoolRouter([{ weight: -2 }])).toThrow(
			/positive integer/i,
		);
		expect(() => new WeightedPoolRouter([{ weight: 1.5 }])).toThrow(
			/positive integer/i,
		);
	});
});

describe("isReplicaFallbackError", () => {
	it("identifies transient connection and availability errors", () => {
		expect(
			isReplicaFallbackError(
				Object.assign(new Error("connect failed"), {
					code: "ECONNREFUSED",
				}),
			),
		).toBe(true);
		expect(
			isReplicaFallbackError(
				Object.assign(new Error("pg shutdown"), { code: "57P01" }),
			),
		).toBe(true);
		expect(
			isReplicaFallbackError(
				Object.assign(new Error("pg conn"), { code: "08006" }),
			),
		).toBe(true);
		expect(
			isReplicaFallbackError(
				Object.assign(new Error("mysql lost"), {
					code: "PROTOCOL_CONNECTION_LOST",
				}),
			),
		).toBe(true);
		expect(
			isReplicaFallbackError(
				new NeoOrmDriverError(
					"SELECT 1",
					Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }),
				),
			),
		).toBe(true);
		expect(
			isReplicaFallbackError(
				new Error("Connection terminated unexpectedly"),
			),
		).toBe(true);
	});

	it("returns false for genuine SQL or constraint errors", () => {
		expect(
			isReplicaFallbackError(
				Object.assign(new Error("relation does not exist"), {
					code: "42P01",
				}),
			),
		).toBe(false);
		expect(
			isReplicaFallbackError(
				Object.assign(new Error("syntax error"), { code: "42601" }),
			),
		).toBe(false);
		expect(
			isReplicaFallbackError(
				Object.assign(new Error("unique violation"), { code: "23505" }),
			),
		).toBe(false);
		expect(
			isReplicaFallbackError(
				Object.assign(new Error("no such table"), {
					code: "SQLITE_ERROR",
				}),
			),
		).toBe(false);
	});
});

describe("createReplicaReadExecutor", () => {
	function stubExecutor(tag: string, failWith?: Error): Executor {
		return {
			async query<T = Record<string, unknown>>() {
				if (failWith) throw failWith;
				return [{ source: tag }] as T[];
			},
			async queryOne<T = Record<string, unknown>>() {
				if (failWith) throw failWith;
				return { source: tag } as T;
			},
			async execute<T = Record<string, unknown>>() {
				return { rows: [{ source: tag }] as T[], rowCount: 1 };
			},
			async transaction<T>(fn: (tx: Executor) => Promise<T>) {
				return fn(this);
			},
		};
	}

	it("falls back to primary on connection error and invokes onFallback", async () => {
		const primary = stubExecutor("primary");
		const connErr = Object.assign(new Error("ECONNREFUSED"), {
			code: "ECONNREFUSED",
		});
		const replica = stubExecutor("replica-0", connErr);
		const onFallback = vi.fn();

		const exec = createReplicaReadExecutor(
			primary,
			[{ name: "replica-0", executor: replica }],
			{ onFallback },
		);

		const rows = await exec.query<{ source: string }>("SELECT 1");
		expect(rows).toEqual([{ source: "primary" }]);
		expect(onFallback).toHaveBeenCalledWith({
			replicaName: "replica-0",
			error: connErr,
		});

		const one = await exec.queryOne<{ source: string }>("SELECT 1");
		expect(one).toEqual({ source: "primary" });
	});

	it("surfaces replica error when fallbackToPrimary is false", async () => {
		const primary = stubExecutor("primary");
		const connErr = Object.assign(new Error("ECONNREFUSED"), {
			code: "ECONNREFUSED",
		});
		const replica = stubExecutor("replica-0", connErr);

		const exec = createReplicaReadExecutor(
			primary,
			[{ name: "replica-0", executor: replica }],
			{ fallbackToPrimary: false },
		);

		await expect(exec.query("SELECT 1")).rejects.toThrow("ECONNREFUSED");
	});

	it("does not fall back on non-connection SQL errors", async () => {
		const primary = stubExecutor("primary");
		const sqlErr = Object.assign(new Error("syntax error"), {
			code: "42601",
		});
		const replica = stubExecutor("replica-0", sqlErr);
		const onFallback = vi.fn();

		const exec = createReplicaReadExecutor(
			primary,
			[{ name: "replica-0", executor: replica }],
			{ onFallback },
		);

		await expect(exec.query("SELECT ???")).rejects.toThrow("syntax error");
		expect(onFallback).not.toHaveBeenCalled();
	});

	it("always delegates execute and transaction to primary", async () => {
		const primary = stubExecutor("primary");
		const replica = stubExecutor("replica-0");
		const exec = createReplicaReadExecutor(primary, [
			{ name: "replica-0", executor: replica },
		]);

		const res = await exec.execute<{ source: string }>("DELETE FROM t");
		expect(res.rows).toEqual([{ source: "primary" }]);

		const txRows = await exec.transaction((tx) =>
			tx.query<{ source: string }>("SELECT 1"),
		);
		expect(txRows).toEqual([{ source: "primary" }]);
	});
});

describe("multi-pool client (SQLite integration)", () => {
	const openDbs: DatabaseSync[] = [];

	function track(db: DatabaseSync): DatabaseSync {
		openDbs.push(db);
		return db;
	}

	afterEach(() => {
		while (openDbs.length > 0) {
			const db = openDbs.pop();
			try {
				db?.close();
			} catch {
				// already closed
			}
		}
	});

	it("routes reads to weighted replicas and writes to primary", async () => {
		const primaryDb = track(
			createSeededSqlite([
				{
					id: "u1",
					email: "primary@test.dev",
					name: "Primary",
					score: 10,
				},
			]),
		);
		const replicaA = track(
			createSeededSqlite([
				{ id: "u1", email: "a@test.dev", name: "ReplicaA", score: 20 },
			]),
		);
		const replicaB = track(
			createSeededSqlite([
				{ id: "u1", email: "b@test.dev", name: "ReplicaB", score: 30 },
			]),
		);

		const events: QueryEvent[] = [];
		const db = createNeoOrmClientFromSqlite<typeof testSchema._tables>(
			manifest,
			primaryDb,
			{
				replicas: [
					{ pool: replicaA, weight: 2, name: "replica-a" },
					{ pool: replicaB, weight: 1, name: "replica-b" },
				],
				beforeQuery: (e) => {
					events.push(e);
				},
			},
		);

		// Weighted round-robin: replica-a, replica-a, replica-b
		const r1 = await db.users.findMany();
		const r2 = await db.users.findFirst();
		const r3 = await db.users.findById("u1");
		expect(r1[0]?.name).toBe("ReplicaA");
		expect(r2?.name).toBe("ReplicaA");
		expect(r3?.name).toBe("ReplicaB");

		// Aggregate / count / exists / groupBy / paginate also hit replicas
		const c = await db.users.count();
		expect(c).toBe(1);
		expect(await db.users.exists({ where: { id: "u1" } })).toBe(true);
		const agg = await db.users.aggregate({ _sum: { score: true } });
		expect(agg._sum?.score).toBe(30); // replica-b
		const grouped = await db.users.groupBy({
			by: ["name"],
			_count: true,
		});
		expect(grouped[0]?.name).toBe("ReplicaA");
		const page = await db.users.paginate({
			orderBy: { id: "asc" },
			take: 10,
		});
		expect(page.items[0]?.name).toBe("ReplicaA");

		// Writes always go to primary
		await db.users.create({
			data: {
				email: "new@test.dev",
				name: "NewOnPrimary",
				score: 5,
			},
		});
		const primaryRows = await db.$primary().users.findMany({
			orderBy: { name: "asc" },
		});
		expect(primaryRows.map((u) => u.name)).toEqual([
			"NewOnPrimary",
			"Primary",
		]);

		// Raw sql defaults to primary; $replica().sql routes to replica
		const rawPrimary = await db.sql<{
			name: string;
		}>`SELECT name FROM users WHERE id = 'u1'`;
		expect(rawPrimary[0]?.name).toBe("Primary");
		const rawReplica = await db.$replica().sql<{
			name: string;
		}>`SELECT name FROM users WHERE id = 'u1'`;
		expect(["ReplicaA", "ReplicaB"]).toContain(rawReplica[0]?.name);

		// Verify QueryEvent.pool tagging
		expect(events.some((e) => e.pool === "replica-a")).toBe(true);
		expect(events.some((e) => e.pool === "replica-b")).toBe(true);
		expect(events.some((e) => e.pool === "primary")).toBe(true);
	});

	it("keeps reads inside $transaction on primary and blocks $replica/$pool", async () => {
		const primaryDb = track(
			createSeededSqlite([
				{ id: "u1", email: "p@test.dev", name: "Primary", score: 1 },
			]),
		);
		const replicaDb = track(
			createSeededSqlite([
				{ id: "u1", email: "r@test.dev", name: "Replica", score: 2 },
			]),
		);
		const analyticsDb = track(
			createSeededSqlite([
				{ id: "u1", email: "an@test.dev", name: "Analytics", score: 3 },
			]),
		);

		const db = createNeoOrmClientFromSqlite<typeof testSchema._tables>(
			manifest,
			primaryDb,
			{
				replicas: [{ pool: replicaDb, name: "replica-0" }],
				pools: { analytics: analyticsDb },
			},
		);

		await db.$transaction(async (tx) => {
			const inside = await tx.users.findMany();
			expect(inside[0]?.name).toBe("Primary");

			// $primary() inside tx returns tx itself
			const txAsClient = tx as unknown as typeof db;
			expect(txAsClient.$primary()).toBe(tx);

			// $replica() and $pool() throw inside tx
			expect(() => txAsClient.$replica()).toThrow(NeoOrmQueryError);
			expect(() => txAsClient.$pool("analytics")).toThrow(
				NeoOrmQueryError,
			);
		});
	});

	it("falls back to primary when a SQLite replica handle is closed", async () => {
		const primaryDb = track(
			createSeededSqlite([
				{ id: "u1", email: "p@test.dev", name: "Primary", score: 1 },
			]),
		);
		const closedReplica = createSeededSqlite([
			{ id: "u1", email: "r@test.dev", name: "Replica", score: 2 },
		]);

		const onFallback = vi.fn();
		const db = createNeoOrmClientFromSqlite<typeof testSchema._tables>(
			manifest,
			primaryDb,
			{
				replicas: [{ pool: closedReplica, name: "dead-replica" }],
				replicaRouting: { onFallback },
			},
		);
		closedReplica.close();

		const rows = await db.users.findMany();
		expect(rows[0]?.name).toBe("Primary");
		expect(onFallback).toHaveBeenCalledTimes(1);
		expect(onFallback.mock.calls[0]?.[0]?.replicaName).toBe("dead-replica");
	});

	it("supports named pools via $pool() and $pools()", async () => {
		const primaryDb = track(
			createSeededSqlite([
				{ id: "u1", email: "p@test.dev", name: "Primary", score: 1 },
			]),
		);
		const analyticsDb = track(
			createSeededSqlite([
				{
					id: "u1",
					email: "a@test.dev",
					name: "Analytics",
					score: 100,
				},
			]),
		);
		const billingDb = track(
			createSeededSqlite([
				{ id: "u1", email: "b@test.dev", name: "Billing", score: 200 },
			]),
		);

		const seenPools: (string | undefined)[] = [];
		const db = createNeoOrmClientFromSqlite<typeof testSchema._tables>(
			manifest,
			primaryDb,
			{
				pools: { analytics: analyticsDb, billing: billingDb },
				beforeQuery: (e) => {
					seenPools.push(e.pool);
				},
			},
		);

		expect(db.$pools()).toEqual(["analytics", "billing"]);
		expect((await db.$pool("analytics").users.findMany())[0]?.name).toBe(
			"Analytics",
		);
		expect((await db.$pool("billing").users.findMany())[0]?.name).toBe(
			"Billing",
		);

		await db.$pool("analytics").users.create({
			data: {
				email: "a2@test.dev",
				name: "Analytics2",
				score: 50,
			},
		});
		expect(await db.$pool("analytics").users.count()).toBe(2);
		expect(await db.users.count()).toBe(1);

		expect(() => db.$pool("missing")).toThrow(
			/Unknown pool "missing".*analytics, billing/,
		);
		expect(seenPools).toContain("analytics");
		expect(seenPools).toContain("billing");
		expect(seenPools).toContain("primary");
	});

	it("leaves QueryEvent.pool undefined on single-pool clients", async () => {
		const primaryDb = track(
			createSeededSqlite([
				{ id: "u1", email: "p@test.dev", name: "Primary", score: 1 },
			]),
		);
		const events: QueryEvent[] = [];
		const db = createNeoOrmClientFromSqlite<typeof testSchema._tables>(
			manifest,
			primaryDb,
			{
				beforeQuery: (e) => {
					events.push(e);
				},
			},
		);
		await db.users.findMany();
		expect(events.length).toBeGreaterThan(0);
		expect(events[0]?.pool).toBeUndefined();
	});

	it("$connect pings all pools and $disconnect closes owned pools only", async () => {
		const primaryDb = track(createSeededSqlite([]));
		const replicaDb = track(createSeededSqlite([]));
		const callerOwned = createNeoOrmClientFromSqlite<
			typeof testSchema._tables
		>(manifest, primaryDb, {
			replicas: [replicaDb],
		});

		await expect(callerOwned.$connect()).resolves.toBeUndefined();
		await callerOwned.$disconnect();
		// Caller-owned handles stay open after $disconnect()
		expect(primaryDb.prepare("SELECT 1").get()).toBeDefined();
		expect(replicaDb.prepare("SELECT 1").get()).toBeDefined();

		// Client-owned SQLite pools created via createNeoOrmClient close on $disconnect()
		const ownedClient = createNeoOrmClient<typeof testSchema._tables>(
			manifest,
			{
				provider: "sqlite",
				databasePath: ":memory:",
				replicas: [{ databasePath: ":memory:", name: "r0" }],
				pools: { extra: { databasePath: ":memory:" } },
			},
		);
		await expect(ownedClient.$connect()).resolves.toBeUndefined();
		await expect(ownedClient.$disconnect()).resolves.toBeUndefined();
	});
});
