import { describe, expect, it } from "vitest";
import { emitModelsTs } from "../src/codegen/emit-models.js";
import { schemaToManifest } from "../src/codegen/schema-to-manifest.js";
import {
	bigint,
	decimal,
	defineSchema,
	fk,
	foreignKey,
	id,
	int,
	primaryKey,
	table,
	text,
} from "../src/schema/index.js";

describe("emitModelsTs", () => {
	it("wraps payload types with StripCapablePayload and hidden keys", () => {
		const schema = defineSchema({
			users: table({
				id: id(),
				email: text().notNull(),
				password: text().notNull().hidden(),
			}),
		});
		const models = emitModelsTs(schemaToManifest(schema));
		expect(models).toContain(
			'import type { StripCapablePayload } from "neoorm";',
		);
		expect(models).toContain(
			'export type UserPayload = StripCapablePayload<User, "password">;',
		);
	});

	it("keeps text().in() as string on the model", () => {
		const schema = defineSchema({
			users: table({
				id: id(),
				type: text()
					.notNull()
					.in(["email_verification", "password_reset"]),
			}),
		});
		const models = emitModelsTs(schemaToManifest(schema));
		expect(models).toContain("type: string;");
		expect(models).not.toContain("email_verification");
		expect(models).not.toContain("password_reset");
	});

	it("keeps numeric in() as the column's model type", () => {
		const schema = defineSchema({
			items: table({
				id: id(),
				code: int().notNull().in([200, 404]),
				amount: bigint().notNull().in([1n, 2n]),
				price: decimal().in(["1.50", "2"]),
			}),
		});
		const models = emitModelsTs(schemaToManifest(schema));
		expect(models).toContain("code: number;");
		expect(models).toContain("amount: bigint;");
		expect(models).toContain("price: string | null;");
		expect(models).not.toContain("200");
		expect(models).not.toContain("1.50");
	});

	it("marks only owned NOT NULL to-one relations as required", () => {
		const schema = defineSchema({
			users: table({
				id: id(),
				email: text().notNull(),
			}),
			sessions: table({
				id: id(),
				userId: fk("users").notNull(),
				impersonatorId: fk("users")
					.as("impersonator")
					.inverse("impersonatedSessions"),
			}),
			profiles: table({
				userId: fk("users").primary().unique(),
				bio: text(),
			}),
			nodes: table({
				id: id(),
				parentId: fk("nodes")
					.notNull()
					.unique()
					.as("parent")
					.inverse("child"),
			}),
			tenants: table(
				{
					orgId: text().notNull(),
					env: text().notNull(),
				},
				(t) => [primaryKey(t.orgId, t.env)],
			),
			memberships: table(
				{
					id: id(),
					orgId: text().notNull(),
					env: text().notNull(),
					fallbackOrgId: text().notNull(),
					fallbackEnv: text(),
				},
				(t) => [
					foreignKey(t.orgId, t.env)
						.references("tenants", "orgId", "env")
						.as("tenant")
						.inverse("memberships"),
					foreignKey(t.fallbackOrgId, t.fallbackEnv)
						.references("tenants", "orgId", "env")
						.as("fallbackTenant")
						.inverse("fallbackMemberships"),
				],
			),
		});

		const models = emitModelsTs(schemaToManifest(schema));

		const requiredBlock = (model: string): string =>
			models.match(
				new RegExp(
					`interface ${model}RelationRequired \\{[\\s\\S]*?\\}`,
				),
			)?.[0] ?? "";

		// Owned .notNull() FK is required; nullable FK is not.
		expect(requiredBlock("Session")).toContain("user: true;");
		expect(requiredBlock("Session")).not.toContain("impersonator: true;");

		// Owned .primary() FK is required; inverse 1:1 on users is not.
		expect(requiredBlock("Profile")).toContain("user: true;");
		expect(requiredBlock("User")).not.toContain("profile: true;");

		// Self-referential 1:1: owned `parent` is required, inverse `child` is not.
		expect(requiredBlock("Node")).toContain("parent: true;");
		expect(requiredBlock("Node")).not.toContain("child: true;");

		// Composite FKs: required only when every local FK column is NOT NULL.
		expect(requiredBlock("Membership")).toContain("tenant: true;");
		expect(requiredBlock("Membership")).not.toContain(
			"fallbackTenant: true;",
		);
	});
});
