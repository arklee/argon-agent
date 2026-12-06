import type { SessionState } from "@argon/shared";
import { ArrowUp, CornerDownRight, Paperclip, Pencil, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AnsiBlock } from "@/components/AnsiBlock";
import { AttachmentStrip, useAttachments } from "@/components/Attachments";
import { ContextMeter } from "@/components/ContextMeter";
import { DictationButton } from "@/components/DictationButton";
import { ExtensionWidgets } from "@/components/ExtensionWidgets";
import { hasMcpPanel } from "@/components/McpPanel";
import { PasteChips } from "@/components/PasteChips";
import { ModelPicker, ThinkingPicker } from "@/components/SessionControls";
import { SlashCompletionMenu, type Suggestion, useSlashCompletion } from "@/components/SlashCompletion";
import { Button } from "@/components/ui/button";
import { matchBuiltin } from "@/lib/builtin-commands";
import { onComposerInsert } from "@/lib/composer-insert";
import { draftKey, loadDraft, saveDraft } from "@/lib/drafts";
import { serializePromptWithFiles, toPersistedFileAttachment } from "@/lib/file-attachments";
import { hasDraggedPath, readDraggedPath } from "@/lib/file-drag";
import { rememberSentFold, usePastes } from "@/lib/pastes";
import { shortcutLabels } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { isOwnerAvailable, sortedEntries, useSlots } from "@/slots/registry";
import { useApp } from "@/stores/app";

const NO_CAPABILITIES: readonly never[] = [];

export function Composer({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const environmentId = useApp((s) => s.environment?.id);
	const storedDraftKey = draftKey(session);
	const [initialDraft] = useState(() => loadDraft(environmentId, storedDraftKey));
	const [text, setText] = useState(initialDraft.text);
	const [sending, setSending] = useState(false);
	const [promoting, setPromoting] = useState(false);
	// Disconnected, or reconnected but this session is still catching up: no writes yet.
	const connected = useApp((s) => s.connection?.status === "connected" && !s.syncingSessions[session.sessionId]);
	const sendPrompt = useApp((s) => s.sendPrompt);
	const abort = useApp((s) => s.abort);
	const clearQueue = useApp((s) => s.clearQueue);
	const steerQueue = useApp((s) => s.steerQueue);
	const setMcpPanelOpen = useApp((s) => s.setMcpPanelOpen);
	const compact = useApp((s) => s.compact);
	const renameSession = useApp((s) => s.renameSession);
	const createSession = useApp((s) => s.createSession);
	const ref = useRef<HTMLTextAreaElement>(null);
	const [cursor, setCursor] = useState(0);
	const fileInput = useRef<HTMLInputElement>(null);
	const [dragging, setDragging] = useState(false);
	// Inserts at the caret (uploads add @path references there).
	const insertText = useCallback((insert: string) => {
		const el = ref.current;
		setText((current) => {
			const at = el ? el.selectionStart : current.length;
			const before = current.slice(0, at);
			const spacer = before && !/\s$/.test(before) ? " " : "";
			return before + spacer + insert + current.slice(at);
		});
	}, []);
	// Dictated text goes in at the caret. A space separates it from adjacent Latin words, but not from CJK text.
	const pendingCaretRef = useRef<number | null>(null);
	useEffect(() => {
		const caret = pendingCaretRef.current;
		if (caret === null) return;
		pendingCaretRef.current = null;
		const el = ref.current;
		if (!el) return;
		el.focus();
		el.setSelectionRange(caret, caret);
	});
	const insertTranscript = useCallback((insert: string) => {
		const el = ref.current;
		setText((current) => {
			const start = el ? el.selectionStart : current.length;
			const end = el ? el.selectionEnd : current.length;
			const before = current.slice(0, start);
			const after = current.slice(end);
			const latin = /[A-Za-z0-9]/;
			const lead = latin.test(before.at(-1) ?? "") && latin.test(insert[0] ?? "") ? " " : "";
			const trail = latin.test(after[0] ?? "") && latin.test(insert.at(-1) ?? "") ? " " : "";
			pendingCaretRef.current = start + lead.length + insert.length;
			return before + lead + insert + trail + after;
		});
	}, []);
	const attachments = useAttachments({ initialFiles: initialDraft.files });
	const pastes = usePastes(text, setText, ref, initialDraft.pastes);
	// Persist unsent text, folded pastes, and ready file attachments (debounced; flushed on unmount/key change).
	const latest = useRef({
		environmentId,
		key: storedDraftKey,
		text,
		pastes: pastes.pastes,
		files: attachments.readyFiles,
	});
	latest.current = {
		environmentId,
		key: storedDraftKey,
		text,
		pastes: pastes.pastes,
		files: attachments.readyFiles,
	};
	useEffect(() => {
		const persistedFiles = attachments.readyFiles.map(toPersistedFileAttachment);
		const timer = setTimeout(() => saveDraft(environmentId, storedDraftKey, text, pastes.pastes, persistedFiles), 300);
		return () => clearTimeout(timer);
	}, [environmentId, storedDraftKey, text, pastes.pastes, attachments.readyFiles]);
	useEffect(() => {
		const flush = () =>
			saveDraft(
				latest.current.environmentId,
				latest.current.key,
				latest.current.text,
				latest.current.pastes,
				latest.current.files.map(toPersistedFileAttachment),
			);
		window.addEventListener("pagehide", flush);
		return () => {
			window.removeEventListener("pagehide", flush);
			flush();
		};
	}, []);
	// Text handed over by the store (a fork's message): its large blocks fold like pastes.
	const draft = useApp((s) => s.composerDrafts[session.sessionId]);
	const replaceText = pastes.replaceText;
	useEffect(() => {
		if (draft === undefined) return;
		replaceText(() => draft);
		useApp.setState((s) => {
			const composerDrafts = { ...s.composerDrafts };
			delete composerDrafts[session.sessionId];
			return { composerDrafts };
		});
	}, [session.sessionId, draft, replaceText]);
	// Extension writes (pi's setEditorText / pasteToEditor). A paste goes in verbatim at the caret, replacing the
	// selection: no spacer, which would break CJK text.
	const writes = useApp((s) => s.editorWrites[session.sessionId]);
	useEffect(() => {
		if (!writes?.length) return;
		useApp.setState((s) => {
			const editorWrites = { ...s.editorWrites };
			delete editorWrites[session.sessionId];
			return { editorWrites };
		});
		const el = ref.current;
		const focused = el !== null && document.activeElement === el;
		let next = text;
		let caret: number | undefined;
		for (const write of writes) {
			if (write.op === "set") {
				next = write.text;
				caret = undefined;
				continue;
			}
			const start = caret ?? (focused ? el.selectionStart : next.length);
			const end = caret ?? (focused ? el.selectionEnd : next.length);
			next = next.slice(0, start) + write.text + next.slice(end);
			caret = start + write.text.length;
		}
		// Large blocks fold like pastes; the caret then falls back to the end.
		replaceText(() => next);
		requestAnimationFrame(() => {
			const node = ref.current;
			if (!node) return;
			node.focus();
			const at = caret ?? node.value.length;
			node.setSelectionRange(at, at);
		});
	}, [session.sessionId, writes, text, replaceText]);
	// The backend keeps the latest draft for extensions' getEditorText.
	const reportEditorText = useApp((s) => s.reportEditorText);
	const expandedText = pastes.expand(text);
	useEffect(() => {
		const timer = setTimeout(() => reportEditorText(session.sessionId, expandedText), 150);
		return () => clearTimeout(timer);
	}, [session.sessionId, expandedText, reportEditorText]);
	useEffect(
		() =>
			onComposerInsert((insert) => {
				insertText(insert);
				ref.current?.focus();
			}),
		[insertText],
	);
	const { suggestions, dismiss, extensionNames } = useSlashCompletion(session.sessionId, text, cursor);
	const [activeIndex, setActiveIndex] = useState(0);
	/** Whether the user moved the highlight since the text last changed. */
	const [navigated, setNavigated] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset the highlight when the list changes
	useEffect(() => {
		setActiveIndex(0);
		setNavigated(false);
	}, [suggestions.length, text]);

	const pick = (suggestion: Suggestion) => {
		const caret = suggestion.cursor ?? suggestion.apply.length;
		setText(suggestion.apply);
		setCursor(caret);
		requestAnimationFrame(() => {
			ref.current?.focus();
			ref.current?.setSelectionRange(caret, caret);
		});
	};
	const running = session.status === "running";
	const queued = [...session.queue.steering, ...session.queue.followUp];
	const capabilities = useApp((s) =>
		s.connection?.status === "connected" ? s.connection.capabilities : NO_CAPABILITIES,
	);
	const globalExtensions = useSlots((s) => s.globalExtensions);
	const statusSlots = useSlots((s) => s.entries["composer.status"]);
	const actionSlots = useSlots((s) => s.entries["composer.action"]);
	const slotCtx = { capabilities, session, globalExtensions };
	const visibleStatusSlots = sortedEntries(statusSlots).filter((entry) => isOwnerAvailable(entry.owner, slotCtx));
	const visibleActionSlots = sortedEntries(actionSlots).filter((entry) => isOwnerAvailable(entry.owner, slotCtx));

	const submit = async (behavior?: "steer" | "followUp") => {
		// Markers of folded pastes become the pasted text again: the model sees the original.
		const expanded = pastes.expand(text).trim();
		const value = serializePromptWithFiles(expanded, attachments.readyFiles);
		const images = attachments.images;
		const hasAttachments = images.length > 0 || attachments.readyFiles.length > 0;
		if ((!value && images.length === 0) || sending || attachments.uploading || !connected) return;
		// The GUI has a real MCP manager; pi would only print a text status for a bare /mcp.
		if (!hasAttachments && value === "/mcp" && hasMcpPanel(session.mcp)) {
			setMcpPanelOpen(true);
			setText("");
			return;
		}
		const builtin = hasAttachments ? undefined : matchBuiltin(value, extensionNames);
		if (builtin?.kind === "unsupported") {
			toast.warning(t("composer.unsupportedCommand", { command: builtin.name }));
			return;
		}
		if (builtin?.kind === "argon") {
			setText("");
			if (builtin.name === "compact") void compact(builtin.argument);
			else if (builtin.name === "name") {
				if (builtin.argument) void renameSession(builtin.argument);
				else toast.warning(t("composer.nameUsage"));
			} else if (builtin.name === "new") void createSession(session.cwd).catch(() => undefined);
			return;
		}
		setSending(true);
		// The message shows in the transcript at once, so it leaves the composer at once too.
		setText("");
		// Clear now: sending gives a new session its path, which changes the draft key before the debounce runs.
		saveDraft(environmentId, storedDraftKey, "", [], []);
		try {
			await sendPrompt(
				value,
				running ? (behavior ?? "followUp") : undefined,
				images.map(({ mimeType, data }) => ({ mimeType, data })),
			);
			attachments.clear();
			rememberSentFold(expanded, text.trim(), pastes.pastes);
			pastes.clear();
		} catch {
			// toast shown by the store; put the text back (unless something new was typed) so nothing is lost
			setText((current) => current || text);
		} finally {
			setSending(false);
			ref.current?.focus();
		}
	};

	return (
		<div className="relative shrink-0">
			<div
				aria-hidden="true"
				className="pointer-events-none absolute inset-x-0 -top-6 h-6 bg-gradient-to-t from-background to-transparent"
			/>
			<div className="mx-auto w-full max-w-3xl px-6 pb-5">
				{queued.length > 0 && (
					<div className="mb-2 flex items-start gap-2 rounded-xl border bg-muted/40 px-3 py-2">
						<div className="min-w-0 flex-1 space-y-0.5">
							<div className="text-xs font-medium text-muted-foreground">
								{session.queue.steering.length > 0 ? t("composer.queuedSteering") : t("composer.queuedFollowUp")}
							</div>
							{queued.map((q, i) => (
								<div
									// biome-ignore lint/suspicious/noArrayIndexKey: queue entries have no ids
									key={i}
									className="truncate text-sm"
									title={q}
								>
									{q}
								</div>
							))}
						</div>
						{session.queue.followUp.length > 0 && (
							<Button
								variant="ghost"
								size="xs"
								disabled={!connected || promoting}
								title={t("composer.steerQueueTooltip")}
								onClick={async () => {
									setPromoting(true);
									try {
										await steerQueue();
									} finally {
										setPromoting(false);
									}
								}}
							>
								<CornerDownRight />
								{t("composer.steerQueue")}
							</Button>
						)}
						<Button
							variant="ghost"
							size="xs"
							title={t("composer.restoreQueue")}
							onClick={async () => {
								const restored = await clearQueue();
								if (restored.length === 0) return;
								pastes.replaceText((current) => [...restored, current.trim()].filter(Boolean).join("\n\n"));
								ref.current?.focus();
							}}
						>
							<Pencil />
							{t("composer.editQueue")}
						</Button>
						<Button variant="ghost" size="icon-xs" title={t("composer.discardQueue")} onClick={() => void clearQueue()}>
							<X />
						</Button>
					</div>
				)}
				<ExtensionWidgets widgets={session.widgets} placement="aboveEditor" className="mb-2" />
				{visibleStatusSlots.map((entry) => {
					const Component = entry.component;
					return <Component key={entry.id} session={session} />;
				})}
				{/* biome-ignore lint/a11y/noStaticElementInteractions: drop target for files; the textarea and attach button are the accessible inputs */}
				<div
					className={cn(
						// One hairline border that darkens slightly on focus — no outer focus ring, which read as a grey
						// halo around the border (ChatGPT / Claude style).
						"relative rounded-[22px] border border-foreground/[0.08] bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04),0_6px_20px_-6px_rgb(0_0_0/0.07)] transition-[border-color,box-shadow] duration-150 focus-within:border-foreground/[0.14] focus-within:shadow-[0_2px_6px_rgb(0_0_0/0.05),0_10px_28px_-6px_rgb(0_0_0/0.11)] dark:border-white/[0.06] dark:shadow-[0_1px_2px_rgb(0_0_0/0.25),0_8px_24px_-6px_rgb(0_0_0/0.35)] dark:focus-within:border-white/[0.11] dark:focus-within:shadow-[0_2px_8px_rgb(0_0_0/0.3),0_12px_30px_-6px_rgb(0_0_0/0.45)]",
						dragging && "border-primary/50",
					)}
					onDragOver={(e) => {
						if (!e.dataTransfer.types.includes("Files") && !hasDraggedPath(e.dataTransfer)) return;
						e.preventDefault();
						e.dataTransfer.dropEffect = "copy";
						setDragging(true);
					}}
					onDragLeave={(e) => {
						if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
					}}
					onDrop={(e) => {
						const dragged = readDraggedPath(e.dataTransfer);
						if (dragged) {
							e.preventDefault();
							setDragging(false);
							ref.current?.focus();
							void attachments.addBackendPath(dragged);
							return;
						}
						if (e.dataTransfer.files.length === 0) return;
						e.preventDefault();
						setDragging(false);
						void attachments.addFiles([...e.dataTransfer.files]);
					}}
				>
					<PasteChips pastes={pastes.pastes} onRemove={pastes.remove} />
					<AttachmentStrip
						images={attachments.images}
						files={attachments.files}
						onRemoveImage={attachments.removeImage}
						onRemoveFile={attachments.removeFile}
					/>
					<SlashCompletionMenu
						suggestions={suggestions}
						activeIndex={activeIndex}
						onHover={setActiveIndex}
						onPick={pick}
					/>
					<input
						ref={fileInput}
						type="file"
						multiple
						hidden
						onChange={(e) => {
							void attachments.addFiles([...(e.target.files ?? [])]);
							e.target.value = "";
						}}
					/>
					<textarea
						id="argon-composer"
						onPaste={(e) => {
							const files = [...e.clipboardData.files];
							if (files.length === 0) {
								pastes.onPaste(e);
								return;
							}
							e.preventDefault();
							void attachments.addFiles(files);
						}}
						ref={ref}
						value={text}
						onChange={(e) => {
							setText(e.target.value);
							setCursor(e.target.selectionStart);
						}}
						onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
						onKeyDown={(e) => {
							// Never act while an IME composition is active (Chinese/Japanese input).
							if (e.nativeEvent.isComposing) return;
							if (suggestions.length > 0) {
								const current = suggestions[Math.min(activeIndex, suggestions.length - 1)];
								if (!e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
									e.preventDefault();
									const step = e.key === "ArrowDown" ? 1 : -1;
									setActiveIndex((i) => (i + step + suggestions.length) % suggestions.length);
									setNavigated(true);
									return;
								}
								if (e.key === "Escape") {
									e.preventDefault();
									dismiss();
									return;
								}
								// Tab always accepts. Enter accepts a command name (unless already typed in full), but an
								// argument only after the user picked one, so "/cmd ⏎" still sends "/cmd".
								const enterAccepts =
									current !== undefined &&
									current.apply.trimEnd() !== text.trimEnd() &&
									(current.kind !== "argument" || navigated);
								if (current && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && enterAccepts))) {
									e.preventDefault();
									pick(current);
									return;
								}
							}
							if (e.key === "Enter" && !e.shiftKey) {
								e.preventDefault();
								void submit(e.altKey ? "steer" : "followUp");
							}
						}}
						rows={1}
						placeholder={
							running ? t("composer.queueFollowUp", { shortcut: shortcutLabels.steer }) : t("composer.placeholder")
						}
						className="field-sizing-content max-h-64 min-h-14 w-full resize-none bg-transparent px-4 pt-4 pb-1.5 font-(family-name:--content-font) text-(length:--content-font-size) leading-relaxed outline-none placeholder:text-muted-foreground/70"
						autoFocus
					/>
					<div className="@container/toolbar flex items-center gap-2 px-2.5 pt-0.5 pb-2.5">
						<div className="flex shrink-0 items-center gap-0.5">
							<Button
								variant="ghost"
								size="icon-sm"
								className="rounded-full text-muted-foreground"
								title={t("composer.attach")}
								onClick={() => fileInput.current?.click()}
							>
								<Paperclip />
							</Button>
							{visibleActionSlots.map((entry) => {
								const Component = entry.component;
								return <Component key={entry.id} session={session} />;
							})}
						</div>
						{/* Only the model name gives way when space runs out. */}
						<div className="flex min-w-0 flex-1 items-center justify-end gap-0.5">
							<ContextMeter session={session} />
							<ModelPicker session={session} />
							<ThinkingPicker session={session} />
						</div>
						<div className="flex shrink-0 items-center gap-1.5">
							<DictationButton onTranscript={insertTranscript} />
							{running && (
								<Button
									variant="outline"
									size="icon-sm"
									className="rounded-full"
									onClick={() => void abort()}
									title={t("composer.stop")}
								>
									<Square className="fill-current" />
								</Button>
							)}
							<Button
								size="icon-sm"
								className={cn(
									"rounded-full transition-opacity",
									!text.trim() &&
										attachments.images.length === 0 &&
										attachments.readyFiles.length === 0 &&
										"opacity-35",
								)}
								disabled={
									!connected ||
									(!text.trim() && attachments.images.length === 0 && attachments.readyFiles.length === 0) ||
									sending ||
									attachments.uploading
								}
								onClick={() => void submit()}
								title={t("common.send")}
							>
								<ArrowUp />
							</Button>
						</div>
					</div>
				</div>
				{session.statusEntries.length > 0 && (
					<div className="mt-1.5 truncate px-3 text-xs text-muted-foreground">
						{session.statusEntries.map((s) => s.text).join(" · ")}
					</div>
				)}
				{session.extensionChrome?.footer?.length ? (
					// pi's setFooter: an extension's own footer, drawn as it would be in the terminal.
					<AnsiBlock lines={session.extensionChrome.footer} className="mt-1.5" />
				) : null}
				<ExtensionWidgets widgets={session.widgets} placement="belowEditor" className="mt-2" />
			</div>
		</div>
	);
}
