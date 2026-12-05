import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createImagegenExtension } from "../src/codex-imagegen.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

it("registers inactive with fixed exposure and guards using the session getter", async () => {
	let enabled = true;
	const registerTool = vi.fn();
	const registerCommand = vi.fn();
	const on = vi.fn();
	await createImagegenExtension(
		new ArgonSettingsStore("/unused"),
		() => enabled,
	)({ registerTool, registerCommand, on, registerMessageRenderer: vi.fn() } as unknown as ExtensionAPI);
	expect(registerCommand).not.toHaveBeenCalled();
	const ctx = { sessionManager: {}, hasUI: false };
	await on.mock.calls.find(([event]) => event === "session_start")?.[1]({}, ctx);
	expect(registerTool).toHaveBeenCalledTimes(1);
	await on.mock.calls.find(([event]) => event === "session_shutdown")?.[1]({}, ctx);
	const tool = registerTool.mock.lastCall?.[0];
	expect(tool).toMatchObject({ name: "codex_imagegen", exposure: "direct", defaultActive: false });
	enabled = false;
	await expect(tool.execute("id", {}, undefined, undefined, {})).rejects.toThrow("disabled");
	expect(registerTool).toHaveBeenCalledTimes(1);
});
