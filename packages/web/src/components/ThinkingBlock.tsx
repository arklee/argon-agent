import { Brain, ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { Markdown } from "@/components/Markdown";
import { thoughtTitle } from "@/lib/transcript/build";
import { cn } from "@/lib/utils";

function firstLine(text: string): string | undefined {
	const line = text
		.trimStart()
		.split(/\r?\n/, 1)[0]
		?.replace(/^[#>*\-\s]+/, "")
		.trim();
	return line ? (line.length > 80 ? `${line.slice(0, 80)}…` : line) : undefined;
}

/** A thought as one line ("Thought · heading") that opens into its text. */
export function ThinkingBlock({ text, streaming }: { text: string; streaming: boolean }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	// The latest bold heading the model wrote, or its first line: one glance at what it was thinking about.
	const heading = thoughtTitle(text) ?? (streaming ? undefined : firstLine(text));
	return (
		<div className="my-0.5">
			<button
				type="button"
				onClick={() => setOpen((o) => !o)}
				aria-expanded={open}
				className="argon-process -mx-1.5 group/think inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-[0.88em] text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground"
			>
				<Brain className="size-3.5 shrink-0" />
				<span className={cn("shrink-0", streaming && "argon-shimmer")}>
					{streaming ? t("chat.thinkingInProgress") : t("chat.thought")}
				</span>
				{heading && <span className="min-w-0 truncate text-muted-foreground/75">· {heading}</span>}
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 transition-transform",
						open ? "rotate-90" : "opacity-60 group-hover/think:opacity-100",
					)}
				/>
			</button>
			<Collapse
				open={open}
				className="mt-1.5 mb-1 ml-1.5 select-text border-l-2 border-border/75 pl-3.5 text-[0.94em] text-muted-foreground"
			>
				<Markdown text={text} streaming={streaming} />
			</Collapse>
		</div>
	);
}
