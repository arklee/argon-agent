import { openSearchPanel } from "@codemirror/search";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import {
	commandsCompartment,
	commandsExtension,
	languageCompartment,
	loadLanguage,
	readOnlyCompartment,
	readOnlyExtension,
	setTargetLines,
	wrapCompartment,
	wrapExtension,
} from "@/lib/code-editor";
import { attachView, getDraft, getEditorState, patchDraft, storeEditorState } from "@/stores/editor-drafts";

export interface CodeEditorHandle {
	openSearch(): void;
	focus(): void;
}

/**
 * The CodeMirror view of one buffer in the drafts store (decisions D42). The buffer must exist before this
 * mounts; the view takes over its state and hands it back on unmount, so undo history, selection and scroll
 * position survive switching tabs.
 */
export const CodeEditor = forwardRef<
	CodeEditorHandle,
	{
		draftKey: string;
		path: string;
		readOnly: boolean;
		wordWrap: boolean;
		/** Lines of the link the file was opened from, and the open's nonce (a new nonce scrolls again). */
		target?: { first: number; last: number; nonce: number };
		onSave?: () => void;
		/** CodeMirror's UI strings (search panel, folding), translated. */
		phrases: Record<string, string>;
	}
>(function CodeEditor({ draftKey, path, readOnly, wordWrap, target, onSave, phrases }, ref) {
	const host = useRef<HTMLDivElement>(null);
	const view = useRef<EditorView>(undefined);
	const save = useRef(onSave);
	save.current = onSave;

	useImperativeHandle(ref, () => ({
		openSearch: () => {
			if (!view.current) return;
			openSearchPanel(view.current);
		},
		focus: () => view.current?.focus(),
	}));

	// biome-ignore lint/correctness/useExhaustiveDependencies: settings are applied by the effects below; the view is rebuilt only for another buffer
	useEffect(() => {
		const state = getEditorState(draftKey);
		if (!host.current || !state) return;
		const editor = new EditorView({
			state,
			parent: host.current,
			dispatch(tr, v) {
				v.update([tr]);
				if (tr.docChanged || tr.selection) storeEditorState(draftKey, v.state);
			},
		});
		editor.dispatch({
			effects: [
				wrapCompartment.reconfigure(wrapExtension(wordWrap)),
				readOnlyCompartment.reconfigure(readOnlyExtension(readOnly)),
				commandsCompartment.reconfigure(commandsExtension({ save: () => save.current?.(), phrases })),
			],
		});
		view.current = editor;
		attachView(draftKey, editor);
		const scrollTop = getDraft(draftKey)?.scrollTop;
		if (scrollTop) requestAnimationFrame(() => editor.scrollDOM.scrollTo({ top: scrollTop }));
		const onScroll = () => patchDraftScroll(draftKey, editor.scrollDOM.scrollTop);
		editor.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
		return () => {
			editor.scrollDOM.removeEventListener("scroll", onScroll);
			attachView(draftKey, undefined);
			editor.destroy();
			view.current = undefined;
		};
	}, [draftKey]);

	useEffect(() => {
		let live = true;
		void loadLanguage(path).then((language) => {
			if (live && view.current) view.current.dispatch({ effects: languageCompartment.reconfigure(language ?? []) });
		});
		return () => {
			live = false;
		};
	}, [path]);

	useEffect(() => {
		view.current?.dispatch({ effects: wrapCompartment.reconfigure(wrapExtension(wordWrap)) });
	}, [wordWrap]);

	useEffect(() => {
		view.current?.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(readOnly)) });
	}, [readOnly]);

	const first = target?.first;
	const last = target?.last;
	const nonce = target?.nonce;
	useEffect(() => {
		const editor = view.current;
		if (!editor) return;
		if (first === undefined || last === undefined) {
			editor.dispatch({ effects: setTargetLines.of(undefined) });
			return;
		}
		const draft = getDraft(draftKey);
		if (nonce === undefined || draft?.targetNonce === nonce) {
			editor.dispatch({ effects: setTargetLines.of({ first, last }) });
			return;
		}
		patchDraft(draftKey, { targetNonce: nonce });
		const doc = editor.state.doc;
		const line = doc.line(Math.min(Math.max(first, 1), doc.lines));
		editor.dispatch({
			effects: [setTargetLines.of({ first, last }), EditorView.scrollIntoView(line.from, { y: "center" })],
			selection: EditorSelection.cursor(line.from),
		});
	}, [draftKey, first, last, nonce]);

	return <div ref={host} className="min-h-0 flex-1 overflow-hidden select-text [&_.cm-editor]:h-full" />;
});

let scrollFrame = 0;
function patchDraftScroll(key: string, scrollTop: number) {
	cancelAnimationFrame(scrollFrame);
	scrollFrame = requestAnimationFrame(() => {
		const draft = getDraft(key);
		if (draft && draft.scrollTop !== scrollTop) patchDraft(key, { scrollTop });
	});
}
