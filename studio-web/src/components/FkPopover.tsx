import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	api,
	fullCellText,
	navigationWhere,
	type StudioMetaResponse,
	type StudioRelationMeta,
	type StudioTableMeta,
} from "../api";
import { navigate, tableLink } from "../state";
import { CellView } from "./CellEditors";
import {
	IconArrowRight,
	IconChevron,
	IconClose,
	IconCopy,
	IconExternalLink,
	IconKey,
} from "./icons";
import { useToast } from "./Toast";
import { Badge, Button, Spinner } from "./ui";

type FetchState =
	| { status: "loading" }
	| { status: "error"; message: string }
	| { status: "empty" }
	| { status: "ready"; row: Record<string, unknown> };

function useReferencedRow(
	meta: StudioMetaResponse,
	sourceTable: StudioTableMeta,
	row: Record<string, unknown>,
	relation: StudioRelationMeta,
	enabled: boolean,
): {
	state: FetchState;
	targetTable: StudioTableMeta | undefined;
	nav: { accessor: string; where: Record<string, unknown> } | null;
} {
	const nav = navigationWhere(meta, sourceTable, row, relation);
	const navKey = nav ? JSON.stringify(nav) : "";
	const targetTable = meta.tables[relation.targetAccessor];
	const [state, setState] = useState<FetchState>({ status: "loading" });

	useEffect(() => {
		if (!enabled) return;
		if (!navKey) {
			setState({ status: "empty" });
			return;
		}
		const parsed = JSON.parse(navKey) as {
			accessor: string;
			where: Record<string, unknown>;
		};
		let cancelled = false;
		setState({ status: "loading" });
		api.rows(parsed.accessor, {
			where: JSON.stringify(parsed.where),
			take: "1",
		})
			.then((res) => {
				if (cancelled) return;
				const first = res.rows[0];
				if (!first) setState({ status: "empty" });
				else setState({ status: "ready", row: first });
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setState({
					status: "error",
					message: err instanceof Error ? err.message : String(err),
				});
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, navKey]);

	return { state, targetTable, nav };
}

function ReferencedRowBody({
	state,
	targetTable,
}: {
	state: FetchState;
	targetTable: StudioTableMeta | undefined;
}): React.JSX.Element {
	const toast = useToast();

	if (state.status === "loading") {
		return (
			<div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
				<Spinner /> Loading referenced row…
			</div>
		);
	}
	if (state.status === "error") {
		return <p className="py-2 text-xs text-destructive">{state.message}</p>;
	}
	if (state.status === "empty" || !targetTable) {
		return (
			<p className="py-2 text-xs text-muted-foreground">
				Referenced row not found.
			</p>
		);
	}

	return (
		<div className="flex flex-col divide-y divide-border/60">
			{targetTable.columns.map((col) => {
				const v = state.row[col.tsName];
				return (
					<div
						key={col.tsName}
						className="group flex items-start gap-2 py-1.5 text-xs"
					>
						<span className="mono inline-flex w-28 shrink-0 items-center gap-1 truncate pt-0.5 text-muted-foreground">
							<span className="truncate">{col.tsName}</span>
							{col.primary ? <IconKey /> : null}
						</span>
						<span className="min-w-0 flex-1">
							<CellView value={v} column={col} wrap />
						</span>
						<button
							type="button"
							title={`Copy ${col.tsName}`}
							aria-label={`Copy ${col.tsName}`}
							className="shrink-0 rounded p-0.5 text-muted-foreground opacity-0 transition-opacity hover:bg-secondary hover:text-foreground group-hover:opacity-100"
							onClick={() => {
								void navigator.clipboard
									.writeText(fullCellText(v))
									.then(
										() => toast(`Copied ${col.tsName}`),
										() =>
											toast(
												"Clipboard copy failed",
												"error",
											),
									);
							}}
						>
							<IconCopy />
						</button>
					</div>
				);
			})}
		</div>
	);
}

/** Floating viewport-clamped popover showing the referenced FK row in place. */
export function FkPopover({
	meta,
	sourceTable,
	row,
	relation,
	anchorRect,
	onClose,
}: {
	meta: StudioMetaResponse;
	sourceTable: StudioTableMeta;
	row: Record<string, unknown>;
	relation: StudioRelationMeta;
	anchorRect: { left: number; top: number; bottom: number; right: number };
	onClose: () => void;
}): React.JSX.Element {
	const toast = useToast();
	const ref = useRef<HTMLDivElement>(null);
	const { state, targetTable, nav } = useReferencedRow(
		meta,
		sourceTable,
		row,
		relation,
		true,
	);
	const [pos, setPos] = useState({
		left: anchorRect.left,
		top: anchorRect.bottom + 6,
	});

	useLayoutEffect(() => {
		void state.status;
		const el = ref.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		const pad = 10;
		const left = Math.max(
			pad,
			Math.min(anchorRect.left, window.innerWidth - rect.width - pad),
		);
		const fitsBelow =
			anchorRect.bottom + 6 + rect.height <= window.innerHeight - pad;
		const top = fitsBelow
			? anchorRect.bottom + 6
			: Math.max(pad, anchorRect.top - rect.height - 6);
		setPos({ left, top });
	}, [anchorRect, state.status]);

	useEffect(() => {
		const onMouseDown = (e: MouseEvent): void => {
			if (ref.current && !ref.current.contains(e.target as Node)) {
				onClose();
			}
		};
		const onKeyDown = (e: KeyboardEvent): void => {
			if (e.key === "Escape") {
				e.stopPropagation();
				onClose();
			}
		};
		window.addEventListener("mousedown", onMouseDown, true);
		window.addEventListener("keydown", onKeyDown, true);
		return () => {
			window.removeEventListener("mousedown", onMouseDown, true);
			window.removeEventListener("keydown", onKeyDown, true);
		};
	}, [onClose]);

	return (
		<div
			ref={ref}
			role="dialog"
			aria-label={`Referenced ${relation.targetAccessor} row`}
			style={{ left: pos.left, top: pos.top }}
			className="studio-overlay fixed z-50 flex max-h-[65vh] w-96 max-w-[calc(100vw-20px)] flex-col rounded-lg border border-border bg-popover text-popover-foreground"
		>
			<div className="flex items-center gap-1.5 border-b border-border px-3 py-2">
				<span className="mono text-xs font-semibold">
					{relation.targetAccessor}
				</span>
				<Badge>{relation.name}</Badge>
				<div className="ml-auto flex items-center gap-1">
					{state.status === "ready" ? (
						<Button
							variant="ghost"
							size="sm"
							className="h-6 px-1.5 text-muted-foreground"
							title="Copy row as JSON"
							onClick={() => {
								void navigator.clipboard
									.writeText(
										JSON.stringify(state.row, null, 2),
									)
									.then(
										() => toast("Copied row JSON"),
										() =>
											toast(
												"Clipboard copy failed",
												"error",
											),
									);
							}}
						>
							<IconCopy />
						</Button>
					) : null}
					{nav ? (
						<Button
							variant="outline"
							size="sm"
							className="h-6 px-2 text-[11px]"
							onClick={() => {
								onClose();
								navigate(
									tableLink(nav.accessor, {
										where: nav.where,
									}),
								);
							}}
						>
							Open
							<IconExternalLink />
						</Button>
					) : null}
					<Button
						variant="ghost"
						size="sm"
						className="h-6 w-6 p-0"
						aria-label="Close"
						onClick={onClose}
					>
						<IconClose />
					</Button>
				</div>
			</div>
			<div className="min-h-0 flex-1 overflow-auto px-3 py-1.5">
				<ReferencedRowBody state={state} targetTable={targetTable} />
			</div>
		</div>
	);
}

/** Inline expandable FK row preview for use inside RowSheet. */
export function FkInlinePreview({
	meta,
	sourceTable,
	row,
	relation,
}: {
	meta: StudioMetaResponse;
	sourceTable: StudioTableMeta;
	row: Record<string, unknown>;
	relation: StudioRelationMeta;
}): React.JSX.Element {
	const [open, setOpen] = useState(false);
	const { state, targetTable, nav } = useReferencedRow(
		meta,
		sourceTable,
		row,
		relation,
		open,
	);

	return (
		<div className="mt-1.5">
			<div className="flex items-center gap-2">
				<button
					type="button"
					className="mono inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
					onClick={() => setOpen((v) => !v)}
				>
					<IconChevron direction={open ? "down" : "right"} />
					{open ? "Hide" : "Expand"} {relation.targetAccessor} (
					{relation.name})
				</button>
				{nav ? (
					<button
						type="button"
						className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline"
						onClick={() =>
							navigate(
								tableLink(nav.accessor, { where: nav.where }),
							)
						}
					>
						Open table
						<IconArrowRight />
					</button>
				) : null}
			</div>
			{open ? (
				<div className="mt-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5">
					<ReferencedRowBody
						state={state}
						targetTable={targetTable}
					/>
				</div>
			) : null}
		</div>
	);
}
