import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import { Slice } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import {
	type Editor,
	EditorContent,
	mergeAttributes,
	Node,
	type NodeViewProps,
	NodeViewWrapper,
	ReactNodeViewRenderer,
	useEditor,
} from "@tiptap/react";
import { ClipboardPaste, Folder, X } from "lucide-react";
import { createContext, forwardRef, useContext, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileIcon } from "@/components/FileIcon";
import { openFileInPanel } from "@/components/FileLink";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
	buildComposerDoc,
	type ComposerFileAttr,
	type ComposerPasteAttr,
	getPlainTextAndCursor,
	type SerializedComposerDoc,
	serializeComposerDoc,
} from "@/lib/composer-doc";
import { type FileAttachment, fileReference } from "@/lib/file-attachments";
import { isLargePaste, type Paste, pasteMarker } from "@/lib/pastes";
import { cn } from "@/lib/utils";

const ARGON_CLIPBOARD_MIME = "application/x-argon-composer";

const PastePreviewContext = createContext<(paste: Paste) => void>(() => {});

function PasteTagView({ node, deleteNode }: NodeViewProps) {
	const onPreview = useContext(PastePreviewContext);
	const attrs = node.attrs as ComposerPasteAttr;
	const label = attrs.marker.replace(/^\[|\]$/g, "");
	return (
		<NodeViewWrapper as="span" contentEditable={false} className="inline-block px-1 align-baseline">
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: tag preview is also reachable via keyboard focus; editor handles keys */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: inner pill inside NodeViewWrapper */}
			<span
				onClick={(e) => {
					e.preventDefault();
					onPreview({ id: attrs.id, text: attrs.text, marker: attrs.marker });
				}}
				title={attrs.text.slice(0, 300)}
				className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-primary/20 bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary transition-colors hover:bg-primary/15"
			>
				<ClipboardPaste className="size-3 shrink-0" />
				<span className="max-w-48 truncate">{label}</span>
				<button
					type="button"
					aria-label={label}
					onClick={(e) => {
						e.stopPropagation();
						deleteNode();
					}}
					className="ml-0.5 rounded-sm p-0.5 text-primary/70 hover:bg-primary/15 hover:text-primary"
				>
					<X className="size-2.5" />
				</button>
			</span>
		</NodeViewWrapper>
	);
}

function FileTagView({ node, deleteNode }: NodeViewProps) {
	const attrs = node.attrs as ComposerFileAttr;
	return (
		<NodeViewWrapper as="span" contentEditable={false} className="inline-block px-1 align-baseline">
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: file tag open is triggered on click */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: inner pill inside NodeViewWrapper */}
			<span
				onClick={(e) => {
					e.preventDefault();
					if (attrs.openPath) openFileInPanel(attrs.openPath);
				}}
				title={attrs.ref}
				className="inline-flex cursor-pointer select-none items-center gap-1 rounded-md border border-border bg-muted/70 px-1.5 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
			>
				{attrs.isDir ? (
					<Folder className="size-3 shrink-0 text-muted-foreground" />
				) : (
					<FileIcon name={attrs.name} className="size-3 shrink-0" />
				)}
				<span className="max-w-44 truncate">{attrs.name}</span>
				<button
					type="button"
					aria-label={attrs.name}
					onClick={(e) => {
						e.stopPropagation();
						deleteNode();
					}}
					className="ml-0.5 rounded-sm p-0.5 text-muted-foreground hover:bg-background/70 hover:text-foreground"
				>
					<X className="size-2.5" />
				</button>
			</span>
		</NodeViewWrapper>
	);
}

const PasteTag = Node.create({
	name: "pasteTag",
	inline: true,
	group: "inline",
	atom: true,
	selectable: true,
	addAttributes() {
		return {
			id: { default: 0 },
			text: { default: "" },
			marker: { default: "" },
		};
	},
	parseHTML() {
		return [{ tag: "span[data-paste-tag]" }];
	},
	renderHTML({ HTMLAttributes }) {
		return ["span", mergeAttributes(HTMLAttributes, { "data-paste-tag": "" })];
	},
	renderText({ node }) {
		return String(node.attrs.text ?? "");
	},
	addNodeView() {
		return ReactNodeViewRenderer(PasteTagView);
	},
});

const FileTag = Node.create({
	name: "fileTag",
	inline: true,
	group: "inline",
	atom: true,
	selectable: true,
	addAttributes() {
		return {
			id: { default: "" },
			name: { default: "" },
			ref: { default: "" },
			openPath: { default: "" },
			isDir: { default: false },
			source: { default: "workspace" },
		};
	},
	parseHTML() {
		return [{ tag: "span[data-file-tag]" }];
	},
	renderHTML({ HTMLAttributes }) {
		return ["span", mergeAttributes(HTMLAttributes, { "data-file-tag": "" })];
	},
	renderText({ node }) {
		return fileReference(String(node.attrs.ref ?? ""), Boolean(node.attrs.isDir));
	},
	addNodeView() {
		return ReactNodeViewRenderer(FileTagView);
	},
});

export interface ComposerEditorChange extends SerializedComposerDoc {
	cursor: number;
}

export interface ComposerEditorHandle {
	focus: () => void;
	isFocused: () => boolean;
	insertText: (text: string, opts?: { spacer?: boolean; latinSpacing?: boolean }) => void;
	insertFile: (file: FileAttachment) => void;
	replaceContent: (text: string, pastes?: readonly Paste[], files?: readonly FileAttachment[]) => void;
	clear: () => void;
	getSnapshot: () => SerializedComposerDoc;
}

export interface ComposerEditorProps {
	id?: string;
	initialText?: string;
	initialPastes?: readonly Paste[];
	initialFiles?: readonly FileAttachment[];
	placeholder?: string;
	autoFocus?: boolean;
	className?: string;
	onChange?: (snapshot: ComposerEditorChange) => void;
	onCursorChange?: (cursor: number) => void;
	onKeyDown?: (event: KeyboardEvent) => boolean;
	onPasteFiles?: (files: File[]) => void;
}

function insertPlainLines(editor: Editor, plain: string) {
	const lines = plain.split("\n");
	if (lines.length === 1) {
		editor.chain().focus().insertContent(plain).run();
		return;
	}
	const chain = editor.chain().focus();
	lines.forEach((line, index) => {
		if (index > 0) chain.splitBlock();
		if (line) chain.insertContent(line);
	});
	chain.run();
}

function writeSelectionToClipboard(view: EditorView, event: ClipboardEvent, isCut: boolean): boolean {
	if (view.state.selection.empty || !event.clipboardData) return false;
	const { from, to } = view.state.selection;
	const plain = view.state.doc.textBetween(from, to, "\n");
	const sliceJson = view.state.selection.content().toJSON();
	event.preventDefault();
	event.clipboardData.setData("text/plain", plain);
	if (sliceJson) event.clipboardData.setData(ARGON_CLIPBOARD_MIME, JSON.stringify(sliceJson));
	if (isCut) view.dispatch(view.state.tr.deleteSelection().scrollIntoView());
	return true;
}

export const ComposerEditor = forwardRef<ComposerEditorHandle, ComposerEditorProps>(function ComposerEditor(
	{
		id,
		initialText = "",
		initialPastes = [],
		initialFiles = [],
		placeholder = "",
		autoFocus = false,
		className,
		onChange,
		onCursorChange,
		onKeyDown,
		onPasteFiles,
	},
	ref,
) {
	const { t } = useTranslation();
	const [preview, setPreview] = useState<Paste>();
	const nextPasteIdRef = useRef(Math.max(0, ...initialPastes.map((p) => p.id)) + 1);

	const onChangeRef = useRef(onChange);
	onChangeRef.current = onChange;
	const onCursorChangeRef = useRef(onCursorChange);
	onCursorChangeRef.current = onCursorChange;
	const onKeyDownRef = useRef(onKeyDown);
	onKeyDownRef.current = onKeyDown;
	const onPasteFilesRef = useRef(onPasteFiles);
	onPasteFilesRef.current = onPasteFiles;

	const editorRef = useRef<Editor | null>(null);
	const placeholderRef = useRef(placeholder);
	placeholderRef.current = placeholder;

	const editor = useEditor({
		extensions: [
			Document,
			Paragraph,
			Text,
			UndoRedo,
			Placeholder.configure({ placeholder: () => placeholderRef.current }),
			PasteTag,
			FileTag,
		],
		content: buildComposerDoc(initialText, initialPastes, initialFiles),
		autofocus: autoFocus ? "end" : false,
		editorProps: {
			attributes: {
				...(id ? { id } : {}),
				class: cn("tiptap max-h-64 min-h-14 w-full overflow-y-auto bg-transparent outline-none", className),
			},
			handleKeyDown(_view, event) {
				if (event.isComposing) return false;
				if (onKeyDownRef.current?.(event)) return true;
				if (event.key === "Enter" && event.shiftKey) {
					editorRef.current?.commands.splitBlock();
					return true;
				}
				return false;
			},
			handleDOMEvents: {
				copy(view, event) {
					return writeSelectionToClipboard(view, event, false);
				},
				cut(view, event) {
					return writeSelectionToClipboard(view, event, true);
				},
			},
			handlePaste(view, event) {
				const files = [...(event.clipboardData?.files ?? [])];
				if (files.length > 0) {
					event.preventDefault();
					onPasteFilesRef.current?.(files);
					return true;
				}
				const argonSlice = event.clipboardData?.getData(ARGON_CLIPBOARD_MIME);
				if (argonSlice) {
					try {
						const slice = Slice.fromJSON(view.state.schema, JSON.parse(argonSlice));
						event.preventDefault();
						view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
						return true;
					} catch {
						// Fall through to plain-text paste if the serialized slice is invalid.
					}
				}
				event.preventDefault();
				const plain = (event.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
				if (!plain) return true;
				const ed = editorRef.current;
				if (!ed) return true;
				if (isLargePaste(plain)) {
					const pasteId = nextPasteIdRef.current++;
					const marker = pasteMarker(pasteId, plain);
					ed.chain()
						.focus()
						.insertContent({
							type: "pasteTag",
							attrs: { id: pasteId, text: plain, marker } satisfies ComposerPasteAttr,
						})
						.run();
					return true;
				}
				insertPlainLines(ed, plain);
				return true;
			},
		},
		onUpdate({ editor: ed }) {
			const serialized = serializeComposerDoc(ed.getJSON());
			const { cursor } = getPlainTextAndCursor(ed.state.doc, ed.state.selection.from);
			onChangeRef.current?.({ ...serialized, cursor });
		},
		onSelectionUpdate({ editor: ed }) {
			const { cursor } = getPlainTextAndCursor(ed.state.doc, ed.state.selection.from);
			onCursorChangeRef.current?.(cursor);
		},
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: re-render placeholder decoration when placeholder text changes
	useEffect(() => {
		if (!editor) return;
		editor.view.dispatch(editor.state.tr);
	}, [editor, placeholder]);

	editorRef.current = editor;

	useImperativeHandle(
		ref,
		() => ({
			focus: () => {
				editorRef.current?.commands.focus();
			},
			isFocused: () => editorRef.current?.isFocused ?? false,
			insertText: (insert, opts) => {
				const ed = editorRef.current;
				if (!ed) return;
				const { from, to } = ed.state.selection;
				const prevChar = ed.state.doc.textBetween(Math.max(0, from - 1), from, "\n", "\uFFFC");
				const nextChar = ed.state.doc.textBetween(to, Math.min(ed.state.doc.content.size, to + 1), "\n", "\uFFFC");
				let lead = "";
				let trail = "";
				if (opts?.spacer && prevChar && !/\s$/.test(prevChar)) {
					lead = " ";
				} else if (opts?.latinSpacing) {
					const latin = /[A-Za-z0-9]/;
					if (latin.test(prevChar) && latin.test(insert[0] ?? "")) lead = " ";
					if (latin.test(nextChar) && latin.test(insert.at(-1) ?? "")) trail = " ";
				}
				insertPlainLines(ed, lead + insert + trail);
			},
			insertFile: (file) => {
				const ed = editorRef.current;
				if (!ed) return;
				ed.chain()
					.insertContent([
						{
							type: "fileTag",
							attrs: {
								id: file.id,
								name: file.name,
								ref: file.ref,
								openPath: file.openPath,
								isDir: file.isDir,
								source: file.source,
							} satisfies ComposerFileAttr,
						},
						{ type: "text", text: " " },
					])
					.run();
			},
			replaceContent: (text, pastes = [], files = []) => {
				const ed = editorRef.current;
				if (!ed) return;
				nextPasteIdRef.current = Math.max(nextPasteIdRef.current, ...pastes.map((p) => p.id + 1), 1);
				ed.commands.setContent(buildComposerDoc(text, pastes, files), { emitUpdate: true });
			},
			clear: () => {
				editorRef.current?.commands.clearContent(true);
			},
			getSnapshot: () => {
				const ed = editorRef.current;
				if (!ed) return { text: "", expanded: "", pastes: [], files: [] };
				return serializeComposerDoc(ed.getJSON());
			},
		}),
		[],
	);

	return (
		<PastePreviewContext.Provider value={setPreview}>
			<EditorContent editor={editor} />
			<Dialog open={preview !== undefined} onOpenChange={(open) => !open && setPreview(undefined)}>
				<DialogContent className="max-w-3xl">
					<DialogTitle>{preview && t("composer.pastePreview", { id: preview.id })}</DialogTitle>
					<pre className="max-h-[60vh] overflow-auto rounded-md border bg-muted/40 p-3 font-mono fs-code leading-5 whitespace-pre-wrap break-all">
						{preview?.text}
					</pre>
				</DialogContent>
			</Dialog>
		</PastePreviewContext.Provider>
	);
});
