// Trusted UI module of the counter example (decisions D28 S6). Argon imports this file into the app itself when
// the connection's "Run extension UI in the app" switch is on (the default); otherwise it runs client.js in an
// iframe. No imports: React, components and hooks all come from `host`. A real extension would write JSX and
// set its bundler's jsxFactory to host.React.createElement. Only Tailwind classes the app already uses are styled;
// use inline styles for anything else.

export default function activate(host) {
	const { React, ui } = host;
	const h = React.createElement;

	function CounterTab() {
		const state = host.useExtensionState();
		const [last, setLast] = React.useState("");
		host.useExtensionEvent("incremented", (data) => setLast(`Event: incremented to ${data.count}`));
		const increment = () => host.call("increment").catch((error) => host.notify("error", error.message));
		return h(
			"div",
			{ className: "flex flex-col gap-3 p-4" },
			h(
				"div",
				{ className: "flex items-center gap-3 rounded-lg border p-3" },
				h("strong", { className: "text-2xl tabular-nums", style: { minWidth: "3ch" } }, state?.count ?? "–"),
				h(ui.Button, { size: "sm", onClick: increment }, "Increment"),
				h(ui.Badge, { variant: "secondary" }, "trusted"),
			),
			last && h("p", { className: "text-xs text-muted-foreground" }, last),
		);
	}

	function CounterSettings() {
		const { language, cwd } = host.useHostContext();
		const [on, setOn] = React.useState(true);
		return h(
			"div",
			{ className: "rounded-lg border px-4" },
			h(
				"div",
				{ className: "flex items-center justify-between gap-6 py-3" },
				h(
					"div",
					null,
					h("div", { className: "text-sm" }, "Example switch"),
					h(
						"div",
						{ className: "mt-0.5 text-xs text-muted-foreground" },
						`Language ${language}, project ${cwd ?? "–"}`,
					),
				),
				h(ui.Switch, { checked: on, onCheckedChange: setOn }),
			),
		);
	}

	// Composer entries get { sessionId } and appear only in sessions that loaded this extension.
	function CounterButton() {
		const state = host.useExtensionState();
		const increment = () => host.call("increment").catch((error) => host.notify("error", error.message));
		return h(
			ui.Button,
			{ variant: "ghost", size: "xs", className: "h-7 rounded-full px-2.5 text-xs", onClick: increment },
			`+1 (${state?.count ?? 0})`,
		);
	}

	function CounterStatus() {
		const state = host.useExtensionState();
		if (!state?.count) return null;
		return h(
			"div",
			{ className: "rounded-lg border px-3 py-1.5 text-xs text-muted-foreground" },
			`Counter is at ${state.count}`,
		);
	}

	host.registerSlot("composer.action", { id: "counter", component: CounterButton });
	host.registerSlot("composer.status", { id: "counter", component: CounterStatus });
	host.registerSlot("sidePanel.tab", { id: "counter", title: "Counter", component: CounterTab });
	host.registerSlot("settings.section", {
		id: "counter",
		title: "Counter",
		description: "Example extension settings page",
		component: CounterSettings,
	});
}
