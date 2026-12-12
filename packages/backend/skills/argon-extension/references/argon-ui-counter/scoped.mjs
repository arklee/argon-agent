// Use this instead of ui.mjs to opt into D57. The pi command / iframe (if any) still works on older hosts.
export default function activate(host) {
	const { gui, React, ui } = host;
	if (!gui) return;
	const h = React.createElement;

	function Counter({ scope }) {
		const port = scope.extension;
		const value = port.useState();
		const [last, setLast] = React.useState(null);
		port.useEvent("incremented", (data) => {
			if (Number.isSafeInteger(data?.count)) setLast(data.count);
		});
		const increment = async () => {
			try {
				await port.call("increment"); // The state hook, not this reply, drives the count.
			} catch (error) {
				if (scope.signal.aborted || error.code === "stale") return;
				if (error.code === "unknown_outcome") host.notify("warning", "Check the count before trying again.");
				else host.notify("error", error.message);
			}
		};
		return h(
			"div",
			{ className: "flex items-center gap-2 p-2" },
			h(ui.Button, { onClick: increment, disabled: scope.kind === "session" && scope.owner.readOnly }, "Increment"),
			h("span", null, Number.isSafeInteger(value?.count) ? value.count : "–"),
			last !== null && h("span", null, `Latest event: ${last}`),
		);
	}

	// Same module, independent counters. index.ts serves both session and global hellos.
	gui.add("sidePanel.tab", { id: "counter", title: "Counter", component: Counter });
	gui.add("settings.section", { id: "counter", title: "Global counter", scope: "global", component: Counter });
}
