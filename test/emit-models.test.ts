import { describe, expect, it } from "vitest";
import { emitModelsTs } from "../src/codegen/emit-models.js";
import { schemaToManifest } from "../src/codegen/schema-to-manifest.js";
import {
	bigint,
	decimal,
	defineSchema,
	id,
	int,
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
});
