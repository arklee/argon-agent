import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatElapsed } from "@/lib/format";
import type { Turn } from "@/lib/transcript/types";
import { cn } from "@/lib/utils";

/**
 * "Worked for 1m 12s" above a finished turn: folds its process and intermediate replies (decisions D45).
 * A hairline under it parts the work from the answer.
 */
export function TurnHeader({ turn, open, onToggle }: { turn: Turn; open: boolean; onToggle: () => void }) {
	const { t } = useTranslation();
	const duration = turn.endedAt !== undefined ? formatElapsed(turn.endedAt - turn.startedAt) : undefined;
	return (
		<button
			type="button"
			onClick={onToggle}
			aria-expanded={open}
			className="flex w-full min-w-0 items-center gap-1 border-b-[0.5px] border-border pb-2 text-left text-[0.9em] text-muted-foreground transition-colors hover:text-foreground"
		>
			<span className="min-w-0 truncate">{duration ? t("chat.workedFor", { duration }) : t("chat.worked")}</span>
			<ChevronDown className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-180")} />
		</button>
	);
}
