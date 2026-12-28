import { createHash } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseProvider } from "../datasource-provider.js";
import { applySchemaToManifest } from "../dialect/postgres.js";
import { dialectForProvider } from "../dialect/resolve.js";
import type {
	DestructiveChange,
	Dialect,
	Manifest,
	RenameHints,
} from "../dialect/types.js";
import { pluginModulesForClient } from "../plugins/registry.js";
import type { NeoOrmPlugin } from "../plugins/types.js";
import { schemaError } from "../runtime/error-builders.js";
import { isNeoOrmError, NeoOrmSchemaError } from "../runtime/errors.js";
import { schemaCompileError } from "../runtime/schema-error.js";
import type { SchemaDef } from "../schema/define-schema.js";
import type { ColumnDef, ColumnNaming, TableDef } from "../schema/table.js";
import { resolveSqlColumnName } from "../utils/case.js";
import {
	diffManifest,
	emptyManifest,
	formatDestructiveWarnings,
	isManualDestructiveChange,
	planDownSql,
	resolveMigrationSql,
} from "./diff-manifest.js";
import { emitIncludesTs } from "./emit-includes.js";
import { emitModelsTs } from "./emit-models.js";
import { emitQueryTypesTs } from "./emit-query-types.js";
import {
	type GenerateSummary,
	summarizeGenerateOutcome,
} from "./generate-summary.js";
import { emitElysiaTs } from "./validation/emit-elysia.js";
import { emitTypeboxTs } from "./validation/emit-typebox.js";
import { emitZodTs } from "./validation/emit-zod.js";
import { validationFromManifest } from "./validation/from-manifest.js";
import { applyJsonGenericTypesFromSchema } from "./validation/json-generic-types.js";

export const ZOD_PEER_MISSING_WARNING =
	'generate.zod is enabled but "zod" is not installed. Run: bun add zod';

export const TYPEBOX_PEER_MISSING_WARNING =
	'generate.typebox is enabled but "typebox" is not installed. Run: bun add typebox';

export const ELYSIA_PEER_MISSING_WARNING =
	'generate.elysia is enabled but "elysia" is not installed. Run: bun add elysia';

/** Resolve `zod` from the app (schema directory), not from NeoOrm's own install. */
export function zodPeerWarning(fromDir: string): string | undefined {
	try {
		createRequire(join(fromDir, "package.json")).resolve("zod");
		return undefined;
	} catch {
		return ZOD_PEER_MISSING_WARNING;
	}
}

/** Resolve `typebox` from the app (schema directory), not from NeoOrm's own install. */
export function typeboxPeerWarning(fromDir: string): string | undefined {
	try {
		createRequire(join(fromDir, "package.json")).resolve("typebox");
		return undefined;
	} catch {
		return TYPEBOX_PEER_MISSING_WARNING;
	}
}

/** Resolve `elysia` from the app (schema directory), not from NeoOrm's own install. */
export function elysiaPeerWarning(fromDir: string): string | undefined {
	try {
		createRequire(join(fromDir, "package.json")).resolve("elysia");
		return undefined;
	} catch {
		return ELYSIA_PEER_MISSING_WARNING;
	}
}

async function resolvePluginRegistry(): Promise<NeoOrmPlugin[]> {
	const { getPluginRegistry } = await import("../plugins/registry.js");
	const fromDist = getPluginRegistry();
	if (fromDist.length > 1) {
		return [...fromDist];
	}

	try {
		const codegenDir = dirname(fileURLToPath(import.meta.url));
		const { getPluginRegistry: getSrcRegistry } = await import(
			join(codegenDir, "../../src/plugins/registry.js")
		);
		const fromSrc = getSrcRegistry();
		if (fromSrc.length > 1) {
			return [...fromSrc];
		}
	} catch {
		// src/ not available in published package — dist registry is authoritative
	}

	return [...fromDist];
}

function asSchemaDef(
	value: unknown,
): SchemaDef<Record<string, TableDef>> | null {
	if (value === null || typeof value !== "object") {
		return null;
	}
	const tables = Reflect.get(value, "_tables");
	if (tables === null || typeof tables !== "object") {
		return null;
	}
	return value as SchemaDef<Record<string, TableDef>>;
}

export async function loadSchemaModule(schemaPath: string): Promise<{
	schema: SchemaDef<Record<string, TableDef>>;
	plugins: NeoOrmPlugin[];
}> {
	const { importTsModule, resolveModuleExport } = await import(
		"../utils/load-ts.js"
	);

	const mod = await importTsModule(schemaPath);

	const schema = asSchemaDef(resolveModuleExport(mod, "schema"));
	if (!schema) {
		throw schemaError(
			"invalid_schema_export",
			"Schema file must export a schema via `export const schema = defineSchema(...)`",
			{ schemaPath },
			[
				"Add `export const schema = defineSchema({ ... })` to your schema file",
				"Or export default with a `schema` property",
			],
		);
	}

	const plugins = await resolvePluginRegistry();

	return { schema, plugins };
}

const SNAPSHOT_CREDENTIAL_WARNING =
	"snapshot contains a database URL with credentials; re-run generate to remove it and rotate that password if it was ever real.";

let snapshotCredentialWarningPrinted = false;

/** Plain SQLite path or `:memory:`. Connection URLs are not persisted. */
export function persistableSqlitePath(
	value: string | undefined,
): string | undefined {
	if (value === undefined) return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	if (trimmed === ":memory:") return trimmed;
	if (trimmed.includes("://") || trimmed.includes("@")) return undefined;
	if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
		if (/^[a-z]:[\\/]/i.test(trimmed)) return trimmed;
		return undefined;
	}
	return trimmed;
}

/** Copy safe to write to disk. Drops `url`. SQLite file paths become `sqlitePath`. */
export function toPersistedManifest(manifest: Manifest): Manifest {
	const persisted: Manifest = { ...manifest };
	delete persisted.url;
	if (persisted.provider !== "sqlite") {
		delete persisted.sqlitePath;
		return persisted;
	}
	const fromUrl = persistableSqlitePath(manifest.url);
	if (fromUrl !== undefined) {
		persisted.sqlitePath = fromUrl;
		return persisted;
	}
	if (manifest.url !== undefined) {
		delete persisted.sqlitePath;
		return persisted;
	}
	const existing = persistableSqlitePath(persisted.sqlitePath);
	if (existing === undefined) {
		delete persisted.sqlitePath;
	} else {
		persisted.sqlitePath = existing;
	}
	return persisted;
}

function urlHasCredentials(url: string): boolean {
	const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.exec(url.trim());
	if (!match) return false;
	return (match[1] ?? "").includes(":");
}

function warnIfSnapshotUrlHasCredentials(url: unknown): void {
	if (snapshotCredentialWarningPrinted) return;
	if (typeof url !== "string" || !urlHasCredentials(url)) return;
	snapshotCredentialWarningPrinted = true;
	console.warn(SNAPSHOT_CREDENTIAL_WARNING);
}

/** Parse a snapshot file, drop any stored URL, and warn once about credentials. */
export function manifestFromSnapshotJson(content: string): Manifest {
	const parsed = JSON.parse(content) as Manifest;
	warnIfSnapshotUrlHasCredentials(parsed.url);
	return toPersistedManifest(parsed);
}

export function hashManifest(manifest: Manifest): string {
	const persisted = toPersistedManifest(manifest);
	const schema: Manifest = { ...persisted };
	delete schema.url;
	delete schema.sqlitePath;
	return createHash("sha256")
		.update(JSON.stringify(schema))
		.digest("hex")
		.slice(0, 16);
}

export function collectRedundantMapWarnings(schema: {
	readonly _columnNaming?: ColumnNaming;
	readonly _tables: Record<
		string,
		{
			readonly _columns: Record<string, ColumnDef>;
			readonly _columnNaming?: ColumnNaming;
		}
	>;
}): string[] {
	const warnings: string[] = [];
	const defaultColumnNaming = schema._columnNaming ?? "snakeCase";

	for (const [accessor, table] of Object.entries(schema._tables)) {
		const columnNaming = table._columnNaming ?? defaultColumnNaming;
		for (const [tsName, col] of Object.entries(table._columns)) {
			if (!("_meta" in col) || !col._meta.mapName) continue;

			const defaultName = resolveSqlColumnName(tsName, columnNaming);
			if (col._meta.mapName === defaultName) {
				warnings.push(
					`${accessor}.${tsName}.map("${col._meta.mapName}") matches the default ${columnNaming} SQL name — remove .map() or use a different name to rename the column`,
				);
			}
		}
	}

	return warnings;
}

export async function readSnapshot(outDir: string): Promise<Manifest | null> {
	try {
		const content = await readFile(join(outDir, "snapshot.json"), "utf-8");
		return manifestFromSnapshotJson(content);
	} catch {
		return null;
	}
}

export async function writeSnapshot(
	outDir: string,
	manifest: Manifest,
): Promise<void> {
	await mkdir(outDir, { recursive: true });
	await writeFile(
		join(outDir, "snapshot.json"),
		JSON.stringify(toPersistedManifest(manifest), null, 2),
		"utf-8",
	);
}

export function emitManifestTs(
	manifest: Manifest,
	packageImportPath: string,
): string {
	const persisted = toPersistedManifest(manifest);
	return `// Auto-generated by neoorm generate — do not edit
import type { Manifest } from "${packageImportPath}";

export const manifest = ${JSON.stringify(persisted, null, 2)} as const satisfies Manifest;
`;
}

export function emitClientTs(
	packageImportPath: string,
	options?: {
		zod?: boolean;
		typebox?: boolean;
		elysia?: boolean;
		pluginModules?: readonly string[];
	},
): string {
	const emitZod = options?.zod === true;
	const emitTypebox = options?.typebox === true;
	const emitElysia = options?.elysia === true;
	const validationExports: string[] = [];
	if (emitZod) {
		validationExports.push('export * from "./zod.js";');
	}
	if (emitTypebox) {
		validationExports.push(
			emitZod
				? 'export * as typebox from "./typebox.js";'
				: 'export * from "./typebox.js";',
		);
	}
	if (emitElysia) {
		validationExports.push(
			emitZod || emitTypebox
				? 'export * as elysia from "./elysia.js";'
				: 'export * from "./elysia.js";',
		);
	}
	const validationBlock =
		validationExports.length > 0
			? `\n${validationExports.join("\n")}\n`
			: "";
	const pluginImports = (options?.pluginModules ?? [])
		.map((specifier) => `import ${JSON.stringify(specifier)};`)
		.join("\n");
	const pluginBlock = pluginImports.length > 0 ? `${pluginImports}\n` : "";
	return `// Auto-generated by neoorm generate — do not edit
import { createNeoOrmClient } from "${packageImportPath}";
${pluginBlock}import { manifest } from "./manifest.js";
import type { NeoOrmClient } from "./query-types.js";

export const db: NeoOrmClient = createNeoOrmClient(manifest) as unknown as NeoOrmClient;

export type * from "./models.js";
export type * from "./includes.js";
export type * from "./query-types.js";
${validationBlock}`;
}

const NEOORM_PACKAGE = "neoorm";

export {
	buildDownSql,
	columnSqlType,
	columnsEqual,
	diffManifest,
	emptyManifest,
	explainNoMigrationSql,
	formatDestructiveWarnings,
	resolveMigrationSql,
} from "./diff-manifest.js";
export type { GenerateStatus, GenerateSummary } from "./generate-summary.js";
export {
	formatGenerateSummary,
	summarizeGenerateOutcome,
} from "./generate-summary.js";

export function missingMigrationNameError(): ReturnType<typeof schemaError> {
	return schemaError(
		"migration_guard",
		"Missing migration name. Re-run with --name <name> (e.g. neoorm generate --name add_users).",
		undefined,
		["Use --name add_users to name the migration"],
	);
}

export function isMissingMigrationNameError(err: unknown): boolean {
	if (!isNeoOrmError(err)) {
		return false;
	}
	return (
		err.code === "migration_guard" &&
		err.message.includes("Missing migration name")
	);
}

export function invalidMigrationNameError(
	name: string,
): ReturnType<typeof schemaError> {
	return schemaError(
		"migration_guard",
		`Invalid migration name "${name}". Use letters, numbers, and underscores (e.g. add_users).`,
		undefined,
		["Re-run with --name add_users"],
	);
}

function sanitizeMigrationName(name: string): string {
	const slug = slugifyMigrationName(name);
	if (!slug) {
		throw invalidMigrationNameError(name);
	}
	return slug;
}

export const MIGRATION_SLUG_MAX_LENGTH = 50;

/** Slugify a user-supplied migration name (`Add Users` → `add_users`, capped at 50 chars). */
export function slugifyMigrationName(name: string): string {
	const slug = name
		.toLowerCase()
		.trim()
		.replace(/[\s-]+/g, "_")
		.replace(/[^a-z0-9_]/g, "")
		.replace(/__+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, MIGRATION_SLUG_MAX_LENGTH)
		.replace(/_+$/g, "");
	return slug;
}

function migrationTimestamp(): string {
	return new Date()
		.toISOString()
		.replace(/[-:T.Z]/g, "")
		.slice(0, 14);
}

async function resolveUniqueMigrationName(
	migrationsDir: string,
	base: string,
): Promise<string> {
	let candidate = base;
	for (let attempt = 1; ; attempt += 1) {
		try {
			await readFile(
				join(migrationsDir, candidate, "migration.sql"),
				"utf-8",
			);
			candidate = `${base}_${attempt}`;
		} catch {
			return candidate;
		}
	}
}

export async function writeMigration(
	outDir: string,
	sql: string[],
	options?: {
		name?: string;
		prev?: Manifest | null;
		next?: Manifest;
		dialect?: Dialect;
		renames?: RenameHints;
	},
): Promise<string | null> {
	if (sql.length === 0) return null;

	const migrationsDir = join(outDir, "migrations");
	await mkdir(migrationsDir, { recursive: true });

	const timestamp = migrationTimestamp();
	const base = options?.name
		? `${timestamp}_${sanitizeMigrationName(options.name)}`
		: `${timestamp}_migration`;
	const migrationName = await resolveUniqueMigrationName(migrationsDir, base);
	const migrationDir = join(migrationsDir, migrationName);
	await mkdir(migrationDir, { recursive: true });
	await writeFile(
		join(migrationDir, "migration.sql"),
		sql.join("\n\n"),
		"utf-8",
	);

	if (options?.next) {
		const prev = options.prev ?? null;
		const downPlan = planDownSql(
			prev,
			options.next,
			options.dialect,
			options.renames,
		);
		if (downPlan.blocked.length === 0) {
			await writeFile(
				join(migrationDir, "down.sql"),
				downPlan.sql.join("\n\n"),
				"utf-8",
			);
			const snapshotBefore = toPersistedManifest(prev ?? emptyManifest());
			await writeFile(
				join(migrationDir, "snapshot.before.json"),
				JSON.stringify(snapshotBefore, null, 2),
				"utf-8",
			);
		}
	}

	return migrationName;
}

async function removeGeneratedFile(
	outDir: string,
	fileName: string,
): Promise<void> {
	try {
		await unlink(join(outDir, fileName));
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") {
			throw err;
		}
	}
}

export async function writeGeneratedFiles(
	outDir: string,
	manifest: Manifest,
	migrationSql: string[],
	_schemaPath: string,
	prev: Manifest | null,
	dialect?: Dialect,
	options?: {
		updateSnapshot?: boolean;
		name?: string;
		zod?: boolean;
		typebox?: boolean;
		elysia?: boolean;
		renames?: RenameHints;
	},
): Promise<{ migrationName: string | null; warnings: string[] }> {
	await mkdir(outDir, { recursive: true });
	const pluginModules = pluginModulesForClient(
		join(outDir, "client.ts"),
		Object.values(manifest.tables).flatMap((table) =>
			table.columns.map((column) => column.kind),
		),
	);
	if (pluginModules.length > 0) {
		manifest.pluginModules = pluginModules;
	} else {
		delete manifest.pluginModules;
	}
	await writeFile(
		join(outDir, "manifest.ts"),
		emitManifestTs(manifest, NEOORM_PACKAGE),
		"utf-8",
	);
	await writeFile(
		join(outDir, "query-types.ts"),
		emitQueryTypesTs(manifest),
		"utf-8",
	);
	await writeFile(
		join(outDir, "includes.ts"),
		emitIncludesTs(manifest),
		"utf-8",
	);
	await writeFile(
		join(outDir, "models.ts"),
		emitModelsTs(manifest, NEOORM_PACKAGE),
		"utf-8",
	);

	const emitZod = options?.zod === true;
	const emitTypebox = options?.typebox === true;
	const emitElysia = options?.elysia === true;
	if (emitZod || emitTypebox || emitElysia) {
		const ir = validationFromManifest(manifest);
		if (emitZod) {
			await writeFile(join(outDir, "zod.ts"), emitZodTs(ir), "utf-8");
		} else {
			await removeGeneratedFile(outDir, "zod.ts");
		}
		if (emitTypebox) {
			await writeFile(
				join(outDir, "typebox.ts"),
				emitTypeboxTs(ir),
				"utf-8",
			);
		} else {
			await removeGeneratedFile(outDir, "typebox.ts");
		}
		if (emitElysia) {
			await writeFile(
				join(outDir, "elysia.ts"),
				emitElysiaTs(ir),
				"utf-8",
			);
		} else {
			await removeGeneratedFile(outDir, "elysia.ts");
		}
	} else {
		await removeGeneratedFile(outDir, "zod.ts");
		await removeGeneratedFile(outDir, "typebox.ts");
		await removeGeneratedFile(outDir, "elysia.ts");
	}

	await writeFile(
		join(outDir, "client.ts"),
		emitClientTs(NEOORM_PACKAGE, {
			...(emitZod ? { zod: true } : {}),
			...(emitTypebox ? { typebox: true } : {}),
			...(emitElysia ? { elysia: true } : {}),
			...(pluginModules.length > 0 ? { pluginModules } : {}),
		}),
		"utf-8",
	);

	const updateSnapshot = options?.updateSnapshot ?? true;
	if (updateSnapshot) {
		await writeSnapshot(outDir, manifest);
	}

	const warnings: string[] = [];
	if (migrationSql.length > 0) {
		const downPlan = planDownSql(prev, manifest, dialect, options?.renames);
		if (downPlan.blocked.length > 0) {
			const details = downPlan.blocked
				.map((change) => change.detail)
				.join("; ");
			warnings.push(
				`down.sql was not written (${details}). migrate down will not restore snapshot.json.`,
			);
		}
	}

	const migrationName = await writeMigration(outDir, migrationSql, {
		prev,
		next: manifest,
		...(dialect ? { dialect } : {}),
		...(options?.name ? { name: options.name } : {}),
		...(options?.renames ? { renames: options.renames } : {}),
	});

	return { migrationName, warnings };
}

/** Result of {@link generateFromSchema}. */
export type GenerateResult = {
	manifest: Manifest;
	migrationName: string | null;
	schemaChanged: boolean;
	warnings: string[];
	destructiveBlocked: boolean;
	summary: GenerateSummary;
};

export type GenerateOptions = {
	acceptDataLoss?: boolean;
	enumMode?: "check" | "union" | "native";
	provider?: DatabaseProvider;
	schema?: string;
	url?: string;
	name?: string;
	zod?: boolean;
	typebox?: boolean;
	elysia?: boolean;
	renames?: RenameHints;
};

export type CompileSchemaOptions = Omit<GenerateOptions, "acceptDataLoss">;

/**
 * Load `schema.ts` and compile it to a validated manifest.
 * Does not read or write `snapshot.json`.
 */
export async function compileSchemaToManifest(
	schemaPath: string,
	options: CompileSchemaOptions = {},
): Promise<{ manifest: Manifest; warnings: string[] }> {
	try {
		return await compileSchemaToManifestInner(schemaPath, options);
	} catch (err) {
		if (err instanceof NeoOrmSchemaError) {
			throw err;
		}
		throw schemaCompileError(
			schemaPath,
			err instanceof Error ? err.message : String(err),
			err,
		);
	}
}

async function compileSchemaToManifestInner(
	schemaPath: string,
	options: CompileSchemaOptions,
): Promise<{ manifest: Manifest; warnings: string[] }> {
	const { schemaToManifest, validateManifest } = await import(
		"./schema-to-manifest.js"
	);

	const { schema, plugins } = await loadSchemaModule(schemaPath);
	const schemaManifest = schemaToManifest(schema, plugins, {
		...(options.enumMode ? { enumMode: options.enumMode } : {}),
		...(options.provider ? { provider: options.provider } : {}),
		...(options.url ? { url: options.url } : {}),
	});
	const manifest = applySchemaToManifest(schemaManifest, options.schema);
	// Always resolve json()/jsonb() generics so models/query-types emit precise
	// inline types (not just `unknown`) even without zod/typebox/elysia output.
	await applyJsonGenericTypesFromSchema(schemaPath, manifest);
	const warnings = collectRedundantMapWarnings(schema);

	const errors = validateManifest(manifest);
	if (errors.length > 0) {
		const detail = errors
			.map((error, index) => `  ${index + 1}. ${error.message}`)
			.join("\n");
		const suggestions = [
			...new Set(errors.flatMap((error) => error.suggestions ?? [])),
		];
		throw schemaCompileError(
			schemaPath,
			`Schema validation failed:\n${detail}`,
			undefined,
			suggestions,
		);
	}

	return { manifest, warnings };
}

/** Options for {@link previewMigrationSql}. Never takes a `name`: previewing writes nothing. */
export type PreviewMigrationOptions = Omit<GenerateOptions, "name">;

/** Result of {@link previewMigrationSql}. Pure: no files are written. */
export type PreviewMigrationResult = {
	manifest: Manifest;
	schemaChanged: boolean;
	/** The SQL a `generate` / `migrate dev` run would write to `migration.sql`. Empty when blocked or unchanged. */
	sql: string[];
	blocked: DestructiveChange[];
	destructiveBlocked: boolean;
	warnings: string[];
};

/**
 * Shared compile → diff → resolve prefix of `generateFromSchemaInner`.
 * Extracted so `previewMigrationSql` and `generateFromSchema` can never
 * diverge: the preview shows exactly what generate would write.
 */
async function computeMigrationPreview(
	schemaPath: string,
	outDir: string,
	options: PreviewMigrationOptions | GenerateOptions = {},
): Promise<{
	manifest: Manifest;
	prev: Manifest | null;
	manifestDiff: ReturnType<typeof diffManifest>;
	dialect: Dialect;
	schemaChanged: boolean;
	sql: string[];
	blocked: DestructiveChange[];
	migrationSql: string[];
	migrationBlocked: boolean;
	warnings: string[];
}> {
	const { manifest, warnings } = await compileSchemaToManifest(
		schemaPath,
		options,
	);

	const prev = await readSnapshot(outDir);
	const schemaChanged =
		!prev || hashManifest(prev) !== hashManifest(manifest);
	const dialect = dialectForProvider(options.provider);
	const diffOptions = options.renames
		? { renames: options.renames }
		: undefined;
	const manifestDiff = diffManifest(prev, manifest, dialect, diffOptions);
	const { sql, blocked } = resolveMigrationSql(
		manifestDiff,
		prev,
		manifest,
		options.acceptDataLoss ?? false,
		dialect,
		diffOptions,
	);

	const allWarnings = [...warnings];
	if (options.zod === true) {
		const missingZod = zodPeerWarning(dirname(schemaPath));
		if (missingZod !== undefined) {
			allWarnings.push(missingZod);
		}
	}
	if (options.typebox === true) {
		const missingTypebox = typeboxPeerWarning(dirname(schemaPath));
		if (missingTypebox !== undefined) {
			allWarnings.push(missingTypebox);
		}
	}
	if (options.elysia === true) {
		const missingElysia = elysiaPeerWarning(dirname(schemaPath));
		if (missingElysia !== undefined) {
			allWarnings.push(missingElysia);
		}
	}

	// resolveMigrationSql already removes destructive changes the flag can emit.
	// Enum value edits and unsafe casts stay in `blocked`. While any remain,
	// withhold SQL and the snapshot so the next generate still sees the diff.
	const migrationBlocked = blocked.length > 0;
	const migrationSql = migrationBlocked ? [] : sql;

	return {
		manifest,
		prev,
		manifestDiff,
		dialect,
		schemaChanged,
		sql,
		blocked,
		migrationSql,
		migrationBlocked,
		warnings: allWarnings,
	};
}

/**
 * Preview the migration SQL for a schema file without writing any files.
 *
 * Computes exactly what `generateFromSchema` would write to `migration.sql`
 * (same snapshot diff, same `--accept-data-loss` handling) but never writes
 * client files, snapshots, or migrations — and never requires `--name`.
 *
 * @param schemaPath - Path to `schema.ts`.
 * @param outDir - Output directory from config `out` (only read).
 */
export async function previewMigrationSql(
	schemaPath: string,
	outDir: string,
	options: PreviewMigrationOptions = {},
): Promise<PreviewMigrationResult> {
	try {
		const preview = await computeMigrationPreview(
			schemaPath,
			outDir,
			options,
		);
		const warnings = [...preview.warnings];
		if (preview.migrationBlocked) {
			warnings.push(...formatDestructiveWarnings(preview.blocked));
			if (
				!(options.acceptDataLoss ?? false) &&
				preview.blocked.some(
					(change) => !isManualDestructiveChange(change.kind),
				)
			) {
				warnings.push(
					"Destructive schema changes are excluded from this preview. Re-run with --accept-data-loss to include them.",
				);
			}
		}
		return {
			manifest: preview.manifest,
			schemaChanged: preview.schemaChanged,
			sql: preview.migrationSql,
			blocked: preview.blocked,
			destructiveBlocked: preview.migrationBlocked,
			warnings,
		};
	} catch (err) {
		if (err instanceof NeoOrmSchemaError) {
			throw err;
		}
		throw schemaCompileError(
			schemaPath,
			err instanceof Error ? err.message : String(err),
			err,
		);
	}
}

/**
 * Generate client, models, and migration SQL from a schema file.
 *
 * @param schemaPath - Path to `schema.ts`.
 * @param outDir - Output directory from config `out`.
 */
export async function generateFromSchema(
	schemaPath: string,
	outDir: string,
	options: GenerateOptions = {},
): Promise<GenerateResult> {
	try {
		return await generateFromSchemaInner(schemaPath, outDir, options);
	} catch (err) {
		if (err instanceof NeoOrmSchemaError) {
			throw err;
		}
		throw schemaCompileError(
			schemaPath,
			err instanceof Error ? err.message : String(err),
			err,
		);
	}
}

async function generateFromSchemaInner(
	schemaPath: string,
	outDir: string,
	options: GenerateOptions = {},
): Promise<GenerateResult> {
	const preview = await computeMigrationPreview(schemaPath, outDir, options);
	const {
		manifest,
		prev,
		manifestDiff,
		dialect,
		schemaChanged,
		blocked,
		migrationSql,
		migrationBlocked,
	} = preview;
	const allWarnings = [...preview.warnings];

	if (migrationSql.length > 0) {
		const rawName = options.name?.trim();
		if (!rawName) {
			throw missingMigrationNameError();
		}
		// Validate before any files are written.
		sanitizeMigrationName(rawName);
	}

	const { migrationName, warnings: downWarnings } = await writeGeneratedFiles(
		outDir,
		manifest,
		migrationSql,
		schemaPath,
		prev,
		dialect,
		{
			updateSnapshot: !migrationBlocked,
			...(options.name ? { name: options.name } : {}),
			...(options.zod === true ? { zod: true } : {}),
			...(options.typebox === true ? { typebox: true } : {}),
			...(options.elysia === true ? { elysia: true } : {}),
			...(options.renames ? { renames: options.renames } : {}),
		},
	);

	allWarnings.push(...downWarnings);

	const summary = summarizeGenerateOutcome({
		prev,
		next: manifest,
		diff: manifestDiff,
		sql: migrationSql,
		blocked,
		schemaChanged,
		migrationName,
		acceptDataLoss: options.acceptDataLoss ?? false,
	});

	if (summary.status === "migration_blocked") {
		allWarnings.push(...formatDestructiveWarnings(blocked));
		if (
			!(options.acceptDataLoss ?? false) &&
			blocked.some((change) => !isManualDestructiveChange(change.kind))
		) {
			allWarnings.push(
				"Destructive schema changes were not written to a migration. Re-run with --accept-data-loss to include them.",
			);
		}
	}

	return {
		manifest,
		migrationName,
		schemaChanged,
		warnings: allWarnings,
		destructiveBlocked: migrationBlocked,
		summary,
	};
}
