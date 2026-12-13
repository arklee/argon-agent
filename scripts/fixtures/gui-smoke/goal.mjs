// Replacement Goal UI module using ONLY the public GUI SDK (no BuiltinHost privileges).
export default function activate({ gui, React }) {
	if (!gui) return;
	const h = React.createElement;
	return gui.add("composer.status", {
		id: "goal",
		order: 5,
		component({ scope }) {
			const goal = scope.extension?.useState();
			if (!goal || typeof goal.objective !== "string") return null;
			const call = (method, params = {}) => scope.extension.call(method, params);
			const edit = async () => {
				const next = await gui.dialogs?.prompt(scope, {
					title: "Edit goal",
					defaultValue: goal.objective,
					multiline: true,
				});
				if (next?.trim()) await call("edit", { objective: next.trim() });
			};
			return h(
				"div",
				{ className: "mb-2 flex items-center gap-2 rounded-xl border bg-muted/40 px-3 py-1.5 text-xs" },
				h("span", { className: "font-medium" }, goal.status),
				h("span", { className: "flex-1 truncate" }, goal.objective),
				goal.status === "active" && h("button", { type: "button", onClick: () => void call("pause") }, "Pause"),
				goal.status === "paused" && h("button", { type: "button", onClick: () => void call("resume") }, "Resume"),
				goal.status === "paused" && h("button", { type: "button", onClick: () => void edit() }, "Edit"),
				goal.status !== "complete" && h("button", { type: "button", onClick: () => void call("complete") }, "Complete"),
				h("button", { type: "button", onClick: () => void call("clear") }, "Clear"),
			);
		},
	});
}
