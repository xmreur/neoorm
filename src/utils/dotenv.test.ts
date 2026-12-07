import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { expandDotEnv, loadDotEnvSync, parseDotEnv } from "./dotenv.js";

describe("parseDotEnv", () => {
	it("parses KEY=VALUE, comments, export, and quotes", () => {
		expect(
			parseDotEnv(`
# comment
DATABASE_URL=postgresql://from-env/db
export APP_NAME=neoorm
QUOTED="hello world"
SINGLE='keep # hash'
INLINE=value # comment
EMPTY=
INVALID
=no-key
2BAD=no
`),
		).toEqual({
			DATABASE_URL: "postgresql://from-env/db",
			APP_NAME: "neoorm",
			QUOTED: "hello world",
			SINGLE: "keep # hash",
			INLINE: "value",
			EMPTY: "",
		});
	});

	it("unescapes double-quoted values and accepts CRLF", () => {
		expect(parseDotEnv('MSG="line\\nnext"\r\nTAB="a\\tb"\r\n')).toEqual({
			MSG: "line\nnext",
			TAB: "a\tb",
		});
	});

	it("keeps an escaped backslash before n as a backslash", () => {
		expect(parseDotEnv('PATH="C:\\\\neoorm\\\\dev.db"\n')).toEqual({
			PATH: "C:\\neoorm\\dev.db",
		});
		expect(parseDotEnv('A="\\\\n"\nB="\\\\t"\nC="\\\\\\\\"\n')).toEqual({
			A: "\\n",
			B: "\\t",
			C: "\\\\",
		});
	});

	it("accepts export separated by a tab", () => {
		expect(parseDotEnv("export\tKEY=value\n")).toEqual({ KEY: "value" });
		expect(parseDotEnv("export=kept\n")).toEqual({ export: "kept" });
	});

	it("strips an inline comment glued to a closing quote", () => {
		expect(parseDotEnv("A='abc'#c\nB=\"abc\"#c\nD='abc' #c\n")).toEqual({
			A: "abc",
			B: "abc",
			D: "abc",
		});
	});
});

describe("expandDotEnv", () => {
	it("expands a postgres URL from variables defined later in the file", () => {
		const expanded = expandDotEnv(
			parseDotEnv(`
DATABASE_URL=postgresql://\${POSTGRES_USER}:s3cret@\${POSTGRES_HOST}:\${POSTGRES_PORT}/\${POSTGRES_DB}
POSTGRES_USER=postgres
POSTGRES_HOST=db.internal
POSTGRES_PORT=5432
POSTGRES_DB=app
`),
			{},
		);
		const url = expanded.DATABASE_URL ?? "";
		expect(url).toBe("postgresql://postgres:s3cret@db.internal:5432/app");
		const parsed = new URL(url);
		expect(parsed.username).toBe("postgres");
		expect(parsed.password).toBe("s3cret");
		expect(parsed.hostname).toBe("db.internal");
		expect(parsed.port).toBe("5432");
		expect(parsed.pathname).toBe("/app");
	});

	it("fills references from the existing environment", () => {
		const expanded = expandDotEnv(
			parseDotEnv(
				`DATABASE_URL=postgresql://\${POSTGRES_USER}@\${POSTGRES_HOST}/\${POSTGRES_DB}\nPOSTGRES_HOST=from-file\n`,
			),
			{
				POSTGRES_USER: "postgres",
				POSTGRES_HOST: "from-env",
				POSTGRES_DB: "app",
			},
		);
		expect(expanded.DATABASE_URL).toBe(
			"postgresql://postgres@from-env/app",
		);
	});

	it("uses a default only when the name is unset", () => {
		expect(
			expandDotEnv(
				parseDotEnv(`
UNSET=\${MISSING:-fallback}
SET=\${SIMPLE:-fallback}
BLANK=\${EMPTY:-fallback}
NESTED=\${MISSING:-x\${LATER}y}
SIMPLE=hello
EMPTY=
LATER=actual
`),
				{},
			),
		).toEqual({
			UNSET: "fallback",
			SET: "hello",
			BLANK: "",
			NESTED: "xactualy",
			SIMPLE: "hello",
			EMPTY: "",
			LATER: "actual",
		});
	});

	it("resolves nested references, including ones defined later", () => {
		expect(
			expandDotEnv(parseDotEnv(`A=\${B}\nB=\${C}\nC=z\n`), {}),
		).toEqual({
			A: "z",
			B: "z",
			C: "z",
		});
	});

	it("expands a postgres URL whose parts are themselves references", () => {
		const expanded = expandDotEnv(
			parseDotEnv(`
DATABASE_URL=postgresql://\${POSTGRES_USER}:@\${POSTGRES_HOST}:\${POSTGRES_PORT}/\${POSTGRES_DB}
POSTGRES_USER=\${DB_USER}
DB_USER=postgres
POSTGRES_HOST=\${DB_HOST}
DB_HOST=localhost
POSTGRES_PORT=\${DB_PORT}
DB_PORT=5432
POSTGRES_DB=\${DB_NAME}
DB_NAME=app
`),
			{},
		);
		const url = expanded.DATABASE_URL ?? "";
		expect(url).toBe("postgresql://postgres:@localhost:5432/app");
		expect(() => new URL(url)).not.toThrow();
	});

	it("leaves a cycle as a literal reference", () => {
		expect(
			expandDotEnv(
				parseDotEnv(`CYCLE_A=\${CYCLE_B}\nCYCLE_B=\${CYCLE_A}\n`),
				{},
			),
		).toEqual({
			CYCLE_A: `\${CYCLE_A}`,
			CYCLE_B: `\${CYCLE_A}`,
		});
	});

	it("expands inside quotes and keeps an escaped dollar", () => {
		expect(
			expandDotEnv(
				parseDotEnv(`
SIMPLE=hello
DOUBLE="pre \${SIMPLE} post"
SINGLE='pre \${SIMPLE} post'
ESCAPED=\\\${SIMPLE}
DOLLAR=$$
TAIL=$
DIGIT=$5
`),
				{},
			),
		).toEqual({
			SIMPLE: "hello",
			DOUBLE: "pre hello post",
			SINGLE: "pre hello post",
			ESCAPED: `\${SIMPLE}`,
			DOLLAR: "$$",
			TAIL: "$",
			DIGIT: "",
		});
	});
});

describe("loadDotEnvSync", () => {
	const tmpRoot = join(process.cwd(), "test", ".tmp");
	let tmpDir: string;

	beforeEach(async () => {
		await mkdir(tmpRoot, { recursive: true });
		tmpDir = await mkdtemp(join(tmpRoot, "neoorm-dotenv-"));
	});

	afterEach(async () => {
		await rm(tmpDir, { recursive: true, force: true });
	});

	it("loads unset variables from cwd/.env", async () => {
		const previous = process.env.NEOORM_DOTENV_SYNC_TEST;
		delete process.env.NEOORM_DOTENV_SYNC_TEST;
		await writeFile(
			join(tmpDir, ".env"),
			"NEOORM_DOTENV_SYNC_TEST=from-file\n",
		);
		try {
			loadDotEnvSync(tmpDir);
			expect(process.env.NEOORM_DOTENV_SYNC_TEST).toBe("from-file");
		} finally {
			if (previous === undefined) {
				delete process.env.NEOORM_DOTENV_SYNC_TEST;
			} else {
				process.env.NEOORM_DOTENV_SYNC_TEST = previous;
			}
		}
	});

	it("does not overwrite variables already set in the environment", async () => {
		const previous = process.env.NEOORM_DOTENV_SYNC_TEST;
		process.env.NEOORM_DOTENV_SYNC_TEST = "from-shell";
		await writeFile(
			join(tmpDir, ".env"),
			"NEOORM_DOTENV_SYNC_TEST=from-file\n",
		);
		try {
			loadDotEnvSync(tmpDir);
			expect(process.env.NEOORM_DOTENV_SYNC_TEST).toBe("from-shell");
		} finally {
			if (previous === undefined) {
				delete process.env.NEOORM_DOTENV_SYNC_TEST;
			} else {
				process.env.NEOORM_DOTENV_SYNC_TEST = previous;
			}
		}
	});

	it("ignores a missing .env file", () => {
		expect(() => loadDotEnvSync(tmpDir)).not.toThrow();
	});

	it("expands a DATABASE_URL Bun already stored as the raw .env line", async () => {
		const previousUrl = process.env.DATABASE_URL;
		const previousUser = process.env.NEOORM_DOTENV_PG_USER;
		const previousHost = process.env.NEOORM_DOTENV_PG_HOST;
		const rawUrl = `postgresql://\${NEOORM_DOTENV_PG_USER}:@\${NEOORM_DOTENV_PG_HOST}:5432/app`;
		process.env.DATABASE_URL = rawUrl;
		delete process.env.NEOORM_DOTENV_PG_USER;
		delete process.env.NEOORM_DOTENV_PG_HOST;
		await writeFile(
			join(tmpDir, ".env"),
			[
				`DATABASE_URL=${rawUrl}`,
				"NEOORM_DOTENV_PG_USER=postgres",
				"NEOORM_DOTENV_PG_HOST=db.internal",
				"",
			].join("\n"),
		);
		try {
			loadDotEnvSync(tmpDir);
			expect(process.env.DATABASE_URL).toBe(
				"postgresql://postgres:@db.internal:5432/app",
			);
			expect(() => new URL(process.env.DATABASE_URL ?? "")).not.toThrow();
		} finally {
			if (previousUrl === undefined) delete process.env.DATABASE_URL;
			else process.env.DATABASE_URL = previousUrl;
			if (previousUser === undefined)
				delete process.env.NEOORM_DOTENV_PG_USER;
			else process.env.NEOORM_DOTENV_PG_USER = previousUser;
			if (previousHost === undefined)
				delete process.env.NEOORM_DOTENV_PG_HOST;
			else process.env.NEOORM_DOTENV_PG_HOST = previousHost;
		}
	});

	it("replaces a partial expansion that still has a placeholder in the host", async () => {
		const previousUrl = process.env.DATABASE_URL;
		const previousHost = process.env.NEOORM_DOTENV_PG_HOST;
		const previousUser = process.env.NEOORM_DOTENV_PG_USER;
		const previousDbHost = process.env.NEOORM_DOTENV_DB_HOST;
		process.env.DATABASE_URL = `postgresql://postgres:@\${NEOORM_DOTENV_DB_HOST}:5432/app`;
		process.env.NEOORM_DOTENV_PG_HOST = `\${NEOORM_DOTENV_DB_HOST}`;
		delete process.env.NEOORM_DOTENV_PG_USER;
		delete process.env.NEOORM_DOTENV_DB_HOST;
		await writeFile(
			join(tmpDir, ".env"),
			[
				`DATABASE_URL=postgresql://\${NEOORM_DOTENV_PG_USER}:@\${NEOORM_DOTENV_PG_HOST}:5432/app`,
				"NEOORM_DOTENV_PG_USER=postgres",
				`NEOORM_DOTENV_PG_HOST=\${NEOORM_DOTENV_DB_HOST}`,
				"NEOORM_DOTENV_DB_HOST=db.internal",
				"",
			].join("\n"),
		);
		try {
			loadDotEnvSync(tmpDir);
			expect(process.env.DATABASE_URL).toBe(
				"postgresql://postgres:@db.internal:5432/app",
			);
			expect(process.env.NEOORM_DOTENV_PG_HOST).toBe("db.internal");
			expect(() => new URL(process.env.DATABASE_URL ?? "")).not.toThrow();
		} finally {
			if (previousUrl === undefined) delete process.env.DATABASE_URL;
			else process.env.DATABASE_URL = previousUrl;
			if (previousHost === undefined)
				delete process.env.NEOORM_DOTENV_PG_HOST;
			else process.env.NEOORM_DOTENV_PG_HOST = previousHost;
			if (previousUser === undefined)
				delete process.env.NEOORM_DOTENV_PG_USER;
			else process.env.NEOORM_DOTENV_PG_USER = previousUser;
			if (previousDbHost === undefined)
				delete process.env.NEOORM_DOTENV_DB_HOST;
			else process.env.NEOORM_DOTENV_DB_HOST = previousDbHost;
		}
	});

	it("expands DATABASE_URL without overwriting a value already set", async () => {
		const previousUrl = process.env.DATABASE_URL;
		const previousUser = process.env.NEOORM_DOTENV_PG_USER;
		delete process.env.DATABASE_URL;
		delete process.env.NEOORM_DOTENV_PG_USER;
		process.env.NEOORM_DOTENV_PG_USER = "from-shell";
		await writeFile(
			join(tmpDir, ".env"),
			[
				`DATABASE_URL=postgresql://\${NEOORM_DOTENV_PG_USER}@db.internal:5432/app`,
				"NEOORM_DOTENV_PG_USER=from-file",
				`NEOORM_DOTENV_EXPANDED=postgresql://\${NEOORM_DOTENV_PG_USER}@db.internal/app`,
				"",
			].join("\n"),
		);
		try {
			loadDotEnvSync(tmpDir);
			expect(process.env.DATABASE_URL).toBe(
				"postgresql://from-shell@db.internal:5432/app",
			);
			expect(process.env.NEOORM_DOTENV_PG_USER).toBe("from-shell");
			expect(process.env.NEOORM_DOTENV_EXPANDED).toBe(
				"postgresql://from-shell@db.internal/app",
			);
			expect(() => new URL(process.env.DATABASE_URL ?? "")).not.toThrow();
		} finally {
			if (previousUrl === undefined) delete process.env.DATABASE_URL;
			else process.env.DATABASE_URL = previousUrl;
			if (previousUser === undefined)
				delete process.env.NEOORM_DOTENV_PG_USER;
			else process.env.NEOORM_DOTENV_PG_USER = previousUser;
			delete process.env.NEOORM_DOTENV_EXPANDED;
		}
	});
});
