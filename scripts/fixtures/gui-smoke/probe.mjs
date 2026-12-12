// Intentionally has no RPC handler. Retain the port to try stale/offline writes.
export default function activate({ gui, React }) {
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
