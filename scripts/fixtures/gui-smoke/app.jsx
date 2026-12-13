// Isolate the slot hosts first, then opt into the real chat shell for navigation.
import { lazy, StrictMode, Suspense, useState } from "react";
import { createRoot } from "react-dom/client";
import { useTranslation } from "react-i18next";
import { GuiDialogHost } from "@/gui/adapters/dialogs";
import { watchWorkspaces } from "@/gui/adapters/workspaces";
import { setLanguagePreference } from "@/i18n";
import { useExtensionClientSlots } from "@/slots/extension-clients";
import { useGlobalExtensionsSync, useSlot } from "@/slots/hooks";
import { useSlots } from "@/slots/registry";
import { useExtensionUiTrusted, useSetExtensionUiTrusted } from "@/slots/trust";
import { getClient, useApp } from "@/stores/app";

watchWorkspaces();
const Chat = lazy(() => import("./chat.jsx"));

function Plugins() {
	useExtensionClientSlots();
	useGlobalExtensionsSync();
	return null;
}

function Slots({ bare }) {
	const environment = useApp((s) => s.environment?.id);
	const [chatEnvironment, setChatEnvironment] = useState();
	const trusted = useExtensionUiTrusted();
	const trust = useSetExtensionUiTrusted();
	const { t } = useTranslation();
	const session = useApp((s) => s.sessionStates[s.activeSessionId]);
	const tabs = useSlot("sidePanel.tab");
	const settings = useSlot("settings.section", "global");
	const actions = useSlot("composer.action", "session", session?.sessionId);
	const statuses = useSlot("composer.status", "session", session?.sessionId);
	function render(entries, props) {
		return entries.map(({ id, title, component: Component }) => (
			<section data-testid={id} key={id}>
				{title?.(t)}
				<Component {...props} />
			</section>
		));
	}
	if (!environment) return null;
	if (chatEnvironment === environment) return <Suspense>{session && <Chat session={session} bare={bare} />}</Suspense>;
	return (
		<>
			<GuiDialogHost />
			<button type="button" onClick={() => setChatEnvironment(environment)}>
				Open chat
			</button>
			<button type="button" onClick={() => trust(!trusted)}>
				{trusted ? "Sandbox" : "Trust"}
			</button>
			<div id="settings">
				{render(
					settings.filter((x) => x.id.startsWith("ext:")),
					{},
				)}
			</div>
			{session && (
				<>
					<div id="tabs">
						{render(
							tabs.filter((x) => x.id.startsWith("ext:")),
							{ cwd: session.cwd },
						)}
					</div>
					<div id="actions">{render(actions, { session })}</div>
					<div id="statuses">{render(statuses, { session })}</div>
				</>
			)}
		</>
	);
}

setLanguagePreference("en");
const root = createRoot(document.getElementById("root"));
function render(bare) {
	root.render(
		<StrictMode>
			{!bare && <Plugins />}
			<Slots bare={bare} />
		</StrictMode>,
	);
}
window.gui = {
	app: useApp.getState,
	getClient,
	language: setLanguagePreference,
	disablePlugins() {
		render(true);
		useSlots.setState(useSlots.getInitialState(), true);
	},
};
render(false);
