import type { SessionScope } from "@argon/gui-sdk";
import type { BuiltinHost } from "@argon/gui-sdk/builtin";
import { cn } from "cn";
import { Compass } from "lucide-react";
import { useState } from "react";

export default function activate(host: BuiltinHost) {
	return host.gui.add("composer.action", {
		id: "plan-mode",
		order: 10,
		component: ({ scope }) => <PlanModeToggle host={host} scope={scope} />,
	});
}

/** The D50 policy remains in the backend. */
function PlanModeToggle({ host, scope }: { host: BuiltinHost; scope: SessionScope }) {
	const t = host.gui.useT();
	const { Button } = host.ui;
	const active = host.planMode!.useActive(scope);
	const [pending, setPending] = useState(false);
	if (active === undefined || scope.owner.readOnly) return null;

	const toggle = async () => {
		if (pending) return;
		setPending(true);
		try {
			await host.planMode!.setActive(scope, !active);
		} catch (error) {
			if (scope.signal.aborted) return;
			if (error instanceof Error && "code" in error && error.code === "unknown_outcome")
				host.notify("warning", t("extensionFrame.resultUnknown"));
			else host.notify("error", error instanceof Error ? error.message : t("chat.requestFailed"));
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
