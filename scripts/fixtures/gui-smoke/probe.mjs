// Intentionally has no RPC handler. Retain the port to try stale/offline writes.
export default function activate({ gui, React }) {
	addConversation({ gui, React });
	addPrimitives({ gui, React });
	window.activations = (window.activations ?? 0) + 1;
	gui.add("settings.section", {
		id: "todo",
		scope: "session",
		title: (t) => t("todo.clear"),
		component: function Probe({ scope }) {
			React.useLayoutEffect(() => {
				window.probe = scope.extension;
			}, [scope]);
			window.renders = (window.renders ?? 0) + 1;
			return scope.owner.id;
		},
	});
	gui.add("composer.status", {
		id: "todo",
		component() {
			throw new Error("intentional GUI smoke fault");
		},
	});
}

function addPrimitives({ gui, React }) {
	gui.icons.register("dot", '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="8"/></svg>');
	gui.composer.registerMention((_, { query, signal }) => {
		if (query !== "argontest") return [];
		return new Promise((resolve) => {
			window.finishMention = () => resolve([{ id: "first", name: "probe-first" }]);
			signal.addEventListener("abort", () => resolve([]), { once: true });
		});
	});
	const removeSource = gui.composer.registerMention((_, { query }) =>
		query === "argontest" ? [{ id: "second", name: "probe-second" }] : [],
	);
	gui.add("composer.pill", {
		id: "primitives",
		usePill(scope) {
			const [active, setActive] = React.useState(false);
			React.useLayoutEffect(() => {
				window.primitives = { gui, scope, removeSource };
				return () => {
					delete window.primitives;
				};
			}, [scope]);
			return { label: "Probe pill", icon: "dot", active, onClick: () => setActive(!active) };
		},
	});
}

function addConversation({ gui, React }) {
	const h = React.createElement;
	gui.renderers.tool({
		name: "probe_tool",
		source: "npm:smoke-tools",
		component: ({ tool }) => h("strong", null, `Probe result: ${tool.output}`),
	});
	gui.renderers.message({
		customType: "smoke.probe:progress",
		component: ({ message }) => {
			if (message.text === "broken") throw Error("broken message");
			return h("strong", null, `Probe notice: ${message.text}`);
		},
	});
	const listeners = new Set();
	const question = { role: "user", id: "q", text: "Outside question", timestamp: 1 };
	const reply = { role: "assistant", id: "a", text: "Outside answer", timestamp: 2 };
	let snapshot = { messages: [question, reply] };
	const source = {
		getSnapshot() {
			if (!snapshot) throw Error("unavailable");
			return snapshot;
		},
		subscribe(notify) {
			listeners.add(notify);
			return () => listeners.delete(notify);
		},
	};
	window.replay = {
		subscribers: () => listeners.size,
		update(text, streaming = false, count = 0) {
			const older = Array.from({ length: count }, (_, i) => ({
				...question,
				id: `older-${i}`,
				text: `Earlier question ${i}`,
			}));
			snapshot = text && {
				messages: [...older, question, { ...reply, text, streaming }],
				running: streaming,
			};
			for (const notify of listeners) notify();
		},
	};
	gui.add("sidePanel.tab", {
		id: "replay",
		title: "Replay",
		component: ({ scope }) => h(gui.Conversation, { scope, source, compact: true }),
	});
}
