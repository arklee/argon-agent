// Compile-only tests. The reference ships separately with the backend and needs no React dependency.
import type {
	ExtensionHost,
	ComposerPillEntry as ReferenceComposerPillEntry,
	ConversationProps as ReferenceConversationProps,
	Gui as ReferenceGui,
	GuiComposer as ReferenceGuiComposer,
	GuiDialogs as ReferenceGuiDialogs,
	GuiFiles as ReferenceGuiFiles,
	GuiIcons as ReferenceGuiIcons,
	GuiStyles as ReferenceGuiStyles,
	IconName as ReferenceIconName,
	MessageRecord as ReferenceMessage,
	Scope as ReferenceScope,
	SubagentSource as ReferenceSubagentSource,
	ToolRecord as ReferenceTool,
} from "../../backend/skills/argon-extension/references/argon-extension.d.ts";
import type {
	ComposerPillEntry,
	ConversationProps,
	GlobalScope,
	Gui,
	GuiComposer,
	GuiDialogs,
	GuiFiles,
	GuiHost,
	GuiIcons,
	GuiStyles,
	IconName,
	MessageRecord,
	Scope,
	SubagentSource,
	ToolRecord,
} from "../src/index.ts";

declare const gui: Gui;
declare const external: ExtensionHost;
declare const host: GuiHost;
declare const scope: Scope;
declare const reference: ReferenceScope;
gui satisfies ReferenceGui;
scope satisfies ReferenceScope;
reference satisfies Scope;
// @ts-expect-error v1 hosts may not implement the scoped API.
external.gui.useT();
// @ts-expect-error no implicit RPC or access to the client in a migrated plugin.
host.call("send");
// @ts-expect-error no built-in operation in the public host.
host.planMode;
// @ts-expect-error Goal no longer has a built-in host privilege (D58).
host.goal;
// @ts-expect-error settings must choose a specific target.
gui.add("settings.section", { id: "s", title: "Settings", component: () => null });
// @ts-expect-error no header action until a future API version exposes it.
gui.add("chat.header.action", { id: "h", component: () => null });
// @ts-expect-error RPC parameters must be JSON.
scope.extension?.call("send", { at: new Date() });
if (scope.kind === "global") {
	// @ts-expect-error no fallback to a session from global settings.
	scope.owner.id;
}
gui.add("composer.action", {
	id: "act",
	component({ scope }) {
		scope.owner.id satisfies string;
		// @ts-expect-error a reference cannot be retargeted.
		scope.owner.id = "another";
		return null;
	},
});

declare const props: ConversationProps;
declare const referenceProps: ReferenceConversationProps;
props satisfies ReferenceConversationProps;
referenceProps satisfies ConversationProps;
declare const tool: ToolRecord;
declare const referenceTool: ReferenceTool;
tool satisfies ReferenceTool;
referenceTool satisfies ToolRecord;
declare const message: MessageRecord;
declare const referenceMessage: ReferenceMessage;
message satisfies ReferenceMessage;
referenceMessage satisfies MessageRecord;

// @ts-expect-error UI4 is optional even when the host already has the scoped API.
gui.Conversation(props);
// @ts-expect-error Older scoped hosts can omit the renderer API.
external.gui?.renderers.message({ customType: "org.example", component: () => null });
if (scope.kind === "global") {
	// @ts-expect-error Conversation is bound to a session slot.
	gui.Conversation?.({ scope, source: props.source });
}
// @ts-expect-error A source must provide an unsubscribe callback.
({ getSnapshot: () => ({ messages: [] }), subscribe() {} }) satisfies ConversationProps["source"];
// @ts-expect-error Tool registration by name alone is ambiguous.
gui.renderers?.tool({ name: "search", component: () => null });
gui.renderers?.tool({
	source: "npm:example",
	name: "search",
	component({ tool }) {
		tool satisfies ReferenceTool;
		// @ts-expect-error A renderer cannot change approvals.
		tool.approve();
		return null;
	},
});
gui.renderers?.message({
	customType: "org.example:result",
	component({ message }) {
		message satisfies ReferenceMessage;
		// @ts-expect-error A renderer has no write access to chat history.
		message.text = "edited";
		return null;
	},
});

declare const adapter: SubagentSource;
declare const referenceAdapter: ReferenceSubagentSource;
adapter satisfies ReferenceSubagentSource;
referenceAdapter satisfies SubagentSource;
// @ts-expect-error Older scoped hosts need not implement UI5.
gui.subagents.register(adapter);
gui.subagents?.register((_state, owner) => {
	// @ts-expect-error No access to native transcripts or approvals.
	owner.openSession("/path");
	return [{ id: "a", handle: "a", agent: "helper", description: "Read", status: "completed" }];
});
gui.subagents?.register(() => [
	// @ts-expect-error A session file cannot be used as a conversation.
	{ id: "x", handle: "a", agent: "helper", description: "Read", status: "completed", conversation: "/path" },
]);

declare const pillEntry: ComposerPillEntry;
declare const referencePillEntry: ReferenceComposerPillEntry;
pillEntry satisfies ReferenceComposerPillEntry;
referencePillEntry satisfies ComposerPillEntry;
declare const dialogs: GuiDialogs;
declare const referenceDialogs: ReferenceGuiDialogs;
dialogs satisfies ReferenceGuiDialogs;
referenceDialogs satisfies GuiDialogs;
declare const composer: GuiComposer;
declare const referenceComposer: ReferenceGuiComposer;
composer satisfies ReferenceGuiComposer;
referenceComposer satisfies GuiComposer;
declare const files: GuiFiles;
declare const referenceFiles: ReferenceGuiFiles;
files satisfies ReferenceGuiFiles;
referenceFiles satisfies GuiFiles;
declare const styles: GuiStyles;
declare const referenceStyles: ReferenceGuiStyles;
styles satisfies ReferenceGuiStyles;
referenceStyles satisfies GuiStyles;
declare const icons: GuiIcons;
declare const referenceIcons: ReferenceGuiIcons;
icons satisfies ReferenceGuiIcons;
referenceIcons satisfies GuiIcons;
declare const iconName: IconName;
declare const referenceIconName: ReferenceIconName;
iconName satisfies ReferenceIconName;
referenceIconName satisfies IconName;

declare const globalScope: GlobalScope;
// @ts-expect-error gui.dialogs is optional and must be feature-tested.
gui.dialogs.confirm(globalScope, { title: "Continue?" });
// @ts-expect-error Multiline prompts cannot mask a secret.
gui.dialogs?.prompt(globalScope, { title: "Token", secret: true, multiline: true });
// @ts-expect-error gui.files.open requires a SessionScope.
gui.files?.open(globalScope, { path: "a.ts" });
// @ts-expect-error gui.composer.setText requires a SessionScope.
gui.composer?.setText(globalScope, "hi");
// @ts-expect-error gui.composer cannot send prompts.
gui.composer?.send;
// @ts-expect-error composer.pill expects usePill, not component.
gui.add("composer.pill", { id: "p", component: () => null });
