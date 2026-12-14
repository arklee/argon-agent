// A small "agent radar": who is waiting, the latest reminder, and the first pending approval.
// No imports: React and components come from `host`. See extension-ui.md, "浮动界面".
export default function activate(host) {
	const { gui, React, ui } = host;
	if (!gui?.activity || !gui.useOverlay) return; // Older host: nothing to float.
	const h = React.createElement;

	// The user's choice, kept in the browser like any UI preference. Read by both entries' useEnabled.
	const key = "example.floating.placement";
	const listeners = new Set();
	const read = () => (localStorage.getItem(key) === "window" ? "window" : "desktop");
	const subscribe = (listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	};
	const usePlacement = () => React.useSyncExternalStore(subscribe, read);
	const setPlacement = (value) => {
		localStorage.setItem(key, value);
		for (const l of listeners) l();
	};

	function Radar() {
		const overlay = gui.useOverlay();
		const sessions = gui.activity.useSessions();
		const [reminder, setReminder] = React.useState(null);
		// Offer this overlay as a reminder channel; the user picks it in Settings → Notifications.
		gui.reminders?.useChannel({
			show: (r) => setReminder(r),
			close: (k) => setReminder((r) => (r?.key === k ? null : r)),
		});
		const waiting = sessions.find((s) => s.status === "awaiting");
		const running = sessions.filter((s) => s.status === "running").length;
		const card = React.useRef(null);
		// Fit the window to the content; the host keeps the bottom centre in place.
		React.useLayoutEffect(() => {
			const el = card.current;
			if (!el) return;
			const measure = () => overlay.resize({ width: 260, height: el.offsetHeight + 8 });
			measure();
			const observer = new ResizeObserver(measure);
			observer.observe(el);
			return () => observer.disconnect();
		}, [overlay]);

		return h(
			"div",
			{ className: "flex h-full items-end p-1" },
			h(
				"div",
				{
					ref: card,
					// data-overlay-hit: clickable; data-overlay-drag: the user can move the window by it.
					"data-overlay-hit": "",
					className: "w-full overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-md",
				},
				h(
					"div",
					{ "data-overlay-drag": "", className: "cursor-grab border-b px-3 py-1.5 text-xs text-muted-foreground" },
					`Radar · ${running} running · ${sessions.filter((s) => s.status === "awaiting").length} waiting`,
				),
				reminder &&
					h(
						"button",
						{
							type: "button",
							className: "block w-full px-3 py-2 text-left text-sm hover:bg-accent",
							onClick: () => reminder.sessionId && overlay.openSession(reminder.sessionId),
						},
						h("div", { className: "font-medium" }, reminder.title),
						reminder.body && h("div", { className: "truncate text-xs text-muted-foreground" }, reminder.body),
					),
				// The host renders and answers; this module only decides where the card goes.
				waiting && gui.ApprovalCard && h(gui.ApprovalCard, { key: waiting.id, sessionId: waiting.id }),
				!reminder && !waiting && h("div", { className: "px-3 py-2 text-xs text-muted-foreground" }, "All quiet."),
			),
		);
	}

	const common = { id: "radar", title: "Radar", icon: "compass", size: { width: 260, height: 120 }, component: Radar };
	// Two interfaces, chosen explicitly. The desktop one exists only where gui.desktopWindows does.
	gui.add("overlay.window", {
		...common,
		useEnabled: () => usePlacement() === "window" || !gui.desktopWindows,
	});
	if (gui.desktopWindows) gui.add("overlay.desktop", { ...common, useEnabled: () => usePlacement() === "desktop" });

	if (gui.desktopWindows) {
		gui.add("settings.section", {
			id: "radar",
			scope: "global",
			title: "Radar",
			description: "Example floating UI",
			component: () =>
				h(
					"div",
					{ className: "flex items-center justify-between gap-4 rounded-lg border p-4" },
					h("span", { className: "text-sm" }, "Show on"),
					h(
						ui.Select,
						{ value: usePlacement(), onValueChange: setPlacement },
						h(ui.SelectTrigger, { size: "sm", className: "min-w-32" }, h(ui.SelectValue)),
						h(
							ui.SelectContent,
							{ position: "popper" },
							h(ui.SelectItem, { value: "desktop" }, "Desktop"),
							h(ui.SelectItem, { value: "window" }, "Window"),
						),
					),
				),
		});
	}

	// A pet skin: inline images only (data URLs). The built-in pet lists it under Settings → Pet.
	const dot = (fill, face) =>
		`data:image/svg+xml,${encodeURIComponent(
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="34" r="24" fill="${fill}"/>${face}</svg>`,
		)}`;
	const eyes = '<circle cx="24" cy="30" r="3"/><circle cx="40" cy="30" r="3"/>';
	gui.add("pet.skin", {
		id: "dot",
		title: "Radar dot",
		size: { width: 80, height: 80 },
		states: {
			idle: dot("#38bdf8", eyes),
			working: dot("#818cf8", `${eyes}<path d="M24 42h16" stroke="#000" stroke-width="3"/>`),
			attention: dot("#f59e0b", `${eyes}<circle cx="32" cy="44" r="4"/>`),
			error: dot("#f43f5e", `${eyes}<path d="M24 46q8-6 16 0" fill="none" stroke="#000" stroke-width="3"/>`),
			done: dot("#34d399", `${eyes}<path d="M24 40q8 7 16 0" fill="none" stroke="#000" stroke-width="3"/>`),
		},
	});
}
