import { Loader2, Sparkles } from "lucide-react";
import { useEffect, useReducer } from "react";
import { Trans, useTranslation } from "react-i18next";
import { formatElapsed } from "@/lib/format";
import { useSteady } from "@/lib/steady";
import type { LiveStatus } from "@/lib/transcript/types";

/** Re-render every `ms` while `active`, for live timers. */
export function useTicker(active: boolean, ms = 1000): number {
	const [now, tick] = useReducer(() => Date.now(), Date.now());
	useEffect(() => {
		if (!active) return;
		const id = window.setInterval(tick, ms);
		return () => window.clearInterval(id);
	}, [active, ms]);
	return now;
}

/**
 * The one live line at the bottom of a running transcript (decisions D45): how long the turn has run, and
 * what it waits on outside any group. What the turn is doing lives on its group's header.
 */
export function StatusLine({ status, startedAt }: { status: LiveStatus; startedAt?: number }) {
	const { t } = useTranslation();
	const now = useTicker(startedAt !== undefined);
	// Extensions may set their working message often (a browser step at a time): readable pace.
	const message = useSteady(status.type === "working" ? status.message : undefined);
	if (status.type === "retry")
		return (
			<div
				role="status"
				className="rounded-lg bg-amber-500/15 px-3 py-2 text-[0.93em] text-amber-800 dark:text-amber-300"
			>
				<Trans
					t={t}
					i18nKey="chat.retryStatus"
					shouldUnescape
					tOptions={{ interpolation: { escapeValue: true } }}
					values={{
						attempt: status.attempt,
						max: status.maxAttempts,
						error: status.errorMessage.split("\n")[0],
					}}
					components={{ emphasis: <strong /> }}
				/>
			</div>
		);
	const elapsed = startedAt !== undefined ? Math.max(0, now - startedAt) : undefined;
	return (
		<div className="flex max-w-full min-w-0 items-center gap-2 py-0.5 text-[0.9em] text-muted-foreground">
			{status.type === "compacting" ? (
				<Loader2 className="size-3.5 shrink-0 animate-spin" />
			) : (
				<Sparkles className="size-3.5 shrink-0 animate-pulse text-muted-foreground/80" />
			)}
			<span role="status" className="argon-shimmer min-w-0 truncate">
				{status.type === "compacting" ? t("chat.compacting") : (message ?? t("chat.working"))}
			</span>
			{elapsed !== undefined && elapsed >= 1000 && (
				<span className="shrink-0 font-mono fs-code tabular-nums text-muted-foreground/70">
					{formatElapsed(elapsed)}
				</span>
			)}
		</div>
	);
}
