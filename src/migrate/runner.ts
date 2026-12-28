import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	diffManifest,
	formatDestructiveWarnings,
	isManualDestructiveChange,
	planDownSql,
	resolveMigrationSql,
} from "../codegen/diff-manifest.js";
import type { CompileSchemaOptions } from "../codegen/generate.js";
import {
	compileSchemaToManifest,
	manifestFromSnapshotJson,
	readSnapshot,
	writeSnapshot,
} from "../codegen/generate.js";
import {
	applySchemaToManifest,
	DEFAULT_PG_SCHEMA,
	quoteQualifiedIdentifier,
	resolvePgSchemaName,
} from "../dialect/postgres.js";
import { isMysqlFamilyDialect } from "../dialect/resolve.js";
import type { Dialect, Manifest } from "../dialect/types.js";
import { introspectMysqlToManifest } from "../introspect/mysql/to-manifest.js";
import { introspectSqliteToManifest } from "../introspect/sqlite/to-manifest.js";
import { introspectToManifest } from "../introspect/to-manifest.js";
import type { DatabaseClient } from "../runtime/driver.js";
import { schemaError } from "../runtime/error-builders.js";
import { SchemaErrorCode } from "../runtime/error-codes.js";
import { NeoOrmDriverError } from "../runtime/errors.js";
import {
	enrichMigrationError,
	extractCreateTableSqlNames,
	type MigrateContext,
	resolveMigrateContext,
} from "../runtime/schema-error.js";
import { splitStatements } from "../sql/split-statements.js";

const MIGRATIONS_TABLE = "_neoorm_migrations";
const MIGRATION_PROGRESS_TABLE = "_neoorm_migration_progress";

/**
 * MySQL/MariaDB connections run a single statement per query
 * (`multipleStatements` is off), so a whole migration file would come back
 * as ER_PARSE_ERROR — split it into statements first. Other dialects accept
 * multi-statement payloads and keep their existing error reporting.
 */
function migrationFileStatements(dialect: Dialect, sql: string): string[] {
	const statements = isMysqlFamilyDialect(dialect)
		? splitStatements(sql, { backslashEscapes: true })
		: [sql];
	return statements.filter((statement) => statement.trim().length > 0);
}

function migrationProgressRef(dialect: Dialect): string {
	return dialect.quoteIdentifier(MIGRATION_PROGRESS_TABLE);
}

async function ensureMigrationProgressTable(
	client: DatabaseClient,
	dialect: Dialect,
): Promise<void> {
	await client.query(
		`CREATE TABLE IF NOT EXISTS ${migrationProgressRef(dialect)} (name VARCHAR(191) NOT NULL PRIMARY KEY, checksum TEXT NOT NULL, applied_statements INT NOT NULL)`,
	);
}

async function readMigrationProgress(
	client: DatabaseClient,
	dialect: Dialect,
	name: string,
): Promise<{ checksum: string; appliedStatements: number } | null> {
	const result = await client.query<{
		checksum: string;
		applied_statements: number | string;
	}>(
		`SELECT checksum, applied_statements FROM ${migrationProgressRef(dialect)} WHERE name = $1`,
		[name],
	);
	const row = result.rows[0];
	if (!row) return null;
	return {
		checksum: row.checksum,
		appliedStatements: Number(row.applied_statements),
	};
}

/**
 * InnoDB DDL commits each statement. Record how many statements of this
 * file have committed so the next deploy skips them instead of retrying
 * from the start.
 */
async function applyMysqlFamilyStatements(
	client: DatabaseClient,
	dialect: Dialect,
	name: string,
	sql: string,
	statements: string[],
): Promise<void> {
	await ensureMigrationProgressTable(client, dialect);
	const checksum = hashMigrationSql(sql);
	const progress = await readMigrationProgress(client, dialect, name);
	if (progress && progress.checksum !== checksum) {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			`Migration "${name}" changed on disk after ${progress.appliedStatements} statement(s) were applied. Deploy will not resume a different migration.sql.`,
			{ migrationName: name },
			[
				"Restore the original migration.sql, or repair the database and delete its row from _neoorm_migration_progress.",
			],
		);
	}
	const start = progress?.appliedStatements ?? 0;
	for (let i = start; i < statements.length; i++) {
		const statement = statements[i];
		if (statement === undefined) continue;
		await client.query(statement);
		await client.query(
			`INSERT INTO ${migrationProgressRef(dialect)} (name, checksum, applied_statements) VALUES ($1, $2, $3) ON DUPLICATE KEY UPDATE checksum = $2, applied_statements = $3`,
			[name, checksum, i + 1],
		);
	}
}

/** int4 classid for `pg_advisory_xact_lock` — distinct from table OIDs. */
const PG_MIGRATE_LOCK_CLASSID = 872014;

export function hashMigrationSql(sql: string): string {
	return createHash("sha256").update(sql, "utf8").digest("hex");
}

function pgMigrateAdvisoryLockKeys(schema?: string): [number, number] {
	const digest = createHash("sha256")
		.update(`neoorm.migrate.${resolvePgSchemaName(schema)}`)
		.digest();
	return [PG_MIGRATE_LOCK_CLASSID, digest.readInt32BE(0)];
}

function migrationsTableRef(dialect: Dialect, schema?: string): string {
	switch (dialect.name) {
		case "sqlite":
		case "mysql":
		case "mariadb":
			return dialect.quoteIdentifier(MIGRATIONS_TABLE);
		case "postgresql": {
			const schemaName = resolvePgSchemaName(schema);
			return schemaName === DEFAULT_PG_SCHEMA
				? dialect.quoteIdentifier(MIGRATIONS_TABLE)
				: quoteQualifiedIdentifier(schemaName, MIGRATIONS_TABLE);
		}
		default: {
			const _never: never = dialect.name;
			return _never;
		}
	}
}

type LedgerColumn = "checksum" | "down_checksum";

function ledgerColumnName(column: LedgerColumn): string {
	switch (column) {
		case "checksum":
			return "checksum";
		case "down_checksum":
			return "down_checksum";
		default: {
			const _never: never = column;
			return _never;
		}
	}
}

async function migrationsLedgerHasColumn(
	client: DatabaseClient,
	dialect: Dialect,
	schema: string | undefined,
	column: LedgerColumn,
): Promise<boolean> {
	const columnName = ledgerColumnName(column);
	switch (dialect.name) {
		case "sqlite": {
			const result = await client.query<{ name: string }>(
				`PRAGMA table_info(${dialect.quoteIdentifier(MIGRATIONS_TABLE)})`,
			);
			return result.rows.some((row) => row.name === columnName);
		}
		case "mysql":
		case "mariadb": {
			// `exists` is a reserved word on MySQL/MariaDB — an unquoted alias
			// is a ER 1064 syntax error, unlike on PostgreSQL.
			const result = await client.query<{
				checksum_count: number | string;
			}>(
				`SELECT COUNT(*) AS checksum_count
				 FROM information_schema.COLUMNS
				 WHERE TABLE_SCHEMA = DATABASE()
				   AND TABLE_NAME = $1
				   AND COLUMN_NAME = $2`,
				[MIGRATIONS_TABLE, columnName],
			);
			return Number(result.rows[0]?.checksum_count ?? 0) > 0;
		}
		case "postgresql": {
			const schemaName = resolvePgSchemaName(schema);
			const result = await client.query<{ exists: boolean }>(
				`SELECT EXISTS (
					SELECT 1
					FROM information_schema.columns
					WHERE table_schema = $1
						AND table_name = $2
						AND column_name = $3
				) AS exists`,
				[schemaName, MIGRATIONS_TABLE, columnName],
			);
			return result.rows[0]?.exists === true;
		}
		default: {
			const _never: never = dialect.name;
			return _never;
		}
	}
}

async function ensureMigrationsLedgerColumn(
	client: DatabaseClient,
	dialect: Dialect,
	schema: string | undefined,
	column: LedgerColumn,
): Promise<void> {
	if (await migrationsLedgerHasColumn(client, dialect, schema, column)) {
		return;
	}
	await client.query(
		`ALTER TABLE ${migrationsTableRef(dialect, schema)} ADD COLUMN ${ledgerColumnName(column)} TEXT`,
	);
}

const SQLITE_FOREIGN_KEYS_PRAGMA = /^\s*PRAGMA\s+foreign_keys\s*=/i;
const SQLITE_FOREIGN_KEYS_OFF = /^\s*PRAGMA\s+foreign_keys\s*=\s*OFF\b/i;

/**
 * InnoDB DDL implicit-commits and drops SAVEPOINTs opened by a nested
 * `transaction()` (`1305 SAVEPOINT neoorm_sp_1 does not exist`). Run
 * migration SQL on the already-pinned client instead. `GET_LOCK` is
 * session-scoped; `withMysqlDeployLock` still holds one connection.
 */
async function withMigrationTransaction(
	client: DatabaseClient,
	dialect: Dialect | undefined,
	fn: (tx: DatabaseClient) => Promise<void>,
): Promise<void> {
	if (dialect && isMysqlFamilyDialect(dialect)) {
		await fn(client);
		return;
	}
	await client.transaction(fn);
}

async function withSqliteForeignKeysOff<T>(
	client: DatabaseClient,
	fn: () => Promise<T>,
): Promise<T> {
	await client.query("PRAGMA foreign_keys = OFF");
	try {
		return await fn();
	} finally {
		await client.query("PRAGMA foreign_keys = ON");
	}
}

async function withMigrateDeployLock<T>(
	client: DatabaseClient,
	dialect: Dialect,
	schema: string | undefined,
	fn: (locked: DatabaseClient) => Promise<T>,
): Promise<T> {
	switch (dialect.name) {
		case "sqlite":
			// PRAGMA foreign_keys is a no-op inside a transaction. Disable
			// before BEGIN IMMEDIATE so table rebuilds can DROP a parent.
			return withSqliteForeignKeysOff(client, () =>
				client.transaction(fn, { isolationLevel: "Serializable" }),
			);
		case "mysql":
		case "mariadb":
			return withMysqlDeployLock(client, fn);
		case "postgresql":
			// Session-level pg_advisory_lock on pool.query would bind a random
			// connection. An xact lock on the deploy transaction stays on that
			// backend until COMMIT, so a second deploy cannot apply the same files.
			return client.transaction(async (tx) => {
				const [classid, objid] = pgMigrateAdvisoryLockKeys(schema);
				await tx.query("SELECT pg_advisory_xact_lock($1, $2)", [
					classid,
					objid,
				]);
				return fn(tx);
			});
		default: {
			const _never: never = dialect.name;
			return _never;
		}
	}
}

async function withMysqlDeployLock<T>(
	client: DatabaseClient,
	fn: (locked: DatabaseClient) => Promise<T>,
): Promise<T> {
	return client.transaction(async (tx) => {
		const dbResult = await tx.query<{ db: string | null }>(
			"SELECT DATABASE() AS db",
		);
		const dbName = dbResult.rows[0]?.db ?? "neoorm";
		const lockName = `neoorm.migrate.${dbName}`.slice(0, 64);
		await tx.query("SELECT GET_LOCK($1, $2)", [lockName, 30]);
		try {
			return await fn(tx);
		} finally {
			await tx.query("SELECT RELEASE_LOCK($1)", [lockName]);
		}
	});
}

async function verifyAppliedMigrationChecksums(
	migrationsDir: string,
	applied: MigrationRecord[],
): Promise<void> {
	for (const record of applied) {
		const sqlPath = join(migrationsDir, record.name, "migration.sql");
		let sql: string;
		try {
			sql = await readFile(sqlPath, "utf-8");
		} catch {
			throw schemaError(
				SchemaErrorCode.migration_guard,
				`Applied migration "${record.name}" is missing migration.sql on disk.`,
				{ migrationName: record.name, sqlPath },
				[
					"Restore the migration folder, including the original migration.sql.",
					"neoorm migrate status lists applied migrations that are missing on disk.",
				],
			);
		}

		const hash = hashMigrationSql(sql);
		if (record.checksum == null || record.checksum === "") {
			throw schemaError(
				SchemaErrorCode.migration_guard,
				`Applied migration "${record.name}" has no checksum, so migration.sql cannot be verified.`,
				{ migrationName: record.name, sqlPath },
				[
					"A missing checksum is not treated as a match and is not filled from the current file.",
					"If migration.sql is unchanged from when it was applied, set that ledger checksum yourself, or recreate the database with neoorm migrate reset --force.",
				],
			);
		}

		if (record.checksum !== hash) {
			throw schemaError(
				SchemaErrorCode.migration_guard,
				`Applied migration "${record.name}" does not match migration.sql on disk (checksum mismatch).`,
				{ migrationName: record.name, sqlPath },
				[
					"Restore the original migration.sql contents.",
					"Do not edit applied migrations; add a new migration for the change.",
				],
			);
		}
	}
}

/** Pending folders that sort before an already-applied migration. */
export function outOfOrderPendingMigrations(
	appliedNames: readonly string[],
	pending: readonly string[],
): string[] {
	if (appliedNames.length === 0 || pending.length === 0) {
		return [];
	}
	const latestApplied = [...appliedNames].sort().at(-1);
	if (latestApplied === undefined) {
		return [];
	}
	return pending.filter((name) => name < latestApplied);
}

function assertMigrationsInOrder(
	appliedNames: readonly string[],
	pending: readonly string[],
): void {
	const early = outOfOrderPendingMigrations(appliedNames, pending);
	const latestApplied = [...appliedNames].sort().at(-1);
	const first = early[0];
	if (
		early.length === 0 ||
		latestApplied === undefined ||
		first === undefined
	) {
		return;
	}
	const listed = early.map((name) => `"${name}"`).join(", ");
	throw schemaError(
		SchemaErrorCode.migration_guard,
		`Pending migration(s) ${listed} sort before applied migration "${latestApplied}". Refusing to apply them out of order.`,
		{ migrationName: first },
		[
			"Migrations apply in filename order. A later migration is already recorded.",
			"Restore the skipped migration before later ones are applied, or repair the ledger.",
		],
	);
}

export type MigrationRecord = {
	name: string;
	appliedAt: Date;
	checksum: string | null;
	downChecksum: string | null;
};

export type MigrationStatus = {
	applied: MigrationRecord[];
	pending: string[];
	orphanApplied: string[];
};

export async function ensureMigrationsTable(
	client: DatabaseClient,
	dialect: Dialect,
	schema?: string,
): Promise<void> {
	const schemaSql = dialect.emitCreateSchema(schema);
	if (schemaSql) {
		await client.query(schemaSql);
	}
	await client.query(
		dialect.emitCreateMigrationsTable(migrationsTableRef(dialect, schema)),
	);
	await ensureMigrationsLedgerColumn(client, dialect, schema, "checksum");
	await ensureMigrationsLedgerColumn(
		client,
		dialect,
		schema,
		"down_checksum",
	);
}

export async function listAppliedMigrations(
	client: DatabaseClient,
	dialect: Dialect,
	schema?: string,
): Promise<MigrationRecord[]> {
	await ensureMigrationsTable(client, dialect, schema);
	const result = await client.query<{
		name: string;
		checksum: string | null;
		down_checksum: string | null;
		applied_at: string;
	}>(
		`SELECT name, checksum, down_checksum, applied_at FROM ${migrationsTableRef(dialect, schema)} ORDER BY id`,
	);
	return result.rows.map((row) => ({
		name: row.name,
		appliedAt: new Date(row.applied_at),
		checksum: row.checksum ?? null,
		downChecksum: row.down_checksum ?? null,
	}));
}

export async function getAppliedMigrations(
	client: DatabaseClient,
	dialect: Dialect,
	schema?: string,
): Promise<Set<string>> {
	const applied = await listAppliedMigrations(client, dialect, schema);
	return new Set(applied.map((record) => record.name));
}

export async function listMigrationsOnDisk(
	migrationsDir: string,
): Promise<string[]> {
	let entries: string[];
	try {
		entries = await readdir(migrationsDir);
	} catch {
		return [];
	}

	const migrations: string[] = [];
	for (const entry of entries) {
		const entryPath = join(migrationsDir, entry);
		try {
			const entryStat = await stat(entryPath);
			if (!entryStat.isDirectory()) {
				continue;
			}
			await readFile(join(entryPath, "migration.sql"), "utf-8");
			migrations.push(entry);
		} catch {
			// skip entries without migration.sql
		}
	}

	return migrations.sort();
}

export function computeMigrationStatus(
	diskMigrations: string[],
	applied: MigrationRecord[],
): MigrationStatus {
	const appliedNames = new Set(applied.map((record) => record.name));
	const diskSet = new Set(diskMigrations);
	const pending = diskMigrations.filter((name) => !appliedNames.has(name));
	const orphanApplied = applied
		.map((record) => record.name)
		.filter((name) => !diskSet.has(name));

	return { applied, pending, orphanApplied };
}

/** List applied and pending migrations. */
export async function migrateStatus(
	client: DatabaseClient,
	dialect: Dialect,
	migrationsDir: string,
	schema?: string,
): Promise<MigrationStatus> {
	const [applied, diskMigrations] = await Promise.all([
		listAppliedMigrations(client, dialect, schema),
		listMigrationsOnDisk(migrationsDir),
	]);
	return computeMigrationStatus(diskMigrations, applied);
}

export function formatMigrateStatus(
	status: MigrationStatus,
	migrationsDir: string,
): string[] {
	const lines: string[] = [`Migration status (${migrationsDir})`, ""];

	lines.push("Applied:");
	if (status.applied.length === 0) {
		lines.push("  (none)");
	} else {
		for (const record of status.applied) {
			const appliedAt = record.appliedAt
				.toISOString()
				.replace("T", " ")
				.replace(/\.\d{3}Z$/, " UTC");
			lines.push(`  ✓ ${record.name.padEnd(28)} ${appliedAt}`);
		}
	}

	lines.push("");
	lines.push("Pending:");
	if (status.pending.length === 0) {
		lines.push("  (none)");
	} else {
		for (const name of status.pending) {
			lines.push(`  ○ ${name}`);
		}
	}

	if (status.orphanApplied.length > 0) {
		lines.push("");
		lines.push("Warnings:");
		for (const name of status.orphanApplied) {
			lines.push(`  ! Applied migration missing on disk: ${name}`);
		}
	}

	lines.push("");
	lines.push(
		`Summary: ${status.applied.length} applied, ${status.pending.length} pending`,
	);

	return lines;
}

export async function resetDatabaseSchema(
	client: DatabaseClient,
	dialect: Dialect,
	schema?: string,
): Promise<void> {
	switch (dialect.name) {
		case "sqlite": {
			const result = await client.query<{ name: string }>(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
			);
			for (const row of result.rows) {
				await client.query(
					`DROP TABLE IF EXISTS ${dialect.quoteIdentifier(row.name)}`,
				);
			}
			return;
		}
		case "mysql":
		case "mariadb": {
			// Session vars must run on one connection; pool.query may use a
			// different connection per statement.
			await client.transaction(async (tx) => {
				await tx.query("SET FOREIGN_KEY_CHECKS=0");
				try {
					const result = await tx.query<{ table_name: string }>(
						`SELECT TABLE_NAME AS table_name
						 FROM information_schema.TABLES
						 WHERE TABLE_SCHEMA = DATABASE()
						   AND TABLE_TYPE = 'BASE TABLE'`,
					);
					for (const row of result.rows) {
						await tx.query(
							`DROP TABLE IF EXISTS ${dialect.quoteIdentifier(row.table_name)}`,
						);
					}
				} finally {
					await tx.query("SET FOREIGN_KEY_CHECKS=1");
				}
			});
			return;
		}
		case "postgresql": {
			const schemaName = resolvePgSchemaName(schema);
			const schemaSql = dialect.quoteIdentifier(schemaName);
			await client.query(`
    DROP SCHEMA ${schemaSql} CASCADE;
    CREATE SCHEMA ${schemaSql};
  `);
			return;
		}
		default: {
			const _never: never = dialect.name;
			return _never;
		}
	}
}

export async function migrateReset(
	client: DatabaseClient,
	dialect: Dialect,
	migrationsDir: string,
	options: { force: boolean; skipApply?: boolean; schema?: string },
): Promise<{ reapplied: string[] }> {
	if (dialect.name !== "postgresql") {
		if (!options.force) {
			throw schemaError(
				SchemaErrorCode.migration_guard,
				"migrate reset requires --force. This drops all tables and data.",
			);
		}
	} else {
		const schemaName = resolvePgSchemaName(options.schema);
		if (!options.force) {
			throw schemaError(
				SchemaErrorCode.migration_guard,
				`migrate reset requires --force. This drops the "${schemaName}" schema and all data.`,
			);
		}
	}

	await resetDatabaseSchema(client, dialect, options.schema);

	if (options.skipApply) {
		return { reapplied: [] };
	}

	const reapplied = await migrateDeploy(
		client,
		dialect,
		migrationsDir,
		options.schema,
	);
	return { reapplied };
}

export async function listPendingMigrations(
	migrationsDir: string,
	applied: Set<string>,
): Promise<string[]> {
	const diskMigrations = await listMigrationsOnDisk(migrationsDir);
	return diskMigrations.filter((name) => !applied.has(name));
}

async function listLiveTableSqlNames(
	client: DatabaseClient,
	dialect: Dialect,
	schema?: string,
): Promise<string[]> {
	switch (dialect.name) {
		case "sqlite": {
			const result = await client.query<{ name: string }>(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_neoorm_%'`,
			);
			return result.rows.map((row) => row.name);
		}
		case "mysql":
		case "mariadb": {
			const result = await client.query<{ table_name: string }>(
				`SELECT TABLE_NAME AS table_name
				 FROM information_schema.TABLES
				 WHERE TABLE_SCHEMA = DATABASE()
				   AND TABLE_TYPE = 'BASE TABLE'
				   AND TABLE_NAME NOT LIKE '_neoorm_%'`,
			);
			return result.rows.map((row) => row.table_name);
		}
		case "postgresql": {
			const schemaName = resolvePgSchemaName(schema);
			const result = await client.query<{ table_name: string }>(
				`SELECT table_name
				 FROM information_schema.tables
				 WHERE table_schema = $1
				   AND table_type = 'BASE TABLE'
				   AND table_name NOT LIKE '_neoorm_%'`,
				[schemaName],
			);
			return result.rows.map((row) => row.table_name);
		}
		default: {
			const _never: never = dialect.name;
			return _never;
		}
	}
}

function liveTableNameSet(names: readonly string[]): Set<string> {
	const set = new Set<string>();
	for (const name of names) {
		set.add(name);
		set.add(name.toLowerCase());
	}
	return set;
}

export function collidingCreateTableNames(
	createNames: readonly string[],
	liveNames: readonly string[],
): string[] {
	const live = liveTableNameSet(liveNames);
	return createNames.filter(
		(name) => live.has(name) || live.has(name.toLowerCase()),
	);
}

async function readPendingCreateCollisions(
	client: DatabaseClient,
	dialect: Dialect,
	migrationsDir: string,
	pending: readonly string[],
	schema?: string,
): Promise<{
	migrationName: string;
	collisions: string[];
} | null> {
	if (pending.length === 0) {
		return null;
	}

	const liveNames = await listLiveTableSqlNames(client, dialect, schema);
	for (const name of pending) {
		const sql = await readFile(
			join(migrationsDir, name, "migration.sql"),
			"utf-8",
		);
		const creates = extractCreateTableSqlNames(sql);
		const collisions = collidingCreateTableNames(creates, liveNames);
		if (collisions.length > 0) {
			return { migrationName: name, collisions };
		}
	}
	return null;
}

function createTableDriftError(
	migrationName: string,
	collisions: string[],
	schemaPath: string | undefined,
	suggestions: string[],
): ReturnType<typeof schemaError> {
	const listed = collisions.map((name) => `"${name}"`).join(", ");
	return schemaError(
		SchemaErrorCode.migration_drift,
		`Pending migration "${migrationName}" would CREATE TABLE ${listed} that already exist.`,
		{
			migrationName,
			...(schemaPath ? { schemaPath } : {}),
			...(collisions[0] ? { tableSqlName: collisions[0] } : {}),
		},
		suggestions,
	);
}

export async function introspectLiveManifest(
	client: DatabaseClient,
	dialect: Dialect,
	target: Manifest,
	schema?: string,
): Promise<{ live: Manifest; qualifiedTarget: Manifest }> {
	switch (dialect.name) {
		case "sqlite":
			return {
				live: await introspectSqliteToManifest(client),
				qualifiedTarget: target,
			};
		case "mysql":
		case "mariadb":
			return {
				live: await introspectMysqlToManifest(client),
				qualifiedTarget: target,
			};
		case "postgresql": {
			const schemaName = resolvePgSchemaName(schema);
			return {
				live: applySchemaToManifest(
					await introspectToManifest(client, { schema: schemaName }),
					schemaName,
				),
				qualifiedTarget: applySchemaToManifest(target, schemaName),
			};
		}
		default: {
			const _never: never = dialect.name;
			return _never;
		}
	}
}

export type ReconcilePendingCreatesOptions = {
	target: Manifest;
	outDir: string;
	acceptDataLoss?: boolean;
	schema?: string;
	schemaPath?: string;
};

/** When pending CREATE TABLE SQL targets existing relations, catch the live DB up to `target` and record those files as applied. */
export async function reconcilePendingCreates(
	client: DatabaseClient,
	dialect: Dialect,
	migrationsDir: string,
	options: ReconcilePendingCreatesOptions,
): Promise<string[]> {
	const records = await listAppliedMigrations(
		client,
		dialect,
		options.schema,
	);
	await verifyAppliedMigrationChecksums(migrationsDir, records);
	const applied = new Set(records.map((record) => record.name));
	const pending = await listPendingMigrations(migrationsDir, applied);
	assertMigrationsInOrder(
		records.map((record) => record.name),
		pending,
	);
	const collision = await readPendingCreateCollisions(
		client,
		dialect,
		migrationsDir,
		pending,
		options.schema,
	);
	if (!collision) {
		return [];
	}

	const { live, qualifiedTarget } = await introspectLiveManifest(
		client,
		dialect,
		options.target,
		options.schema,
	);
	const manifestDiff = diffManifest(live, qualifiedTarget, dialect);
	const { sql, blocked } = resolveMigrationSql(
		manifestDiff,
		live,
		qualifiedTarget,
		options.acceptDataLoss ?? false,
		dialect,
	);
	if (blocked.length > 0 && !(options.acceptDataLoss ?? false)) {
		throw createTableDriftError(
			collision.migrationName,
			collision.collisions,
			options.schemaPath,
			[
				...formatDestructiveWarnings(blocked),
				"The live database already has tables this pending migration would create, and catching up requires destructive DDL.",
				"Re-run `neoorm migrate dev --accept-data-loss`, or `neoorm migrate reset --force` locally.",
			],
		);
	}

	await applySql(
		client,
		sql,
		{
			...(options.schemaPath ? { schemaPath: options.schemaPath } : {}),
			manifest: qualifiedTarget,
			...(options.schema ? { schema: options.schema } : {}),
		},
		dialect,
	);

	const tableRef = migrationsTableRef(dialect, options.schema);
	await client.transaction(async (tx) => {
		for (const name of pending) {
			const fileSql = await readFile(
				join(migrationsDir, name, "migration.sql"),
				"utf-8",
			);
			const downChecksum = await hashDownSqlIfPresent(
				migrationsDir,
				name,
			);
			await tx.query(
				`INSERT INTO ${tableRef} (name, checksum, down_checksum) VALUES ($1, $2, $3)`,
				[name, hashMigrationSql(fileSql), downChecksum],
			);
		}
	});

	await writeSnapshot(options.outDir, options.target);
	return pending;
}

export async function applySql(
	client: DatabaseClient,
	sql: string[],
	context: MigrateContext = {},
	dialect?: Dialect,
): Promise<void> {
	if (sql.length === 0) {
		return;
	}

	try {
		const disableForeignKeys = sql.some((statement) =>
			SQLITE_FOREIGN_KEYS_OFF.test(statement),
		);
		const statements = sql.filter(
			(statement) => !SQLITE_FOREIGN_KEYS_PRAGMA.test(statement),
		);
		const run = () =>
			withMigrationTransaction(client, dialect, async (tx) => {
				for (const statement of statements) {
					await tx.query(statement);
				}
			});
		if (disableForeignKeys) {
			await withSqliteForeignKeysOff(client, run);
		} else {
			await run();
		}
	} catch (err) {
		const statement =
			err instanceof NeoOrmDriverError ? err.statement : undefined;
		throw enrichMigrationError(err, {
			...(context.schemaPath ? { schemaPath: context.schemaPath } : {}),
			...(context.manifest ? { manifest: context.manifest } : {}),
			...(statement ? { statement } : {}),
		});
	}
}

export async function applyMigration(
	client: DatabaseClient,
	dialect: Dialect,
	migrationsDir: string,
	name: string,
	schemaOrContext?: string | MigrateContext,
): Promise<void> {
	const context = resolveMigrateContext(schemaOrContext);
	const sqlPath = join(migrationsDir, name, "migration.sql");
	const sql = await readFile(sqlPath, "utf-8");

	try {
		const apply = () =>
			withMigrationTransaction(client, dialect, async (tx) => {
				const schemaSql = dialect.emitCreateSchema(context.schema);
				if (schemaSql) {
					await tx.query(schemaSql);
				}
				const statements = migrationFileStatements(dialect, sql);
				if (isMysqlFamilyDialect(dialect)) {
					await applyMysqlFamilyStatements(
						tx,
						dialect,
						name,
						sql,
						statements,
					);
				} else {
					for (const statement of statements) {
						await tx.query(statement);
					}
				}
				const downChecksum = await hashDownSqlIfPresent(
					migrationsDir,
					name,
				);
				await tx.query(
					`INSERT INTO ${migrationsTableRef(dialect, context.schema)} (name, checksum, down_checksum) VALUES ($1, $2, $3)`,
					[name, hashMigrationSql(sql), downChecksum],
				);
				if (isMysqlFamilyDialect(dialect)) {
					await tx.query(
						`DELETE FROM ${migrationProgressRef(dialect)} WHERE name = $1`,
						[name],
					);
				}
			});
		if (dialect.name === "sqlite") {
			await withSqliteForeignKeysOff(client, apply);
		} else {
			await apply();
		}
	} catch (err) {
		throw enrichMigrationError(err, {
			...(context.schemaPath ? { schemaPath: context.schemaPath } : {}),
			...(context.manifest ? { manifest: context.manifest } : {}),
			migrationName: name,
			sqlPath,
		});
	}
}

/** Apply all pending migrations from disk. */
export async function migrateDeploy(
	client: DatabaseClient,
	dialect: Dialect,
	migrationsDir: string,
	schemaOrContext?: string | MigrateContext,
): Promise<string[]> {
	const context = resolveMigrateContext(schemaOrContext);
	return withMigrateDeployLock(
		client,
		dialect,
		context.schema,
		async (locked) => {
			const records = await listAppliedMigrations(
				locked,
				dialect,
				context.schema,
			);
			await verifyAppliedMigrationChecksums(migrationsDir, records);
			const applied = new Set(records.map((record) => record.name));
			const pending = await listPendingMigrations(migrationsDir, applied);
			assertMigrationsInOrder(
				records.map((record) => record.name),
				pending,
			);
			const collision = await readPendingCreateCollisions(
				locked,
				dialect,
				migrationsDir,
				pending,
				context.schema,
			);
			if (collision) {
				throw createTableDriftError(
					collision.migrationName,
					collision.collisions,
					context.schemaPath,
					[
						"The database already has these tables (for example from db push) but they are not in the migration ledger.",
						"Run `neoorm migrate reset --force` locally to drop the schema and apply migrations from disk.",
						"Run `neoorm migrate dev` in development to catch the live schema up and record the pending files as applied.",
					],
				);
			}

			for (const name of pending) {
				await applyMigration(
					locked,
					dialect,
					migrationsDir,
					name,
					context,
				);
			}

			return pending;
		},
	);
}

async function hashDownSqlIfPresent(
	migrationsDir: string,
	name: string,
): Promise<string | null> {
	try {
		const sql = await readFile(
			join(migrationsDir, name, "down.sql"),
			"utf-8",
		);
		return hashMigrationSql(sql);
	} catch {
		return null;
	}
}

function assertDownChecksum(
	record: MigrationRecord,
	sql: string,
	name: string,
): void {
	const hash = hashMigrationSql(sql);
	if (record.downChecksum == null || record.downChecksum === "") {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			`Migration "${name}" has no recorded down.sql checksum. Refusing to run down.sql.`,
			{ migrationName: name },
			[
				"down.sql is only run when it matches the checksum stored at apply time.",
				"Restore the original down.sql, or recreate the database with neoorm migrate reset --force.",
			],
		);
	}
	if (record.downChecksum !== hash) {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			`down.sql for migration "${name}" does not match the checksum recorded when it was applied.`,
			{ migrationName: name },
			[
				"Restore the original down.sql.",
				"Do not edit applied down.sql; add a new migration for the change.",
			],
		);
	}
}

async function readDownSql(
	migrationsDir: string,
	name: string,
): Promise<string> {
	const sqlPath = join(migrationsDir, name, "down.sql");
	try {
		return await readFile(sqlPath, "utf-8");
	} catch {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			`Migration "${name}" has no down.sql. Re-generate the migration or add down.sql manually.`,
		);
	}
}

async function readSnapshotBefore(
	migrationsDir: string,
	name: string,
): Promise<Manifest> {
	const snapshotPath = join(migrationsDir, name, "snapshot.before.json");
	try {
		const content = await readFile(snapshotPath, "utf-8");
		return manifestFromSnapshotJson(content);
	} catch {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			`Migration "${name}" has no snapshot.before.json. Re-generate the migration.`,
		);
	}
}

export async function revertMigration(
	client: DatabaseClient,
	dialect: Dialect,
	migrationsDir: string,
	name: string,
	schema?: string,
): Promise<void> {
	const sql = await readDownSql(migrationsDir, name);
	const records = await listAppliedMigrations(client, dialect, schema);
	const record = records.find((item) => item.name === name);
	if (!record) {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			`Migration "${name}" is not applied.`,
			{ migrationName: name },
		);
	}
	assertDownChecksum(record, sql, name);

	await withMigrationTransaction(client, dialect, async (tx) => {
		for (const statement of migrationFileStatements(dialect, sql)) {
			await tx.query(statement);
		}
		await tx.query(
			`DELETE FROM ${migrationsTableRef(dialect, schema)} WHERE name = $1`,
			[name],
		);
	});
}

/** Roll back the most recent applied migration(s). */
export async function migrateDown(
	client: DatabaseClient,
	dialect: Dialect,
	migrationsDir: string,
	options?: { steps?: number; outDir?: string; schema?: string },
): Promise<string[]> {
	const steps = options?.steps ?? 1;
	if (steps < 1) {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			"steps must be at least 1",
		);
	}

	const applied = await listAppliedMigrations(
		client,
		dialect,
		options?.schema,
	);
	if (applied.length === 0) {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			"No applied migrations to roll back",
		);
	}
	if (steps > applied.length) {
		throw schemaError(
			SchemaErrorCode.migration_guard,
			`Cannot roll back ${steps} migration(s): only ${applied.length} applied`,
		);
	}

	const toRevert = applied
		.slice(-steps)
		.map((record) => record.name)
		.reverse();

	for (const name of toRevert) {
		await readDownSql(migrationsDir, name);
	}

	const outDir = options?.outDir ?? dirname(migrationsDir);
	const currentSnapshot = await readSnapshot(outDir);
	if (currentSnapshot) {
		let nextManifest = currentSnapshot;
		for (const name of toRevert) {
			const prevManifest = await readSnapshotBefore(migrationsDir, name);
			const plan = planDownSql(prevManifest, nextManifest, dialect);
			if (plan.blocked.length > 0) {
				const file = await readDownSql(migrationsDir, name);
				if (file.trim() === plan.sql.join("\n\n").trim()) {
					const details = plan.blocked
						.map((change) => change.detail)
						.join("; ");
					throw schemaError(
						SchemaErrorCode.migration_guard,
						`Migration "${name}" cannot be rolled back (${details}). snapshot.json was not restored.`,
						{ migrationName: name },
						[
							"down.sql omits a manual change, so applying it would not return the database to the previous schema.",
							"Write a complete down.sql by hand, or recreate the database with neoorm migrate reset --force.",
						],
					);
				}
			}
			nextManifest = prevManifest;
		}
	}

	const reverted: string[] = [];
	for (const name of toRevert) {
		await revertMigration(
			client,
			dialect,
			migrationsDir,
			name,
			options?.schema,
		);
		reverted.push(name);
	}

	const oldestReverted = toRevert.at(-1);
	if (!oldestReverted) {
		return reverted;
	}
	const snapshotBefore = await readSnapshotBefore(
		migrationsDir,
		oldestReverted,
	);
	await writeSnapshot(outDir, snapshotBefore);

	return reverted;
}

export type DbPushResult = {
	appliedStatements: number;
	destructiveBlocked: DestructiveChange[];
};

export type DbPushOptions = {
	acceptDataLoss?: boolean;
	schema?: string;
	schemaPath?: string;
	renames?: import("../dialect/types.js").RenameHints;
	promptRenames?: (
		prev: Manifest,
		next: Manifest,
		initial?: import("../dialect/types.js").RenameHints,
	) => Promise<import("../dialect/types.js").RenameHints | undefined>;
};

export type PushCurrentSchemaOptions = CompileSchemaOptions & {
	schemaPath: string;
	outDir: string;
	acceptDataLoss?: boolean;
	promptRenames?: DbPushOptions["promptRenames"];
};

type DestructiveChange = import("../dialect/types.js").DestructiveChange;

/** Push schema changes directly to the database without creating a migration file. */
export async function dbPush(
	client: DatabaseClient,
	dialect: Dialect,
	target: Manifest,
	options: DbPushOptions = {},
): Promise<DbPushResult> {
	const { live, qualifiedTarget } = await introspectLiveManifest(
		client,
		dialect,
		target,
		options.schema,
	);

	let renames = options.renames;
	if (options.promptRenames) {
		renames =
			(await options.promptRenames(live, qualifiedTarget, renames)) ??
			renames;
	}

	const diffOptions = renames ? { renames } : undefined;
	const manifestDiff = diffManifest(
		live,
		qualifiedTarget,
		dialect,
		diffOptions,
	);
	const { sql, blocked } = resolveMigrationSql(
		manifestDiff,
		live,
		qualifiedTarget,
		options.acceptDataLoss ?? false,
		dialect,
		diffOptions,
	);

	await applySql(
		client,
		sql,
		{
			...(options.schemaPath ? { schemaPath: options.schemaPath } : {}),
			manifest: qualifiedTarget,
		},
		dialect,
	);

	return {
		appliedStatements: sql.length,
		destructiveBlocked: blocked,
	};
}

/**
 * Compile `schema.ts` and push it to the database.
 * Updates `snapshot.json` when no destructive changes were skipped, so a later
 * `generate` does not emit DDL that is already in the database.
 */
export async function pushCurrentSchema(
	client: DatabaseClient,
	dialect: Dialect,
	options: PushCurrentSchemaOptions,
): Promise<DbPushResult & { warnings: string[] }> {
	const {
		schemaPath,
		outDir,
		acceptDataLoss,
		promptRenames,
		...compileOptions
	} = options;
	const { manifest, warnings } = await compileSchemaToManifest(
		schemaPath,
		compileOptions,
	);
	const result = await dbPush(client, dialect, manifest, {
		...(acceptDataLoss ? { acceptDataLoss: true } : {}),
		...(compileOptions.schema ? { schema: compileOptions.schema } : {}),
		...(compileOptions.renames ? { renames: compileOptions.renames } : {}),
		...(promptRenames ? { promptRenames } : {}),
		schemaPath,
	});
	if (result.destructiveBlocked.length === 0) {
		await writeSnapshot(outDir, manifest);
	}
	return { ...result, warnings };
}

export function dbPushWarnings(blocked: DestructiveChange[]): string[] {
	if (blocked.length === 0) {
		return [];
	}
	const warnings = formatDestructiveWarnings(blocked);
	const hasTypeChange = blocked.some(
		(change) => change.kind === "alter_column_type_manual",
	);
	const hasNotNull = blocked.some(
		(change) =>
			change.kind === "add_column_not_null" ||
			change.kind === "set_not_null",
	);
	const hasAcceptable = blocked.some(
		(change) => !isManualDestructiveChange(change.kind),
	);
	if (hasTypeChange) {
		warnings.push(
			"Some type changes cannot be applied automatically and were skipped.",
		);
	}
	if (hasNotNull) {
		warnings.push(
			"NOT NULL changes were not applied. Add a default, or write a migration that updates existing rows.",
		);
	}
	if (hasAcceptable || (!hasTypeChange && !hasNotNull)) {
		warnings.push(
			"Destructive changes were not applied. Re-run with --accept-data-loss to apply them.",
		);
	}
	return warnings;
}
