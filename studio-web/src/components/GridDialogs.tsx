import { useEffect, useState } from "react";
import {
	api,
	editText,
	enumValues,
	isJsonKind,
	StudioApiError,
	type StudioColumnMeta,
	type StudioTableMeta,
} from "../api";
import { IconCheck } from "./icons";
import { Button, Dialog, Input, Select, Textarea } from "./ui";

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function nowLocalInput(): string {
	const d = new Date();
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function todayDateInput(): string {
	const d = new Date();
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function nowTimeInput(): string {
	const d = new Date();
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function toLocalInput(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function coerceInputValue(column: StudioColumnMeta, raw: string): unknown {
	if (raw === "") return undefined;
	if (["int", "serial", "real", "double"].includes(column.kind)) {
		const n = Number(raw);
		return Number.isFinite(n) ? n : raw;
	}
	return raw;
}

function initialTextFor(column: StudioColumnMeta, value: unknown): string {
	if (value === undefined || value === null) return "";
	if (column.kind === "timestamp") {
		const raw =
			typeof value === "string"
				? value
				: ((value as { value?: string } | null)?.value ?? "");
		return raw ? toLocalInput(raw) : "";
	}
	return editText(value);
}

export function TypedFieldInput({
	column,
	value,
	onChange,
	allowDefault = true,
}: {
	column: StudioColumnMeta;
	value: unknown;
	onChange: (v: unknown) => void;
	allowDefault?: boolean;
}): React.JSX.Element {
	const isNull = value === null;
	const [text, setText] = useState<string>(() =>
		initialTextFor(column, value),
	);

	useEffect(() => {
		if (value === undefined) setText("");
		else if (value !== null) setText(initialTextFor(column, value));
	}, [column, value]);

	const nullToggle = column.nullable ? (
		<Button
			size="sm"
			variant={isNull ? "secondary" : "outline"}
			className="mono shrink-0 px-2 text-[11px]"
			title={
				isNull
					? allowDefault
						? "Clear explicit NULL (use default)"
						: "Clear NULL"
					: "Set explicitly to NULL"
			}
			onClick={() => {
				if (isNull) {
					setText("");
					onChange(undefined);
				} else {
					setText("");
					onChange(null);
				}
			}}
		>
			{isNull ? (
				<>
					NULL <IconCheck />
				</>
			) : (
				"NULL"
			)}
		</Button>
	) : null;

	if (column.kind === "bool") {
		const selectValue =
			value === true
				? "true"
				: value === false
					? "false"
					: value === null
						? "__null__"
						: "";
		return (
			<Select
				value={selectValue}
				onChange={(e) => {
					const v = e.target.value;
					if (v === "") onChange(undefined);
					else if (v === "__null__") onChange(null);
					else onChange(v === "true");
				}}
			>
				{allowDefault ? (
					<option value="">— (default)</option>
				) : (
					<option value="">Select…</option>
				)}
				<option value="true">true</option>
				<option value="false">false</option>
				{column.nullable ? (
					<option value="__null__">NULL</option>
				) : null}
			</Select>
		);
	}

	const enums = enumValues(column);
	if (enums) {
		const selectValue =
			typeof value === "string"
				? value
				: value === null
					? "__null__"
					: "";
		return (
			<Select
				value={selectValue}
				onChange={(e) => {
					const v = e.target.value;
					if (v === "") onChange(undefined);
					else if (v === "__null__") onChange(null);
					else onChange(v);
				}}
			>
				{allowDefault ? (
					<option value="">— (default)</option>
				) : (
					<option value="">Select…</option>
				)}
				{column.nullable ? (
					<option value="__null__">NULL</option>
				) : null}
				{enums.map((ev) => (
					<option key={ev} value={ev}>
						{ev}
					</option>
				))}
			</Select>
		);
	}

	if (isNull) {
		return (
			<div className="flex items-center gap-2">
				<div className="flex h-8 flex-1 items-center rounded-md border border-dashed border-border bg-muted/50 px-2.5">
					<span className="grid-cell-null">NULL</span>
				</div>
				{nullToggle}
			</div>
		);
	}

	if (column.kind === "timestamp") {
		return (
			<div className="flex items-center gap-1.5">
				<Input
					type="datetime-local"
					value={text}
					onChange={(e) => {
						setText(e.target.value);
						onChange(
							e.target.value === "" ? undefined : e.target.value,
						);
					}}
				/>
				<Button
					size="sm"
					variant="outline"
					className="shrink-0"
					onClick={() => {
						const now = nowLocalInput();
						setText(now);
						onChange(now);
					}}
				>
					Now
				</Button>
				{nullToggle}
			</div>
		);
	}

	if (column.kind === "date" || column.kind === "time") {
		return (
			<div className="flex items-center gap-1.5">
				<Input
					type={column.kind}
					value={text}
					onChange={(e) => {
						setText(e.target.value);
						onChange(
							e.target.value === "" ? undefined : e.target.value,
						);
					}}
				/>
				<Button
					size="sm"
					variant="outline"
					className="shrink-0"
					onClick={() => {
						const now =
							column.kind === "date"
								? todayDateInput()
								: nowTimeInput();
						setText(now);
						onChange(now);
					}}
				>
					{column.kind === "date" ? "Today" : "Now"}
				</Button>
				{nullToggle}
			</div>
		);
	}

	if (column.kind === "uuid" || column.kind === "id") {
		return (
			<div className="flex items-center gap-1.5">
				<Input
					placeholder={
						allowDefault
							? "Leave empty for default…"
							: `${column.kind}…`
					}
					value={text}
					onChange={(e) => {
						setText(e.target.value);
						onChange(
							e.target.value === "" ? undefined : e.target.value,
						);
					}}
				/>
				<Button
					size="sm"
					variant="outline"
					className="shrink-0"
					title="Generate a UUID"
					onClick={() => {
						const id = crypto.randomUUID();
						setText(id);
						onChange(id);
					}}
				>
					Gen
				</Button>
				{nullToggle}
			</div>
		);
	}

	if (isJsonKind(column.kind) || column.kind.endsWith("Array")) {
		return (
			<div className="flex items-start gap-1.5">
				<Textarea
					rows={3}
					placeholder={
						isJsonKind(column.kind) ? '{"key": "value"}' : "[...]"
					}
					value={text}
					onChange={(e) => {
						setText(e.target.value);
						onChange(
							e.target.value === "" ? undefined : e.target.value,
						);
					}}
				/>
				{nullToggle}
			</div>
		);
	}

	return (
		<div className="flex items-center gap-1.5">
			<Input
				placeholder={
					column.nullable
						? `${column.kind} (leave empty for default, or click NULL)`
						: `${column.kind}…`
				}
				value={text}
				onChange={(e) => {
					setText(e.target.value);
					onChange(coerceInputValue(column, e.target.value));
				}}
			/>
			{nullToggle}
		</div>
	);
}

export function NewRowDialog({
	open,
	table,
	initialData,
	onClose,
	onCreate,
}: {
	open: boolean;
	table: StudioTableMeta;
	initialData?: Record<string, unknown>;
	onClose: () => void;
	onCreate: (
		data: Record<string, unknown>,
		keepOpen: boolean,
	) => Promise<void>;
}): React.JSX.Element {
	const editable = table.columns.filter((c) => !c.generated && !c.updatedAt);
	const [data, setData] = useState<Record<string, unknown>>({});
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [resetKey, setResetKey] = useState(0);

	useEffect(() => {
		if (open) {
			setData(initialData ? { ...initialData } : {});
			setError(null);
			setResetKey((k) => k + 1);
		}
	}, [open, initialData]);

	const submit = (keepOpen: boolean): void => {
		setSaving(true);
		setError(null);
		onCreate(data, keepOpen)
			.then(() => {
				if (keepOpen) {
					setData({});
					setResetKey((k) => k + 1);
				}
			})
			.catch((err: unknown) => {
				setError(
					err instanceof StudioApiError
						? `${err.code}: ${err.message}`
						: err instanceof Error
							? err.message
							: String(err),
				);
			})
			.finally(() => setSaving(false));
	};

	return (
		<Dialog
			open={open}
			onClose={onClose}
			title={
				initialData
					? `Duplicate ${table.accessor} row`
					: `New ${table.accessor} row`
			}
			wide
		>
			<div className="flex flex-col gap-3">
				{editable.map((col) => (
					<div key={col.tsName} className="flex flex-col gap-1">
						<span className="mono text-xs font-medium">
							{col.tsName}{" "}
							<span className="font-normal text-muted-foreground">
								({col.kind}
								{col.nullable ? ", nullable" : ""}
								{col.defaultNow ? ", default now" : ""}
								{col.defaultValue !== undefined
									? `, default ${JSON.stringify(col.defaultValue)}`
									: ""}
								)
							</span>
						</span>
						<TypedFieldInput
							key={`${col.tsName}:${resetKey}`}
							column={col}
							value={data[col.tsName]}
							onChange={(v) =>
								setData((prev) => {
									const next = { ...prev };
									if (v === undefined)
										delete next[col.tsName];
									else next[col.tsName] = v;
									return next;
								})
							}
						/>
					</div>
				))}
				{error ? (
					<span className="rounded-md border border-destructive px-2.5 py-1.5 text-xs text-destructive">
						{error}
					</span>
				) : null}
				<div className="flex justify-end gap-2">
					<Button variant="outline" onClick={onClose}>
						Cancel
					</Button>
					<Button
						variant="secondary"
						disabled={saving}
						onClick={() => submit(true)}
					>
						{saving ? "Creating…" : "Create & add another"}
					</Button>
					<Button disabled={saving} onClick={() => submit(false)}>
						{saving ? "Creating…" : "Create"}
					</Button>
				</div>
			</div>
		</Dialog>
	);
}

export function BulkEditDialog({
	open,
	table,
	count,
	onClose,
	onApply,
}: {
	open: boolean;
	table: StudioTableMeta;
	count: number;
	onClose: () => void;
	onApply: (column: string, value: unknown) => Promise<void>;
}): React.JSX.Element {
	const editable = table.columns.filter((c) => !c.generated && !c.updatedAt);
	const firstCol = editable[0]?.tsName ?? "";
	const [colName, setColName] = useState<string>(firstCol);
	const [value, setValue] = useState<unknown>(undefined);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (open) {
			setColName(firstCol);
			setValue(undefined);
			setError(null);
		}
	}, [open, firstCol]);

	const column = editable.find((c) => c.tsName === colName);

	const apply = (nextValue: unknown): void => {
		if (!column) return;
		setBusy(true);
		setError(null);
		onApply(column.tsName, nextValue)
			.then(() => onClose())
			.catch((err: unknown) => {
				setError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => setBusy(false));
	};

	return (
		<Dialog
			open={open}
			onClose={onClose}
			title={`Bulk edit ${count} selected row${count === 1 ? "" : "s"}`}
		>
			<div className="flex flex-col gap-3">
				<div className="flex flex-col gap-1">
					<span className="text-xs font-medium text-muted-foreground">
						Column
					</span>
					<Select
						value={colName}
						onChange={(e) => {
							setColName(e.target.value);
							setValue(undefined);
						}}
					>
						{editable.map((c) => (
							<option key={c.tsName} value={c.tsName}>
								{c.tsName} ({c.kind}
								{c.nullable ? ", nullable" : ""})
							</option>
						))}
					</Select>
				</div>
				{column ? (
					<div className="flex flex-col gap-1">
						<span className="text-xs font-medium text-muted-foreground">
							New value
						</span>
						<TypedFieldInput
							key={column.tsName}
							column={column}
							value={value}
							onChange={setValue}
							allowDefault={false}
						/>
					</div>
				) : null}
				{error ? (
					<span className="rounded-md border border-destructive px-2.5 py-1.5 text-xs text-destructive">
						{error}
					</span>
				) : null}
				<div className="flex items-center justify-end gap-2">
					{column?.nullable ? (
						<Button
							variant="outline"
							className="mono mr-auto"
							disabled={busy}
							onClick={() => apply(null)}
						>
							Set all to NULL
						</Button>
					) : null}
					<Button variant="outline" onClick={onClose}>
						Cancel
					</Button>
					<Button
						disabled={busy || !column || value === undefined}
						onClick={() => apply(value)}
					>
						{busy
							? "Applying…"
							: `Apply to ${count} row${count === 1 ? "" : "s"}`}
					</Button>
				</div>
			</div>
		</Dialog>
	);
}

export function ImportDialog({
	open,
	accessor,
	onClose,
	onDone,
}: {
	open: boolean;
	accessor: string;
	onClose: () => void;
	onDone: () => void;
}): React.JSX.Element {
	const [tab, setTab] = useState<"csv" | "json">("csv");
	const [text, setText] = useState("");
	const [skipDuplicates, setSkipDuplicates] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [result, setResult] = useState<number | null>(null);
	return (
		<Dialog
			open={open}
			onClose={onClose}
			title={`Import into ${accessor}`}
			wide
		>
			<div className="flex flex-col gap-2">
				<div className="flex gap-1 text-xs">
					<Button
						variant={tab === "csv" ? "secondary" : "ghost"}
						size="sm"
						onClick={() => setTab("csv")}
					>
						CSV (header row)
					</Button>
					<Button
						variant={tab === "json" ? "secondary" : "ghost"}
						size="sm"
						onClick={() => setTab("json")}
					>
						JSON array
					</Button>
				</div>
				<Textarea
					rows={10}
					placeholder={
						tab === "csv"
							? "email,name\n"
							: '[{"email": "a@b.com"}]'
					}
					value={text}
					onChange={(e) => setText(e.target.value)}
				/>
				<label className="flex items-center gap-2 text-xs">
					<input
						type="checkbox"
						checked={skipDuplicates}
						onChange={(e) => setSkipDuplicates(e.target.checked)}
					/>
					Skip duplicate keys (ON CONFLICT DO NOTHING)
				</label>
				{error ? (
					<span className="text-xs text-destructive">{error}</span>
				) : null}
				{result !== null ? (
					<span className="text-xs text-muted-foreground">
						Imported {result} row(s).
					</span>
				) : null}
				<div className="flex justify-end gap-2">
					<Button variant="outline" onClick={onClose}>
						Close
					</Button>
					<Button
						disabled={busy || !text.trim()}
						onClick={() => {
							setBusy(true);
							setError(null);
							const body =
								tab === "csv"
									? { accessor, csv: text, skipDuplicates }
									: (() => {
											try {
												return {
													accessor,
													rows: JSON.parse(
														text,
													) as unknown,
													skipDuplicates,
												};
											} catch {
												setError("Invalid JSON");
												setBusy(false);
												return null;
											}
										})();
							if (!body) return;
							api.importRows(body)
								.then((r) => {
									setResult(r.count);
									onDone();
								})
								.catch((err: unknown) =>
									setError(
										err instanceof Error
											? err.message
											: String(err),
									),
								)
								.finally(() => setBusy(false));
						}}
					>
						{busy ? "Importing…" : "Import"}
					</Button>
				</div>
			</div>
		</Dialog>
	);
}
