import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	api,
	enumValues,
	isNumericKind,
	isTextKind,
	type StudioColumnMeta,
	type StudioMetaResponse,
	type StudioTableMeta,
} from "../api";
import {
	IconClose,
	IconCode,
	IconCopy,
	IconPlay,
	IconPlus,
	IconReset,
	IconSliders,
	IconSparkles,
} from "./icons";
import { cn } from "./lib";
import { ResultTable } from "./ResultTable";
import { useToast } from "./Toast";
import {
	Badge,
	Button,
	Card,
	CardContent,
	CardHeader,
	CardTitle,
	Empty,
	Field,
	Input,
	Select,
	Spinner,
	Tabs,
	Textarea,
} from "./ui";

const METHOD_OPTIONS = [
	{
		id: "findMany",
		label: "Get matching rows",
		hint: "Returns a list of rows matching your filters.",
	},
	{
		id: "findFirst",
		label: "Get first match",
		hint: "Returns the first row matching your filters.",
	},
	{
		id: "count",
		label: "Count rows",
		hint: "Returns how many rows match your filters.",
	},
	{
		id: "exists",
		label: "Check if any exist",
		hint: "Returns true if at least one row matches.",
	},
	{
		id: "groupBy",
		label: "Group & summarize",
		hint: "Groups rows by one or more columns and calculates counts/stats.",
	},
	{
		id: "aggregate",
		label: "Calculate stats",
		hint: "Computes count, sum, average, min, or max across matching rows.",
	},
	{
		id: "findById",
		label: "Find by ID",
		hint: "Looks up a single row by its primary key.",
	},
	{
		id: "findUnique",
		label: "Find unique",
		hint: "Looks up a single row by a unique field.",
	},
	{
		id: "paginate",
		label: "Cursor paginate",
		hint: "Returns a page of rows along with next/previous cursors.",
	},
] as const;

type Method = (typeof METHOD_OPTIONS)[number]["id"];

type VisualCondition = {
	id: number;
	column: string;
	op: string;
	value: string;
	insensitive: boolean;
};

type VisualSort = {
	id: number;
	column: string;
	dir: "asc" | "desc";
};

type AggFn = "_sum" | "_avg" | "_min" | "_max";

const OP_LABELS: Record<string, string> = {
	equals: "equals",
	notEquals: "does not equal",
	contains: "contains",
	startsWith: "starts with",
	endsWith: "ends with",
	gt: "is greater than",
	gte: "is at least (≥)",
	lt: "is less than",
	lte: "is at most (≤)",
	in: "is one of (comma-separated)",
	isNull: "is empty (NULL)",
	isNotNull: "is not empty",
};

function opsForColumn(col: StudioColumnMeta): string[] {
	if (col.kind === "bool" || col.kind === "enum") {
		return ["equals", "notEquals", "isNull", "isNotNull"];
	}
	if (isTextKind(col.kind)) {
		return [
			"contains",
			"equals",
			"notEquals",
			"startsWith",
			"endsWith",
			"in",
			"isNull",
			"isNotNull",
		];
	}
	return [
		"equals",
		"notEquals",
		"gt",
		"gte",
		"lt",
		"lte",
		"in",
		"isNull",
		"isNotNull",
	];
}

function coerceConditionValue(col: StudioColumnMeta, raw: string): unknown {
	const trimmed = raw.trim();
	if (col.kind === "bool") {
		if (trimmed === "true") return true;
		if (trimmed === "false") return false;
		return trimmed;
	}
	if (["int", "serial", "real", "double"].includes(col.kind)) {
		const n = Number(trimmed);
		return Number.isFinite(n) && trimmed !== "" ? n : trimmed;
	}
	return trimmed;
}

function buildVisualWhere(
	table: StudioTableMeta | undefined,
	conditions: VisualCondition[],
	mode: "AND" | "OR",
): Record<string, unknown> {
	if (!table) return {};
	const parts: Record<string, unknown>[] = [];
	for (const c of conditions) {
		const col = table.columns.find((x) => x.tsName === c.column);
		if (!col) continue;
		if (c.op === "isNull") {
			parts.push({ [c.column]: { isNull: true } });
			continue;
		}
		if (c.op === "isNotNull") {
			parts.push({ [c.column]: { isNotNull: true } });
			continue;
		}
		if (c.value.trim() === "") continue;
		if (c.op === "in") {
			const items = c.value
				.split(",")
				.map((s) => coerceConditionValue(col, s));
			parts.push({ [c.column]: { in: items } });
			continue;
		}
		const val = coerceConditionValue(col, c.value);
		const useInsensitive = c.insensitive && isTextKind(col.kind);
		if (c.op === "equals") {
			parts.push({
				[c.column]: useInsensitive
					? { equals: val, mode: "insensitive" }
					: val,
			});
			continue;
		}
		if (c.op === "notEquals") {
			parts.push({
				NOT: {
					[c.column]: useInsensitive
						? { equals: val, mode: "insensitive" }
						: val,
				},
			});
			continue;
		}
		parts.push({
			[c.column]: useInsensitive
				? { [c.op]: val, mode: "insensitive" }
				: { [c.op]: val },
		});
	}
	if (parts.length === 0) return {};
	if (parts.length === 1) return parts[0] ?? {};
	return { [mode]: parts };
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
	if (!text.trim()) return {};
	try {
		const parsed: unknown = JSON.parse(text);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		)
			throw new Error("must be an object");
		return parsed as Record<string, unknown>;
	} catch (err) {
		throw new Error(
			`${label}: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

/** Render args as TypeScript (`db.users.findMany({ ... })`) with accessors. */
export function toTypeScript(
	accessor: string,
	method: string,
	args: Record<string, unknown>,
): string {
	const render = (value: unknown, indent: string): string => {
		if (value === null || value === undefined) return "null";
		if (typeof value === "string") return JSON.stringify(value);
		if (typeof value === "number" || typeof value === "boolean")
			return String(value);
		if (Array.isArray(value)) {
			if (value.length === 0) return "[]";
			return `[\n${value.map((v) => `${indent}  ${render(v, `${indent}  `)},`).join("\n")}\n${indent}]`;
		}
		if (typeof value === "object") {
			const entries = Object.entries(value as Record<string, unknown>);
			if (entries.length === 0) return "{}";
			const safe = (k: string): string =>
				/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
			return `{\n${entries.map(([k, v]) => `${indent}  ${safe(k)}: ${render(v, `${indent}  `)},`).join("\n")}\n${indent}}`;
		}
		return "undefined";
	};
	const keys = Object.keys(args);
	if (keys.length === 0) return `await db.${accessor}.${method}();`;
	return `await db.${accessor}.${method}(${render(args, "")});`;
}

export function QueryPlayground({
	meta,
}: {
	meta: StudioMetaResponse;
}): React.JSX.Element {
	const toast = useToast();
	const accessors = useMemo(() => Object.keys(meta.tables).sort(), [meta]);
	const [accessor, setAccessor] = useState(accessors[0] ?? "");
	const [method, setMethod] = useState<Method>("findMany");
	const [builderMode, setBuilderMode] = useState<"visual" | "json">("visual");
	const [showCode, setShowCode] = useState(false);

	// Visual builder state
	const [conditions, setConditions] = useState<VisualCondition[]>([]);
	const [condMode, setCondMode] = useState<"AND" | "OR">("AND");
	const [includedRels, setIncludedRels] = useState<string[]>([]);
	const [sorts, setSorts] = useState<VisualSort[]>([]);
	const [selectedCols, setSelectedCols] = useState<string[]>([]);
	const [groupByCols, setGroupByCols] = useState<string[]>([]);
	const [aggCount, setAggCount] = useState(true);
	const [aggMetrics, setAggMetrics] = useState<Record<AggFn, string[]>>({
		_sum: [],
		_avg: [],
		_min: [],
		_max: [],
	});

	// Shared / JSON mode state
	const [whereJson, setWhereJson] = useState("{\n  \n}");
	const [withJson, setWithJson] = useState("");
	const [orderByJson, setOrderByJson] = useState("");
	const [selectText, setSelectText] = useState("");
	const [extraJson, setExtraJson] = useState("");
	const [id, setId] = useState("");
	const [take, setTake] = useState("20");
	const [skip, setSkip] = useState("");

	const [result, setResult] = useState<{
		kind: "rows" | "value" | "page";
		rows?: Record<string, unknown>[];
		value?: unknown;
		cursors?: {
			nextCursor: unknown;
			prevCursor: unknown;
			hasMore: boolean;
			hasPrevious: boolean;
		};
	} | null>(null);
	const [running, setRunning] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const nextIdRef = useRef(1);
	const table = meta.tables[accessor];
	const numericColumns = useMemo(
		() => (table ? table.columns.filter((c) => isNumericKind(c.kind)) : []),
		[table],
	);

	const resetBuilder = useCallback(() => {
		setConditions([]);
		setCondMode("AND");
		setIncludedRels([]);
		setSorts([]);
		setSelectedCols([]);
		setGroupByCols([]);
		setAggCount(true);
		setAggMetrics({ _sum: [], _avg: [], _min: [], _max: [] });
		setWhereJson("{\n  \n}");
		setWithJson("");
		setOrderByJson("");
		setSelectText("");
		setExtraJson("");
		setId("");
		setTake("20");
		setSkip("");
		setError(null);
	}, []);

	const handleTableChange = (nextAccessor: string): void => {
		setAccessor(nextAccessor);
		resetBuilder();
		setResult(null);
	};

	const buildVisualArgs = useCallback((): Record<string, unknown> => {
		const args: Record<string, unknown> = {};
		if (method === "findById") {
			if (!id.trim()) throw new Error("Enter an ID to look up");
			const pkCol = table?.columns.find((c) => c.primary);
			if (pkCol && ["int", "serial"].includes(pkCol.kind)) {
				const n = Number(id.trim());
				args.id = Number.isFinite(n) ? n : id.trim();
			} else {
				try {
					args.id = JSON.parse(id) as unknown;
				} catch {
					args.id = id.trim();
				}
			}
		} else {
			const whereObj = buildVisualWhere(table, conditions, condMode);
			if (Object.keys(whereObj).length > 0) args.where = whereObj;
		}

		const supportsWith =
			method === "findMany" ||
			method === "findFirst" ||
			method === "findUnique" ||
			method === "findById" ||
			method === "paginate";
		if (supportsWith && includedRels.length > 0) {
			const withObj: Record<string, boolean> = {};
			for (const rel of includedRels) withObj[rel] = true;
			args.with = withObj;
		}

		const supportsOrder =
			method === "findMany" ||
			method === "findFirst" ||
			method === "paginate" ||
			method === "groupBy";
		if (supportsOrder && sorts.length > 0) {
			const orderObj: Record<string, string> = {};
			for (const s of sorts) orderObj[s.column] = s.dir;
			args.orderBy = orderObj;
		}

		const supportsSelect =
			method === "findMany" ||
			method === "findFirst" ||
			method === "findUnique" ||
			method === "findById" ||
			method === "paginate";
		if (supportsSelect && selectedCols.length > 0) {
			args.select = selectedCols;
		}

		if (method === "groupBy") {
			if (groupByCols.length === 0)
				throw new Error("Pick at least one column to group by");
			args.by = groupByCols;
			if (aggCount) args._count = true;
			for (const fn of ["_sum", "_avg", "_min", "_max"] as const) {
				const cols = aggMetrics[fn];
				if (cols.length > 0) {
					const bag: Record<string, boolean> = {};
					for (const c of cols) bag[c] = true;
					args[fn] = bag;
				}
			}
		}

		if (method === "aggregate") {
			let anyAgg = false;
			if (aggCount) {
				args._count = true;
				anyAgg = true;
			}
			for (const fn of ["_sum", "_avg", "_min", "_max"] as const) {
				const cols = aggMetrics[fn];
				if (cols.length > 0) {
					const bag: Record<string, boolean> = {};
					for (const c of cols) bag[c] = true;
					args[fn] = bag;
					anyAgg = true;
				}
			}
			if (!anyAgg)
				throw new Error("Select at least one statistic to calculate");
		}

		if (
			method === "findMany" ||
			method === "paginate" ||
			method === "groupBy"
		) {
			if (take.trim()) args.take = Number(take);
			if (skip.trim()) args.skip = Number(skip);
		}
		if (method === "findFirst" && skip.trim()) args.skip = Number(skip);

		return args;
	}, [
		aggCount,
		aggMetrics,
		condMode,
		conditions,
		groupByCols,
		id,
		includedRels,
		method,
		selectedCols,
		skip,
		sorts,
		table,
		take,
	]);

	const buildJsonArgs = useCallback((): Record<string, unknown> => {
		const args: Record<string, unknown> = {};
		const whereObj = parseJsonObject(whereJson, "where");
		if (Object.keys(whereObj).length > 0) args.where = whereObj;
		const withObj = parseJsonObject(withJson, "with");
		if (Object.keys(withObj).length > 0) args.with = withObj;
		const orderObj = parseJsonObject(orderByJson, "orderBy");
		if (Object.keys(orderObj).length > 0) args.orderBy = orderObj;
		if (selectText.trim())
			args.select = selectText
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean);
		const extraObj = parseJsonObject(
			extraJson,
			method === "groupBy" ? "aggregations/by/having" : "extra",
		);
		Object.assign(args, extraObj);
		if (
			method === "findMany" ||
			method === "paginate" ||
			method === "groupBy"
		) {
			if (take.trim()) args.take = Number(take);
			if (skip.trim()) args.skip = Number(skip);
		}
		if (method === "findFirst" && skip.trim()) args.skip = Number(skip);
		if (method === "findById") {
			if (!id.trim()) throw new Error("findById needs `id`");
			try {
				args.id = JSON.parse(id) as unknown;
			} catch {
				args.id = id.trim();
			}
		}
		return args;
	}, [
		extraJson,
		id,
		method,
		orderByJson,
		selectText,
		skip,
		take,
		whereJson,
		withJson,
	]);

	const buildArgs = useCallback(
		() => (builderMode === "visual" ? buildVisualArgs() : buildJsonArgs()),
		[builderMode, buildJsonArgs, buildVisualArgs],
	);

	const switchMode = (next: "visual" | "json"): void => {
		if (next === "json" && builderMode === "visual") {
			try {
				const built = buildVisualArgs();
				setWhereJson(
					built.where ? JSON.stringify(built.where, null, 2) : "{}",
				);
				setWithJson(
					built.with ? JSON.stringify(built.with, null, 2) : "",
				);
				setOrderByJson(
					built.orderBy ? JSON.stringify(built.orderBy, null, 2) : "",
				);
				setSelectText(
					Array.isArray(built.select)
						? (built.select as string[]).join(", ")
						: "",
				);
				const rest: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(built)) {
					if (
						![
							"where",
							"with",
							"orderBy",
							"select",
							"take",
							"skip",
							"id",
						].includes(k)
					) {
						rest[k] = v;
					}
				}
				setExtraJson(
					Object.keys(rest).length > 0
						? JSON.stringify(rest, null, 2)
						: "",
				);
			} catch {
				// Keep current JSON fields if visual args are incomplete
			}
		}
		setBuilderMode(next);
	};

	const run = useCallback(async (): Promise<void> => {
		setRunning(true);
		setError(null);
		try {
			const args = buildArgs();
			const res = await api.query({ accessor, method, args });
			if (res.rows) setResult({ kind: "rows", rows: res.rows });
			else if (res.items)
				setResult({
					kind: "page",
					rows: res.items,
					cursors: {
						nextCursor: res.nextCursor ?? null,
						prevCursor: res.prevCursor ?? null,
						hasMore: res.hasMore === true,
						hasPrevious: res.hasPrevious === true,
					},
				});
			else if (res.row !== undefined)
				setResult({ kind: "rows", rows: res.row ? [res.row] : [] });
			else setResult({ kind: "value", value: res.result });
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
			setResult(null);
		} finally {
			setRunning(false);
		}
	}, [accessor, buildArgs, method]);

	useEffect(() => {
		const onKey = (e: KeyboardEvent): void => {
			if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
				e.preventDefault();
				void run();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [run]);

	let preview = "";
	let previewError: string | null = null;
	try {
		preview = toTypeScript(accessor, method, buildArgs());
	} catch (err) {
		previewError = err instanceof Error ? err.message : String(err);
	}

	const activeMethod = METHOD_OPTIONS.find((m) => m.id === method);

	const applyPreset = (preset: "latest" | "count" | "withRels"): void => {
		if (!table) return;
		setBuilderMode("visual");
		setError(null);
		if (preset === "latest") {
			setMethod("findMany");
			setConditions([]);
			setIncludedRels([]);
			setSelectedCols([]);
			setTake("20");
			setSkip("");
			const dateCol =
				table.columns.find((c) => c.tsName === "createdAt") ??
				table.columns.find((c) => c.kind === "timestamp") ??
				table.columns[0];
			if (dateCol) {
				setSorts([
					{
						id: nextIdRef.current++,
						column: dateCol.tsName,
						dir: "desc",
					},
				]);
			} else {
				setSorts([]);
			}
		} else if (preset === "count") {
			setMethod("count");
			setConditions([]);
		} else if (preset === "withRels") {
			setMethod("findMany");
			setConditions([]);
			setSelectedCols([]);
			setTake("20");
			setIncludedRels(table.relations.slice(0, 3).map((r) => r.name));
		}
	};

	const addCondition = (): void => {
		const first = table?.columns[0];
		if (!first) return;
		setConditions((prev) => [
			...prev,
			{
				id: nextIdRef.current++,
				column: first.tsName,
				op: opsForColumn(first)[0] ?? "equals",
				value: "",
				insensitive: false,
			},
		]);
	};

	const addSort = (): void => {
		const first = table?.columns[0];
		if (!first) return;
		setSorts((prev) => [
			...prev,
			{
				id: nextIdRef.current++,
				column: first.tsName,
				dir: "desc",
			},
		]);
	};

	const toggleAggMetric = (fn: AggFn, col: string): void => {
		setAggMetrics((prev) => {
			const cur = prev[fn];
			const next = cur.includes(col)
				? cur.filter((c) => c !== col)
				: [...cur, col];
			return { ...prev, [fn]: next };
		});
	};

	const supportsWhere = method !== "findById";
	const supportsWith =
		method === "findMany" ||
		method === "findFirst" ||
		method === "findUnique" ||
		method === "findById" ||
		method === "paginate";
	const supportsSort =
		method === "findMany" ||
		method === "findFirst" ||
		method === "paginate" ||
		method === "groupBy";
	const supportsSelect =
		method === "findMany" ||
		method === "findFirst" ||
		method === "findUnique" ||
		method === "findById" ||
		method === "paginate";

	return (
		<div className="flex h-full flex-col gap-3 overflow-auto p-4">
			<div className="flex flex-wrap items-center gap-2">
				<div>
					<h1 className="text-base font-semibold">Query builder</h1>
					<p className="text-xs text-muted-foreground">
						Build queries visually without writing JSON or SQL — or
						switch to JSON / copy as TypeScript anytime.
					</p>
				</div>
				<div className="ml-auto flex flex-wrap items-center gap-2">
					<Tabs
						tabs={[
							{ id: "visual" as const, label: "Visual" },
							{ id: "json" as const, label: "JSON" },
						]}
						active={builderMode}
						onChange={switchMode}
					/>
					<Button
						variant={showCode ? "secondary" : "outline"}
						size="sm"
						onClick={() => setShowCode((v) => !v)}
					>
						<IconCode />
						{showCode ? "Hide code" : "Code"}
					</Button>
				</div>
			</div>

			{/* Quick starters */}
			<div className="flex flex-wrap items-center gap-1.5 text-xs">
				<span className="inline-flex items-center gap-1 text-muted-foreground">
					<IconSparkles />
					Quick start:
				</span>
				<Button
					variant="outline"
					size="sm"
					onClick={() => applyPreset("latest")}
				>
					Latest 20
				</Button>
				<Button
					variant="outline"
					size="sm"
					onClick={() => applyPreset("count")}
				>
					Count all
				</Button>
				{table && table.relations.length > 0 ? (
					<Button
						variant="outline"
						size="sm"
						onClick={() => applyPreset("withRels")}
					>
						Include relations
					</Button>
				) : null}
				<Button
					variant="ghost"
					size="sm"
					onClick={() => {
						resetBuilder();
						setResult(null);
					}}
				>
					<IconReset />
					Reset
				</Button>
			</div>

			<div
				className={cn(
					"grid grid-cols-1 gap-3",
					showCode ? "lg:grid-cols-3" : "",
				)}
			>
				<Card className={showCode ? "lg:col-span-2" : ""}>
					<CardContent className="flex flex-col gap-4 pt-4">
						{/* Top row: Table + Action + Limit/Skip */}
						<div className="flex flex-wrap items-end gap-3">
							<Field label="Table">
								<Select
									value={accessor}
									onChange={(e) =>
										handleTableChange(e.target.value)
									}
								>
									{accessors.map((a) => (
										<option key={a} value={a}>
											{a}
										</option>
									))}
								</Select>
							</Field>
							<Field label="What do you want to do?">
								<Select
									value={method}
									onChange={(e) =>
										setMethod(e.target.value as Method)
									}
								>
									{METHOD_OPTIONS.map((m) => (
										<option key={m.id} value={m.id}>
											{m.label} ({m.id})
										</option>
									))}
								</Select>
							</Field>
							{method === "findById" ? (
								<Field label="ID value">
									<Input
										className="mono w-64"
										value={id}
										onChange={(e) => setId(e.target.value)}
										placeholder="Paste primary key…"
									/>
								</Field>
							) : null}
							{(method === "findMany" ||
								method === "paginate" ||
								method === "groupBy") && (
								<>
									<Field label="Max rows">
										<Input
											type="number"
											min={1}
											max={500}
											className="mono w-24"
											value={take}
											onChange={(e) =>
												setTake(e.target.value)
											}
										/>
									</Field>
									<Field label="Skip first">
										<Input
											type="number"
											min={0}
											className="mono w-24"
											placeholder="0"
											value={skip}
											onChange={(e) =>
												setSkip(e.target.value)
											}
										/>
									</Field>
								</>
							)}
							{method === "findFirst" && (
								<Field label="Skip first">
									<Input
										type="number"
										min={0}
										className="mono w-24"
										placeholder="0"
										value={skip}
										onChange={(e) =>
											setSkip(e.target.value)
										}
									/>
								</Field>
							)}
						</div>
						{activeMethod ? (
							<p className="-mt-2 text-xs text-muted-foreground">
								{activeMethod.hint}
							</p>
						) : null}

						{builderMode === "visual" ? (
							<div className="flex flex-col gap-4">
								{/* Conditions */}
								{supportsWhere && table ? (
									<div className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-3">
										<div className="flex flex-wrap items-center gap-2">
											<span className="inline-flex items-center gap-1.5 text-xs font-semibold">
												<IconSliders />
												Filter rows
											</span>
											{conditions.length > 1 ? (
												<Select
													className="h-7 text-xs"
													value={condMode}
													onChange={(e) =>
														setCondMode(
															e.target.value as
																| "AND"
																| "OR",
														)
													}
												>
													<option value="AND">
														Match ALL conditions
													</option>
													<option value="OR">
														Match ANY condition
													</option>
												</Select>
											) : null}
											<Button
												variant="outline"
												size="sm"
												className="ml-auto"
												onClick={addCondition}
											>
												<IconPlus />
												Add condition
											</Button>
										</div>
										{conditions.length === 0 ? (
											<p className="text-xs text-muted-foreground">
												No filters — all rows in{" "}
												<span className="mono">
													{accessor}
												</span>{" "}
												will match.
											</p>
										) : (
											<div className="flex flex-col gap-2">
												{conditions.map((c) => {
													const col =
														table.columns.find(
															(x) =>
																x.tsName ===
																c.column,
														);
													const enums = col
														? enumValues(col)
														: null;
													const needsValue =
														c.op !== "isNull" &&
														c.op !== "isNotNull";
													return (
														<div
															key={c.id}
															className="flex flex-wrap items-center gap-1.5"
														>
															<Select
																value={c.column}
																onChange={(
																	e,
																) => {
																	const nextCol =
																		table.columns.find(
																			(
																				x,
																			) =>
																				x.tsName ===
																				e
																					.target
																					.value,
																		);
																	setConditions(
																		(
																			prev,
																		) =>
																			prev.map(
																				(
																					x,
																				) =>
																					x.id ===
																					c.id
																						? {
																								...x,
																								column: e
																									.target
																									.value,
																								op: nextCol
																									? (opsForColumn(
																											nextCol,
																										)[0] ??
																										"equals")
																									: "equals",
																								value: "",
																							}
																						: x,
																			),
																	);
																}}
															>
																{table.columns.map(
																	(
																		colOpt,
																	) => (
																		<option
																			key={
																				colOpt.tsName
																			}
																			value={
																				colOpt.tsName
																			}
																		>
																			{
																				colOpt.tsName
																			}
																		</option>
																	),
																)}
															</Select>
															<Select
																value={c.op}
																onChange={(e) =>
																	setConditions(
																		(
																			prev,
																		) =>
																			prev.map(
																				(
																					x,
																				) =>
																					x.id ===
																					c.id
																						? {
																								...x,
																								op: e
																									.target
																									.value,
																							}
																						: x,
																			),
																	)
																}
															>
																{(col
																	? opsForColumn(
																			col,
																		)
																	: ["equals"]
																).map((op) => (
																	<option
																		key={op}
																		value={
																			op
																		}
																	>
																		{OP_LABELS[
																			op
																		] ?? op}
																	</option>
																))}
															</Select>
															{needsValue ? (
																col?.kind ===
																"bool" ? (
																	<Select
																		value={
																			c.value
																		}
																		onChange={(
																			e,
																		) =>
																			setConditions(
																				(
																					prev,
																				) =>
																					prev.map(
																						(
																							x,
																						) =>
																							x.id ===
																							c.id
																								? {
																										...x,
																										value: e
																											.target
																											.value,
																									}
																								: x,
																					),
																			)
																		}
																	>
																		<option value="">
																			Choose…
																		</option>
																		<option value="true">
																			true
																		</option>
																		<option value="false">
																			false
																		</option>
																	</Select>
																) : enums &&
																	c.op !==
																		"in" ? (
																	<Select
																		value={
																			c.value
																		}
																		onChange={(
																			e,
																		) =>
																			setConditions(
																				(
																					prev,
																				) =>
																					prev.map(
																						(
																							x,
																						) =>
																							x.id ===
																							c.id
																								? {
																										...x,
																										value: e
																											.target
																											.value,
																									}
																								: x,
																					),
																			)
																		}
																	>
																		<option value="">
																			Choose…
																		</option>
																		{enums.map(
																			(
																				ev,
																			) => (
																				<option
																					key={
																						ev
																					}
																					value={
																						ev
																					}
																				>
																					{
																						ev
																					}
																				</option>
																			),
																		)}
																	</Select>
																) : (
																	<Input
																		type={
																			col &&
																			[
																				"int",
																				"serial",
																				"real",
																				"double",
																			].includes(
																				col.kind,
																			) &&
																			c.op !==
																				"in"
																				? "number"
																				: col?.kind ===
																						"date"
																					? "date"
																					: col?.kind ===
																							"timestamp"
																						? "datetime-local"
																						: "text"
																		}
																		className="w-56"
																		placeholder={
																			c.op ===
																			"in"
																				? "a, b, c"
																				: "Type a value…"
																		}
																		value={
																			c.value
																		}
																		onChange={(
																			e,
																		) =>
																			setConditions(
																				(
																					prev,
																				) =>
																					prev.map(
																						(
																							x,
																						) =>
																							x.id ===
																							c.id
																								? {
																										...x,
																										value: e
																											.target
																											.value,
																									}
																								: x,
																					),
																			)
																		}
																	/>
																)
															) : null}
															{col &&
															isTextKind(
																col.kind,
															) &&
															needsValue &&
															c.op !== "in" ? (
																<label className="flex items-center gap-1 text-xs text-muted-foreground">
																	<input
																		type="checkbox"
																		checked={
																			c.insensitive
																		}
																		onChange={(
																			e,
																		) =>
																			setConditions(
																				(
																					prev,
																				) =>
																					prev.map(
																						(
																							x,
																						) =>
																							x.id ===
																							c.id
																								? {
																										...x,
																										insensitive:
																											e
																												.target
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
																aria-label="Remove condition"
																onClick={() =>
																	setConditions(
																		(
																			prev,
																		) =>
																			prev.filter(
																				(
																					x,
																				) =>
																					x.id !==
																					c.id,
																			),
																	)
																}
															>
																<IconClose />
															</Button>
														</div>
													);
												})}
											</div>
										)}
									</div>
								) : null}

								{/* GroupBy & Aggregate */}
								{(method === "groupBy" ||
									method === "aggregate") &&
								table ? (
									<div className="flex flex-col gap-3 rounded-md border border-border bg-background/50 p-3">
										{method === "groupBy" ? (
											<div className="flex flex-col gap-1.5">
												<span className="text-xs font-semibold">
													Group by columns
												</span>
												<div className="flex flex-wrap gap-1.5">
													{table.columns.map(
														(col) => {
															const active =
																groupByCols.includes(
																	col.tsName,
																);
															return (
																<button
																	key={
																		col.tsName
																	}
																	type="button"
																	onClick={() =>
																		setGroupByCols(
																			(
																				prev,
																			) =>
																				active
																					? prev.filter(
																							(
																								c,
																							) =>
																								c !==
																								col.tsName,
																						)
																					: [
																							...prev,
																							col.tsName,
																						],
																		)
																	}
																	className={cn(
																		"mono rounded-full border px-2.5 py-0.5 text-xs transition-colors",
																		active
																			? "border-primary bg-accent text-accent-foreground"
																			: "border-border bg-card text-muted-foreground hover:text-foreground",
																	)}
																>
																	{col.tsName}
																</button>
															);
														},
													)}
												</div>
											</div>
										) : null}
										<div className="flex flex-col gap-2">
											<span className="text-xs font-semibold">
												Statistics to calculate
											</span>
											<label className="flex items-center gap-2 text-xs">
												<input
													type="checkbox"
													checked={aggCount}
													onChange={(e) =>
														setAggCount(
															e.target.checked,
														)
													}
												/>
												Count rows
											</label>
											{numericColumns.length > 0 ? (
												<div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
													{(
														[
															["_sum", "Sum"],
															["_avg", "Average"],
															["_min", "Min"],
															["_max", "Max"],
														] as const
													).map(([fn, label]) => (
														<div
															key={fn}
															className="flex flex-wrap items-center gap-1 text-xs"
														>
															<span className="w-16 text-muted-foreground">
																{label}:
															</span>
															{numericColumns.map(
																(col) => {
																	const active =
																		aggMetrics[
																			fn
																		].includes(
																			col.tsName,
																		);
																	return (
																		<button
																			key={
																				col.tsName
																			}
																			type="button"
																			onClick={() =>
																				toggleAggMetric(
																					fn,
																					col.tsName,
																				)
																			}
																			className={cn(
																				"mono rounded border px-2 py-0.5 text-[11px] transition-colors",
																				active
																					? "border-primary bg-accent text-accent-foreground"
																					: "border-border bg-card text-muted-foreground hover:text-foreground",
																			)}
																		>
																			{
																				col.tsName
																			}
																		</button>
																	);
																},
															)}
														</div>
													))}
												</div>
											) : null}
										</div>
									</div>
								) : null}

								{/* Sort + Include Relations */}
								<div className="grid grid-cols-1 gap-3 md:grid-cols-2">
									{supportsSort && table ? (
										<div className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-3">
											<div className="flex items-center justify-between">
												<span className="text-xs font-semibold">
													Sort order
												</span>
												<Button
													variant="outline"
													size="sm"
													onClick={addSort}
												>
													<IconPlus />
													Add sort
												</Button>
											</div>
											{sorts.length === 0 ? (
												<p className="text-xs text-muted-foreground">
													Default database order.
												</p>
											) : (
												<div className="flex flex-col gap-1.5">
													{sorts.map((s) => (
														<div
															key={s.id}
															className="flex items-center gap-1.5"
														>
															<Select
																value={s.column}
																onChange={(e) =>
																	setSorts(
																		(
																			prev,
																		) =>
																			prev.map(
																				(
																					x,
																				) =>
																					x.id ===
																					s.id
																						? {
																								...x,
																								column: e
																									.target
																									.value,
																							}
																						: x,
																			),
																	)
																}
															>
																{table.columns.map(
																	(c) => (
																		<option
																			key={
																				c.tsName
																			}
																			value={
																				c.tsName
																			}
																		>
																			{
																				c.tsName
																			}
																		</option>
																	),
																)}
															</Select>
															<Select
																value={s.dir}
																onChange={(e) =>
																	setSorts(
																		(
																			prev,
																		) =>
																			prev.map(
																				(
																					x,
																				) =>
																					x.id ===
																					s.id
																						? {
																								...x,
																								dir: e
																									.target
																									.value as
																									| "asc"
																									| "desc",
																							}
																						: x,
																			),
																	)
																}
															>
																<option value="asc">
																	Ascending (A
																	→ Z)
																</option>
																<option value="desc">
																	Descending
																	(Z → A)
																</option>
															</Select>
															<Button
																variant="ghost"
																size="sm"
																aria-label="Remove sort"
																onClick={() =>
																	setSorts(
																		(
																			prev,
																		) =>
																			prev.filter(
																				(
																					x,
																				) =>
																					x.id !==
																					s.id,
																			),
																	)
																}
															>
																<IconClose />
															</Button>
														</div>
													))}
												</div>
											)}
										</div>
									) : null}

									{supportsWith &&
									table &&
									table.relations.length > 0 ? (
										<div className="flex flex-col gap-2 rounded-md border border-border bg-background/50 p-3">
											<span className="text-xs font-semibold">
												Include related data
											</span>
											<div className="flex flex-wrap gap-1.5">
												{table.relations.map((rel) => {
													const active =
														includedRels.includes(
															rel.name,
														);
													return (
														<button
															key={rel.name}
															type="button"
															onClick={() =>
																setIncludedRels(
																	(prev) =>
																		active
																			? prev.filter(
																					(
																						r,
																					) =>
																						r !==
																						rel.name,
																				)
																			: [
																					...prev,
																					rel.name,
																				],
																)
															}
															className={cn(
																"inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors",
																active
																	? "border-primary bg-accent text-accent-foreground"
																	: "border-border bg-card text-muted-foreground hover:text-foreground",
															)}
														>
															<span className="mono font-medium">
																{rel.name}
															</span>
															<span className="opacity-70">
																(
																{
																	rel.targetAccessor
																}
																)
															</span>
														</button>
													);
												})}
											</div>
										</div>
									) : null}
								</div>

								{/* Columns to show */}
								{supportsSelect && table ? (
									<div className="flex flex-col gap-1.5 rounded-md border border-border bg-background/50 p-3">
										<div className="flex items-center justify-between">
											<span className="text-xs font-semibold">
												Columns to return{" "}
												<span className="font-normal text-muted-foreground">
													(
													{selectedCols.length === 0
														? "all columns"
														: `${selectedCols.length} selected`}
													)
												</span>
											</span>
											{selectedCols.length > 0 ? (
												<Button
													variant="ghost"
													size="sm"
													className="h-6 px-2 text-[11px]"
													onClick={() =>
														setSelectedCols([])
													}
												>
													All columns
												</Button>
											) : null}
										</div>
										<div className="flex flex-wrap gap-1.5">
											{table.columns.map((col) => {
												const active =
													selectedCols.includes(
														col.tsName,
													);
												return (
													<button
														key={col.tsName}
														type="button"
														onClick={() =>
															setSelectedCols(
																(prev) =>
																	active
																		? prev.filter(
																				(
																					c,
																				) =>
																					c !==
																					col.tsName,
																			)
																		: [
																				...prev,
																				col.tsName,
																			],
															)
														}
														className={cn(
															"mono rounded-full border px-2.5 py-0.5 text-xs transition-colors",
															active
																? "border-primary bg-accent text-accent-foreground"
																: "border-border bg-card text-muted-foreground hover:text-foreground",
														)}
													>
														{col.tsName}
													</button>
												);
											})}
										</div>
									</div>
								) : null}
							</div>
						) : (
							/* Raw JSON mode for power users */
							<div className="flex flex-col gap-2">
								{method !== "findById" ? (
									<Field label="where (JSON)">
										<Textarea
											rows={4}
											value={whereJson}
											onChange={(e) =>
												setWhereJson(e.target.value)
											}
											placeholder='{"published": true}'
										/>
									</Field>
								) : null}
								<div className="grid grid-cols-1 gap-2 md:grid-cols-2">
									<Field label="with (JSON)">
										<Textarea
											rows={3}
											value={withJson}
											onChange={(e) =>
												setWithJson(e.target.value)
											}
											placeholder='{"author": true}'
										/>
									</Field>
									<Field label="orderBy (JSON)">
										<Textarea
											rows={3}
											value={orderByJson}
											onChange={(e) =>
												setOrderByJson(e.target.value)
											}
											placeholder='{"createdAt": "desc"}'
										/>
									</Field>
								</div>
								<div className="grid grid-cols-1 gap-2 md:grid-cols-2">
									<Field label="select (comma-separated)">
										<Input
											className="mono"
											value={selectText}
											onChange={(e) =>
												setSelectText(e.target.value)
											}
											placeholder="id, email"
										/>
									</Field>
									<Field
										label={
											method === "groupBy"
												? 'by + aggregations (JSON: {"by": [...], "_count": true})'
												: method === "aggregate"
													? 'aggregations (JSON: {"_count": true, "_avg": {...}})'
													: method === "paginate"
														? "cursors (JSON: after/before)"
														: "extra args (JSON)"
										}
									>
										<Textarea
											rows={2}
											value={extraJson}
											onChange={(e) =>
												setExtraJson(e.target.value)
											}
											placeholder={
												method === "groupBy"
													? '{"by": ["status"], "_count": true}'
													: method === "aggregate"
														? '{"_count": true}'
														: "{}"
											}
										/>
									</Field>
								</div>
							</div>
						)}

						{/* Run / Copy bar */}
						<div className="flex flex-wrap items-center gap-2 pt-1">
							<Button
								disabled={running}
								onClick={() => void run()}
							>
								<IconPlay />
								{running ? "Running…" : "Run query (⌘↵)"}
							</Button>
							<Button
								variant="outline"
								disabled={previewError !== null}
								onClick={() => {
									void navigator.clipboard
										.writeText(
											`import { db } from "./neoorm/client";\n\nconst result = ${preview}\n`,
										)
										.then(
											() => toast("Copied TypeScript"),
											() =>
												toast(
													"Clipboard copy failed",
													"error",
												),
										);
								}}
							>
								<IconCopy />
								Copy TypeScript
							</Button>
						</div>
					</CardContent>
				</Card>

				{showCode ? (
					<Card>
						<CardHeader>
							<CardTitle>TypeScript preview</CardTitle>
						</CardHeader>
						<CardContent>
							{previewError ? (
								<p className="text-xs text-destructive">
									{previewError}
								</p>
							) : (
								<pre className="mono max-h-96 overflow-auto rounded bg-muted p-3 text-xs whitespace-pre-wrap">
									{preview}
								</pre>
							)}
						</CardContent>
					</Card>
				) : null}
			</div>

			{error ? (
				<Card>
					<CardHeader>
						<CardTitle className="text-destructive">
							Query error
						</CardTitle>
					</CardHeader>
					<CardContent>
						<pre className="mono text-xs whitespace-pre-wrap text-destructive">
							{error}
						</pre>
					</CardContent>
				</Card>
			) : null}

			{running ? (
				<p className="flex items-center gap-2 text-xs text-muted-foreground">
					<Spinner /> Running query…
				</p>
			) : null}

			{result ? (
				result.kind === "rows" || result.kind === "page" ? (
					<div className="flex flex-col gap-2">
						<div className="flex items-center gap-2">
							<Badge>
								{(result.rows ?? []).length} row
								{(result.rows ?? []).length === 1 ? "" : "s"}
							</Badge>
							<Button
								variant="outline"
								size="sm"
								onClick={() => {
									void navigator.clipboard
										.writeText(
											JSON.stringify(
												result.rows ?? [],
												null,
												2,
											),
										)
										.then(
											() => toast("Copied result JSON"),
											() =>
												toast(
													"Clipboard copy failed",
													"error",
												),
										);
								}}
							>
								<IconCopy />
								Copy JSON
							</Button>
						</div>
						<ResultTable rows={result.rows ?? []} />
						{result.kind === "page" ? (
							<pre className="mono overflow-auto rounded-md border border-border p-3 text-xs">
								{JSON.stringify(result.cursors, null, 2)}
							</pre>
						) : null}
					</div>
				) : typeof result.value === "number" ? (
					<Card>
						<CardContent className="flex items-baseline gap-2 py-6">
							<span className="mono text-3xl font-bold">
								{result.value.toLocaleString()}
							</span>
							<span className="text-sm text-muted-foreground">
								matching row{result.value === 1 ? "" : "s"} in{" "}
								<span className="mono">{accessor}</span>
							</span>
						</CardContent>
					</Card>
				) : typeof result.value === "boolean" ? (
					<Card>
						<CardContent className="flex items-center gap-2 py-5 text-sm">
							<Badge
								className={
									result.value
										? "border-success/30 bg-success/15 text-success"
										: ""
								}
							>
								{result.value ? "Yes" : "No"}
							</Badge>
							<span className="text-muted-foreground">
								{result.value
									? `At least one matching row exists in ${accessor}.`
									: `No matching rows found in ${accessor}.`}
							</span>
						</CardContent>
					</Card>
				) : (
					<Card>
						<CardHeader>
							<CardTitle>Result</CardTitle>
						</CardHeader>
						<CardContent>
							<pre className="mono overflow-auto rounded-md bg-muted p-3 text-xs">
								{JSON.stringify(result.value, null, 2)}
							</pre>
						</CardContent>
					</Card>
				)
			) : !error && !running ? (
				<Empty
					title="Ready to run"
					hint="Pick a table, add optional filters or sorting, and press Run query (or ⌘↵)."
				/>
			) : null}
		</div>
	);
}
