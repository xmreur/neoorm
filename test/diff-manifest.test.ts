import { DatabaseSync } from "node:sqlite";
import {
	defineSchema,
	table as defineTable,
	enumType,
	fk,
	id,
	index,
	inet,
	text,
	timestamp,
	uuid,
} from "neoorm/schema";
import { describe, expect, it } from "vitest";
import {
	columnsEqual,
	diffManifest,
	explainNoMigrationSql,
	formatDestructiveWarnings,
	resolveMigrationSql,
} from "../src/codegen/diff-manifest.js";
import { schemaToManifest } from "../src/codegen/schema-to-manifest.js";
import { mariadbDialect } from "../src/dialect/mariadb.js";
import { mysqlDialect } from "../src/dialect/mysql.js";
import {
	applySchemaToManifest,
	postgresDialect,
} from "../src/dialect/postgres.js";
import { sqliteDialect } from "../src/dialect/sqlite.js";
import type {
	Manifest,
	ManifestColumn,
	ManifestTable,
} from "../src/dialect/types.js";
import { applySql } from "../src/migrate/runner.js";
import {
	type SqliteDatabaseLike,
	sqliteClient,
} from "../src/runtime/driver.js";
import { manifestTableFromRecord } from "./helpers/manifest.js";

function col(
	tsName: string,
	sqlName: string,
	overrides: Partial<ManifestColumn> = {},
): ManifestColumn {
	return {
		tsName,
		sqlName,
		kind: "text",
		nullable: true,
		unique: false,
		primary: false,
		defaultNow: false,
		...overrides,
	};
}

function table(
	accessor: string,
	sqlName: string,
	columns: ManifestColumn[],
	overrides: Partial<ManifestTable> = {},
): ManifestTable {
	return {
		accessor,
		sqlName,
		columns,
		relations: [],
		indexes: [],
		primaryKey: columns.filter((c) => c.primary).map((c) => c.sqlName),
		...overrides,
	};
}

function manifest(
	tables: Record<string, ManifestTable>,
	extensions?: string[],
): Manifest {
	return {
		version: 1,
		tables,
		manyToMany: [],
		...(extensions ? { extensions } : {}),
	};
}

describe("diffManifest", () => {
	it("generates initial migration with extensions and non-unique indexes", () => {
		const next = manifest(
			{
				users: table(
					"users",
					"users",
					[
						col("id", "id", {
							kind: "id",
							primary: true,
							nullable: false,
						}),
					],
					{
						indexes: [
							{
								name: "emailIdx",
								sqlName: "users_emailIdx_idx",
								columns: ["email"],
								unique: false,
							},
						],
					},
				),
			},
			["postgis"],
		);

		const { sql, isInitial, destructive } = diffManifest(null, next);
		expect(isInitial).toBe(true);
		expect(destructive).toEqual([]);
		expect(sql[0]).toBe('CREATE EXTENSION IF NOT EXISTS "postgis";');
		expect(sql.some((s) => s.includes('CREATE TABLE "users"'))).toBe(true);
		expect(
			sql.some((s) => s.includes('CREATE INDEX "users_emailIdx_idx"')),
		).toBe(true);
	});

	it("creates unique extras as UNIQUE INDEX so drops match", () => {
		const withUnique = manifest({
			posts: table(
				"posts",
				"posts",
				[
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("authorId", "author_id", {
						kind: "fk",
						nullable: false,
						fkTarget: "users.id",
					}),
					col("title", "title", { kind: "text", nullable: false }),
				],
				{
					indexes: [
						{
							name: "author_id_title",
							sqlName: "posts_author_id_title_key",
							columns: ["author_id", "title"],
							unique: true,
						},
					],
				},
			),
		});
		const withoutUnique = manifest({
			posts: table("posts", "posts", [
				col("id", "id", {
					kind: "id",
					primary: true,
					nullable: false,
				}),
				col("authorId", "author_id", {
					kind: "fk",
					nullable: false,
					fkTarget: "users.id",
				}),
				col("title", "title", { kind: "text", nullable: false }),
			]),
		});

		const initial = diffManifest(null, withUnique);
		expect(
			initial.sql.some((s) =>
				s.includes(
					'CREATE UNIQUE INDEX "posts_author_id_title_key" ON "posts" ("author_id", "title")',
				),
			),
		).toBe(true);
		expect(
			initial.sql.some(
				(s) => s.includes("CREATE TABLE") && s.includes("UNIQUE ("),
			),
		).toBe(false);

		const added = diffManifest(withoutUnique, withUnique);
		expect(
			added.sql.some((s) =>
				s.includes(
					'CREATE UNIQUE INDEX "posts_author_id_title_key" ON "posts" ("author_id", "title")',
				),
			),
		).toBe(true);

		const dropped = diffManifest(withUnique, withoutUnique);
		expect(dropped.sql).toContain(
			'DROP INDEX IF EXISTS "posts_author_id_title_key";',
		);
		expect(dropped.sql.some((s) => s.includes("DROP CONSTRAINT"))).toBe(
			false,
		);
	});

	it("creates all tables before adding foreign keys", () => {
		const postsThenUsers = manifest({
			posts: table("posts", "posts", [
				col("id", "id", {
					kind: "id",
					primary: true,
					nullable: false,
				}),
				col("authorId", "author_id", {
					kind: "fk",
					nullable: false,
					fkTarget: "users.id",
				}),
			]),
			users: table("users", "users", [
				col("id", "id", {
					kind: "id",
					primary: true,
					nullable: false,
				}),
			]),
		});

		const initial = diffManifest(null, postsThenUsers, postgresDialect);
		const createPosts = initial.sql.findIndex((s) =>
			s.includes('CREATE TABLE "posts"'),
		);
		const createUsers = initial.sql.findIndex((s) =>
			s.includes('CREATE TABLE "users"'),
		);
		const addFk = initial.sql.findIndex(
			(s) => s.includes("ADD CONSTRAINT") && s.includes("FOREIGN KEY"),
		);
		expect(createPosts).toBeGreaterThanOrEqual(0);
		expect(createUsers).toBeGreaterThanOrEqual(0);
		expect(addFk).toBeGreaterThan(createPosts);
		expect(addFk).toBeGreaterThan(createUsers);
		expect(initial.sql[createPosts]).not.toContain("FOREIGN KEY");
		expect(initial.sql[createUsers]).not.toContain("FOREIGN KEY");
		expect(initial.sql[addFk]).toContain(
			'ALTER TABLE "posts" ADD CONSTRAINT "posts_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "users"("id")',
		);

		const sqliteInitial = diffManifest(null, postsThenUsers, sqliteDialect);
		const sqliteCreatePosts = sqliteInitial.sql.find((s) =>
			s.includes('CREATE TABLE "posts"'),
		);
		expect(sqliteCreatePosts).toContain("FOREIGN KEY");
		expect(
			sqliteInitial.sql.some(
				(s) =>
					s.includes("ADD CONSTRAINT") && s.includes("FOREIGN KEY"),
			),
		).toBe(false);

		const prev = manifest({
			tags: table("tags", "tags", [
				col("id", "id", {
					kind: "id",
					primary: true,
					nullable: false,
				}),
			]),
		});
		const incremental = diffManifest(
			prev,
			manifest({
				...postsThenUsers.tables,
				tags: manifestTableFromRecord(prev.tables, "tags"),
			}),
			postgresDialect,
		);
		const incCreatePosts = incremental.sql.findIndex((s) =>
			s.includes('CREATE TABLE "posts"'),
		);
		const incCreateUsers = incremental.sql.findIndex((s) =>
			s.includes('CREATE TABLE "users"'),
		);
		const incAddFk = incremental.sql.findIndex(
			(s) => s.includes("ADD CONSTRAINT") && s.includes("FOREIGN KEY"),
		);
		expect(incAddFk).toBeGreaterThan(incCreatePosts);
		expect(incAddFk).toBeGreaterThan(incCreateUsers);
	});

	it("creates newly referenced tables before adding foreign keys from altered tables", () => {
		const prevPg = schemaToManifest(
			defineSchema({
				users: defineTable({
					id: uuid().primary(),
				}),
				sessions: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().index().onDelete("cascade"),
					tokenHash: text().notNull().unique(),
					expiresAt: timestamp().notNull().index(),
					createdAt: timestamp().notNull().defaultNow(),
					lastUsedAt: timestamp().notNull().defaultNow(),
					revokedAt: timestamp().hidden(),
				}),
			}),
		);
		const nextPg = schemaToManifest(
			defineSchema({
				users: defineTable({
					id: uuid().primary(),
				}),
				sessions: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().index().onDelete("cascade"),
					tokenHash: text().notNull().unique(),
					expiresAt: timestamp().notNull().index(),
					createdAt: timestamp().notNull().defaultNow(),
					lastUsedAt: timestamp().notNull().defaultNow(),
					revokedAt: timestamp().hidden(),
					deviceId: fk("devices").unique(),
					ipAddress: inet(),
					countryCode: text().maxLength(4),
					city: text().maxLength(100),
				}),
				devices: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().onDelete("cascade"),
					deviceName: text().maxLength(100),
					deviceType: text().maxLength(30),
					manufactured: text().maxLength(50),
					model: text().maxLength(100),
					osName: text().maxLength(50),
					osVersion: text().maxLength(50),
					appVersion: text().maxLength(30),
					createdAt: timestamp().notNull().defaultNow(),
					lastSeenAt: timestamp().notNull().defaultNow(),
				}),
			}),
		);

		const pgDiff = diffManifest(prevPg, nextPg, postgresDialect);
		const pgAddDeviceCol = pgDiff.sql.findIndex((s) =>
			s.includes('ALTER TABLE "sessions" ADD COLUMN "device_id"'),
		);
		const pgCreateDevices = pgDiff.sql.findIndex((s) =>
			s.includes('CREATE TABLE "devices"'),
		);
		const pgAddSessionFk = pgDiff.sql.findIndex((s) =>
			s.includes(
				'ALTER TABLE "sessions" ADD CONSTRAINT "sessions_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id")',
			),
		);
		const pgAddDeviceFk = pgDiff.sql.findIndex((s) =>
			s.includes(
				'ALTER TABLE "devices" ADD CONSTRAINT "devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE',
			),
		);
		expect(pgAddDeviceCol).toBeGreaterThanOrEqual(0);
		expect(pgCreateDevices).toBeGreaterThanOrEqual(0);
		expect(pgAddSessionFk).toBeGreaterThan(pgAddDeviceCol);
		expect(pgAddSessionFk).toBeGreaterThan(pgCreateDevices);
		expect(pgAddDeviceFk).toBeGreaterThan(pgCreateDevices);

		const prevCrossDialect = schemaToManifest(
			defineSchema({
				users: defineTable({
					id: uuid().primary(),
				}),
				sessions: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().onDelete("cascade"),
				}),
			}),
		);
		const nextCrossDialect = schemaToManifest(
			defineSchema({
				users: defineTable({
					id: uuid().primary(),
				}),
				sessions: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().onDelete("cascade"),
					deviceId: fk("devices").unique(),
					countryCode: text().maxLength(4),
				}),
				devices: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().onDelete("cascade"),
					deviceName: text().maxLength(100),
				}),
			}),
		);

		for (const dialect of [mysqlDialect, mariadbDialect]) {
			const diff = diffManifest(
				prevCrossDialect,
				nextCrossDialect,
				dialect,
			);
			const addCol = diff.sql.findIndex((s) =>
				s.includes("ALTER TABLE `sessions` ADD COLUMN `device_id`"),
			);
			const createDevices = diff.sql.findIndex((s) =>
				s.includes("CREATE TABLE `devices`"),
			);
			const addSessionFk = diff.sql.findIndex((s) =>
				s.includes(
					"ALTER TABLE `sessions` ADD CONSTRAINT `sessions_device_id_fkey` FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`)",
				),
			);
			const addDeviceFk = diff.sql.findIndex((s) =>
				s.includes(
					"ALTER TABLE `devices` ADD CONSTRAINT `devices_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE",
				),
			);
			expect(addCol).toBeGreaterThanOrEqual(0);
			expect(createDevices).toBeGreaterThanOrEqual(0);
			expect(addSessionFk).toBeGreaterThan(addCol);
			expect(addSessionFk).toBeGreaterThan(createDevices);
			expect(addDeviceFk).toBeGreaterThan(createDevices);
		}
	});

	it("defers composite foreign keys from altered tables until newly created tables exist", () => {
		const prev = manifest({
			memberships: table("memberships", "memberships", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest({
			memberships: table(
				"memberships",
				"memberships",
				[
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("tenantId", "tenant_id", { kind: "id" }),
					col("orgId", "org_id", { kind: "id" }),
				],
				{
					foreignKeys: [
						{
							name: "memberships_org_fkey",
							columns: ["tenant_id", "org_id"],
							targetTable: "orgs",
							targetColumns: ["tenant_id", "id"],
						},
					],
				},
			),
			orgs: table(
				"orgs",
				"orgs",
				[
					col("tenantId", "tenant_id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
				],
				{ primaryKey: ["tenant_id", "id"] },
			),
		});

		const { sql } = diffManifest(prev, next, postgresDialect);
		const createOrgs = sql.findIndex((s) =>
			s.includes('CREATE TABLE "orgs"'),
		);
		const addFk = sql.findIndex((s) =>
			s.includes('ADD CONSTRAINT "memberships_org_fkey"'),
		);
		expect(createOrgs).toBeGreaterThanOrEqual(0);
		expect(addFk).toBeGreaterThan(createOrgs);
	});

	it("drops old FKs before dropping removed tables and creates new tables before adding new FKs", () => {
		const prev = manifest({
			oldDevices: table("oldDevices", "old_devices", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
				}),
			]),
			sessions: table("sessions", "sessions", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
				}),
				col("deviceId", "device_id", {
					kind: "fk",
					fkTarget: "old_devices.id",
					fkConstraintName: "sessions_device_id_fkey",
				}),
			]),
		});
		const next = manifest({
			sessions: table("sessions", "sessions", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
				}),
				col("deviceId", "device_id", {
					kind: "fk",
					fkTarget: "devices.id",
					fkConstraintName: "sessions_device_id_fkey",
				}),
			]),
			devices: table("devices", "devices", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
				}),
			]),
		});

		for (const dialect of [postgresDialect, mysqlDialect, mariadbDialect]) {
			const { sql } = diffManifest(prev, next, dialect);
			const dropFk = sql.findIndex(
				(s) =>
					s.includes("sessions_device_id_fkey") &&
					(s.includes("DROP CONSTRAINT") ||
						s.includes("DROP FOREIGN KEY")),
			);
			const dropOld = sql.findIndex(
				(s) => s.includes("DROP TABLE") && s.includes("old_devices"),
			);
			const createNew = sql.findIndex(
				(s) => s.includes("CREATE TABLE") && s.includes("devices"),
			);
			const addFk = sql.findIndex(
				(s) =>
					s.includes("ADD CONSTRAINT") &&
					s.includes("sessions_device_id_fkey") &&
					s.includes("devices"),
			);
			expect(dropFk).toBeGreaterThanOrEqual(0);
			expect(dropOld).toBeGreaterThan(dropFk);
			expect(createNew).toBeGreaterThan(dropOld);
			expect(addFk).toBeGreaterThan(createNew);
		}
	});

	it("drops removed child tables before dropping referenced columns on surviving parent tables", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("code", "code", { unique: true }),
			]),
			legacyOrders: table("legacyOrders", "legacy_orders", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("userCode", "user_code", {
					kind: "fk",
					fkTarget: "users.code",
				}),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});

		const { sql } = diffManifest(prev, next, postgresDialect);
		const dropLegacy = sql.findIndex((s) =>
			s.includes('DROP TABLE "legacy_orders"'),
		);
		const dropCode = sql.findIndex((s) =>
			s.includes('ALTER TABLE "users" DROP COLUMN "code"'),
		);
		expect(dropLegacy).toBeGreaterThanOrEqual(0);
		expect(dropCode).toBeGreaterThan(dropLegacy);
	});

	it("defers FKs referencing tables renamed or given unique columns later in the manifest", () => {
		const prev = manifest({
			invites: table("invites", "invites", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
			accounts: table("accounts", "accounts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest({
			invites: table("invites", "invites", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("userEmail", "user_email", {
					kind: "fk",
					fkTarget: "users.email",
				}),
			]),
			accounts: table("accounts", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("email", "email", { unique: true }),
			]),
		});

		const { sql } = diffManifest(prev, next, postgresDialect);
		const renameTable = sql.findIndex((s) =>
			s.includes('ALTER TABLE "accounts" RENAME TO "users"'),
		);
		const addEmail = sql.findIndex((s) =>
			s.includes('ALTER TABLE "users" ADD COLUMN "email"'),
		);
		const addInviteFk = sql.findIndex((s) =>
			s.includes(
				'ALTER TABLE "invites" ADD CONSTRAINT "invites_user_email_fkey" FOREIGN KEY ("user_email") REFERENCES "users"("email")',
			),
		);
		expect(renameTable).toBeGreaterThanOrEqual(0);
		expect(addEmail).toBeGreaterThan(renameTable);
		expect(addInviteFk).toBeGreaterThan(addEmail);
	});

	it("handles mutual foreign keys between an altered table and a newly created table", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("primaryDeviceId", "primary_device_id", {
					kind: "fk",
					fkTarget: "devices.id",
				}),
			]),
			devices: table("devices", "devices", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("userId", "user_id", {
					kind: "fk",
					fkTarget: "users.id",
					nullable: false,
				}),
			]),
		});

		const { sql } = diffManifest(prev, next, postgresDialect);
		const addPrimaryDeviceCol = sql.findIndex((s) =>
			s.includes('ALTER TABLE "users" ADD COLUMN "primary_device_id"'),
		);
		const createDevices = sql.findIndex((s) =>
			s.includes('CREATE TABLE "devices"'),
		);
		const addUserFk = sql.findIndex((s) =>
			s.includes('ALTER TABLE "users" ADD CONSTRAINT'),
		);
		const addDeviceFk = sql.findIndex((s) =>
			s.includes('ALTER TABLE "devices" ADD CONSTRAINT'),
		);
		expect(addPrimaryDeviceCol).toBeGreaterThanOrEqual(0);
		expect(createDevices).toBeGreaterThanOrEqual(0);
		expect(addUserFk).toBeGreaterThan(addPrimaryDeviceCol);
		expect(addUserFk).toBeGreaterThan(createDevices);
		expect(addDeviceFk).toBeGreaterThan(createDevices);
	});

	it("preserves phased FK ordering in resolveMigrationSql and executes cleanly on SQLite", async () => {
		const prev = schemaToManifest(
			defineSchema({
				users: defineTable({
					id: uuid().primary(),
					legacy: text(),
				}),
				sessions: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().onDelete("cascade"),
				}),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				users: defineTable({
					id: uuid().primary(),
				}),
				sessions: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().onDelete("cascade"),
					deviceId: fk("devices").unique(),
				}),
				devices: defineTable({
					id: uuid().primary(),
					userId: fk("users").notNull().onDelete("cascade"),
				}),
			}),
		);

		const pgDiff = diffManifest(prev, next, postgresDialect);
		for (const acceptDataLoss of [false, true]) {
			const resolved = resolveMigrationSql(
				pgDiff,
				prev,
				next,
				acceptDataLoss,
				postgresDialect,
			);
			const createDevices = resolved.sql.findIndex((s) =>
				s.includes('CREATE TABLE "devices"'),
			);
			const addSessionFk = resolved.sql.findIndex((s) =>
				s.includes('ADD CONSTRAINT "sessions_device_id_fkey"'),
			);
			expect(createDevices).toBeGreaterThanOrEqual(0);
			expect(addSessionFk).toBeGreaterThan(createDevices);
		}

		const db = new DatabaseSync(":memory:");
		const client = sqliteClient(db as unknown as SqliteDatabaseLike);
		try {
			await client.query("PRAGMA foreign_keys = ON");
			const initial = diffManifest(null, prev, sqliteDialect);
			await applySql(client, initial.sql, {}, sqliteDialect);
			await client.query('INSERT INTO "users" ("id") VALUES ($1)', [
				"u-1",
			]);
			await client.query(
				'INSERT INTO "sessions" ("id", "user_id") VALUES ($1, $2)',
				["s-1", "u-1"],
			);

			const incremental = diffManifest(prev, next, sqliteDialect);
			await applySql(client, incremental.sql, {}, sqliteDialect);

			await expect(
				client.query(
					'INSERT INTO "sessions" ("id", "user_id", "device_id") VALUES ($1, $2, $3)',
					["s-2", "u-1", "missing-device"],
				),
			).rejects.toThrow();

			await client.query(
				'INSERT INTO "devices" ("id", "user_id") VALUES ($1, $2)',
				["d-1", "u-1"],
			);
			await client.query(
				'INSERT INTO "sessions" ("id", "user_id", "device_id") VALUES ($1, $2, $3)',
				["s-2", "u-1", "d-1"],
			);
		} finally {
			await client.close();
		}
	});

	it("detects new tables", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest({
			...prev.tables,
			posts: table("posts", "posts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});

		const { sql } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes('CREATE TABLE "posts"'))).toBe(true);
	});

	it("detects dropped tables as destructive", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
			posts: table("posts", "posts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest({
			users: manifestTableFromRecord(prev.tables, "users"),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes('DROP TABLE "posts"'))).toBe(true);
		expect(destructive.some((d) => d.kind === "drop_table")).toBe(true);
	});

	it("renames a table when the accessor stays and the SQL name is unique", () => {
		const columns = [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
		];
		const prev = manifest({
			users: table("users", "users", columns),
		});
		const next = manifest({
			users: table("users", "accounts", columns),
		});

		const diff = diffManifest(prev, next);
		expect(diff.sql).toEqual(['ALTER TABLE "users" RENAME TO "accounts";']);
		expect(diff.destructive).toEqual([]);
		expect(diff.sql.some((s) => s.includes("DROP TABLE"))).toBe(false);
		expect(diff.sql.some((s) => s.includes("CREATE TABLE"))).toBe(false);

		const resolved = resolveMigrationSql(diff, prev, next, false);
		expect(resolved.sql).toEqual(diff.sql);
		expect(resolved.blocked).toEqual([]);

		const reversed = diffManifest(next, prev);
		expect(reversed.sql).toEqual([
			'ALTER TABLE "accounts" RENAME TO "users";',
		]);
	});

	it("renames an index when a table rename changes its SQL name", () => {
		const columns = {
			id: id(),
			title: text().notNull(),
		};
		const prev = schemaToManifest(
			defineSchema({
				posts: defineTable("posts", columns, (t) => [index(t.title)]),
			}),
		);
		const next = schemaToManifest(
			defineSchema({
				posts: defineTable("articles", columns, (t) => [
					index(t.title),
				]),
			}),
		);

		expect(diffManifest(prev, next).sql).toEqual([
			'ALTER TABLE "posts" RENAME TO "articles";',
			'ALTER INDEX "posts_title_idx" RENAME TO "articles_title_idx";',
		]);
		expect(diffManifest(prev, next, mysqlDialect).sql).toEqual([
			"ALTER TABLE `posts` RENAME TO `articles`;",
			"ALTER TABLE `articles` RENAME INDEX `posts_title_idx` TO `articles_title_idx`;",
		]);
		expect(diffManifest(prev, next, sqliteDialect).sql).toEqual([
			'ALTER TABLE "posts" RENAME TO "articles";',
			'DROP INDEX IF EXISTS "posts_title_idx";',
			'CREATE INDEX "articles_title_idx" ON "articles" ("title");',
		]);
	});

	it("drops and recreates an index when the shape changes", () => {
		const columns = [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
			col("title", "title", { nullable: false }),
			col("body", "body", { nullable: false }),
		];
		const prev = manifest({
			posts: table("posts", "posts", columns, {
				indexes: [
					{
						name: "title",
						sqlName: "posts_title_idx",
						columns: ["title"],
						unique: false,
					},
				],
			}),
		});
		const next = manifest({
			posts: table("posts", "articles", columns, {
				indexes: [
					{
						name: "body",
						sqlName: "articles_body_idx",
						columns: ["body"],
						unique: false,
					},
				],
			}),
		});

		const { sql } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes("RENAME INDEX"))).toBe(false);
		expect(
			sql.some((s) =>
				s.includes('DROP INDEX IF EXISTS "posts_title_idx"'),
			),
		).toBe(true);
		expect(
			sql.some((s) =>
				s.includes('CREATE INDEX "articles_body_idx" ON "articles"'),
			),
		).toBe(true);
	});

	it("applies column changes to the new table name after a rename", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest({
			users: table("users", "accounts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", {}),
			]),
		});

		const { sql } = diffManifest(prev, next);
		const renameAt = sql.findIndex((s) => s.includes("RENAME TO"));
		const addAt = sql.findIndex((s) => s.includes("ADD COLUMN"));
		expect(renameAt).toBeGreaterThanOrEqual(0);
		expect(addAt).toBeGreaterThan(renameAt);
		expect(sql[addAt]).toContain('"accounts"');
	});

	it("keeps foreign keys that point at a renamed table", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
			posts: table("posts", "posts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("authorId", "author_id", {
					kind: "fk",
					fkTarget: "users.id",
					nullable: false,
				}),
			]),
		});
		const next = manifest({
			users: table("users", "accounts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
			posts: table("posts", "posts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("authorId", "author_id", {
					kind: "fk",
					fkTarget: "accounts.id",
					nullable: false,
				}),
			]),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(sql).toEqual(['ALTER TABLE "users" RENAME TO "accounts";']);
		expect(destructive.some((change) => change.kind === "drop_fk")).toBe(
			false,
		);
	});

	it("does not rename when the next SQL name is already taken", () => {
		const columns = [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
		];
		const prev = manifest({
			users: table("users", "users", columns),
			accounts: table("accounts", "accounts", columns),
		});
		const next = manifest({
			users: table("users", "accounts", columns),
			accounts: table("accounts", "accounts", columns),
		});

		const { sql } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes("RENAME TO"))).toBe(false);
		expect(sql.some((s) => s.includes('DROP TABLE "users"'))).toBe(true);
	});

	it("keeps a table when only the accessor changes", () => {
		const columns = [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
		];
		const prev = manifest({
			users: table("users", "users", columns),
		});
		const next = manifest({
			accounts: table("accounts", "users", columns),
		});

		const { sql } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes("DROP TABLE"))).toBe(false);
		expect(sql.some((s) => s.includes("CREATE TABLE"))).toBe(false);
		expect(sql.some((s) => s.includes("RENAME TO"))).toBe(false);
	});

	it("quotes a table rename for SQLite and MySQL", () => {
		const columns = [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
		];
		const prev = manifest({
			users: table("users", "users", columns),
		});
		const next = manifest({
			users: table("users", "accounts", columns),
		});

		expect(diffManifest(prev, next, sqliteDialect).sql).toEqual([
			'ALTER TABLE "users" RENAME TO "accounts";',
		]);
		expect(diffManifest(prev, next, mysqlDialect).sql).toEqual([
			"ALTER TABLE `users` RENAME TO `accounts`;",
		]);
	});

	it("copies a SQLite rebuild from the old table name", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", { nullable: true }),
			]),
		});
		const next = manifest({
			users: table("users", "accounts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", { nullable: false }),
			]),
		});

		const { sql } = diffManifest(prev, next, sqliteDialect);
		expect(sql.some((s) => s.includes('FROM "users"'))).toBe(true);
		expect(sql.some((s) => s.includes('FROM "accounts"'))).toBe(false);
		expect(sql.some((s) => s.includes('RENAME TO "accounts"'))).toBe(true);
	});

	it("qualifies the source when renaming inside a non-public schema", () => {
		const columns = [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
		];
		const prev = manifest({
			users: table("users", "users", columns, { schemaName: "tenant" }),
		});
		const next = manifest({
			users: table("users", "accounts", columns, {
				schemaName: "tenant",
			}),
		});

		expect(diffManifest(prev, next).sql).toContain(
			'ALTER TABLE "tenant"."users" RENAME TO "accounts";',
		);
	});

	it("moves a table when its schema changes", () => {
		const columns = [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
		];
		const prev = manifest({
			users: table("users", "users", columns),
		});
		const next = manifest({
			users: table("users", "users", columns, { schemaName: "app" }),
		});

		expect(diffManifest(prev, next).sql).toEqual([
			'CREATE SCHEMA IF NOT EXISTS "app";',
			'ALTER TABLE "public"."users" SET SCHEMA "app";',
		]);
	});

	it("schema-qualifies index and enum DDL outside public", () => {
		const columns = {
			id: id(),
			title: text().notNull(),
			status: enumType(["draft", "published"]),
		};
		const prev = applySchemaToManifest(
			schemaToManifest(
				defineSchema({
					posts: defineTable(columns, (t) => [index(t.title)]),
				}),
				undefined,
				{ enumMode: "native" },
			),
			"app",
		);
		const next = applySchemaToManifest(
			schemaToManifest(
				defineSchema({
					posts: defineTable({
						id: id(),
						status: enumType(["draft", "published"]),
					}),
				}),
				undefined,
				{ enumMode: "native" },
			),
			"app",
		);

		const created = diffManifest(null, prev).sql.join("\n");
		expect(created).toContain(
			"CREATE TYPE \"app\".\"posts_status\" AS ENUM ('draft', 'published');",
		);
		expect(created).toContain('"status" "app"."posts_status"');

		const { sql } = diffManifest(prev, next);
		expect(sql).toContain('DROP INDEX IF EXISTS "app"."posts_title_idx";');
	});

	it("moves an existing enum type with the schema", () => {
		const source = defineSchema({
			posts: defineTable({
				id: id(),
				status: enumType(["draft", "published"]),
			}),
		});
		const prev = schemaToManifest(source, undefined, {
			enumMode: "native",
		});
		const next = applySchemaToManifest(prev, "app");

		const sql = diffManifest(prev, next).sql;
		expect(sql).toContain(
			'ALTER TYPE "public"."posts_status" SET SCHEMA "app";',
		);
		expect(sql).toContain('ALTER TABLE "public"."posts" SET SCHEMA "app";');
	});

	it("detects add column, drop column, and rename column", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("emailAddress", "email_address", { nullable: false }),
				col("legacy", "legacy", {}),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("emailAddress", "email", { nullable: false }),
				col("name", "name", {}),
			]),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(
			sql.some((s) =>
				s.includes('RENAME COLUMN "email_address" TO "email"'),
			),
		).toBe(true);
		expect(sql.some((s) => s.includes('ADD COLUMN "name"'))).toBe(true);
		expect(sql.some((s) => s.includes('DROP COLUMN "legacy"'))).toBe(true);
		expect(destructive.some((d) => d.kind === "drop_column")).toBe(true);
	});

	it("detects nullability and default changes", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", { nullable: true }),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", { nullable: false, defaultValue: "anon" }),
			]),
		});

		const { sql } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes("SET NOT NULL"))).toBe(true);
		expect(sql.some((s) => s.includes("SET DEFAULT 'anon'"))).toBe(true);
	});

	it("detects column type changes as destructive", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("age", "age", { kind: "text" }),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("age", "age", { kind: "int" }),
			]),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes('ALTER COLUMN "age" TYPE'))).toBe(
			true,
		);
		expect(destructive).toEqual([]);
	});

	it("detects index add and drop", () => {
		const prev = manifest({
			users: table(
				"users",
				"users",
				[
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("email", "email", {}),
				],
				{
					indexes: [
						{
							name: "emailIdx",
							sqlName: "users_emailIdx_idx",
							columns: ["email"],
							unique: false,
						},
					],
				},
			),
		});
		const next = manifest({
			users: table(
				"users",
				"users",
				[
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("email", "email", {}),
					col("name", "name", {}),
				],
				{
					indexes: [
						{
							name: "nameIdx",
							sqlName: "users_nameIdx_idx",
							columns: ["name"],
							unique: false,
						},
					],
				},
			),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(
			sql.some((s) =>
				s.includes('DROP INDEX IF EXISTS "users_emailIdx_idx"'),
			),
		).toBe(true);
		expect(
			sql.some((s) => s.includes('CREATE INDEX "users_nameIdx_idx"')),
		).toBe(true);
		expect(destructive.some((d) => d.kind === "drop_index")).toBe(true);
	});

	it("recreates bloom indexes when WITH options change", () => {
		const columns = [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
			col("a", "a", {}),
			col("b", "b", {}),
		];
		const bloom = (withOptions?: { length?: number; cols?: number[] }) =>
			table("events", "events", columns, {
				indexes: [
					{
						name: "a_b",
						sqlName: "events_a_b_idx",
						columns: ["a", "b"],
						unique: false,
						using: "bloom",
						...(withOptions ? { with: withOptions } : {}),
					},
				],
			});
		const prev = manifest({ events: bloom({ length: 80, cols: [2, 2] }) });
		const next = manifest({ events: bloom({ length: 96, cols: [2, 2] }) });

		const { sql } = diffManifest(prev, next);
		expect(
			sql.some((s) =>
				s.includes('DROP INDEX IF EXISTS "events_a_b_idx"'),
			),
		).toBe(true);
		expect(
			sql.some((s) =>
				s.includes(
					'USING bloom ("a", "b") WITH (length = 96, col1 = 2, col2 = 2)',
				),
			),
		).toBe(true);

		const { sql: sameSql } = diffManifest(prev, prev);
		expect(sameSql.some((s) => s.includes("DROP INDEX"))).toBe(false);
	});

	it("detects foreign key add, drop, and change", () => {
		const users = table("users", "users", [
			col("id", "id", { kind: "id", primary: true, nullable: false }),
		]);
		const prev = manifest({
			users,
			posts: table("posts", "posts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("authorId", "author_id", {
					kind: "fk",
					fkTarget: "users.id",
					nullable: false,
					fkConstraintName: "posts_author_id_fkey",
				}),
			]),
		});
		const next = manifest({
			users,
			posts: table("posts", "posts", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("editorId", "editor_id", {
					kind: "fk",
					fkTarget: "users.id",
					nullable: true,
					onDelete: "cascade",
				}),
			]),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(
			sql.some((s) =>
				s.includes('DROP CONSTRAINT "posts_author_id_fkey"'),
			),
		).toBe(true);
		expect(sql.some((s) => s.includes('DROP COLUMN "author_id"'))).toBe(
			true,
		);
		expect(sql.some((s) => s.includes('ADD COLUMN "editor_id"'))).toBe(
			true,
		);
		expect(sql.some((s) => s.includes("ON DELETE CASCADE"))).toBe(true);
		expect(destructive.some((d) => d.kind === "drop_fk")).toBe(true);
	});

	it("matches indexes by sqlName when TS extra names differ (db push path)", () => {
		const prev = manifest({
			accounts: table(
				"accounts",
				"account",
				[
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("userId", "user_id", {}),
				],
				{
					indexes: [
						{
							name: "account_userIdIdx_idx",
							sqlName: "account_userIdIdx_idx",
							columns: ["user_id"],
							unique: false,
						},
					],
				},
			),
		});
		const next = manifest({
			accounts: table(
				"accounts",
				"account",
				[
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("userId", "user_id", {}),
				],
				{
					indexes: [
						{
							name: "userIdIdx",
							sqlName: "account_userIdIdx_idx",
							columns: ["user_id"],
							unique: false,
						},
					],
				},
			),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes("CREATE INDEX"))).toBe(false);
		expect(sql.some((s) => s.includes("DROP INDEX"))).toBe(false);
		expect(destructive).toEqual([]);
	});

	it("ignores uuid typeOptions and primary/nullable metadata mismatches", () => {
		const prev = manifest({
			courses: table("courses", "course", [
				col("id", "id", {
					kind: "uuid",
					nullable: false,
					primary: true,
				}),
			]),
		});
		const next = manifest({
			courses: table("courses", "course", [
				col("id", "id", {
					kind: "uuid",
					nullable: true,
					primary: true,
					typeOptions: { version: 7 },
				}),
			]),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(sql).toEqual([]);
		expect(destructive).toEqual([]);
	});

	it("does not drop unique constraint backing indexes when column.unique is set", () => {
		const prev = manifest({
			users: table(
				"users",
				"user",
				[
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("email", "email", { nullable: false, unique: true }),
				],
				{
					indexes: [
						{
							name: "user_email_key",
							sqlName: "user_email_key",
							columns: ["email"],
							unique: true,
						},
					],
				},
			),
		});
		const next = manifest({
			users: table(
				"users",
				"user",
				[
					col("id", "id", {
						kind: "id",
						primary: true,
						nullable: false,
					}),
					col("email", "email", { nullable: false, unique: true }),
				],
				{
					indexes: [
						{
							name: "emailIdx",
							sqlName: "user_emailIdx_idx",
							columns: ["email"],
							unique: false,
						},
					],
				},
			),
		});

		const { sql, destructive } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes("DROP INDEX"))).toBe(false);
		expect(destructive.some((d) => d.kind === "drop_index")).toBe(false);
	});

	it("aligns fk column types with referenced primary keys", () => {
		const prev = manifest({
			professors: table("professors", "professor", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
					storageSqlType: "UUID",
				}),
			]),
			workingHours: table("workingHours", "ProfessorWorkingHour", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
					storageSqlType: "UUID",
				}),
				col("professorId", "professor_id", {
					kind: "fk",
					nullable: false,
					fkTarget: "professor.id",
					storageSqlType: "TEXT",
				}),
			]),
		});
		const next = manifest({
			professors: table("professors", "professor", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
				}),
			]),
			workingHours: table("workingHours", "ProfessorWorkingHour", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
				}),
				col("professorId", "professor_id", {
					kind: "fk",
					nullable: false,
					fkTarget: "professor.id",
				}),
			]),
		});

		const { sql } = diffManifest(prev, next);
		expect(
			sql.some((s) =>
				s.includes(
					'ALTER TABLE "ProfessorWorkingHour" ALTER COLUMN "professor_id" TYPE UUID USING "professor_id"::uuid',
				),
			),
		).toBe(true);
		const professorIdAlterIndex = sql.findIndex((s) =>
			s.includes('ALTER COLUMN "professor_id" TYPE UUID'),
		);
		const fkAddIndex = sql.findIndex((s) =>
			s.includes("ProfessorWorkingHour_professor_id_fkey"),
		);
		if (fkAddIndex >= 0 && professorIdAlterIndex >= 0) {
			expect(professorIdAlterIndex).toBeLessThan(fkAddIndex);
		}
	});

	it("emits USING when changing text id columns to uuid", () => {
		const prev = manifest({
			professors: table("professors", "professor", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest({
			professors: table("professors", "professor", [
				col("id", "id", {
					kind: "uuid",
					primary: true,
					nullable: false,
				}),
			]),
		});

		const { sql } = diffManifest(prev, next);
		expect(sql.some((s) => s.includes('TYPE UUID USING "id"::uuid'))).toBe(
			true,
		);
	});

	it("adds new extensions on incremental migrations", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest(
			{ users: manifestTableFromRecord(prev.tables, "users") },
			["postgis"],
		);

		const { sql } = diffManifest(prev, next);
		expect(
			sql.some((s) =>
				s.includes('CREATE EXTENSION IF NOT EXISTS "postgis"'),
			),
		).toBe(true);
	});
});

describe("explainNoMigrationSql", () => {
	it("explains enumMode-only manifest changes", () => {
		const prev = manifest({}, []);
		prev.enumMode = "check";
		const next = manifest({}, []);
		next.enumMode = "native";
		const diff = diffManifest(prev, next);

		const reasons = explainNoMigrationSql(prev, next, diff);
		expect(reasons.some((r) => r.includes("enumMode changed"))).toBe(true);
	});
});

describe("resolveMigrationSql", () => {
	it("blocks destructive SQL unless acceptDataLoss is true", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("legacy", "legacy", {}),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});

		const diff = diffManifest(prev, next);
		const blocked = resolveMigrationSql(diff, prev, next, false);
		expect(blocked.sql.some((s) => s.includes("DROP COLUMN"))).toBe(false);
		expect(blocked.blocked.length).toBeGreaterThan(0);

		const allowed = resolveMigrationSql(diff, prev, next, true);
		expect(allowed.sql.some((s) => s.includes("DROP COLUMN"))).toBe(true);
		expect(allowed.blocked).toEqual([]);
	});

	it("blocks ADD COLUMN NOT NULL without a default, including with --accept-data-loss", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("bio", "bio", { nullable: false }),
			]),
		});

		const diff = diffManifest(prev, next);
		expect(diff.sql.some((s) => s.includes('ADD COLUMN "bio"'))).toBe(true);
		expect(diff.sql.some((s) => s.includes("NOT NULL"))).toBe(true);
		expect(
			diff.destructive.some(
				(change) => change.kind === "add_column_not_null",
			),
		).toBe(true);

		for (const accept of [false, true]) {
			const resolved = resolveMigrationSql(diff, prev, next, accept);
			expect(
				resolved.sql.some((s) => s.includes('ADD COLUMN "bio"')),
			).toBe(false);
			expect(
				resolved.blocked.some(
					(change) => change.kind === "add_column_not_null",
				),
			).toBe(true);
		}
	});

	it("allows ADD COLUMN NOT NULL when a default or serial fills existing rows", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
			]),
		});
		const withDefault = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("bio", "bio", { nullable: false, defaultValue: "x" }),
			]),
		});
		const withNow = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("createdAt", "created_at", {
					kind: "timestamp",
					nullable: false,
					defaultNow: true,
				}),
			]),
		});
		const withSerial = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("n", "n", { kind: "serial", nullable: false }),
			]),
		});

		for (const next of [withDefault, withNow, withSerial]) {
			const diff = diffManifest(prev, next);
			expect(
				diff.destructive.some(
					(change) => change.kind === "add_column_not_null",
				),
			).toBe(false);
			const resolved = resolveMigrationSql(diff, prev, next, false);
			expect(resolved.sql.some((s) => s.includes("ADD COLUMN"))).toBe(
				true,
			);
			expect(resolved.blocked).toEqual([]);
		}
	});

	it("backfills and allows SET NOT NULL when a default is present", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("status", "status", { nullable: true }),
				col("role", "role", { nullable: true, defaultValue: "user" }),
				col("verifiedAt", "verified_at", {
					kind: "timestamp",
					nullable: true,
				}),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("status", "status", {
					nullable: false,
					defaultValue: "active",
				}),
				col("role", "role", { nullable: false, defaultValue: "user" }),
				col("verifiedAt", "verified_at", {
					kind: "timestamp",
					nullable: false,
					defaultNow: true,
				}),
			]),
		});

		const diff = diffManifest(prev, next);
		expect(
			diff.destructive.some((change) => change.kind === "set_not_null"),
		).toBe(false);

		const updateStatus = diff.sql.indexOf(
			`UPDATE "users" SET "status" = 'active' WHERE "status" IS NULL;`,
		);
		const setStatusNotNull = diff.sql.indexOf(
			`ALTER TABLE "users" ALTER COLUMN "status" SET NOT NULL;`,
		);
		expect(updateStatus).toBeGreaterThanOrEqual(0);
		expect(setStatusNotNull).toBeGreaterThan(updateStatus);

		const updateRole = diff.sql.indexOf(
			`UPDATE "users" SET "role" = 'user' WHERE "role" IS NULL;`,
		);
		const setRoleNotNull = diff.sql.indexOf(
			`ALTER TABLE "users" ALTER COLUMN "role" SET NOT NULL;`,
		);
		expect(updateRole).toBeGreaterThanOrEqual(0);
		expect(setRoleNotNull).toBeGreaterThan(updateRole);

		const updateVerified = diff.sql.indexOf(
			`UPDATE "users" SET "verified_at" = NOW() WHERE "verified_at" IS NULL;`,
		);
		const setVerifiedNotNull = diff.sql.indexOf(
			`ALTER TABLE "users" ALTER COLUMN "verified_at" SET NOT NULL;`,
		);
		expect(updateVerified).toBeGreaterThanOrEqual(0);
		expect(setVerifiedNotNull).toBeGreaterThan(updateVerified);

		const safe = resolveMigrationSql(diff, prev, next, false);
		expect(safe.blocked).toEqual([]);
		expect(safe.sql).toEqual(diff.sql);

		// MySQL emits UPDATE before MODIFY COLUMN ... NOT NULL
		const mysqlDiff = diffManifest(prev, next, mysqlDialect);
		expect(mysqlDiff.destructive).toEqual([]);
		const mysqlUpdateStatus = mysqlDiff.sql.indexOf(
			"UPDATE `users` SET `status` = 'active' WHERE `status` IS NULL;",
		);
		const mysqlModifyStatus = mysqlDiff.sql.findIndex(
			(s) =>
				s.includes("MODIFY COLUMN `status`") && s.includes("NOT NULL"),
		);
		expect(mysqlUpdateStatus).toBeGreaterThanOrEqual(0);
		expect(mysqlModifyStatus).toBeGreaterThan(mysqlUpdateStatus);
	});

	it("backfills SET NOT NULL with a default during SQLite table rebuild", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("status", "status", { nullable: true }),
				col("role", "role", { nullable: true }),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("status", "status", {
					nullable: false,
					defaultValue: "active",
				}),
				col("role", "role", { nullable: false, defaultValue: "user" }),
			]),
		});

		const diff = diffManifest(prev, next, sqliteDialect);
		expect(diff.destructive).toEqual([]);
		const insertSql = diff.sql.find((s) =>
			s.startsWith('INSERT INTO "__neoorm_users_new"'),
		);
		expect(insertSql).toContain(`COALESCE("status", 'active')`);
		expect(insertSql).toContain(`COALESCE("role", 'user')`);

		const db = new DatabaseSync(":memory:");
		for (const sql of diffManifest(null, prev, sqliteDialect).sql) {
			db.exec(sql);
		}
		db.exec(
			`INSERT INTO "users" ("id", "status", "role") VALUES ('u1', NULL, NULL), ('u2', 'suspended', 'admin');`,
		);
		for (const sql of diff.sql) {
			db.exec(sql);
		}
		const rows = db
			.prepare(`SELECT "id", "status", "role" FROM "users" ORDER BY "id"`)
			.all();
		expect(rows).toEqual([
			{ id: "u1", status: "active", role: "user" },
			{ id: "u2", status: "suspended", role: "admin" },
		]);
		expect(() =>
			db.exec(
				`INSERT INTO "users" ("id", "status", "role") VALUES ('u3', NULL, 'user');`,
			),
		).toThrow();
		db.close();
	});

	it("blocks SET NOT NULL without a default and reports each column once", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("status", "status", { nullable: true }),
				col("role", "role", { nullable: true }),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("status", "status", { nullable: false }),
				col("role", "role", { nullable: false }),
			]),
		});

		const diff = diffManifest(prev, next);
		expect(diff.sql.some((s) => s.includes("SET NOT NULL"))).toBe(true);
		expect(
			diff.destructive.filter((change) => change.kind === "set_not_null"),
		).toHaveLength(2);
		const warnings = formatDestructiveWarnings(diff.destructive);
		expect(warnings).toHaveLength(2);
		expect(warnings[0]).toContain('"users"."status"');
		expect(warnings[1]).toContain('"users"."role"');

		for (const accept of [false, true]) {
			const resolved = resolveMigrationSql(diff, prev, next, accept);
			expect(resolved.sql.some((s) => s.includes("SET NOT NULL"))).toBe(
				false,
			);
			expect(
				resolved.blocked.some(
					(change) => change.kind === "set_not_null",
				),
			).toBe(true);
		}

		// SQLite deduplicates the table-rebuild warning
		const sqliteDiff = diffManifest(prev, next, sqliteDialect);
		expect(formatDestructiveWarnings(sqliteDiff.destructive)).toHaveLength(
			1,
		);
	});

	it("strips a SQLite rebuild that would copy nulls into a NOT NULL column", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", { nullable: true }),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", { nullable: false }),
			]),
		});

		const diff = diffManifest(prev, next, sqliteDialect);
		expect(diff.sql.some((s) => s.includes("__neoorm_users_new"))).toBe(
			true,
		);
		expect(
			diff.destructive.some((change) => change.kind === "set_not_null"),
		).toBe(true);
		const resolved = resolveMigrationSql(
			diff,
			prev,
			next,
			true,
			sqliteDialect,
		);
		expect(resolved.sql.some((s) => s.includes("__neoorm_users_new"))).toBe(
			false,
		);
		expect(
			resolved.blocked.some((change) => change.kind === "set_not_null"),
		).toBe(true);
	});

	it("keeps a MySQL type change nullable when SET NOT NULL is blocked", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", {
					kind: "text",
					nullable: true,
					typeOptions: { maxLength: 20 },
				}),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("name", "name", {
					kind: "text",
					nullable: false,
					typeOptions: { maxLength: 40 },
				}),
			]),
		});

		const diff = diffManifest(prev, next, mysqlDialect);
		const resolved = resolveMigrationSql(
			diff,
			prev,
			next,
			false,
			mysqlDialect,
		);
		const modify = resolved.sql.find((s) => s.includes("MODIFY COLUMN"));
		expect(modify).toBeDefined();
		expect(modify).toContain("NULL");
		expect(modify).not.toContain("NOT NULL");
		expect(
			resolved.blocked.some((change) => change.kind === "set_not_null"),
		).toBe(true);
	});

	it("drops check constraints with IF EXISTS when adding .check() later", () => {
		const prev = manifest({
			items: table("items", "items", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("price", "price", { kind: "int", nullable: false }),
			]),
		});
		const next = manifest({
			items: table("items", "items", [
				col("id", "id", { kind: "id", primary: true, nullable: false }),
				col("price", "price", {
					kind: "int",
					nullable: false,
					checkExpression: "price >= 0",
				}),
			]),
		});

		const { sql } = diffManifest(prev, next);
		expect(sql).toContain(
			'ALTER TABLE "items" DROP CONSTRAINT IF EXISTS "items_price_check";',
		);
		expect(sql).toContain(
			'ALTER TABLE "items" ADD CONSTRAINT "items_price_check" CHECK (price >= 0);',
		);
		expect(
			sql.some(
				(statement) =>
					statement.includes('DROP CONSTRAINT "items_price_check"') &&
					!statement.includes("IF EXISTS"),
			),
		).toBe(false);
	});

	it("diffs a primaryKey() change and keeps it manual", () => {
		const columns = [
			col("a", "a", { nullable: false }),
			col("b", "b", { nullable: false }),
			col("c", "c", { nullable: false }),
		];
		const prev = manifest({
			items: table("items", "items", columns, {
				primaryKey: ["a", "b"],
			}),
		});
		const next = manifest({
			items: table("items", "items", columns, {
				primaryKey: ["a", "c"],
			}),
		});

		const diff = diffManifest(prev, next);
		expect(diff.sql).toEqual([]);
		expect(diff.destructive.map((change) => change.kind)).toEqual([
			"alter_primary_key",
		]);
		expect(diff.destructive[0]?.detail).toContain("(a, b)");
		expect(diff.destructive[0]?.detail).toContain("(a, c)");

		const accepted = resolveMigrationSql(diff, prev, next, true);
		expect(accepted.sql).toEqual([]);
		expect(accepted.blocked.map((change) => change.kind)).toEqual([
			"alter_primary_key",
		]);
	});

	it("diffs a .primary() toggle as one manual primary key change", () => {
		const prev = manifest({
			users: table("users", "users", [
				col("id", "id", { nullable: false, primary: true }),
				col("email", "email", { nullable: false }),
			]),
		});
		const next = manifest({
			users: table("users", "users", [
				col("id", "id", { nullable: false }),
				col("email", "email", { nullable: false, primary: true }),
			]),
		});

		const diff = diffManifest(prev, next, postgresDialect);
		expect(diff.sql).toEqual([]);
		expect(diff.destructive).toHaveLength(1);
		expect(diff.destructive[0]?.kind).toBe("alter_primary_key");
		expect(diff.destructive[0]?.sql).toContain("id -> email");

		const mysql = diffManifest(prev, next, mysqlDialect);
		expect(mysql.sql.join("\n")).not.toContain("PRIMARY KEY");
		const accepted = resolveMigrationSql(
			mysql,
			prev,
			next,
			true,
			mysqlDialect,
		);
		expect(accepted.sql.join("\n")).not.toContain("PRIMARY KEY");
		expect(accepted.blocked.map((change) => change.kind)).toEqual([
			"alter_primary_key",
		]);
	});
});

describe("columnsEqual", () => {
	it("compares column definitions", () => {
		const a = col("name", "name", { kind: "text", nullable: false });
		const b = col("name", "name", { kind: "text", nullable: false });
		const c = col("name", "name", { kind: "int", nullable: false });
		expect(columnsEqual(a, b)).toBe(true);
		expect(columnsEqual(a, c)).toBe(false);
	});
});

describe("formatDestructiveWarnings", () => {
	it("formats data-loss warnings", () => {
		const warnings = formatDestructiveWarnings([
			{
				kind: "drop_column",
				table: "users",
				detail: 'Drop column "users"."legacy"',
				sql: 'ALTER TABLE "users" DROP COLUMN "legacy";',
			},
		]);
		expect(warnings[0]).toContain("irreversible data loss");
	});
});
