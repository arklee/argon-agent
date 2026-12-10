import type { EntryTrace } from "@argon/shared";
import { ChevronDown, ChevronRight } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useApp } from "@/stores/app";

// Traces never change once recorded, so a found trace is cached for the page's lifetime.
const traceCache = new Map<string, EntryTrace>();

/** Load the captured request trace of an `llm_call` entry (null while loading or when none exists). */
/** Load the captured request trace of an `llm_call` entry (null while loading or when none exists). */
export function useEntryTrace(
	sessionId: string,
	entryId: string | undefined,
	enabled = true,
): { trace: EntryTrace | null; loading: boolean } {
	const getEntryTrace = useApp((s) => s.getEntryTrace);
	const key = entryId ? `${sessionId}:${entryId}` : undefined;
	const [state, setState] = useState<{ key?: string; trace: EntryTrace | null; loading: boolean }>({
		trace: null,
		loading: false,
	});

	useEffect(() => {
		if (!key || !entryId || !enabled) {
			setState({ key, trace: null, loading: false });
			return;
		}
		const cached = traceCache.get(key);
		if (cached) {
			setState({ key, trace: cached, loading: false });
			return;
		}
		let cancelled = false;
		setState({ key, trace: null, loading: true });
		void getEntryTrace(sessionId, entryId).then((trace) => {
			if (cancelled) return;
			if (trace) traceCache.set(key, trace);
			setState({ key, trace, loading: false });
		});
		return () => {
			cancelled = true;
		};
	}, [getEntryTrace, sessionId, entryId, key, enabled]);

	return state.key === key ? { trace: state.trace, loading: state.loading } : { trace: null, loading: Boolean(key) };
}

export function TraceSection({
	title,
	defaultOpen = false,
	action,
	children,
}: {
	title: ReactNode;
	defaultOpen?: boolean;
	action?: ReactNode;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<section className="rounded-lg border">
			<div className="flex items-center justify-between gap-1 px-2.5 py-1.5">
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((v) => !v)}
					className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-medium text-foreground"
				>
					{open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
					<span className="min-w-0 truncate">{title}</span>
				</button>
				{action}
			</div>
			{open && <div className="border-t p-2">{children}</div>}
		</section>
	);
}
