// In index.ts point module at this file to show the counter as a read-only conversation.
function counterSource() {
	const timestamp = Date.now();
	const question = { id: "question", role: "user", text: "What is the current count?", timestamp };
	const listeners = new Set();
	let snapshot = { messages: [question] };
	return {
		getSnapshot: () => snapshot,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		update(count) {
			const text = Number.isSafeInteger(count) ? String(count) : "–";
			if (snapshot.messages[1]?.text === text) return;
			snapshot = { messages: [question, { id: "answer", role: "assistant", text, timestamp }] };
			for (const listener of listeners) listener();
		},
	};
}

export default function activate(host) {
	const { gui, React, ui } = host;
	if (!gui) return;
	const h = React.createElement;

	function Counter({ scope }) {
		const port = scope.extension;
		const count = port.useState()?.count;
		const source = React.useMemo(counterSource, [scope]);
		React.useEffect(() => source.update(count), [source, count]);
		const increment = async () => {
			try {
				await port.call("increment");
			} catch (error) {
				if (scope.signal.aborted || error.code === "stale") return;
				if (error.code === "unknown_outcome") host.notify("warning", "Check the count before trying again.");
				else host.notify("error", error.message);
			}
		};
		return h(
			"div",
			{ style: { display: "flex", flexDirection: "column", height: "100%", minHeight: 0 } },
			gui.Conversation
				? h(gui.Conversation, { scope, source, compact: true })
				: h("p", null, Number.isSafeInteger(count) ? count : "–"),
			h(ui.Button, { onClick: increment, disabled: scope.owner.readOnly }, "Increment"),
		);
	}
	gui.add("sidePanel.tab", { id: "counter", title: "Counter", component: Counter });
}
