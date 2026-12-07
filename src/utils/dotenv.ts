import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

function unescapeDoubleQuotedChar(next: string): string {
	switch (next) {
		case "n":
			return "\n";
		case "r":
			return "\r";
		case "t":
			return "\t";
		case '"':
			return '"';
		case "\\":
			return "\\";
		default:
			return `\\${next}`;
	}
}

/**
 * Quoted value, including one that is followed by an inline comment
 * (`'abc'#c` or `"abc" # comment`). `undefined` when `value` is not quoted.
 * Double quotes unescape `\\` before `\n` / `\t`, so `"\\n"` stays backslash + n.
 */
function readQuotedValue(value: string): string | undefined {
	const quote = value[0];
	if (quote !== '"' && quote !== "'") return undefined;
	let out = "";
	for (let i = 1; i < value.length; i++) {
		const ch = value[i];
		if (ch === undefined) break;
		if (quote === '"' && ch === "\\") {
			const next = value[i + 1];
			if (next === undefined) {
				out += "\\";
				break;
			}
			out += unescapeDoubleQuotedChar(next);
			i += 1;
			continue;
		}
		if (quote === "'" && ch === "\\" && value[i + 1] === "'") {
			out += "'";
			i += 1;
			continue;
		}
		if (ch === quote) {
			const rest = value.slice(i + 1).trim();
			if (rest.length === 0 || rest.startsWith("#")) return out;
			return undefined;
		}
		out += ch;
	}
	return undefined;
}

function unquoteDotEnvValue(value: string): string {
	const quoted = readQuotedValue(value);
	if (quoted !== undefined) return quoted;
	const comment = value.search(/\s+#/);
	if (comment >= 0) {
		return value.slice(0, comment).trimEnd();
	}
	return value;
}

type ExpandCtx = {
	parsed: Record<string, string>;
	env: NodeJS.ProcessEnv;
	resolved: Record<string, string>;
	done: Set<string>;
	expanding: Set<string>;
};

function isIdentChar(ch: string): boolean {
	return (
		(ch >= "A" && ch <= "Z") ||
		(ch >= "a" && ch <= "z") ||
		(ch >= "0" && ch <= "9") ||
		ch === "_"
	);
}

function matchBareIdent(value: string, start: number): string | undefined {
	const first = value[start];
	if (first === undefined || !isIdentChar(first)) return undefined;
	let i = start + 1;
	while (i < value.length) {
		const ch = value[i];
		if (ch === undefined || !isIdentChar(ch)) break;
		i += 1;
	}
	return value.slice(start, i);
}

function isSet(ctx: ExpandCtx, name: string): boolean {
	if (name.length === 0) return false;
	if (typeof ctx.env[name] === "string") return true;
	return Object.hasOwn(ctx.parsed, name);
}

/**
 * A value already in the environment wins, unless it is still the raw file
 * text. Bun will not replace that line, so it has to be expanded from the file.
 */
function envOverride(ctx: ExpandCtx, name: string): string | undefined {
	const fromEnv = ctx.env[name];
	if (typeof fromEnv !== "string") return undefined;
	if (Object.hasOwn(ctx.parsed, name) && fromEnv === ctx.parsed[name]) {
		return undefined;
	}
	return fromEnv;
}

/** Env override wins. Otherwise expand the file value, including later keys. */
function lookupValue(ctx: ExpandCtx, name: string): string {
	const override = envOverride(ctx, name);
	if (override !== undefined) return override;
	if (ctx.done.has(name)) return ctx.resolved[name] ?? "";
	if (Object.hasOwn(ctx.parsed, name)) return expandKey(ctx, name);
	return "";
}

function expandKey(ctx: ExpandCtx, key: string): string {
	if (ctx.done.has(key)) return ctx.resolved[key] ?? "";
	if (ctx.expanding.has(key)) return `\${${key}}`;
	ctx.expanding.add(key);
	const raw = ctx.parsed[key] ?? "";
	const out = expandFrom(ctx, raw, 0, false).out;
	ctx.expanding.delete(key);
	ctx.resolved[key] = out;
	ctx.done.add(key);
	return out;
}

function expandName(ctx: ExpandCtx, name: string): string {
	if (!isSet(ctx, name)) return "";
	return lookupValue(ctx, name);
}

/**
 * Expand `$NAME` / `${NAME}` in `value`.
 * When `stopAtBrace` is set, a `}` ends a `${NAME:-default}` default.
 * Looked-up text is inserted as-is. File values are fully resolved first,
 * so a later key whose value is itself a reference does not leave `${...}`
 * in the result. An environment override is not scanned again.
 */
function expandFrom(
	ctx: ExpandCtx,
	value: string,
	start: number,
	stopAtBrace: boolean,
): { out: string; index: number } {
	let out = "";
	let i = start;
	while (i < value.length) {
		const ch = value[i];
		if (ch === undefined) break;
		if (stopAtBrace && ch === "}") return { out, index: i };
		if (ch === "\\" && value[i + 1] === "$") {
			out += "$";
			i += 2;
			continue;
		}
		if (ch !== "$") {
			out += ch;
			i += 1;
			continue;
		}
		const braced = tryBraced(ctx, value, i);
		if (braced !== undefined) {
			out += braced.replacement;
			i = braced.next;
			continue;
		}
		const ident = matchBareIdent(value, i + 1);
		if (ident === undefined) {
			out += "$";
			i += 1;
			continue;
		}
		out += expandName(ctx, ident);
		i += 1 + ident.length;
	}
	return { out, index: i };
}

function tryBraced(
	ctx: ExpandCtx,
	value: string,
	dollarIndex: number,
): { replacement: string; next: number } | undefined {
	if (value[dollarIndex + 1] !== "{") return undefined;
	let i = dollarIndex + 2;
	const nameStart = i;
	while (i < value.length) {
		const ch = value[i];
		if (ch === undefined || !isIdentChar(ch)) break;
		i += 1;
	}
	const name = value.slice(nameStart, i);
	if (value[i] === "}") {
		return { replacement: expandName(ctx, name), next: i + 1 };
	}
	if (value[i] !== ":" || value[i + 1] !== "-") return undefined;
	const expanded = expandFrom(ctx, value, i + 2, true);
	if (value[expanded.index] !== "}") return undefined;
	const replacement = isSet(ctx, name)
		? lookupValue(ctx, name)
		: expanded.out;
	return { replacement, next: expanded.index + 1 };
}

/**
 * Expand `$NAME` and `${NAME}` in parsed values.
 *
 * File order, with nested references resolved. A reference inserts the
 * expanded value and does not scan `$` inside an environment override.
 * Names defined later in the file still resolve. `${NAME:-default}` uses
 * `default` only when `NAME` is unset (an empty value stays empty). `\$`
 * is a literal `$`. An unset name becomes `""`. A cycle stays as `${NAME}`.
 * An environment value wins over the file unless it is still the raw line.
 */
export function expandDotEnv(
	parsed: Record<string, string>,
	env: NodeJS.ProcessEnv,
): Record<string, string> {
	const ctx: ExpandCtx = {
		parsed,
		env,
		resolved: {},
		done: new Set(),
		expanding: new Set(),
	};
	for (const key of Object.keys(parsed)) {
		expandKey(ctx, key);
	}
	return ctx.resolved;
}

/** `export KEY` and `export\tKEY`. `export=value` stays a key named export. */
function stripExportPrefix(line: string): string {
	if (!line.startsWith("export")) return line;
	const rest = line.slice("export".length);
	const first = rest[0];
	if (first === undefined || !/\s/.test(first)) return line;
	return rest.trim();
}

/** Parse dotenv `KEY=VALUE` contents into a map. */
export function parseDotEnv(contents: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const rawLine of contents.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.length === 0 || line.startsWith("#")) {
			continue;
		}
		const withoutExport = stripExportPrefix(line);
		const eq = withoutExport.indexOf("=");
		if (eq <= 0) {
			continue;
		}
		const key = withoutExport.slice(0, eq).trim();
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
			continue;
		}
		result[key] = unquoteDotEnvValue(withoutExport.slice(eq + 1).trim());
	}
	return result;
}

function isMissingFile(err: unknown): boolean {
	return (
		err !== null &&
		typeof err === "object" &&
		"code" in err &&
		err.code === "ENOENT"
	);
}

function shouldExpandExisting(current: string, raw: string): boolean {
	if (current === raw) return true;
	// Bun stores a partial expansion and will not replace it. The host still
	// contains `${...}`, which `new URL` rejects.
	return raw.includes("$") && current.includes("${");
}

function applyDotEnv(contents: string): void {
	const parsed = parseDotEnv(contents);
	const expanded = expandDotEnv(parsed, process.env);
	for (const [key, value] of Object.entries(expanded)) {
		const current = process.env[key];
		const raw = parsed[key];
		if (
			current === undefined ||
			(raw !== undefined && shouldExpandExisting(current, raw))
		) {
			process.env[key] = value;
		}
	}
}

/**
 * Load `cwd/.env` into `process.env`. A different value already in the
 * environment is kept. The raw `.env` line, and a partial expansion that
 * still contains `${...}`, is expanded. Missing files are ignored.
 */
export async function loadDotEnv(cwd: string): Promise<void> {
	let contents: string;
	try {
		contents = await readFile(join(cwd, ".env"), "utf-8");
	} catch (err) {
		if (isMissingFile(err)) return;
		throw err;
	}
	applyDotEnv(contents);
}

/**
 * Sync counterpart of {@link loadDotEnv} for client construction.
 * A different value already in the environment is kept. `$NAME` and
 * `${NAME}` expand, including a raw line Bun already stored.
 * Missing files are ignored.
 */
export function loadDotEnvSync(cwd: string): void {
	let contents: string;
	try {
		contents = readFileSync(join(cwd, ".env"), "utf-8");
	} catch (err) {
		if (isMissingFile(err)) return;
		throw err;
	}
	applyDotEnv(contents);
}
