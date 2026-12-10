import { Check, Loader2, Mic, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { type Dictation, startDictation } from "@/lib/dictation";
import { getClient, useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

const BARS = 24;

type Phase = { kind: "idle" } | { kind: "starting" } | { kind: "recording"; since: number } | { kind: "transcribing" };

function formatElapsed(ms: number): string {
	const s = Math.floor(ms / 1000);
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

let lastAvailable: boolean | undefined;

/** Whether the backend can transcribe (capability "audio.transcribe" plus credentials), checked once per connection. */
function useDictationAvailable(): boolean | undefined {
	const connection = useApp((s) => s.connection);
	const transcriptionSource = useSettings((s) => s.settings?.argon.transcriptionSource);
	const transcriptionCustom = useSettings((s) => s.settings?.argon.transcriptionCustom);
	const supported = connection?.status === "connected" && connection.capabilities.includes("audio.transcribe");
	// Starts from the last answer: the composer remounts per session, and a fresh "unknown" would flash the button.
	const [available, setAvailableState] = useState<boolean | undefined>(lastAvailable);
	const setAvailable = (value: boolean | undefined) => {
		lastAvailable = value;
		setAvailableState(value);
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-check after dictation settings change
	useEffect(() => {
		if (!supported) {
			setAvailable(undefined);
			return;
		}
		let live = true;
		const check = () =>
			getClient()
				.request("audio.transcriptionStatus", {})
				.then((r) => live && setAvailable(r.available))
				.catch(() => live && setAvailable(false));
		void check();
		// Signing in or adding a key makes dictation available without reconnecting.
		const off = getClient().onGlobalEvent((event) => {
			if (event.type === "providers_changed") void check();
		});
		return () => {
			live = false;
			off();
		};
	}, [supported, transcriptionSource, transcriptionCustom]);
	return supported ? available : undefined;
}

/**
 * Composer microphone (decisions D38): click to record, click again (or ✓) to transcribe into the composer, ✕ or
 * Escape to discard. Hidden when the backend has no dictation support.
 */
export function DictationButton({ onTranscript }: { onTranscript: (text: string) => void }) {
	const { t } = useTranslation();
	const available = useDictationAvailable();
	const [phase, setPhase] = useState<Phase>({ kind: "idle" });
	const [levels, setLevels] = useState<number[]>(() => Array(BARS).fill(0));
	const [now, setNow] = useState(0);
	const dictation = useRef<Dictation | undefined>(undefined);
	const mounted = useRef(true);
	const onTranscriptRef = useRef(onTranscript);
	onTranscriptRef.current = onTranscript;

	// Leaving the session (or unmounting) discards a recording in progress.
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			dictation.current?.cancel();
			dictation.current = undefined;
		};
	}, []);

	// Stop recording immediately if the connection drops or dictation becomes unavailable.
	useEffect(() => {
		if (!available && dictation.current) {
			dictation.current.cancel();
			dictation.current = undefined;
			setPhase({ kind: "idle" });
		}
	}, [available]);

	const recording = phase.kind === "recording";
	const cancelRef = useRef<() => void>(() => {});
	useEffect(() => {
		if (!recording) return;
		const timer = setInterval(() => setNow(Date.now()), 250);
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && !e.isComposing) {
				e.preventDefault();
				cancelRef.current();
			}
		};
		window.addEventListener("keydown", onKey);
		return () => {
			clearInterval(timer);
			window.removeEventListener("keydown", onKey);
		};
	}, [recording]);

	if (available === undefined) return null;

	const start = async () => {
		setPhase({ kind: "starting" });
		setLevels(Array(BARS).fill(0));
		try {
			// No language hint: people often mix languages, and the provider detects it.
			const started = await startDictation(getClient(), {
				onLevel: (peak) => setLevels((list) => [...list.slice(1), Math.min(1, peak * 1.6)]),
				onError: (error) => {
					dictation.current?.cancel();
					dictation.current = undefined;
					if (!mounted.current) return;
					setPhase({ kind: "idle" });
					toast.error(t("dictation.failed", { error: errorText(error) }));
				},
			});
			if (!mounted.current) {
				started.cancel();
				return;
			}
			dictation.current = started;
			const since = Date.now();
			setNow(since);
			setPhase({ kind: "recording", since });
		} catch (error) {
			dictation.current = undefined;
			if (!mounted.current) return;
			setPhase({ kind: "idle" });
			const denied =
				error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError");
			toast.error(denied ? t("dictation.micDenied") : t("dictation.failed", { error: errorText(error) }));
		}
	};

	const finish = async () => {
		const current = dictation.current;
		if (!current) return;
		dictation.current = undefined;
		setPhase({ kind: "transcribing" });
		try {
			const text = (await current.finish()).trim();
			if (!mounted.current) return;
			if (text) onTranscriptRef.current(text);
			else toast(t("dictation.empty"));
		} catch (error) {
			if (!mounted.current) return;
			toast.error(t("dictation.failed", { error: errorText(error) }));
		} finally {
			if (mounted.current) setPhase({ kind: "idle" });
		}
	};

	const cancel = () => {
		dictation.current?.cancel();
		dictation.current = undefined;
		setPhase({ kind: "idle" });
	};
	cancelRef.current = cancel;

	if (phase.kind === "recording") {
		return (
			<div className="flex items-center gap-1 rounded-full bg-muted/70 py-0.5 pr-0.5 pl-2.5">
				<span className="size-1.5 shrink-0 animate-pulse rounded-full bg-red-500" />
				<div className="flex h-5 items-center gap-[2px]" aria-hidden>
					{levels.map((level, i) => (
						<span
							// biome-ignore lint/suspicious/noArrayIndexKey: fixed-length meter
							key={i}
							className="w-[2px] rounded-full bg-foreground/70 transition-[height] duration-100"
							style={{ height: `${Math.max(2, level * 20)}px` }}
						/>
					))}
				</div>
				<span className="w-9 text-right font-mono text-xs text-muted-foreground tabular-nums">
					{formatElapsed(now - phase.since)}
				</span>
				<Button
					variant="ghost"
					size="icon-sm"
					className="size-7 rounded-full text-muted-foreground"
					title={t("dictation.cancel")}
					onClick={cancel}
				>
					<X />
				</Button>
				<Button
					size="icon-sm"
					className="size-7 rounded-full"
					title={t("dictation.finish")}
					onClick={() => void finish()}
				>
					<Check />
				</Button>
			</div>
		);
	}

	const busy = phase.kind !== "idle";
	return (
		<Button
			variant="ghost"
			size="icon-sm"
			className="rounded-full text-muted-foreground"
			disabled={busy || !available}
			title={
				phase.kind === "transcribing"
					? t("dictation.transcribing")
					: available
						? t("dictation.start")
						: t("dictation.unavailable")
			}
			onClick={() => void start()}
		>
			{busy ? <Loader2 className="animate-spin" /> : <Mic />}
		</Button>
	);
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
