import type { ConfirmOptions, GuiDialogs, PromptOptions, Scope, SelectOption, SelectOptions } from "@argon/gui-sdk";
import { Check } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { GuiError } from "../runtime/lifecycle";
import type { Bindings } from "./bindings";

type DialogRequest =
	| {
			id: number;
			kind: "confirm";
			options: ConfirmOptions;
			resolve: (value: boolean) => void;
	  }
	| {
			id: number;
			kind: "prompt";
			options: PromptOptions;
			resolve: (value: string | undefined) => void;
	  }
	| {
			id: number;
			kind: "select";
			options: SelectOptions;
			resolve: (value: string | undefined) => void;
	  };

let nextDialogId = 0;

export const useGuiDialogs = create<{ queue: DialogRequest[] }>(() => ({ queue: [] }));

function enqueueDialog<T>(
	scope: Scope,
	fallback: T,
	build: (id: number, settle: (value: T) => void) => DialogRequest,
): Promise<T> {
	return new Promise<T>((resolve) => {
		const id = ++nextDialogId;
		let settled = false;
		const cleanup = () => {
			scope.signal.removeEventListener("abort", onAbort);
			useGuiDialogs.setState((s) => ({ queue: s.queue.filter((item) => item.id !== id) }));
		};
		const settle = (value: T) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(value);
		};
		const onAbort = () => settle(fallback);
		if (scope.signal.aborted) {
			resolve(fallback);
			return;
		}
		scope.signal.addEventListener("abort", onAbort, { once: true });
		const request = build(id, settle);
		useGuiDialogs.setState((s) => ({ queue: [...s.queue, request] }));
	});
}

function assertTitle(title: unknown): asserts title is string {
	if (typeof title !== "string" || !title.trim()) {
		throw new GuiError("invalid", "Dialog title must be a non-empty string");
	}
}

export function createDialogs(bindings: Bindings): GuiDialogs {
	const api: GuiDialogs = {
		confirm(scope, options) {
			bindings.requireAlive(scope);
			if (!options || typeof options !== "object") throw new GuiError("invalid");
			assertTitle(options.title);
			return enqueueDialog(scope, false, (id, resolve) => ({ id, kind: "confirm", options, resolve }));
		},
		prompt(scope, options) {
			bindings.requireAlive(scope);
			if (!options || typeof options !== "object") throw new GuiError("invalid");
			assertTitle(options.title);
			return enqueueDialog<string | undefined>(scope, undefined, (id, resolve) => ({
				id,
				kind: "prompt",
				options,
				resolve,
			}));
		},
		select(scope, options) {
			bindings.requireAlive(scope);
			if (!options || typeof options !== "object") throw new GuiError("invalid");
			assertTitle(options.title);
			if (
				!Array.isArray(options.options) ||
				options.options.length === 0 ||
				options.options.some(
					(o) => !o || typeof o !== "object" || typeof o.value !== "string" || typeof o.label !== "string",
				)
			) {
				throw new GuiError("invalid", "Select dialog requires a non-empty options array");
			}
			return enqueueDialog<string | undefined>(scope, undefined, (id, resolve) => ({
				id,
				kind: "select",
				options,
				resolve,
			}));
		},
	};
	return Object.freeze(api);
}

function ConfirmView({ request }: { request: Extract<DialogRequest, { kind: "confirm" }> }) {
	const { t } = useTranslation();
	const { options, resolve } = request;
	const cancelRef = useRef<HTMLButtonElement>(null);
	const confirmRef = useRef<HTMLButtonElement>(null);

	return (
		<Dialog open onOpenChange={(open) => !open && resolve(false)}>
			<DialogContent
				className="sm:max-w-md"
				{...(options.description ? {} : { "aria-describedby": undefined })}
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					(options.danger ? cancelRef : confirmRef).current?.focus();
				}}
			>
				<DialogTitle>{options.title}</DialogTitle>
				{options.description && <DialogDescription>{options.description}</DialogDescription>}
				<DialogFooter>
					<Button ref={cancelRef} variant="outline" onClick={() => resolve(false)}>
						{options.cancelLabel ?? t("common.cancel")}
					</Button>
					<Button ref={confirmRef} variant={options.danger ? "destructive" : "default"} onClick={() => resolve(true)}>
						{options.confirmLabel ?? t("gui.dialogs.confirm")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function PromptView({ request }: { request: Extract<DialogRequest, { kind: "prompt" }> }) {
	const { t } = useTranslation();
	const { options, resolve } = request;
	const [value, setValue] = useState(options.defaultValue ?? "");

	const submit = () => resolve(value);

	return (
		<Dialog open onOpenChange={(open) => !open && resolve(undefined)}>
			<DialogContent className="sm:max-w-md" {...(options.description ? {} : { "aria-describedby": undefined })}>
				<DialogTitle>{options.title}</DialogTitle>
				{options.description && <DialogDescription>{options.description}</DialogDescription>}
				{options.multiline ? (
					<Textarea
						autoFocus
						rows={4}
						value={value}
						placeholder={options.placeholder}
						onChange={(e) => setValue(e.target.value)}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
								e.preventDefault();
								submit();
							}
						}}
					/>
				) : (
					<Input
						autoFocus
						type={options.secret ? "password" : "text"}
						value={value}
						placeholder={options.placeholder}
						onChange={(e) => setValue(e.target.value)}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "Enter") {
								e.preventDefault();
								submit();
							}
						}}
					/>
				)}
				<DialogFooter>
					<Button variant="outline" onClick={() => resolve(undefined)}>
						{options.cancelLabel ?? t("common.cancel")}
					</Button>
					<Button onClick={submit}>{options.submitLabel ?? t("common.submit")}</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function SelectView({ request }: { request: Extract<DialogRequest, { kind: "select" }> }) {
	const { t } = useTranslation();
	const { options, resolve } = request;
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const listRef = useRef<HTMLDivElement>(null);

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return options.options;
		return options.options.filter(
			(item) =>
				item.label.toLowerCase().includes(q) ||
				item.description?.toLowerCase().includes(q) ||
				item.group?.toLowerCase().includes(q),
		);
	}, [options.options, query]);

	useEffect(() => {
		if (!query.trim() && options.current !== undefined) {
			const currentIdx = filtered.findIndex((o) => o.value === options.current);
			setActiveIndex(Math.max(currentIdx, 0));
			return;
		}
		setActiveIndex(0);
	}, [filtered, options.current, query]);

	useEffect(() => {
		listRef.current?.querySelector(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
	}, [activeIndex]);

	const grouped = useMemo(() => {
		const groups: { name?: string; items: { option: SelectOption; flatIndex: number }[] }[] = [];
		const byName = new Map<
			string | undefined,
			{ name?: string; items: { option: SelectOption; flatIndex: number }[] }
		>();
		filtered.forEach((option, flatIndex) => {
			let group = byName.get(option.group);
			if (!group) {
				group = { name: option.group, items: [] };
				byName.set(option.group, group);
				groups.push(group);
			}
			group.items.push({ option, flatIndex });
		});
		return groups;
	}, [filtered]);

	return (
		<Dialog open onOpenChange={(open) => !open && resolve(undefined)}>
			<DialogContent className="sm:max-w-md" {...(options.description ? {} : { "aria-describedby": undefined })}>
				<DialogTitle>{options.title}</DialogTitle>
				{options.description && <DialogDescription>{options.description}</DialogDescription>}
				<Input
					autoFocus
					value={query}
					placeholder={options.placeholder ?? t("gui.dialogs.searchPlaceholder")}
					onChange={(e) => setQuery(e.target.value)}
					onKeyDown={(e) => {
						if (e.nativeEvent.isComposing) return;
						if (e.key === "ArrowDown" && filtered.length > 0) {
							e.preventDefault();
							setActiveIndex((i) => (i + 1) % filtered.length);
						} else if (e.key === "ArrowUp" && filtered.length > 0) {
							e.preventDefault();
							setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
						} else if (e.key === "Enter" && filtered.length > 0) {
							e.preventDefault();
							const picked = filtered[Math.min(activeIndex, filtered.length - 1)];
							if (picked) resolve(picked.value);
						}
					}}
				/>
				<div ref={listRef} role="listbox" className="max-h-64 overflow-y-auto rounded-lg border p-1">
					{filtered.length === 0 ? (
						<div className="px-3 py-6 text-center text-xs text-muted-foreground">{t("gui.dialogs.noMatches")}</div>
					) : (
						grouped.map((group) => (
							<div key={group.name ?? "__ungrouped"} className="py-0.5">
								{group.name && (
									<div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">{group.name}</div>
								)}
								{group.items.map(({ option, flatIndex }) => {
									const selected = flatIndex === activeIndex;
									const isCurrent = options.current === option.value;
									return (
										<button
											key={option.value}
											type="button"
											role="option"
											aria-selected={selected}
											data-index={flatIndex}
											onMouseEnter={() => setActiveIndex(flatIndex)}
											onClick={() => resolve(option.value)}
											className={cn(
												"flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm",
												selected && "bg-accent text-accent-foreground",
											)}
										>
											<div className="min-w-0 flex-1">
												<div className="truncate font-medium">{option.label}</div>
												{option.description && (
													<div className="truncate text-xs text-muted-foreground">{option.description}</div>
												)}
											</div>
											{isCurrent && <Check className="size-4 shrink-0 text-primary" />}
										</button>
									);
								})}
							</div>
						))
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

export function GuiDialogHost() {
	const current = useSyncExternalStore(
		useGuiDialogs.subscribe,
		() => useGuiDialogs.getState().queue[0],
		() => useGuiDialogs.getState().queue[0],
	);
	if (!current) return null;
	if (current.kind === "confirm") return <ConfirmView key={current.id} request={current} />;
	if (current.kind === "prompt") return <PromptView key={current.id} request={current} />;
	return <SelectView key={current.id} request={current} />;
}
