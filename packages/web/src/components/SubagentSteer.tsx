import { CornerDownLeft } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { getClient } from "@/stores/app";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** One-line input that redirects a running subagent after its current tool (`subagents.steer`). */
export function SubagentSteer({ sessionId, compact = false }: { sessionId: string; compact?: boolean }) {
	const { t } = useTranslation();
	const [text, setText] = useState("");
	const [sending, setSending] = useState(false);

	const send = async () => {
		const message = text.trim();
		if (!message || sending) return;
		setSending(true);
		try {
			await getClient().request("sessions.prompt", {
				sessionId,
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
				placeholder={t("tools.subagent.steerPlaceholder")}
				aria-label={t("tools.subagent.steerPlaceholder")}
				disabled={sending}
				className={compact ? "h-7 text-xs" : "h-8 text-sm"}
			/>
			<Button type="submit" size={compact ? "xs" : "sm"} variant="outline" disabled={!text.trim() || sending}>
				<CornerDownLeft className={cn(compact ? "size-3" : "mr-1.5 size-3.5")} />
				{!compact && t("tools.subagent.steer")}
			</Button>
		</form>
	);
}
