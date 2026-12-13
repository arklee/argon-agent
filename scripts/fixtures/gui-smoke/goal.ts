import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Standalone replacement: simulate the run locally, without a model or builtin:goal state.
export default function goal(pi: ExtensionAPI) {
	const namespace = "smoke.goal";
	let state: { objective: string; status: string } | undefined = { objective: "External goal", status: "paused" };
	const publish = () => pi.events.emit("argon:ui:state", { namespace, state });
	pi.events.on("argon:ui:hello", (hello) => {
		if ((hello as { scope?: string }).scope === "global") return;
		pi.events.emit("argon:ui:client", {
			namespace,
			module: fileURLToPath(new URL("./goal.mjs", import.meta.url)),
			contributes: [],
		});
		pi.events.emit("argon:ui:serve", {
			namespace,
			handle(method: string, params: { objective?: string }) {
				if (!state) throw new Error("Goal cleared");
				if (method === "edit" && params.objective) state.objective = params.objective;
				else if (method === "resume") state.status = "active";
				else if (method === "pause") state.status = "paused";
				else if (method === "complete") state.status = "complete";
				else if (method === "clear") state = undefined;
				else throw new Error("Invalid goal action");
				publish();
				return { ok: true };
			},
		});
		publish();
	});
}
