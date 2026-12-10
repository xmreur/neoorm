import {
	ArrowDown,
	ArrowLeft,
	ArrowRight,
	ArrowUp,
	Ban,
	Check,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	ChevronUp,
	Code2,
	Cog,
	Columns3,
	Copy,
	CopyPlus,
	Diamond,
	Download,
	ExternalLink,
	Eye,
	EyeOff,
	Filter,
	KeyRound,
	Maximize2,
	Moon,
	Pencil,
	Play,
	Plus,
	RefreshCw,
	RotateCcw,
	Search,
	SlidersHorizontal,
	Sparkles,
	Sun,
	Trash2,
	Undo2,
	Upload,
	WrapText,
	X,
} from "lucide-react";

export function IconSearch(): React.JSX.Element {
	return <Search className="size-4 shrink-0" aria-hidden="true" />;
}

export function IconSun(): React.JSX.Element {
	return <Sun className="size-[17px]" aria-hidden="true" />;
}

export function IconMoon(): React.JSX.Element {
	return <Moon className="size-[17px]" aria-hidden="true" />;
}

export function IconChevron({
	direction,
	className = "size-3.5",
}: {
	direction: "left" | "right" | "down" | "up";
	className?: string;
}): React.JSX.Element {
	switch (direction) {
		case "left":
			return <ChevronLeft className={className} aria-hidden="true" />;
		case "right":
			return <ChevronRight className={className} aria-hidden="true" />;
		case "down":
			return <ChevronDown className={className} aria-hidden="true" />;
		case "up":
			return <ChevronUp className={className} aria-hidden="true" />;
	}
}

export function IconRefresh(): React.JSX.Element {
	return <RefreshCw className="size-3.5" aria-hidden="true" />;
}

export function IconClose({
	className = "size-3.5",
}: {
	className?: string;
}): React.JSX.Element {
	return <X className={className} aria-hidden="true" />;
}

export function IconCopy(): React.JSX.Element {
	return <Copy className="size-3.5" aria-hidden="true" />;
}

export function IconTrash(): React.JSX.Element {
	return <Trash2 className="size-3.5" aria-hidden="true" />;
}

export function IconExpand(): React.JSX.Element {
	return <Maximize2 className="size-3.5" aria-hidden="true" />;
}

export function IconDuplicate(): React.JSX.Element {
	return <CopyPlus className="size-3.5" aria-hidden="true" />;
}

export function IconUndo(): React.JSX.Element {
	return <Undo2 className="size-3.5" aria-hidden="true" />;
}

export function IconFilter(): React.JSX.Element {
	return <Filter className="size-3.5" aria-hidden="true" />;
}

export function IconEdit(): React.JSX.Element {
	return <Pencil className="size-3.5" aria-hidden="true" />;
}

export function IconNull(): React.JSX.Element {
	return <Ban className="size-3.5" aria-hidden="true" />;
}

export function IconKey(): React.JSX.Element {
	return (
		<KeyRound className="size-3 shrink-0 text-warning" aria-hidden="true" />
	);
}

export function IconUnique(): React.JSX.Element {
	return (
		<Diamond className="size-3 shrink-0 text-primary" aria-hidden="true" />
	);
}

export function IconHidden(): React.JSX.Element {
	return (
		<EyeOff
			className="size-3 shrink-0 text-muted-foreground"
			aria-hidden="true"
		/>
	);
}

export function IconEye(): React.JSX.Element {
	return <Eye className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconGenerated(): React.JSX.Element {
	return (
		<Cog
			className="size-3 shrink-0 text-muted-foreground"
			aria-hidden="true"
		/>
	);
}

export function IconArrowUp(): React.JSX.Element {
	return <ArrowUp className="size-3 shrink-0" aria-hidden="true" />;
}

export function IconArrowDown(): React.JSX.Element {
	return <ArrowDown className="size-3 shrink-0" aria-hidden="true" />;
}

export function IconArrowLeft(): React.JSX.Element {
	return <ArrowLeft className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconArrowRight(): React.JSX.Element {
	return <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconExternalLink(): React.JSX.Element {
	return <ExternalLink className="size-3 shrink-0" aria-hidden="true" />;
}

export function IconCheck(): React.JSX.Element {
	return <Check className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconPlus(): React.JSX.Element {
	return <Plus className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconColumns(): React.JSX.Element {
	return <Columns3 className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconDownload(): React.JSX.Element {
	return <Download className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconUpload(): React.JSX.Element {
	return <Upload className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconWrap(): React.JSX.Element {
	return <WrapText className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconPlay(): React.JSX.Element {
	return <Play className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconCode(): React.JSX.Element {
	return <Code2 className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconSliders(): React.JSX.Element {
	return (
		<SlidersHorizontal className="size-3.5 shrink-0" aria-hidden="true" />
	);
}

export function IconReset(): React.JSX.Element {
	return <RotateCcw className="size-3.5 shrink-0" aria-hidden="true" />;
}

export function IconSparkles(): React.JSX.Element {
	return <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />;
}
