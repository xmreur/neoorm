import { cancel, isCancel, select } from "@clack/prompts";
import type { Manifest, RenameHints } from "../dialect/types.js";
import { schemaError } from "../runtime/error-builders.js";
import { SchemaErrorCode } from "../runtime/error-codes.js";
import {
	detectColumnRenameCandidates,
	detectTableRenameCandidates,
} from "./diff-manifest.js";

const CREATE_NEW_VALUE = "__neoorm_create_new__";

export type SelectPromptOption = {
	value: string;
	label: string;
	hint?: string;
};

export type RenameSelectFn = (options: {
	message: string;
	options: SelectPromptOption[];
}) => Promise<string | symbol>;

/**
 * Parse repeatable `--rename` CLI flags into `RenameHints`.
 *
 * Supported formats:
 * - `old_table=new_table` (table rename)
 * - `table.old_col=new_col` (column rename; `table` is the table's SQL name)
 */
export function parseRenameFlags(
	values: readonly string[] | undefined,
): RenameHints | undefined {
	if (!values || values.length === 0) return undefined;

	const tables: Record<string, string> = {};
	const columns: Record<string, Record<string, string>> = {};

	for (const raw of values) {
		const entry = raw.trim();
		const eqIndex = entry.indexOf("=");
		if (
			eqIndex <= 0 ||
			eqIndex === entry.length - 1 ||
			entry.indexOf("=", eqIndex + 1) !== -1
		) {
			throw schemaError(
				SchemaErrorCode.migration_guard,
				`Invalid --rename value "${raw}". Expected "old_table=new_table" or "table.old_col=new_col".`,
				undefined,
				[
					"Table rename: --rename posts=articles",
					"Column rename: --rename users.bio=about",
				],
			);
		}

		const left = entry.slice(0, eqIndex).trim();
		const right = entry.slice(eqIndex + 1).trim();
		if (!left || !right) {
			throw schemaError(
				SchemaErrorCode.migration_guard,
				`Invalid --rename value "${raw}". Both old and new names must be non-empty.`,
				undefined,
				[
					"Table rename: --rename posts=articles",
					"Column rename: --rename users.bio=about",
				],
			);
		}

		const dotIndex = left.indexOf(".");
		if (dotIndex !== -1) {
			const tableName = left.slice(0, dotIndex).trim();
			const oldCol = left.slice(dotIndex + 1).trim();
			if (
				!tableName ||
				!oldCol ||
				oldCol.includes(".") ||
				right.includes(".")
			) {
				throw schemaError(
					SchemaErrorCode.migration_guard,
					`Invalid column --rename value "${raw}". Expected "table.old_col=new_col".`,
					undefined,
					["Column rename: --rename users.bio=about"],
				);
			}
			const tableCols = columns[tableName] ?? {};
			tableCols[oldCol] = right;
			columns[tableName] = tableCols;
		} else {
			if (right.includes(".")) {
				throw schemaError(
					SchemaErrorCode.migration_guard,
					`Invalid table --rename value "${raw}". Expected "old_table=new_table".`,
					undefined,
					["Table rename: --rename posts=articles"],
				);
			}
			tables[left] = right;
		}
	}

	const hasTables = Object.keys(tables).length > 0;
	const hasColumns = Object.keys(columns).length > 0;
	if (!hasTables && !hasColumns) return undefined;
	return {
		...(hasTables ? { tables } : {}),
		...(hasColumns ? { columns } : {}),
	};
}

/** Merge two `RenameHints` objects (`extra` overrides `base` on conflict). */
export function mergeRenameHints(
	base?: RenameHints,
	extra?: RenameHints,
): RenameHints | undefined {
	const tables: Record<string, string> = {
		...base?.tables,
		...extra?.tables,
	};
	const columns: Record<string, Record<string, string>> = {};
	for (const source of [base?.columns, extra?.columns]) {
		if (!source) continue;
		for (const [tableName, colMap] of Object.entries(source)) {
			columns[tableName] = {
				...columns[tableName],
				...colMap,
			};
		}
	}
	const hasTables = Object.keys(tables).length > 0;
	const hasColumns = Object.keys(columns).length > 0;
	if (!hasTables && !hasColumns) return undefined;
	return {
		...(hasTables ? { tables } : {}),
		...(hasColumns ? { columns } : {}),
	};
}

function exitIfCancelled<T>(value: T): Exclude<T, symbol> {
	if (isCancel(value)) {
		cancel("Migration cancelled.");
		process.exit(0);
	}
	return value as Exclude<T, symbol>;
}

/**
 * Interactively ask the user whether unmatched dropped/added tables and columns
 * are renames or create+drop pairs.
 */
export async function promptRenames(
	prev: Manifest | null,
	next: Manifest,
	initial?: RenameHints,
	selectFn: RenameSelectFn = select,
): Promise<RenameHints | undefined> {
	if (!prev) return initial;

	const tables: Record<string, string> = { ...initial?.tables };
	const tableCandidates = detectTableRenameCandidates(prev, next, tables);
	const remainingDroppedTables = [...tableCandidates.dropped];

	for (const addedTable of tableCandidates.added) {
		if (remainingDroppedTables.length === 0) break;

		const options: SelectPromptOption[] = [
			...remainingDroppedTables.map((dropped) => ({
				value: dropped.sqlName,
				label: `Rename table "${dropped.sqlName}" → "${addedTable.sqlName}"`,
				hint: "preserves data",
			})),
			{
				value: CREATE_NEW_VALUE,
				label: `Create table "${addedTable.sqlName}"`,
				hint: "new table",
			},
		];

		const choice = exitIfCancelled(
			await selectFn({
				message: `Is "${addedTable.sqlName}" a new table or renamed from an existing table?`,
				options,
			}),
		);

		if (choice !== CREATE_NEW_VALUE) {
			tables[choice] = addedTable.sqlName;
			const idx = remainingDroppedTables.findIndex(
				(t) => t.sqlName === choice,
			);
			if (idx !== -1) {
				remainingDroppedTables.splice(idx, 1);
			}
		}
	}

	const columns: Record<string, Record<string, string>> = {};
	if (initial?.columns) {
		for (const [tableName, colMap] of Object.entries(initial.columns)) {
			columns[tableName] = { ...colMap };
		}
	}

	const partialHints: RenameHints = {
		...(Object.keys(tables).length > 0 ? { tables } : {}),
		...(Object.keys(columns).length > 0 ? { columns } : {}),
	};

	const columnGroups = detectColumnRenameCandidates(prev, next, partialHints);
	for (const group of columnGroups) {
		const remainingDropped = [...group.dropped];
		const tableCols = columns[group.tableSqlName] ?? {};

		for (const addedCol of group.added) {
			if (remainingDropped.length === 0) break;

			const options: SelectPromptOption[] = [
				...remainingDropped.map((dropped) => ({
					value: dropped.sqlName,
					label: `Rename column "${dropped.sqlName}" → "${addedCol.sqlName}"`,
					hint:
						dropped.kind === addedCol.kind
							? `${dropped.kind}, preserves data`
							: `${dropped.kind} → ${addedCol.kind}`,
				})),
				{
					value: CREATE_NEW_VALUE,
					label: `Create column "${addedCol.sqlName}"`,
					hint: "new column",
				},
			];

			const choice = exitIfCancelled(
				await selectFn({
					message: `Is "${group.tableSqlName}"."${addedCol.sqlName}" a new column or renamed from an existing column?`,
					options,
				}),
			);

			if (choice !== CREATE_NEW_VALUE) {
				tableCols[choice] = addedCol.sqlName;
				const idx = remainingDropped.findIndex(
					(c) => c.sqlName === choice,
				);
				if (idx !== -1) {
					remainingDropped.splice(idx, 1);
				}
			}
		}

		if (Object.keys(tableCols).length > 0) {
			columns[group.tableSqlName] = tableCols;
		}
	}

	const hasTables = Object.keys(tables).length > 0;
	const hasColumns = Object.keys(columns).length > 0;
	if (!hasTables && !hasColumns) return undefined;
	return {
		...(hasTables ? { tables } : {}),
		...(hasColumns ? { columns } : {}),
	};
}
