// Compile-only tests. The reference ships separately with the backend and needs no React dependency.
import type {
	ExtensionHost,
	Gui as ReferenceGui,
	Scope as ReferenceScope,
} from "../../backend/skills/argon-extension/references/argon-extension.d.ts";
import type { Gui, GuiHost, Scope } from "../src/index.ts";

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
