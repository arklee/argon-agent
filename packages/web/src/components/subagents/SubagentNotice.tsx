import type { SubagentNoticeInfo } from "@argon/shared";
import { Bot } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { openSubagent } from "@/lib/subagents";
import { useTranscriptSessionId } from "@/lib/transcript/session-context";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { SubagentStatusIcon } from "./SubagentRow";

/** A `notice` item with variant "subagent": results sent to the model, or a run the user started with `@`. */
export function SubagentNotice({ info, fallbackTitle }: { info: SubagentNoticeInfo; fallbackTitle: string }) {
	const { t } = useTranslation();
	const sessionId = useTranscriptSessionId();
	const subagents = useApp((s) => (sessionId ? s.sessionStates[sessionId]?.subagents : undefined));
	const known = useMemo(() => {
		const map = new Map(subagents?.map((r) => [r.id, r]));
		return info.subagentIds.map((id) => map.get(id)).filter((r) => r !== undefined);
	}, [subagents, info.subagentIds]);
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
		<div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-lg border border-dashed px-3 py-2 text-[0.93em] text-muted-foreground">
			<Bot className="size-3.5 shrink-0" />
			<span className="font-medium">{title}</span>
			{known.map((record) => (
				<button
					key={record.id}
					type="button"
					disabled={!record.sessionPath}
					title={record.resultPreview || record.description}
					onClick={() => void openSubagent(record)}
					className={cn(
						"flex h-6 max-w-48 items-center gap-1 rounded-md border bg-background px-1.5 font-mono text-[11px] text-foreground transition-colors",
						record.sessionPath ? "hover:bg-muted" : "cursor-default opacity-70",
					)}
				>
					<SubagentStatusIcon status={record.status} waitingApproval={record.waitingApproval} className="size-3" />
					<span className="truncate">{record.handle}</span>
				</button>
			))}
		</div>
	);
}
