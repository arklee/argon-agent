import type { SessionState } from "@argon/shared";
import { Check, Compass, Play, Sparkles, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { callExtension, useExtensionState } from "@/slots/extension";

interface ProposedPlan {
	title: string;
	content: string;
	createdAt: number;
}

interface PlanModeState {
	active: boolean;
	proposedPlan?: ProposedPlan;
}

export function PlanApprovalCard({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const state = useExtensionState<PlanModeState>("builtin:plan-mode");
	const [submitting, setSubmitting] = useState<"current" | "clear" | null>(null);

	if (!state?.proposedPlan) return null;
	const { title, content } = state.proposedPlan;

	const approve = async (mode: "current" | "clear") => {
		if (submitting) return;
		setSubmitting(mode);
		try {
			await callExtension("builtin:plan-mode", "approve", { mode }, session.sessionId);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			setSubmitting(null);
		}
	};

	const dismiss = async () => {
		try {
			await callExtension("builtin:plan-mode", "dismissPlan", {}, session.sessionId);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	return (
		<section
			aria-label={t("planMode.proposedPlan")}
			className="mb-2 overflow-hidden rounded-2xl border bg-card/95 shadow-md"
		>
			<div className="flex items-center gap-2 border-b bg-muted/40 px-3.5 py-2">
				<Compass className="size-4 shrink-0 text-primary" />
				<span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
				<Button
					variant="ghost"
					size="icon-xs"
					title={t("common.close")}
					aria-label={t("common.close")}
					onClick={() => void dismiss()}
				>
					<X className="size-3.5" />
				</Button>
			</div>
			<div className="max-h-[40vh] overflow-y-auto px-4 py-3 text-sm">
				<Markdown text={content} cwd={session.cwd} />
			</div>
			<div className="flex flex-wrap items-center gap-2 border-t bg-muted/20 px-3.5 py-2.5">
				<Button variant="ghost" size="sm" disabled={submitting !== null} onClick={() => void dismiss()}>
					{t("planMode.requestChanges")}
				</Button>
				<span className="flex-1" />
				<Button variant="outline" size="sm" disabled={submitting !== null} onClick={() => void approve("current")}>
					<Play className="mr-1.5 size-3.5" />
					{t("planMode.approveCurrent")}
				</Button>
				<Button size="sm" disabled={submitting !== null} onClick={() => void approve("clear")}>
					{submitting === "clear" ? <Check className="mr-1.5 size-3.5" /> : <Sparkles className="mr-1.5 size-3.5" />}
					{t("planMode.approveClear")}
				</Button>
			</div>
		</section>
	);
}
