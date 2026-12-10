import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useMemo,
	useRef,
	useState,
} from "react";
import { cn } from "./lib";

export type ToastVariant = "default" | "success" | "error";

type ToastItem = {
	id: number;
	message: string;
	variant: ToastVariant;
};

type ToastContextValue = {
	toast: (message: string, variant?: ToastVariant) => void;
};

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({
	children,
}: {
	children: ReactNode;
}): React.JSX.Element {
	const [items, setItems] = useState<ToastItem[]>([]);
	const nextId = useRef(1);

	const toast = useCallback(
		(message: string, variant: ToastVariant = "default") => {
			const id = nextId.current++;
			setItems((prev) => [...prev.slice(-3), { id, message, variant }]);
			window.setTimeout(() => {
				setItems((prev) => prev.filter((item) => item.id !== id));
			}, 2600);
		},
		[],
	);

	const value = useMemo(() => ({ toast }), [toast]);

	return (
		<ToastContext.Provider value={value}>
			{children}
			{items.length > 0 ? (
				<div
					className="pointer-events-none fixed right-4 bottom-4 z-50 flex flex-col items-end gap-1.5"
					aria-live="polite"
				>
					{items.map((item) => (
						<div
							key={item.id}
							className={cn(
								"studio-overlay pointer-events-auto flex items-center gap-2 rounded-md border px-3 py-2 text-xs font-medium",
								item.variant === "success" &&
									"studio-callout-success text-foreground",
								item.variant === "error" &&
									"border-destructive bg-popover text-destructive",
								item.variant === "default" &&
									"border-border bg-popover text-popover-foreground",
							)}
						>
							{item.message}
						</div>
					))}
				</div>
			) : null}
		</ToastContext.Provider>
	);
}

export function useToast(): (message: string, variant?: ToastVariant) => void {
	const ctx = useContext(ToastContext);
	if (!ctx) throw new Error("useToast must be used inside ToastProvider");
	return ctx.toast;
}
