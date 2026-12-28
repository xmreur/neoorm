/**
 * @packageDocumentation
 * NeoOrm — TypeScript-first PostgreSQL, SQLite, MySQL, and MariaDB ORM.
 *
 * Import the generated client from your `out` directory; use this entry for
 * config, migrations, codegen, and runtime client factories.
 */
export {
	buildDownSql,
	detectColumnRenameCandidates,
	detectTableRenameCandidates,
	diffManifest,
	emptyManifest,
	explainNoMigrationSql,
	formatDestructiveWarnings,
	invertRenameHints,
	resolveMigrationSql,
} from "./codegen/diff-manifest.js";
export type {
	CompileSchemaOptions,
	GenerateResult,
	GenerateStatus,
	GenerateSummary,
	PreviewMigrationOptions,
	PreviewMigrationResult,
} from "./codegen/generate.js";
export {
	compileSchemaToManifest,
	formatGenerateSummary,
	generateFromSchema,
	previewMigrationSql,
	summarizeGenerateOutcome,
} from "./codegen/generate.js";
export type { SchemaValidationIssue } from "./codegen/schema-to-manifest.js";
export {
	schemaToManifest,
	validateManifest,
} from "./codegen/schema-to-manifest.js";
export type { NeoOrmConfig } from "./config.js";
export { defineConfig, loadConfig } from "./config.js";
export type { DatabaseProvider } from "./datasource-provider.js";
export { mariadbDialect } from "./dialect/mariadb.js";
export { mysqlDialect } from "./dialect/mysql.js";
export { postgresDialect } from "./dialect/postgres.js";
export { sqliteDialect } from "./dialect/sqlite.js";
export type {
	ColumnRenameCandidateGroup,
	DiffManifestOptions,
	Manifest,
	ManifestColumn,
	ManifestForeignKey,
	ManifestManyToMany,
	ManifestRelation,
	ManifestTable,
	RenameHints,
	TableRenameCandidates,
} from "./dialect/types.js";
export { introspectToManifest } from "./introspect/to-manifest.js";
export type {
	DbPushOptions,
	DbPushResult,
	MigrationRecord,
	MigrationStatus,
	PushCurrentSchemaOptions,
} from "./migrate/runner.js";
export {
	applySql,
	computeMigrationStatus,
	dbPush,
	formatMigrateStatus,
	listAppliedMigrations,
	listMigrationsOnDisk,
	migrateDeploy,
	migrateDown,
	migrateReset,
	migrateStatus,
	pushCurrentSchema,
	resetDatabaseSchema,
	revertMigration,
} from "./migrate/runner.js";
export type {
	DefaultRowPayloadMap,
	DefaultWithMap,
	ExistingPoolReplica,
	NamedPoolTarget,
	NeoOrmClient,
	NeoOrmClientOptions,
	NeoOrmPoolConfig,
	PaginateCursor,
	QueryEvent,
	QueryHooks,
	QueryMethod,
	QueryResultEvent,
	ReplicaPoolTarget,
	ReplicaRoutingOptions,
	ReplicaRoutingStrategy,
	SqliteClientOptions,
	SqliteDatabaseLike,
	TableRepository,
	TransactionClient,
	TransactionIsolationLevel,
	TransactionOptions,
	TypedNeoOrmClient,
	TypedTableRepository,
} from "./runtime/client.js";
export {
	createNeoOrmClient,
	createNeoOrmClientFromMariadb,
	createNeoOrmClientFromMysql,
	createNeoOrmClientFromPool,
	createNeoOrmClientFromSqlite,
} from "./runtime/client.js";
export {
	QueryErrorCode,
	type QueryErrorCodeValue,
	SchemaErrorCode,
	type SchemaErrorCodeValue,
} from "./runtime/error-codes.js";
export type {
	ForeignKeyAction,
	KeyField,
	QueryErrorContext,
	QueryOperation,
	SchemaErrorContext,
} from "./runtime/errors.js";
export {
	createQueryError,
	formatQueryError,
	formatSchemaError,
	isNeoOrmCheck,
	isNeoOrmCompile,
	isNeoOrmConflict,
	isNeoOrmConnection,
	isNeoOrmDrift,
	isNeoOrmError,
	isNeoOrmForeignKey,
	isNeoOrmInput,
	isNeoOrmNotNull,
	isQueryError,
	isSchemaError,
	NeoOrmCheckError,
	NeoOrmCompileError,
	NeoOrmConflictError,
	NeoOrmConnectionError,
	NeoOrmDriftError,
	NeoOrmDriverError,
	NeoOrmError,
	NeoOrmForeignKeyError,
	NeoOrmInputError,
	NeoOrmNotNullError,
	NeoOrmQueryError,
	NeoOrmSchemaError,
} from "./runtime/errors.js";
export { decodeCursor, encodeCursor } from "./runtime/query/cursor-codec.js";
export type { StripCapablePayload } from "./runtime/types.js";
export type { CursorInput, ScalarPkName } from "./schema/relation-types.js";
export type { PaginateArgs, PaginateResult } from "./schema/types.js";
export type {
	ResolveSeedFileOptions,
	SeedContext,
	SeedFunction,
} from "./seed/runner.js";
export {
	loadSeedFunction,
	resolveSeedFile,
	runSeed,
} from "./seed/runner.js";
