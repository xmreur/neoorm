import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	api,
	downloadExport,
	enumValues,
	formatCell,
	fullCellText,
	isTextKind,
	navigationWhere,
	qualifiedSqlTable,
	quoteSqlIdent,
	type StudioColumnMeta,
	type StudioMetaResponse,
	type StudioRelationMeta,
	type StudioTableMeta,
} from "../api";
import { navigate, tableLink, useStudio } from "../state";
import { CellEditor, CellView } from "./CellEditors";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { FkPopover } from "./FkPopover";
import { BulkEditDialog, ImportDialog, NewRowDialog } from "./GridDialogs";
import {
	IconArrowDown,
	IconArrowLeft,
	IconArrowRight,
	IconArrowUp,
	IconClose,
	IconCode,
	IconColumns,
	IconCopy,
	IconDownload,
	IconDuplicate,
	IconEdit,
	IconExpand,
	IconExternalLink,
	IconEye,
	IconFilter,
	IconGenerated,
	IconHidden,
	IconKey,
	IconNull,
	IconPlus,
	IconRefresh,
	IconTrash,
	IconUndo,
	IconUnique,
	IconUpload,
	IconWrap,
} from "./icons";
import { cn } from "./lib";
import { RowSheet } from "./RowSheet";
import { useToast } from "./Toast";
import {
	Badge,
	Button,
	ConfirmDialog,
	Empty,
	Field,
	Input,
	Select,
	Spinner,
	Textarea,
} from "./ui";

type Filter = {
	id: number;
	column: string;
	op: string;
	value: string;
	not: boolean;
	insensitive: boolean;
};
type SaveState = { saving: boolean; error: string | null };

const TEXT_OPS = [
	"contains",
	"startsWith",
	"endsWith",
	"equals",
	"search",
	"in",
	"isNull",
	"isNotNull",
];
const SCALAR_OPS = [
	"equals",
	"gt",
	"gte",
	"lt",
	"lte",
	"in",
	"isNull",
	"isNotNull",
];
const ENUM_OPS = ["equals", "in", "isNull", "isNotNull"];
const JSON_OPS = [
	"jsonContains",
	"hasKey",
	"path",
	"equals",
	"isNull",
	"isNotNull",
];
const ARRAY_OPS = [
	"has",
	"hasEvery",
	"hasSome",
	"equals",
	"isNull",
	"isNotNull",
];

function opsFor(column: StudioColumnMeta): string[] {
	if (column.kind === "bool") return ENUM_OPS;
	if (column.kind === "json" || column.kind === "jsonb") return JSON_OPS;
	if (
		column.kind === "textArray" ||
		column.kind === "intArray" ||
		column.kind === "uuidArray" ||
		column.kind === "enumArray"
	) {
		return ARRAY_OPS;
	}
	if (column.kind === "enum") return ENUM_OPS;
	if (
		isTextKind(column.kind) ||
		column.kind === "timestamp" ||
		column.kind === "date" ||
		column.kind === "time"
	) {
		return column.kind === "timestamp" ||
			column.kind === "date" ||
			column.kind === "time"
			? SCALAR_OPS
			: TEXT_OPS;
	}
	return SCALAR_OPS;
}

function parseFilterValue(
	column: StudioColumnMeta,
	op: string,
	raw: string,
	insensitive: boolean,
): unknown {
	if (op === "isNull") return { isNull: true };
	if (op === "isNotNull") return { isNotNull: true };
	const trimmed = raw.trim();
	const withMode = (predicate: Record<string, unknown>): unknown =>
		insensitive && isTextKind(column.kind)
			? { ...predicate, mode: "insensitive" }
			: predicate;
	if (op === "has") {
		if (column.kind === "intArray") {
			const n = Number(trimmed);
			return { has: Number.isFinite(n) ? n : trimmed };
		}
		return { has: trimmed };
	}
	if (op === "hasEvery" || op === "hasSome") {
		let items: unknown[];
		try {
			const parsed = JSON.parse(
				trimmed.startsWith("[") ? trimmed : `[${trimmed}]`,
			) as unknown;
			items = Array.isArray(parsed) ? parsed : [trimmed];
		} catch {
			items = trimmed.split(",").map((part) => part.trim());
		}
		if (column.kind === "intArray") {
			items = items.map((item) => {
				const n = Number(item);
				return Number.isFinite(n) ? n : item;
			});
		}
		return { [op]: items };
	}
	if (op === "in") {
		try {
			const parsed = JSON.parse(
				trimmed.startsWith("[") ? trimmed : `[${trimmed}]`,
			) as unknown[];
			return { in: parsed };
		} catch {
			return { in: trimmed.split(",").map((s) => s.trim()) };
		}
	}
	if (op === "jsonContains") {
		try {
			return { jsonContains: JSON.parse(trimmed) as unknown };
		} catch {
			return { jsonContains: trimmed };
		}
	}
	if (op === "hasKey" || op === "path") return { [op]: trimmed };
	if (op === "search") return withMode({ search: trimmed });
	if (column.kind === "bool") {
		if (trimmed === "true") return true;
		if (trimmed === "false") return false;
		if (trimmed === "null") return null;
		return trimmed;
	}
	if (
		[
			"int",
			"serial",
			"real",
			"double",
			"decimal",
			"numeric",
			"money",
			"bigint",
		].includes(column.kind)
	) {
		if (trimmed === "") return null;
		const n = Number(trimmed);
		if (op === "equals") return Number.isFinite(n) ? n : trimmed;
		return { [op]: Number.isFinite(n) ? n : trimmed };
	}
	if (op === "equals")
		return insensitive && isTextKind(column.kind)
			? { equals: trimmed, mode: "insensitive" }
			: trimmed;
	if (
		(op === "contains" || op === "startsWith" || op === "endsWith") &&
		insensitive
	)
		return { [op]: trimmed, mode: "insensitive" };
	return { [op]: trimmed };
}

const FILTER_OP_LABELS: Record<string, string> = {
	contains: "contains",
	startsWith: "starts with",
	endsWith: "ends with",
	equals: "equals",
	search: "matches text",
	gt: "is greater than",
	gte: "is at least (≥)",
	lt: "is less than",
	lte: "is at most (≤)",
	in: "is one of",
	isNull: "is empty (NULL)",
	isNotNull: "is not empty",
	jsonContains: "contains JSON",
	hasKey: "has key",
	path: "has path",
	has: "contains item",
	hasEvery: "contains all of",
	hasSome: "contains any of",
};

function filtersToWhere(
	table: StudioTableMeta,
	filters: Filter[],
	mode: "AND" | "OR",
): Record<string, unknown> | undefined {
	const parts: Record<string, unknown>[] = [];
	for (const f of filters) {
		const column = table.columns.find((c) => c.tsName === f.column);
		if (!column) continue;
		if (
			f.op !== "isNull" &&
			f.op !== "isNotNull" &&
			f.value.trim() === ""
		) {
			continue;
		}
		const predicate = parseFilterValue(
			column,
			f.op,
			f.value,
			f.insensitive,
		);
		const clause = f.not
			? { NOT: { [f.column]: predicate } }
			: { [f.column]: predicate };
		parts.push(clause);
	}
	if (parts.length === 0) return undefined;
	if (parts.length === 1) return parts[0];
	return { [mode]: parts };
}

function parseAdvancedWhere(text: string): Record<string, unknown> | undefined {
	if (!text.trim()) return undefined;
	const parsed: unknown = JSON.parse(text);
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		Array.isArray(parsed)
	) {
		throw new Error("Advanced where must be a JSON object");
	}
	return parsed as Record<string, unknown>;
}

function uniqueWhereFor(
	table: StudioTableMeta,
	row: Record<string, unknown>,
): Record<string, unknown> | null {
	for (const group of table.uniqueKeys) {
		const where: Record<string, unknown> = {};
		let ok = true;
		for (const col of group) {
			const v = row[col];
			if (v === undefined || v === null) {
				ok = false;
				break;
			}
			where[col] = v;
		}
		if (ok) return where;
	}
	return null;
}

function rowKeyFor(
	table: StudioTableMeta,
	row: Record<string, unknown>,
	index: number,
): string {
	const where = uniqueWhereFor(table, row);
	return where ? JSON.stringify(where) : `__idx:${index}`;
}

function valuesEqual(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

function isColumnEditable(
	readOnly: boolean,
	table: StudioTableMeta,
	col: StudioColumnMeta,
): boolean {
	return !readOnly && table.mutable && !col.generated && !col.updatedAt;
}

function duplicateSeedFor(
	table: StudioTableMeta,
	row: Record<string, unknown>,
): Record<string, unknown> {
	const seed: Record<string, unknown> = {};
	for (const col of table.columns) {
		if (col.generated || col.updatedAt || col.primary || col.unique)
			continue;
		const v = row[col.tsName];
		if (v !== undefined) seed[col.tsName] = v;
	}
	return seed;
}

function download(filename: string, content: string, mime: string): void {
	const blob = new Blob([content], { type: mime });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename;
	a.click();
	URL.revokeObjectURL(url);
}

function isPlainNumber(value: string): boolean {
	let i = 0;
	if (value.startsWith("+") || value.startsWith("-")) i++;
	let digits = 0;
	let dot = false;
	for (; i < value.length; i++) {
		const ch = value[i];
		if (ch === undefined) return false;
		if (ch >= "0" && ch <= "9") {
			digits++;
			continue;
		}
		if (ch === "." && !dot) {
			dot = true;
			continue;
		}
		if ((ch === "e" || ch === "E") && digits > 0) {
			let j = i + 1;
			if (value[j] === "+" || value[j] === "-") j++;
			let exp = 0;
			for (; j < value.length; j++) {
				const expCh = value[j];
				if (expCh === undefined || expCh < "0" || expCh > "9")
					return false;
				exp++;
			}
			return exp > 0;
		}
		return false;
	}
	return digits > 0;
}

function neutralizeSpreadsheetFormula(value: string): string {
	if (value.length === 0 || isPlainNumber(value)) return value;
	const first = value[0];
	if (
		first === "=" ||
		first === "+" ||
		first === "-" ||
		first === "@" ||
		first === "\t" ||
		first === "\r"
	) {
		return `'${value}`;
	}
	return value;
}

function rowsToCsv(columns: string[], rows: Record<string, unknown>[]): string {
	const esc = (v: string): string => {
		const safe = neutralizeSpreadsheetFormula(v);
		return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
	};
	const lines = [columns.map(esc).join(",")];
	for (const row of rows) {
		lines.push(
			columns
				.map((c) => {
					const v = row[c];
					if (v === null || v === undefined) return "";
					if (typeof v === "string") return esc(v);
					if (typeof v === "number" || typeof v === "boolean")
						return String(v);
					return esc(JSON.stringify(v) ?? "");
				})
				.join(","),
		);
	}
	return `${lines.join("\n")}\n`;
}

function filterChipLabel(f: Filter): string {
	const prefix = f.not ? "NOT " : "";
	const opLabel = FILTER_OP_LABELS[f.op] ?? f.op;
	if (f.op === "isNull" || f.op === "isNotNull")
		return `${prefix}${f.column} ${opLabel}`;
	return `${prefix}${f.column} ${opLabel} ${f.value}`;
}

export function DataGrid({
	accessor,
	meta,
}: {
	accessor: string;
	meta: StudioMetaResponse;
}): React.JSX.Element {
	const { route } = useStudio();
	const toast = useToast();
	const table = meta.tables[accessor];
	const mustTable = (): StudioTableMeta => {
		if (!table) throw new Error(`Unknown table "${accessor}"`);
		return table;
	};
	const [rows, setRows] = useState<Record<string, unknown>[]>([]);
	const [total, setTotal] = useState(0);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const initialParams =
		route.view === "tables" && route.accessor === accessor
			? route.params
			: new URLSearchParams();
	const [search, setSearch] = useState(() => initialParams.get("q") ?? "");
	const [filters, setFilters] = useState<Filter[]>([]);
	const [filterMode, setFilterMode] = useState<"AND" | "OR">("AND");
	const [showFilters, setShowFilters] = useState(false);
	const [advancedWhere, setAdvancedWhere] = useState(
		() => initialParams.get("where") ?? "",
	);
	const [advancedParsed, setAdvancedParsed] = useState<
		Record<string, unknown> | undefined
	>(() => {
		try {
			return parseAdvancedWhere(initialParams.get("where") ?? "");
		} catch {
			return undefined;
		}
	});
	const [advancedError, setAdvancedError] = useState<string | null>(null);
	const [orderBy, setOrderBy] = useState<Record<string, string>>(() => {
		try {
			return initialParams.get("orderBy")
				? (JSON.parse(initialParams.get("orderBy") ?? "{}") as Record<
						string,
						string
					>)
				: {};
		} catch {
			return {};
		}
	});
	const [take, setTake] = useState(50);
	const [skip, setSkip] = useState(() => {
		const n = Number.parseInt(initialParams.get("skip") ?? "0", 10);
		return Number.isFinite(n) && n >= 0 ? n : 0;
	});
	const [wrap, setWrap] = useState(false);
	const [hiddenCols, setHiddenCols] = useState<string[]>([]);
	const [colOrder, setColOrder] = useState<string[] | null>(null);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [exportFormat, setExportFormat] = useState<
		"json" | "csv" | "md" | "sql"
	>("json");
	const [edits, setEdits] = useState<Record<string, Record<string, unknown>>>(
		{},
	);
	const [newRowOpen, setNewRowOpen] = useState(false);
	const [duplicateSeed, setDuplicateSeed] = useState<
		Record<string, unknown> | undefined
	>(undefined);
	const [bulkEditOpen, setBulkEditOpen] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState<{
		keys: string[];
	} | null>(null);
	const [sheetIndex, setSheetIndex] = useState<number | null>(null);
	const [importOpen, setImportOpen] = useState(false);
	const [saveState, setSaveState] = useState<SaveState>({
		saving: false,
		error: null,
	});
	const [editingCell, setEditingCell] = useState<{
		key: string;
		col: string;
	} | null>(null);
	const [focusedCell, setFocusedCell] = useState<{
		rowIndex: number;
		colIndex: number;
	} | null>(null);
	const [contextMenu, setContextMenu] = useState<{
		x: number;
		y: number;
		rowIndex: number;
		colIndex: number;
	} | null>(null);
	const [fkPreview, setFkPreview] = useState<{
		row: Record<string, unknown>;
		relation: StudioRelationMeta;
		anchorRect: {
			left: number;
			top: number;
			bottom: number;
			right: number;
		};
	} | null>(null);
	const filterIdRef = useRef(1);
	const scrollRef = useRef<HTMLDivElement>(null);

	const readOnly = meta.readOnly;

	const handleAdvancedWhere = (value: string): void => {
		setAdvancedWhere(value);
		if (!value.trim()) {
			setAdvancedParsed(undefined);
			setAdvancedError(null);
			return;
		}
		try {
			setAdvancedParsed(parseAdvancedWhere(value));
			setAdvancedError(null);
		} catch {
			setAdvancedError("Advanced where is not a valid JSON object");
		}
	};

	const where = useMemo(() => {
		if (!table) return undefined;
		const base = filtersToWhere(table, filters, filterMode);
		if (!advancedParsed || Object.keys(advancedParsed).length === 0)
			return base;
		return base ? { AND: [base, advancedParsed] } : advancedParsed;
	}, [table, filters, filterMode, advancedParsed]);

	const fetchRows = useCallback(async () => {
		if (!table) return;
		setLoading(true);
		setError(null);
		try {
			const params: Record<string, string> = {
				take: String(take),
				skip: String(skip),
			};
			if (where) params.where = JSON.stringify(where);
			if (Object.keys(orderBy).length > 0)
				params.orderBy = JSON.stringify(orderBy);
			if (search.trim()) params.q = search.trim();
			const result = await api.rows(accessor, params);
			setRows(result.rows);
			setTotal(result.total);
			setSelected(new Set());
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setLoading(false);
		}
	}, [table, accessor, take, skip, where, orderBy, search]);

	useEffect(() => {
		void fetchRows();
	}, [fetchRows]);

	useEffect(() => {
		const params = new URLSearchParams();
		if (where) params.set("where", JSON.stringify(where));
		if (Object.keys(orderBy).length > 0)
			params.set("orderBy", JSON.stringify(orderBy));
		if (search.trim()) params.set("q", search.trim());
		if (skip > 0) params.set("skip", String(skip));
		const suffix = params.toString();
		window.history.replaceState(
			null,
			"",
			`#/tables/${encodeURIComponent(accessor)}${suffix ? `?${suffix}` : ""}`,
		);
	}, [accessor, where, orderBy, search, skip]);

	const columns = useMemo(() => {
		if (!table) return [];
		const base = colOrder
			? [...table.columns].sort(
					(a, b) =>
						colOrder.indexOf(a.tsName) - colOrder.indexOf(b.tsName),
				)
			: table.columns;
		return base.filter((c) => !hiddenCols.includes(c.tsName));
	}, [table, colOrder, hiddenCols]);

	const relationColumns = useMemo(() => {
		if (!table) return [];
		return table.relations.filter((r) => r.cardinality === "many" || r.m2m);
	}, [table]);

	const dirtyCellCount = useMemo(
		() =>
			Object.values(edits).reduce(
				(sum, rowEdit) => sum + Object.keys(rowEdit).length,
				0,
			),
		[edits],
	);
	const dirtyRowCount = Object.keys(edits).length;

	const setCellEdit = useCallback(
		(key: string, col: string, value: unknown): void => {
			if (!table) return;
			setEdits((prev) => {
				const rowEdits = { ...(prev[key] ?? {}) };
				const original = rows.find(
					(r, i) => rowKeyFor(table, r, i) === key,
				)?.[col];
				if (valuesEqual(value, original)) delete rowEdits[col];
				else rowEdits[col] = value;
				const next = { ...prev };
				if (Object.keys(rowEdits).length === 0) delete next[key];
				else next[key] = rowEdits;
				return next;
			});
		},
		[rows, table],
	);

	const revertCellEdit = useCallback((key: string, col: string): void => {
		setEdits((prev) => {
			const rowEdits = prev[key];
			if (!rowEdits || !(col in rowEdits)) return prev;
			const nextRow = { ...rowEdits };
			delete nextRow[col];
			const next = { ...prev };
			if (Object.keys(nextRow).length === 0) delete next[key];
			else next[key] = nextRow;
			return next;
		});
	}, []);

	const saveAll = useCallback(async (): Promise<void> => {
		if (!table || dirtyRowCount === 0 || saveState.saving) return;
		const count = dirtyCellCount;
		setSaveState({ saving: true, error: null });
		try {
			for (const [key, data] of Object.entries(edits)) {
				const original = rows.find(
					(r, i) => rowKeyFor(table, r, i) === key,
				);
				const whereClause = original
					? uniqueWhereFor(table, original)
					: null;
				if (!whereClause)
					throw new Error(
						"A row has no unique key; reload and retry",
					);
				await api.update(accessor, { where: whereClause, data });
			}
			setEdits({});
			await fetchRows();
			toast(`Saved ${count} change${count === 1 ? "" : "s"}`, "success");
		} catch (err) {
			setSaveState({
				saving: false,
				error: err instanceof Error ? err.message : String(err),
			});
			return;
		}
		setSaveState({ saving: false, error: null });
	}, [
		accessor,
		dirtyCellCount,
		dirtyRowCount,
		edits,
		fetchRows,
		rows,
		saveState.saving,
		table,
		toast,
	]);

	const addQuickFilter = useCallback(
		(col: StudioColumnMeta, value: unknown, exclude: boolean): void => {
			const id = filterIdRef.current++;
			const isNull = value === null || value === undefined;
			const next: Filter = isNull
				? {
						id,
						column: col.tsName,
						op: exclude ? "isNotNull" : "isNull",
						value: "",
						not: false,
						insensitive: false,
					}
				: {
						id,
						column: col.tsName,
						op: "equals",
						value: fullCellText(value),
						not: exclude,
						insensitive: false,
					};
			setFilters((prev) => [...prev, next]);
			setSkip(0);
			toast(`Filtered by ${filterChipLabel(next)}`);
		},
		[toast],
	);

	const copyCellText = useCallback(
		(value: unknown, label?: string): void => {
			void navigator.clipboard.writeText(fullCellText(value)).then(
				() => toast(label ? `Copied ${label}` : "Copied to clipboard"),
				() => toast("Clipboard copy failed", "error"),
			);
		},
		[toast],
	);

	const navigateFromEditor = useCallback(
		(rowIndex: number, colIndex: number, direction: "next" | "prev") => {
			if (!table) return;
			const step = direction === "next" ? 1 : -1;
			let r = rowIndex;
			let c = colIndex + step;
			while (r >= 0 && r < rows.length) {
				while (c >= 0 && c < columns.length) {
					const col = columns[c];
					const row = rows[r];
					if (col && row && isColumnEditable(readOnly, table, col)) {
						setFocusedCell({ rowIndex: r, colIndex: c });
						setEditingCell({
							key: rowKeyFor(table, row, r),
							col: col.tsName,
						});
						return;
					}
					c += step;
				}
				r += step;
				c = step > 0 ? 0 : columns.length - 1;
			}
			setEditingCell(null);
		},
		[columns, readOnly, rows, table],
	);

	const anyDialogOpen =
		newRowOpen ||
		bulkEditOpen ||
		importOpen ||
		confirmDelete !== null ||
		sheetIndex !== null ||
		fkPreview !== null;

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
				e.preventDefault();
				void saveAll();
				return;
			}
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "r") {
				e.preventDefault();
				void fetchRows();
				return;
			}
			if (e.altKey && e.key.toLowerCase() === "n") {
				e.preventDefault();
				if (!readOnly) {
					setDuplicateSeed(undefined);
					setNewRowOpen(true);
				}
				return;
			}

			if (anyDialogOpen || editingCell || contextMenu) return;

			const target = e.target as HTMLElement | null;
			const tag = target?.tagName;
			if (
				tag === "INPUT" ||
				tag === "TEXTAREA" ||
				tag === "SELECT" ||
				target?.isContentEditable
			) {
				return;
			}

			if (!focusedCell || !table) return;
			const { rowIndex, colIndex } = focusedCell;
			const row = rows[rowIndex];
			const col = columns[colIndex];

			if (e.key === "Escape") {
				setFocusedCell(null);
				return;
			}
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setFocusedCell({
					rowIndex: Math.min(rows.length - 1, rowIndex + 1),
					colIndex,
				});
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setFocusedCell({
					rowIndex: Math.max(0, rowIndex - 1),
					colIndex,
				});
				return;
			}
			if (e.key === "ArrowRight") {
				e.preventDefault();
				setFocusedCell({
					rowIndex,
					colIndex: Math.min(columns.length - 1, colIndex + 1),
				});
				return;
			}
			if (e.key === "ArrowLeft") {
				e.preventDefault();
				setFocusedCell({
					rowIndex,
					colIndex: Math.max(0, colIndex - 1),
				});
				return;
			}
			if (!row || !col) return;

			const key = rowKeyFor(table, row, rowIndex);
			const rowEdits = edits[key] ?? {};
			const currentValue =
				rowEdits[col.tsName] !== undefined
					? rowEdits[col.tsName]
					: row[col.tsName];

			if (e.key === "Enter" || e.key === "F2") {
				if (isColumnEditable(readOnly, table, col)) {
					e.preventDefault();
					setEditingCell({ key, col: col.tsName });
				}
				return;
			}
			if (e.key === " ") {
				e.preventDefault();
				setSheetIndex(rowIndex);
				return;
			}
			if (
				(e.key === "Delete" || e.key === "Backspace") &&
				isColumnEditable(readOnly, table, col) &&
				col.nullable
			) {
				e.preventDefault();
				if (currentValue !== null && currentValue !== undefined) {
					setCellEdit(key, col.tsName, null);
					toast(`Staged NULL for ${col.tsName} — ⌘S to save`);
				}
				return;
			}
			if (
				(e.metaKey || e.ctrlKey) &&
				e.key.toLowerCase() === "c" &&
				!window.getSelection()?.toString()
			) {
				e.preventDefault();
				copyCellText(currentValue, col.tsName);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [
		anyDialogOpen,
		columns,
		contextMenu,
		copyCellText,
		editingCell,
		edits,
		fetchRows,
		focusedCell,
		readOnly,
		rows,
		saveAll,
		setCellEdit,
		table,
		toast,
	]);

	const executeDeleteRows = async (keys: string[]): Promise<void> => {
		setSaveState({ saving: true, error: null });
		try {
			for (const key of keys) {
				const row = rows.find(
					(r, i) => rowKeyFor(mustTable(), r, i) === key,
				);
				if (!row) continue;
				const whereClause = uniqueWhereFor(mustTable(), row);
				if (!whereClause)
					throw new Error(
						"A row has no unique key and cannot be deleted",
					);
				await api.remove(accessor, { where: whereClause });
			}
			setConfirmDelete(null);
			setSheetIndex(null);
			await fetchRows();
			toast(
				`Deleted ${keys.length} row${keys.length === 1 ? "" : "s"}`,
				"success",
			);
		} catch (err) {
			setSaveState({
				saving: false,
				error: err instanceof Error ? err.message : String(err),
			});
			setConfirmDelete(null);
			return;
		}
		setSaveState({ saving: false, error: null });
	};

	const executeBulkEdit = async (
		colName: string,
		value: unknown,
	): Promise<void> => {
		const keys = [...selected];
		let updatedCount = 0;
		for (const key of keys) {
			const row = rows.find(
				(r, i) => rowKeyFor(mustTable(), r, i) === key,
			);
			if (!row) continue;
			const whereClause = uniqueWhereFor(mustTable(), row);
			if (!whereClause)
				throw new Error("A selected row has no unique key");
			await api.update(accessor, {
				where: whereClause,
				data: { [colName]: value },
			});
			updatedCount++;
		}
		await fetchRows();
		toast(
			value === null
				? `Set ${colName} to NULL on ${updatedCount} row${updatedCount === 1 ? "" : "s"}`
				: `Updated ${colName} on ${updatedCount} row${updatedCount === 1 ? "" : "s"}`,
			"success",
		);
	};

	const toggleSort = (col: string, additive: boolean): void => {
		setSkip(0);
		setOrderBy((prev) => {
			const current = prev[col];
			const next = { ...(additive ? prev : {}) };
			if (current === "asc") next[col] = "desc";
			else if (current === "desc") delete next[col];
			else next[col] = "asc";
			return next;
		});
	};

	const allVisibleKeys = rows.map((r, i) => rowKeyFor(mustTable(), r, i));
	const allSelected =
		allVisibleKeys.length > 0 &&
		allVisibleKeys.every((k) => selected.has(k));

	const copySelectionJson = (): void => {
		const picked = rows.filter((r, i) =>
			selected.has(rowKeyFor(mustTable(), r, i)),
		);
		if (picked.length === 0) return;
		void navigator.clipboard
			.writeText(JSON.stringify(picked, null, 2))
			.then(
				() =>
					toast(
						`Copied ${picked.length} row${picked.length === 1 ? "" : "s"} as JSON`,
					),
				() => toast("Clipboard copy failed", "error"),
			);
	};

	const downloadSelection = (format: "csv" | "md" | "json" | "sql"): void => {
		const picked = rows.filter((r, i) =>
			selected.has(rowKeyFor(mustTable(), r, i)),
		);
		if (picked.length === 0) return;
		const cols = columns.map((c) => c.tsName);
		if (format === "json") {
			download(
				`${accessor}.json`,
				JSON.stringify(picked, null, 2),
				"application/json",
			);
		} else if (format === "csv") {
			download(`${accessor}.csv`, rowsToCsv(cols, picked), "text/csv");
		} else if (format === "md") {
			const head = `| ${cols.join(" | ")} |`;
			const div = `| ${cols.map(() => "---").join(" | ")} |`;
			const body = picked.map(
				(r) =>
					`| ${cols.map((c) => formatCell(r[c]).replaceAll("|", "\\|")).join(" | ")} |`,
			);
			download(
				`${accessor}.md`,
				[head, div, ...body].join("\n"),
				"text/markdown",
			);
		} else {
			const quote = (name: string): string =>
				quoteSqlIdent(meta.dialect, name);
			const tableName = qualifiedSqlTable(
				meta.dialect,
				mustTable().sqlName,
				meta.pgSchema,
			);
			const lines = picked.map((r) => {
				const vals = cols.map((c) => {
					const v = r[c];
					if (v === null || v === undefined) return "NULL";
					if (typeof v === "string")
						return `'${v.replaceAll("'", "''")}'`;
					if (typeof v === "number" || typeof v === "boolean")
						return String(v);
					return `'${(JSON.stringify(v) ?? "").replaceAll("'", "''")}'`;
				});
				const sqlCols = cols
					.map((c) =>
						quote(
							mustTable().columns.find((col) => col.tsName === c)
								?.sqlName ?? c,
						),
					)
					.join(", ");
				return `INSERT INTO ${tableName} (${sqlCols}) VALUES (${vals.join(", ")});`;
			});
			download(`${accessor}.sql`, `${lines.join("\n")}\n`, "text/plain");
		}
	};

	const rowVirtual = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: () => (wrap ? 64 : 36),
		overscan: 10,
	});

	if (!table)
		return (
			<Empty
				title={`Unknown table "${accessor}"`}
				hint="It may have been removed from the schema. Pick another table from the sidebar."
			/>
		);

	const page = Math.floor(skip / take) + 1;
	const pageCount = Math.max(1, Math.ceil(total / take));

	const contextMenuItems: ContextMenuItem[] = (() => {
		if (!contextMenu) return [];
		const row = rows[contextMenu.rowIndex];
		const col = columns[contextMenu.colIndex];
		if (!row || !col) return [];
		const key = rowKeyFor(table, row, contextMenu.rowIndex);
		const rowEdits = edits[key] ?? {};
		const value =
			rowEdits[col.tsName] !== undefined
				? rowEdits[col.tsName]
				: row[col.tsName];
		const dirty = rowEdits[col.tsName] !== undefined;
		const editable = isColumnEditable(readOnly, table, col);
		const isNull = value === null || value === undefined;
		const fkRel = table.relations.find(
			(r) =>
				r.fkColumn === col.tsName && r.cardinality === "one" && !r.m2m,
		);

		const items: ContextMenuItem[] = [];
		if (fkRel && !isNull) {
			items.push({
				id: "fk-preview",
				label: `Expand ${fkRel.targetAccessor} (${fkRel.name})`,
				icon: <IconExpand />,
				onSelect: () => {
					setFkPreview({
						row: { ...row, ...rowEdits },
						relation: fkRel,
						anchorRect: {
							left: contextMenu.x,
							top: contextMenu.y,
							bottom: contextMenu.y,
							right: contextMenu.x,
						},
					});
				},
			});
			items.push({ type: "separator", id: "sep-fk" });
		}
		if (editable) {
			items.push({
				id: "edit",
				label: `Edit ${col.tsName}`,
				shortcut: "Enter",
				icon: <IconEdit />,
				onSelect: () => setEditingCell({ key, col: col.tsName }),
			});
			if (col.nullable) {
				items.push({
					id: "null",
					label: "Set to NULL",
					shortcut: "Del",
					icon: <IconNull />,
					disabled: isNull,
					onSelect: () => {
						setCellEdit(key, col.tsName, null);
						toast(`Staged NULL for ${col.tsName} — ⌘S to save`);
					},
				});
			}
			if (isTextKind(col.kind) && value !== "") {
				items.push({
					id: "empty",
					label: 'Set to "" (empty string)',
					onSelect: () => {
						setCellEdit(key, col.tsName, "");
						toast(`Staged "" for ${col.tsName} — ⌘S to save`);
					},
				});
			}
			if (dirty) {
				items.push({
					id: "revert",
					label: "Revert change",
					icon: <IconUndo />,
					onSelect: () => {
						revertCellEdit(key, col.tsName);
						toast(`Reverted ${col.tsName}`);
					},
				});
			}
			items.push({ type: "separator", id: "sep-edit" });
		}

		items.push(
			{
				id: "copy",
				label: "Copy value",
				shortcut: "⌘C",
				icon: <IconCopy />,
				onSelect: () => copyCellText(value, col.tsName),
			},
			{
				id: "filter-eq",
				label: isNull
					? `Filter: ${col.tsName} IS NULL`
					: `Filter by "${formatCell(value).slice(0, 24)}"`,
				icon: <IconFilter />,
				onSelect: () => addQuickFilter(col, value, false),
			},
			{
				id: "filter-neq",
				label: isNull
					? `Filter: ${col.tsName} IS NOT NULL`
					: `Exclude "${formatCell(value).slice(0, 24)}"`,
				icon: <IconFilter />,
				onSelect: () => addQuickFilter(col, value, true),
			},
			{ type: "separator", id: "sep-row" },
			{
				id: "inspect",
				label: "Inspect / edit row",
				shortcut: "Space",
				icon: <IconExpand />,
				onSelect: () => setSheetIndex(contextMenu.rowIndex),
			},
		);

		if (!readOnly) {
			items.push({
				id: "duplicate",
				label: "Duplicate row",
				icon: <IconDuplicate />,
				onSelect: () => {
					setDuplicateSeed(
						duplicateSeedFor(table, { ...row, ...rowEdits }),
					);
					setNewRowOpen(true);
				},
			});
		}
		if (!readOnly && table.mutable) {
			items.push({
				id: "delete",
				label: "Delete row",
				icon: <IconTrash />,
				destructive: true,
				onSelect: () => setConfirmDelete({ keys: [key] }),
			});
		}
		return items;
	})();

	const activeSheetRow = sheetIndex !== null ? rows[sheetIndex] : undefined;
	const activeSheetRowMerged =
		activeSheetRow && sheetIndex !== null
			? {
					...activeSheetRow,
					...(edits[rowKeyFor(table, activeSheetRow, sheetIndex)] ??
						{}),
				}
			: null;

	return (
		<div className="flex h-full flex-col gap-2 p-3">
			<div className="flex flex-wrap items-center gap-2">
				<h1 className="mono text-base font-semibold">{accessor}</h1>
				<Badge title="SQL table name">{table.sqlName}</Badge>
				{table.junction ? (
					<Badge title="Auto-generated many-to-many junction table">
						junction
					</Badge>
				) : null}
				{!table.mutable ? (
					<Badge title="No unique key: browse and create only">
						read-only rows
					</Badge>
				) : null}
				<span className="text-xs text-muted-foreground">
					{total.toLocaleString()} row{total === 1 ? "" : "s"}
				</span>
				<div className="ml-auto flex flex-wrap items-center gap-1.5">
					<Input
						className="w-52"
						placeholder="Search table…"
						value={search}
						onChange={(e) => {
							setSearch(e.target.value);
							setSkip(0);
						}}
					/>
					<Button
						variant={showFilters ? "secondary" : "outline"}
						size="sm"
						onClick={() => {
							setShowFilters((open) => {
								const next = !open;
								if (next && filters.length === 0) {
									const first = table.columns[0];
									if (first) {
										const id = filterIdRef.current++;
										setFilters([
											{
												id,
												column: first.tsName,
												op:
													opsFor(first)[0] ??
													"equals",
												value: "",
												not: false,
												insensitive: false,
											},
										]);
									}
								}
								return next;
							});
						}}
					>
						<IconFilter />
						Filters
						{filters.length > 0 ? ` (${filters.length})` : ""}
					</Button>
					<Button
						variant="outline"
						size="sm"
						onClick={() => void fetchRows()}
					>
						<IconRefresh />
						Refresh
					</Button>
					{!readOnly ? (
						<Button
							size="sm"
							title="Alt+N"
							onClick={() => {
								setDuplicateSeed(undefined);
								setNewRowOpen(true);
							}}
						>
							<IconPlus />
							New row
						</Button>
					) : null}
				</div>
			</div>

			{!showFilters &&
			(filters.length > 0 || advancedWhere.trim().length > 0) ? (
				<div className="flex flex-wrap items-center gap-1.5 text-xs">
					<span className="text-muted-foreground">Active:</span>
					{filters.map((f) => (
						<span
							key={f.id}
							className="mono inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-[11px]"
						>
							{filterChipLabel(f)}
							<button
								type="button"
								className="ml-0.5 text-muted-foreground hover:text-foreground"
								aria-label={`Remove filter ${f.column}`}
								onClick={() => {
									setFilters((prev) =>
										prev.filter((x) => x.id !== f.id),
									);
									setSkip(0);
								}}
							>
								<IconClose className="size-3" />
							</button>
						</span>
					))}
					{advancedWhere.trim().length > 0 ? (
						<span className="mono inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2 py-0.5 text-[11px]">
							where: {advancedWhere.slice(0, 40)}
							{advancedWhere.length > 40 ? "…" : ""}
							<button
								type="button"
								className="ml-0.5 text-muted-foreground hover:text-foreground"
								aria-label="Clear advanced where"
								onClick={() => {
									handleAdvancedWhere("");
									setSkip(0);
								}}
							>
								<IconClose className="size-3" />
							</button>
						</span>
					) : null}
					<Button
						variant="ghost"
						size="sm"
						className="h-6 px-2 text-[11px]"
						onClick={() => {
							setFilters([]);
							handleAdvancedWhere("");
							setSkip(0);
						}}
					>
						Clear all
					</Button>
				</div>
			) : null}

			{showFilters ? (
				<FilterPanel
					table={table}
					filters={filters}
					mode={filterMode}
					advancedWhere={advancedWhere}
					advancedError={advancedError}
					onAdd={() => {
						const first = table.columns[0];
						if (first) {
							const id = filterIdRef.current++;
							setFilters((f) => [
								...f,
								{
									id,
									column: first.tsName,
									op: opsFor(first)[0] ?? "equals",
									value: "",
									not: false,
									insensitive: false,
								},
							]);
						}
					}}
					onChange={(next) => {
						setFilters(next);
						setSkip(0);
					}}
					onMode={(m) => {
						setFilterMode(m);
						setSkip(0);
					}}
					onAdvanced={(v) => {
						handleAdvancedWhere(v);
						setSkip(0);
					}}
					onClear={() => {
						setFilters([]);
						handleAdvancedWhere("");
						setSkip(0);
					}}
				/>
			) : null}

			{(dirtyRowCount > 0 || saveState.error) && (
				<div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm">
					<span>
						<strong>{dirtyCellCount}</strong> unsaved cell edit
						{dirtyCellCount === 1 ? "" : "s"} across{" "}
						<strong>{dirtyRowCount}</strong> row
						{dirtyRowCount === 1 ? "" : "s"}
					</span>
					{saveState.error ? (
						<span className="text-xs text-destructive">
							{saveState.error}
						</span>
					) : null}
					<div className="ml-auto flex gap-1.5">
						<Button
							size="sm"
							variant="outline"
							onClick={() => {
								setEdits({});
								setSaveState({ saving: false, error: null });
								toast("Discarded unsaved changes");
							}}
						>
							Discard all
						</Button>
						<Button
							size="sm"
							disabled={saveState.saving}
							onClick={() => void saveAll()}
						>
							{saveState.saving ? "Saving…" : "Save (⌘S)"}
						</Button>
					</div>
				</div>
			)}

			{error ? (
				<p className="rounded-md border border-destructive px-3 py-2 text-xs text-destructive">
					{error}
				</p>
			) : null}

			<div className="flex flex-wrap items-center gap-1.5 text-xs">
				<Button
					variant="outline"
					size="sm"
					onClick={() => setWrap((w) => !w)}
				>
					<IconWrap />
					{wrap ? "Truncate" : "Wrap"}
				</Button>
				<ColumnMenu
					table={table}
					hidden={hiddenCols}
					onChange={setHiddenCols}
					onReorder={setColOrder}
				/>
				{selected.size > 0 ? (
					<>
						<span className="text-muted-foreground">
							{selected.size} selected
						</span>
						{!readOnly && table.mutable ? (
							<Button
								variant="secondary"
								size="sm"
								onClick={() => setBulkEditOpen(true)}
							>
								Bulk edit / NULL
							</Button>
						) : null}
						<Button
							variant="outline"
							size="sm"
							onClick={copySelectionJson}
						>
							Copy JSON
						</Button>
						<span className="text-muted-foreground">Download:</span>
						<Button
							variant="outline"
							size="sm"
							onClick={() => downloadSelection("csv")}
						>
							CSV
						</Button>
						<Button
							variant="outline"
							size="sm"
							onClick={() => downloadSelection("md")}
						>
							MD
						</Button>
						<Button
							variant="outline"
							size="sm"
							onClick={() => downloadSelection("json")}
						>
							JSON
						</Button>
						<Button
							variant="outline"
							size="sm"
							onClick={() => downloadSelection("sql")}
						>
							SQL
						</Button>
						{!readOnly && table.mutable ? (
							<Button
								variant="destructive"
								size="sm"
								onClick={() =>
									setConfirmDelete({ keys: [...selected] })
								}
							>
								Delete
							</Button>
						) : null}
					</>
				) : null}
				<div className="ml-auto flex items-center gap-1.5">
					<Select
						value={exportFormat}
						onChange={(e) =>
							setExportFormat(
								e.target.value as "json" | "csv" | "md" | "sql",
							)
						}
						aria-label="Export format"
					>
						<option value="json">JSON</option>
						<option value="csv">CSV</option>
						<option value="md">Markdown</option>
						<option value="sql">SQL</option>
					</Select>
					<Button
						variant="outline"
						size="sm"
						onClick={() =>
							void downloadExport(accessor, exportFormat, {
								...(where
									? { where: JSON.stringify(where) }
									: {}),
								...(Object.keys(orderBy).length > 0
									? { orderBy: JSON.stringify(orderBy) }
									: {}),
								...(search.trim() ? { q: search.trim() } : {}),
								take,
								skip,
							})
						}
					>
						<IconDownload />
						Export
					</Button>
					{!readOnly ? (
						<Button
							variant="outline"
							size="sm"
							onClick={() => setImportOpen(true)}
						>
							<IconUpload />
							Import
						</Button>
					) : null}
				</div>
			</div>

			<div
				ref={scrollRef}
				className="min-h-0 flex-1 overflow-auto rounded-md border border-border"
			>
				<table className="w-full border-collapse text-sm">
					<thead className="sticky top-0 z-10 bg-muted">
						<tr>
							<th className="w-9 border-b border-border p-1.5">
								<input
									type="checkbox"
									checked={allSelected}
									onChange={(e) => {
										if (e.target.checked)
											setSelected(
												new Set(allVisibleKeys),
											);
										else setSelected(new Set());
									}}
									aria-label="Select all rows"
								/>
							</th>
							{columns.map((col) => (
								<th
									key={col.tsName}
									draggable
									onDragStart={(e) =>
										e.dataTransfer.setData(
											"text/col",
											col.tsName,
										)
									}
									onDragOver={(e) => e.preventDefault()}
									onDrop={(e) => {
										e.preventDefault();
										const from =
											e.dataTransfer.getData("text/col");
										if (!from || from === col.tsName)
											return;
										setColOrder((prev) => {
											const order =
												prev ??
												table.columns.map(
													(c) => c.tsName,
												);
											const next = order.filter(
												(c) => c !== from,
											);
											next.splice(
												order.indexOf(col.tsName),
												0,
												from,
											);
											return next;
										});
									}}
									className="mono border-b border-border px-2 py-1.5 text-left text-xs font-medium"
									title={`${col.kind}${col.sqlName !== col.tsName ? ` → ${col.sqlName}` : ""}${col.nullable ? " (nullable)" : ""} — click to sort, Shift+click for multi-sort, drag to reorder`}
								>
									<button
										type="button"
										className="cursor-pointer"
										onClick={(e) =>
											toggleSort(col.tsName, e.shiftKey)
										}
									>
										<span className="inline-flex items-center gap-1">
											{col.tsName}
											{col.hidden ? (
												<span
													className="inline-flex"
													title="Hidden column (visible in Studio)"
												>
													<IconHidden />
												</span>
											) : null}
											{col.primary ? (
												<span
													className="inline-flex"
													title="Primary key"
												>
													<IconKey />
												</span>
											) : null}
											{col.unique && !col.primary ? (
												<span
													className="inline-flex"
													title="Unique"
												>
													<IconUnique />
												</span>
											) : null}
											{col.generated ? (
												<span
													className="inline-flex"
													title="Generated (serial/identity)"
												>
													<IconGenerated />
												</span>
											) : null}
											{orderBy[col.tsName] === "asc" ? (
												<IconArrowUp />
											) : orderBy[col.tsName] ===
												"desc" ? (
												<IconArrowDown />
											) : null}
										</span>
									</button>
									<span className="ml-1 font-normal text-muted-foreground">
										{col.kind}
										{col.nullable ? "?" : ""}
									</span>
								</th>
							))}
							{relationColumns.map((rel) => (
								<th
									key={rel.name}
									className="border-b border-border px-2 py-1.5 text-left text-xs font-medium text-muted-foreground"
								>
									<span className="inline-flex items-center gap-1">
										{rel.name}
										<IconArrowRight />
									</span>
								</th>
							))}
							<th className="w-24 border-b border-border p-1.5 text-right text-xs font-medium text-muted-foreground">
								Actions
							</th>
						</tr>
					</thead>
					<tbody>
						{loading && rows.length === 0 ? (
							<tr>
								<td
									colSpan={
										columns.length +
										relationColumns.length +
										2
									}
									className="p-6 text-center"
								>
									<Spinner />
								</td>
							</tr>
						) : null}
						{!loading && rows.length === 0 ? (
							<tr>
								<td
									colSpan={
										columns.length +
										relationColumns.length +
										2
									}
								>
									<Empty
										title="No rows"
										hint="Adjust filters or search, or create the first row."
									/>
								</td>
							</tr>
						) : null}
						{(() => {
							const items = rowVirtual.getVirtualItems();
							const paddingTop = items[0]?.start ?? 0;
							const last = items[items.length - 1];
							const paddingBottom =
								rowVirtual.getTotalSize() - (last?.end ?? 0);
							const colSpan =
								columns.length + relationColumns.length + 2;
							return (
								<>
									{paddingTop > 0 ? (
										<tr>
											<td
												colSpan={colSpan}
												style={{
													height: paddingTop,
													padding: 0,
													border: "none",
												}}
											/>
										</tr>
									) : null}
									{items.map((virtual) => {
										const row = rows[virtual.index];
										if (!row) return null;
										const key = rowKeyFor(
											table,
											row,
											virtual.index,
										);
										const rowEdits = edits[key] ?? {};
										const isSelected = selected.has(key);
										return (
											<tr
												key={key}
												className={cn(
													"border-b border-border",
													isSelected
														? "bg-accent/60"
														: Object.keys(rowEdits)
																	.length > 0
															? "bg-accent/30 hover:bg-accent/45"
															: "hover:bg-secondary/60",
												)}
											>
												<td className="p-1.5 text-center">
													<input
														type="checkbox"
														checked={isSelected}
														onChange={(e) => {
															setSelected(
																(prev) => {
																	const next =
																		new Set(
																			prev,
																		);
																	if (
																		e.target
																			.checked
																	)
																		next.add(
																			key,
																		);
																	else
																		next.delete(
																			key,
																		);
																	return next;
																},
															);
														}}
														aria-label="Select row"
													/>
												</td>
												{columns.map((col, colIdx) => {
													const value =
														rowEdits[col.tsName] !==
														undefined
															? rowEdits[
																	col.tsName
																]
															: row[col.tsName];
													const dirty =
														rowEdits[col.tsName] !==
														undefined;
													const fkRel =
														table.relations.find(
															(r) =>
																r.fkColumn ===
																	col.tsName &&
																r.cardinality ===
																	"one" &&
																!r.m2m,
														);
													const isEditing =
														editingCell?.key ===
															key &&
														editingCell?.col ===
															col.tsName;
													const isFocused =
														focusedCell?.rowIndex ===
															virtual.index &&
														focusedCell?.colIndex ===
															colIdx;
													return (
														<td
															key={col.tsName}
															className={cn(
																"max-w-72 px-2 py-1 align-top",
																dirty &&
																	"bg-accent",
																isFocused &&
																	!isEditing &&
																	"grid-cell-focused",
															)}
															onClick={() => {
																setFocusedCell({
																	rowIndex:
																		virtual.index,
																	colIndex:
																		colIdx,
																});
															}}
															onKeyDown={(e) => {
																if (
																	e.key ===
																		"Enter" &&
																	!isEditing &&
																	isColumnEditable(
																		readOnly,
																		table,
																		col,
																	)
																) {
																	setFocusedCell(
																		{
																			rowIndex:
																				virtual.index,
																			colIndex:
																				colIdx,
																		},
																	);
																	setEditingCell(
																		{
																			key,
																			col: col.tsName,
																		},
																	);
																}
															}}
															onContextMenu={(
																e,
															) => {
																e.preventDefault();
																setFocusedCell({
																	rowIndex:
																		virtual.index,
																	colIndex:
																		colIdx,
																});
																setContextMenu({
																	x: e.clientX,
																	y: e.clientY,
																	rowIndex:
																		virtual.index,
																	colIndex:
																		colIdx,
																});
															}}
															onDoubleClick={() => {
																if (
																	isColumnEditable(
																		readOnly,
																		table,
																		col,
																	)
																) {
																	setFocusedCell(
																		{
																			rowIndex:
																				virtual.index,
																			colIndex:
																				colIdx,
																		},
																	);
																	setEditingCell(
																		{
																			key,
																			col: col.tsName,
																		},
																	);
																}
															}}
														>
															{isEditing ? (
																<CellEditor
																	column={col}
																	value={
																		value
																	}
																	onCommit={(
																		v,
																	) => {
																		setCellEdit(
																			key,
																			col.tsName,
																			v,
																		);
																		setEditingCell(
																			null,
																		);
																	}}
																	onCancel={() =>
																		setEditingCell(
																			null,
																		)
																	}
																	onNavigate={(
																		dir,
																	) =>
																		navigateFromEditor(
																			virtual.index,
																			colIdx,
																			dir,
																		)
																	}
																/>
															) : (
																<span className="flex items-start gap-1">
																	<span className="min-w-0 flex-1">
																		<CellView
																			value={
																				value
																			}
																			column={
																				col
																			}
																			wrap={
																				wrap
																			}
																		/>
																	</span>
																	{fkRel &&
																	value !==
																		null &&
																	value !==
																		undefined ? (
																		<span className="inline-flex shrink-0 items-center gap-0.5">
																			<button
																				type="button"
																				title={`Preview ${fkRel.targetAccessor} row in place`}
																				aria-label={`Preview ${fkRel.targetAccessor}`}
																				className="inline-flex items-center rounded p-0.5 text-primary hover:bg-accent"
																				onClick={(
																					e,
																				) => {
																					e.stopPropagation();
																					const rect =
																						e.currentTarget.getBoundingClientRect();
																					setFkPreview(
																						{
																							row: {
																								...row,
																								...rowEdits,
																							},
																							relation:
																								fkRel,
																							anchorRect:
																								{
																									left: rect.left,
																									top: rect.top,
																									bottom: rect.bottom,
																									right: rect.right,
																								},
																						},
																					);
																				}}
																			>
																				<IconEye />
																			</button>
																			<button
																				type="button"
																				title={`Open ${fkRel.targetAccessor} table`}
																				aria-label={`Open ${fkRel.targetAccessor}`}
																				className="inline-flex items-center rounded p-0.5 text-primary hover:bg-accent"
																				onClick={(
																					e,
																				) => {
																					e.stopPropagation();
																					const nav =
																						navigationWhere(
																							meta,
																							table,
																							{
																								...row,
																								...rowEdits,
																							},
																							fkRel,
																						);
																					if (
																						nav
																					)
																						navigate(
																							tableLink(
																								nav.accessor,
																								{
																									where: nav.where,
																								},
																							),
																						);
																				}}
																			>
																				<IconExternalLink />
																			</button>
																		</span>
																	) : null}
																</span>
															)}
														</td>
													);
												})}
												{relationColumns.map((rel) => (
													<td
														key={rel.name}
														className="px-2 py-1 align-top"
													>
														<button
															type="button"
															className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
															onClick={() => {
																const nav =
																	navigationWhere(
																		meta,
																		table,
																		{
																			...row,
																			...rowEdits,
																		},
																		rel,
																	);
																if (nav)
																	navigate(
																		tableLink(
																			nav.accessor,
																			{
																				where: nav.where,
																			},
																		),
																	);
																else
																	toast(
																		"Row has no usable key for this relation",
																		"error",
																	);
															}}
														>
															View
															<IconArrowRight />
														</button>
													</td>
												))}
												<td className="p-1 text-right whitespace-nowrap">
													<span className="inline-flex items-center gap-0.5">
														<Button
															variant="ghost"
															size="sm"
															className="h-6 px-1.5 text-muted-foreground hover:text-foreground"
															title="Inspect / edit row (Space)"
															aria-label="Inspect row"
															onClick={() =>
																setSheetIndex(
																	virtual.index,
																)
															}
														>
															<IconExpand />
														</Button>
														{!readOnly ? (
															<Button
																variant="ghost"
																size="sm"
																className="h-6 px-1.5 text-muted-foreground hover:text-foreground"
																title="Duplicate row"
																aria-label="Duplicate row"
																onClick={() => {
																	setDuplicateSeed(
																		duplicateSeedFor(
																			table,
																			{
																				...row,
																				...rowEdits,
																			},
																		),
																	);
																	setNewRowOpen(
																		true,
																	);
																}}
															>
																<IconDuplicate />
															</Button>
														) : null}
														{!readOnly &&
														table.mutable ? (
															<Button
																variant="ghost"
																size="sm"
																className="h-6 px-1.5 text-muted-foreground hover:text-destructive"
																title="Delete row"
																aria-label="Delete row"
																onClick={() =>
																	setConfirmDelete(
																		{
																			keys: [
																				key,
																			],
																		},
																	)
																}
															>
																<IconTrash />
															</Button>
														) : null}
													</span>
												</td>
											</tr>
										);
									})}
									{paddingBottom > 0 ? (
										<tr>
											<td
												colSpan={colSpan}
												style={{
													height: paddingBottom,
													padding: 0,
													border: "none",
												}}
											/>
										</tr>
									) : null}
								</>
							);
						})()}
					</tbody>
				</table>
			</div>

			<div className="flex flex-wrap items-center gap-2 text-xs">
				<Button
					variant="outline"
					size="sm"
					disabled={skip === 0}
					onClick={() => setSkip((s) => Math.max(0, s - take))}
				>
					<IconArrowLeft />
					Prev
				</Button>
				<span>
					Page {page} of {pageCount}
				</span>
				<Button
					variant="outline"
					size="sm"
					disabled={skip + take >= total}
					onClick={() => setSkip((s) => s + take)}
				>
					Next
					<IconArrowRight />
				</Button>
				<Select
					value={String(take)}
					onChange={(e) => {
						setTake(Number(e.target.value));
						setSkip(0);
					}}
				>
					{[25, 50, 100, 200].map((n) => (
						<option key={n} value={n}>
							{n} / page
						</option>
					))}
				</Select>
				<span className="text-muted-foreground">
					Right-click cell for actions • Del sets NULL • Enter edits •
					Tab moves next • Space inspects • ⌘S saves
				</span>
			</div>

			{contextMenu && contextMenuItems.length > 0 ? (
				<ContextMenu
					x={contextMenu.x}
					y={contextMenu.y}
					items={contextMenuItems}
					onClose={() => setContextMenu(null)}
				/>
			) : null}

			{fkPreview ? (
				<FkPopover
					meta={meta}
					sourceTable={table}
					row={fkPreview.row}
					relation={fkPreview.relation}
					anchorRect={fkPreview.anchorRect}
					onClose={() => setFkPreview(null)}
				/>
			) : null}

			<NewRowDialog
				open={newRowOpen}
				table={table}
				{...(duplicateSeed !== undefined
					? { initialData: duplicateSeed }
					: {})}
				onClose={() => {
					setNewRowOpen(false);
					setDuplicateSeed(undefined);
				}}
				onCreate={async (data, keepOpen) => {
					await api.create(accessor, { data });
					await fetchRows();
					toast("Row created", "success");
					if (!keepOpen) {
						setNewRowOpen(false);
						setDuplicateSeed(undefined);
					}
				}}
			/>

			<BulkEditDialog
				open={bulkEditOpen}
				table={table}
				count={selected.size}
				onClose={() => setBulkEditOpen(false)}
				onApply={executeBulkEdit}
			/>

			<ImportDialog
				open={importOpen}
				accessor={accessor}
				onClose={() => setImportOpen(false)}
				onDone={() => {
					setImportOpen(false);
					void fetchRows();
					toast("Import completed", "success");
				}}
			/>

			<ConfirmDialog
				open={confirmDelete !== null}
				title="Delete rows"
				message={
					confirmDelete
						? `Delete ${confirmDelete.keys.length} row${confirmDelete.keys.length === 1 ? "" : "s"}? This cannot be undone.`
						: ""
				}
				confirmLabel="Delete"
				destructive
				busy={saveState.saving}
				onConfirm={() => {
					if (confirmDelete)
						void executeDeleteRows(confirmDelete.keys);
				}}
				onCancel={() => setConfirmDelete(null)}
			/>

			{activeSheetRowMerged && sheetIndex !== null ? (
				<RowSheet
					meta={meta}
					table={table}
					row={activeSheetRowMerged}
					rowLabel={`Row ${skip + sheetIndex + 1} of ${total}`}
					onClose={() => setSheetIndex(null)}
					{...(sheetIndex > 0
						? { onPrev: () => setSheetIndex(sheetIndex - 1) }
						: {})}
					{...(sheetIndex < rows.length - 1
						? { onNext: () => setSheetIndex(sheetIndex + 1) }
						: {})}
					onDuplicate={(r) => {
						setSheetIndex(null);
						setDuplicateSeed(duplicateSeedFor(table, r));
						setNewRowOpen(true);
					}}
					onDelete={(r) => {
						const k = rowKeyFor(table, r, sheetIndex);
						setConfirmDelete({ keys: [k] });
					}}
					onChanged={(updatedRow) => {
						if (updatedRow) {
							setRows((prev) =>
								prev.map((r, i) =>
									i === sheetIndex
										? { ...r, ...updatedRow }
										: r,
								),
							);
						} else {
							void fetchRows();
						}
					}}
				/>
			) : null}
		</div>
	);
}

function ColumnMenu({
	table,
	hidden,
	onChange,
	onReorder,
}: {
	table: StudioTableMeta;
	hidden: string[];
	onChange: (h: string[]) => void;
	onReorder: (o: string[] | null) => void;
}): React.JSX.Element {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLSpanElement>(null);

	useEffect(() => {
		if (!open) return;
		const onMouseDown = (e: MouseEvent): void => {
			if (ref.current && !ref.current.contains(e.target as Node))
				setOpen(false);
		};
		const onKey = (e: KeyboardEvent): void => {
			if (e.key === "Escape") setOpen(false);
		};
		window.addEventListener("mousedown", onMouseDown);
		window.addEventListener("keydown", onKey);
		return () => {
			window.removeEventListener("mousedown", onMouseDown);
			window.removeEventListener("keydown", onKey);
		};
	}, [open]);

	return (
		<span ref={ref} className="relative">
			<Button
				variant="outline"
				size="sm"
				onClick={() => setOpen((v) => !v)}
			>
				<IconColumns />
				Columns
				{hidden.length > 0 ? ` (${hidden.length} hidden)` : ""}
			</Button>
			{open ? (
				<span className="studio-overlay absolute left-0 top-8 z-20 flex max-h-72 w-56 flex-col gap-1 overflow-auto rounded-md border border-border bg-popover p-2">
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							onChange([]);
							onReorder(null);
						}}
					>
						Reset columns
					</Button>
					{table.columns.map((c) => (
						<label
							key={c.tsName}
							className="flex items-center gap-2 px-1 text-xs"
						>
							<input
								type="checkbox"
								checked={!hidden.includes(c.tsName)}
								onChange={(e) => {
									if (e.target.checked)
										onChange(
											hidden.filter(
												(h) => h !== c.tsName,
											),
										);
									else onChange([...hidden, c.tsName]);
								}}
							/>
							<span className="mono">{c.tsName}</span>
							<span className="text-muted-foreground">
								{c.kind}
							</span>
						</label>
					))}
				</span>
			) : null}
		</span>
	);
}

function FilterPanel(props: {
	table: StudioTableMeta;
	filters: Filter[];
	mode: "AND" | "OR";
	advancedWhere: string;
	advancedError: string | null;
	onAdd: () => void;
	onChange: (f: Filter[]) => void;
	onMode: (m: "AND" | "OR") => void;
	onAdvanced: (v: string) => void;
	onClear: () => void;
}): React.JSX.Element {
	const { table, filters } = props;
	const [showAdvanced, setShowAdvanced] = useState(
		() => props.advancedWhere.trim().length > 0,
	);

	return (
		<div className="flex flex-col gap-2.5 rounded-md border border-border bg-card p-3">
			<div className="flex flex-wrap items-center gap-2">
				<span className="text-xs font-semibold">Filters</span>
				{filters.length > 1 ? (
					<Select
						className="h-7 text-xs"
						value={props.mode}
						onChange={(e) =>
							props.onMode(e.target.value as "AND" | "OR")
						}
					>
						<option value="AND">Match all filters</option>
						<option value="OR">Match any filter</option>
					</Select>
				) : null}
				<Button variant="outline" size="sm" onClick={props.onAdd}>
					<IconPlus />
					Add filter
				</Button>
				<div className="ml-auto flex items-center gap-1">
					<Button
						variant={showAdvanced ? "secondary" : "ghost"}
						size="sm"
						onClick={() => setShowAdvanced((v) => !v)}
					>
						<IconCode />
						Advanced JSON
					</Button>
					{filters.length > 0 ||
					props.advancedWhere.trim().length > 0 ? (
						<Button
							variant="ghost"
							size="sm"
							onClick={props.onClear}
						>
							Clear all
						</Button>
					) : null}
				</div>
			</div>
			{filters.length === 0 ? (
				<p className="text-xs text-muted-foreground">
					No filters yet — click <strong>Add filter</strong> to narrow
					down rows.
				</p>
			) : null}
			{filters.map((f) => {
				const column = table.columns.find((c) => c.tsName === f.column);
				const enums = column ? enumValues(column) : null;
				const needsValue = f.op !== "isNull" && f.op !== "isNotNull";
				const isListOp =
					f.op === "in" || f.op === "hasEvery" || f.op === "hasSome";
				const inputType =
					column &&
					["int", "serial", "real", "double"].includes(column.kind) &&
					!isListOp
						? "number"
						: column?.kind === "date"
							? "date"
							: column?.kind === "time"
								? "time"
								: column?.kind === "timestamp"
									? "datetime-local"
									: "text";
				return (
					<div
						key={f.id}
						className="flex flex-wrap items-center gap-1.5"
					>
						<Select
							value={f.column}
							onChange={(e) => {
								const nextCol = table.columns.find(
									(c) => c.tsName === e.target.value,
								);
								props.onChange(
									filters.map((x) =>
										x.id === f.id
											? {
													...x,
													column: e.target.value,
													op: nextCol
														? (opsFor(nextCol)[0] ??
															"equals")
														: "equals",
													value: "",
												}
											: x,
									),
								);
							}}
						>
							{table.columns.map((c) => (
								<option key={c.tsName} value={c.tsName}>
									{c.tsName}
								</option>
							))}
						</Select>
						<Select
							value={f.op}
							onChange={(e) =>
								props.onChange(
									filters.map((x) =>
										x.id === f.id
											? { ...x, op: e.target.value }
											: x,
									),
								)
							}
						>
							{(column ? opsFor(column) : ["equals"]).map(
								(op) => (
									<option key={op} value={op}>
										{FILTER_OP_LABELS[op] ?? op}
									</option>
								),
							)}
						</Select>
						{needsValue ? (
							column?.kind === "bool" && f.op === "equals" ? (
								<Select
									value={f.value}
									onChange={(e) =>
										props.onChange(
											filters.map((x) =>
												x.id === f.id
													? {
															...x,
															value: e.target
																.value,
														}
													: x,
											),
										)
									}
								>
									<option value="">Choose…</option>
									<option value="true">true</option>
									<option value="false">false</option>
								</Select>
							) : enums && f.op === "equals" ? (
								<Select
									value={f.value}
									onChange={(e) =>
										props.onChange(
											filters.map((x) =>
												x.id === f.id
													? {
															...x,
															value: e.target
																.value,
														}
													: x,
											),
										)
									}
								>
									<option value="">Choose…</option>
									{enums.map((ev) => (
										<option key={ev} value={ev}>
											{ev}
										</option>
									))}
								</Select>
							) : (
								<Input
									type={inputType}
									className="w-56"
									placeholder={
										isListOp ? "a, b, c" : "Type a value…"
									}
									value={f.value}
									onChange={(e) =>
										props.onChange(
											filters.map((x) =>
												x.id === f.id
													? {
															...x,
															value: e.target
																.value,
														}
													: x,
											),
										)
									}
								/>
							)
						) : null}
						<label className="flex items-center gap-1 text-xs text-muted-foreground">
							<input
								type="checkbox"
								checked={f.not}
								onChange={(e) =>
									props.onChange(
										filters.map((x) =>
											x.id === f.id
												? {
														...x,
														not: e.target.checked,
													}
												: x,
										),
									)
								}
							/>
							Exclude
						</label>
						{column &&
						isTextKind(column.kind) &&
						[
							"contains",
							"startsWith",
							"endsWith",
							"equals",
							"search",
						].includes(f.op) ? (
							<label className="flex items-center gap-1 text-xs text-muted-foreground">
								<input
									type="checkbox"
									checked={f.insensitive}
									onChange={(e) =>
										props.onChange(
											filters.map((x) =>
												x.id === f.id
													? {
															...x,
															insensitive:
																e.target
																	.checked,
														}
													: x,
											),
										)
									}
								/>
								Ignore case
							</label>
						) : null}
						<Button
							variant="ghost"
							size="sm"
							aria-label="Remove filter"
							onClick={() =>
								props.onChange(
									filters.filter((x) => x.id !== f.id),
								)
							}
						>
							<IconClose />
						</Button>
					</div>
				);
			})}
			{showAdvanced ? (
				<>
					<Field label="Advanced JSON filter (combined with filters above)">
						<Textarea
							rows={2}
							placeholder='{"posts": {"some": {"published": true}}} or {"OR": [...]}'
							value={props.advancedWhere}
							onChange={(e) => props.onAdvanced(e.target.value)}
						/>
					</Field>
					{props.advancedError ? (
						<span className="text-xs text-destructive">
							{props.advancedError}
						</span>
					) : null}
				</>
			) : null}
		</div>
	);
}
