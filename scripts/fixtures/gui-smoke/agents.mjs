// A standalone trusted module. No Argon imports, session ids, host DOM or native services.
export default function activate({ gui }) {
	return gui?.subagents?.register((state, scope) => {
		if (!state) return [];
		const id = "external-b";
		return [
			{
				id,
				handle: "remote",
				agent: "Reviewer",
				description: "Check the report",
				status: state.active ? "running" : "stopped",
				resultPreview: state.result,
				sessionFile: "/not-an-argon-session",
				sessionPath: "/not-an-argon-session",
				transcript: { path: "/not-an-argon-session" },
				stop: state.active
					? async () => {
							await scope.extension.call("stop", { id });
						}
					: undefined,
				steer: state.active
					? async (text) => {
							await scope.extension.call("send", { id, text });
						}
					: undefined,
			},
			{
				id: "external-c",
				handle: "summary",
				agent: "Researcher",
				description: "Research",
				status: "completed",
				resultPreview: "Only a summary is available",
			},
		];
	});
}
