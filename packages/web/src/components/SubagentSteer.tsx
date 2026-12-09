import type { SessionState } from "@argon/shared";
import { CornerDownLeft } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { steerSubagent, useAsyncSubagents, useSubagentParent } from "@/lib/subagents";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * One-line input on a subagent's session. With background subagents it messages the subagent whatever its
 * state (steers a running round, resumes a finished one); older backends only steer a running child.
 */
export function SubagentSteer({ session, compact = false }: { session: SessionState; compact?: boolean }) {
	const { t } = useTranslation();
	const async = useAsyncSubagents();
	const [text, setText] = useState("");
	const [sending, setSending] = useState(false);
	const running = session.status === "running";
	const parent = useSubagentParent(session);

	const send = async () => {
		const message = text.trim();
		if (!message || sending) return;
		setSending(true);
		try {
			if (async && parent) {
				if (await steerSubagent(parent.parentSessionId, parent.id, message)) setText("");
				return;
			}
			await getClient().request("sessions.prompt", {
				sessionId: session.sessionId,
				clientMessageId: crypto.randomUUID(),
				text: message,
				streamingBehavior: "steer",
			});
			setText("");
			toast.success(t("tools.subagent.steerSent"));
		} catch (e) {
			toast.error(t("tools.subagent.steerFailed", { error: errorMessage(e) }));
		} finally {
			setSending(false);
		}
	};

	const placeholder = running ? t("tools.subagent.steerPlaceholder") : t("subagents.continuePlaceholder");
	return (
		<form
			className={cn("flex w-full items-center", compact ? "gap-1.5" : "gap-2")}
			onSubmit={(e) => {
				e.preventDefault();
				void send();
			}}
		>
			<Input
				value={text}
				onChange={(e) => setText(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
				}}
				placeholder={placeholder}
				aria-label={placeholder}
				disabled={sending}
				className={compact ? "h-7 text-xs" : "h-8 text-sm"}
			/>
			<Button type="submit" size={compact ? "xs" : "sm"} variant="outline" disabled={!text.trim() || sending}>
				<CornerDownLeft className={cn(compact ? "size-3" : "mr-1.5 size-3.5")} />
				{!compact && (running ? t("tools.subagent.steer") : t("subagents.continue"))}
			</Button>
		</form>
	);
}

/** Whether the steer input applies to this child session. */
export function useCanSteerSubagent(session: SessionState): boolean {
	const async = useAsyncSubagents();
	const parent = useSubagentParent(session);
	const legacy = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("subagents.steer"),
	);
	if (async) return Boolean(parent?.id);
	return legacy && session.status === "running";
}
