// Client half of index.ts (decisions D28 S5). Argon runs this file in a sandboxed iframe with no
// network access; `window.argon` is the only way to talk to the extension. Plain browser script, no imports.
(() => {
	const { context } = argon;
	const root = document.body;

	if (context.slot === "settings.section") {
		root.innerHTML = `
			<div class="card">
				<p style="margin:0 0 8px">This page is drawn by the example extension.</p>
				<p class="muted" style="margin:0">Namespace <code>${context.namespace}</code>, language ${context.language}.</p>
			</div>`;
		return;
	}

	root.innerHTML = `
		<div class="card" style="display:flex;align-items:center;gap:12px">
			<strong id="count" style="font-size:24px;min-width:3ch">–</strong>
			<button class="primary" id="inc">Increment</button>
		</div>
		<p class="muted" id="log"></p>`;
	const count = root.querySelector("#count");
	const log = root.querySelector("#log");
	const show = (state) => {
		count.textContent = state && typeof state.count === "number" ? String(state.count) : "–";
	};

	show(argon.getState());
	argon.onState(show);
	argon.onEvent("incremented", (data) => {
		log.textContent = `Event: incremented to ${data.count}`;
	});
	root.querySelector("#inc").addEventListener("click", () => {
		argon.call("increment").catch((error) => {
			log.textContent = String(error.message ?? error);
		});
	});
})();
