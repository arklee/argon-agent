import type { SessionState } from "@argon/shared";
import { Compass } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";

/** Composer toggle for Plan Mode (decisions D50). Hidden when the session has no Plan Mode. */
export function PlanModeToggle({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const setPlanMode = useApp((s) => s.setPlanMode);
	const [pending, setPending] = useState(false);
	if (!session.planMode || session.readOnly) return null;
	const active = session.planMode.active;

	const toggle = async () => {
		if (pending) return;
		setPending(true);
		try {
			await setPlanMode(!active);
		} finally {
			setPending(false);
		}
	};

	return (
		<Button
			variant={active ? "secondary" : "ghost"}
			size="xs"
			disabled={pending}
			aria-pressed={active}
			title={active ? t("planMode.disableTooltip") : t("planMode.enableTooltip")}
			onClick={() => void toggle()}
			className={cn(
				"h-7 gap-1 rounded-full px-2.5 text-xs",
				active ? "bg-primary/12 text-primary hover:bg-primary/18" : "text-muted-foreground",
			)}
		>
			<Compass className="size-3.5" />
			<span>{t("planMode.label")}</span>
		</Button>
	);
}
