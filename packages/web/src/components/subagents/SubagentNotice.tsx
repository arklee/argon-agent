import type { SubagentNoticeInfo } from "@argon/shared";
import { Bot, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { openSubagent } from "@/lib/subagents";
import { useTranscriptSessionId } from "@/lib/transcript/session-context";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { SubagentRow } from "./SubagentRow";

/** A `notice` item with variant "subagent": results sent to the model, or a run the user started with `@`. */
export function SubagentNotice({ info, fallbackTitle }: { info: SubagentNoticeInfo; fallbackTitle: string }) {
	const { t } = useTranslation();
	const sessionId = useTranscriptSessionId();
	const subagents = useApp((s) => (sessionId ? s.sessionStates[sessionId]?.subagents : undefined));
	const known = useMemo(() => {
		const map = new Map(subagents?.map((r) => [r.id, r]));
		return info.subagentIds.map((id) => map.get(id)).filter((r) => r !== undefined);
	}, [subagents, info.subagentIds]);
	const [open, setOpen] = useState(false);
	if (known.length === 0) {
		return (
			<div className="flex items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-[0.93em] text-muted-foreground">
				<Bot className="size-3.5 shrink-0" />
				<span className="truncate">{fallbackTitle}</span>
			</div>
		);
	}
	const title =
		info.event === "started"
			? t("subagents.notice.started", { name: known[0]!.handle })
			: info.held
				? t("subagents.notice.held", { count: known.length })
				: t("subagents.notice.results", { count: known.length });
	return (
		<div className="rounded-lg border border-dashed text-[0.93em] text-muted-foreground">
			<button
				type="button"
				className="flex w-full items-center gap-2 px-3 py-2 text-left"
				onClick={() => setOpen((o) => !o)}
			>
				<Bot className="size-3.5 shrink-0" />
				<span className="min-w-0 flex-1 truncate font-medium">{title}</span>
				<ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />
			</button>
			<Collapse open={open} className="divide-y border-t border-dashed">
				{known.map((record) => (
					<div key={record.id} className="text-foreground">
						<SubagentRow record={record} onOpen={() => void openSubagent(record)} className="hover:bg-muted/50" />
						{info.event === "results" && record.resultPreview && (
							<p className="line-clamp-4 select-text whitespace-pre-wrap px-3 pb-2 pl-9 text-xs text-muted-foreground">
								{record.resultPreview}
							</p>
						)}
					</div>
				))}
			</Collapse>
		</div>
	);
}
