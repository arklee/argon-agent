import { Compass } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { callExtension, useExtensionState } from "@/slots/extension";

interface PlanModeState {
	active: boolean;
}

export function PlanModeToggle() {
	const { t } = useTranslation();
	const state = useExtensionState<PlanModeState>("builtin:plan-mode");
	const [pending, setPending] = useState(false);
	const active = state?.active === true;

	const toggle = async () => {
		if (pending) return;
		setPending(true);
		try {
			await callExtension("builtin:plan-mode", "setActive", { active: !active });
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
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
