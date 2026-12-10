import {
	type ReactNode,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { cn } from "./lib";

export type ContextMenuItem =
	| {
			type: "separator";
			id: string;
	  }
	| {
			type?: "item";
			id: string;
			label: string;
			shortcut?: string;
			icon?: ReactNode;
			destructive?: boolean;
			disabled?: boolean;
			onSelect: () => void;
	  };

export function ContextMenu({
	x,
	y,
	items,
	onClose,
}: {
	x: number;
	y: number;
	items: ContextMenuItem[];
	onClose: () => void;
}): React.JSX.Element {
	const ref = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState({ left: x, top: y });

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const rect = el.getBoundingClientRect();
		const pad = 8;
		const left = Math.max(
			pad,
			Math.min(x, window.innerWidth - rect.width - pad),
		);
		const top = Math.max(
			pad,
			Math.min(y, window.innerHeight - rect.height - pad),
		);
		setPos({ left, top });
	}, [x, y]);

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
		const onScroll = (): void => onClose();
		window.addEventListener("mousedown", onMouseDown, true);
		window.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("scroll", onScroll, true);
		return () => {
			window.removeEventListener("mousedown", onMouseDown, true);
			window.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("scroll", onScroll, true);
		};
	}, [onClose]);

	return (
		<div
			ref={ref}
			role="menu"
			style={{ left: pos.left, top: pos.top }}
			className="studio-overlay fixed z-50 min-w-48 rounded-md border border-border bg-popover p-1 text-popover-foreground"
		>
			{items.map((item) => {
				if (item.type === "separator") {
					return (
						<hr
							key={item.id}
							className="my-1 border-0 border-t border-border"
						/>
					);
				}
				return (
					<button
						key={item.id}
						type="button"
						role="menuitem"
						disabled={item.disabled}
						onClick={() => {
							if (item.disabled) return;
							onClose();
							item.onSelect();
						}}
						className={cn(
							"flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors",
							"disabled:pointer-events-none disabled:opacity-40",
							item.destructive
								? "text-destructive hover:bg-destructive/10"
								: "hover:bg-secondary",
						)}
					>
						{item.icon ? (
							<span className="shrink-0 opacity-80">
								{item.icon}
							</span>
						) : null}
						<span className="flex-1 truncate">{item.label}</span>
						{item.shortcut ? (
							<span className="mono ml-2 text-[10px] text-muted-foreground">
								{item.shortcut}
							</span>
						) : null}
					</button>
				);
			})}
		</div>
	);
}
