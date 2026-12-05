import type { ProviderInfo } from "@argon/shared";
import { ChevronRight, Plus, Puzzle, Search } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

function methodsText(provider: ProviderInfo, t: (key: string) => string): string {
	if (provider.methods.length === 0) return t("settings.accounts.setupEnvironment");
	return provider.methods
		.map((m) => (m.type === "api_key" ? t("settings.accounts.apiKey") : (m.label ?? m.name)))
		.join(" · ");
}

/**
 * Pick a provider that is not set up yet (built-in ones pi knows), add a custom endpoint, or go to
 * magpie plugins for community providers.
 */
export function AddProviderDialog({
	open,
	onOpenChange,
	providers,
	onPick,
	onCustom,
	onPlugins,
}: {
	open: boolean;
	onOpenChange(open: boolean): void;
	providers: ProviderInfo[];
	onPick(provider: ProviderInfo): void;
	onCustom(): void;
	onPlugins(): void;
}) {
	const { t } = useTranslation();
	const [query, setQuery] = useState("");
	const q = query.trim().toLowerCase();
	const matches = providers
		.filter((p) => !q || p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q))
		.sort((a, b) => a.name.localeCompare(b.name));
	const rowClass =
		"flex w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-none";

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) setQuery("");
				onOpenChange(next);
			}}
		>
			<DialogContent className="flex max-h-[min(640px,85vh)] flex-col gap-0 p-0 sm:max-w-lg">
				<div className="space-y-1 px-5 pt-5 pb-3">
					<DialogTitle>{t("settings.accounts.addProvider")}</DialogTitle>
					<DialogDescription>{t("settings.accounts.addProviderBody")}</DialogDescription>
				</div>
				<div className="px-5 pb-3">
					<div className="relative">
						<Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
						<Input
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							placeholder={t("settings.accounts.search")}
							className="h-9 pl-8"
							autoFocus
						/>
					</div>
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto border-t px-2 py-2">
					{matches.map((provider) => (
						<button key={provider.id} type="button" className={rowClass} onClick={() => onPick(provider)}>
							<div className="min-w-0 flex-1">
								<div className="truncate text-sm font-medium">{provider.name}</div>
								<div className="truncate text-xs text-muted-foreground">{methodsText(provider, t)}</div>
							</div>
							<ChevronRight className="size-4 shrink-0 text-muted-foreground" />
						</button>
					))}
					{matches.length === 0 && (
						<p className="px-3 py-6 text-center text-sm text-muted-foreground">
							{t("settings.accounts.noMatch", { query })}
						</p>
					)}
				</div>
				<div className="space-y-0.5 border-t px-2 py-2">
					<button type="button" className={rowClass} onClick={onCustom}>
						<Plus className="size-4 shrink-0 text-muted-foreground" />
						<div className="min-w-0 flex-1">
							<div className="text-sm font-medium">{t("settings.accounts.addCustom")}</div>
							<div className="text-xs text-muted-foreground">{t("settings.accounts.addCustomBody")}</div>
						</div>
					</button>
					<button type="button" className={rowClass} onClick={onPlugins}>
						<Puzzle className="size-4 shrink-0 text-muted-foreground" />
						<div className="min-w-0 flex-1">
							<div className="text-sm font-medium">{t("settings.accounts.communityProviders")}</div>
							<div className="text-xs text-muted-foreground">{t("settings.accounts.communityProvidersBody")}</div>
						</div>
						<ChevronRight className="size-4 shrink-0 text-muted-foreground" />
					</button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
