import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createBuiltinExtensions } from "../src/builtin-extensions.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { resolveAgentConfig } from "../src/tool-presets.ts";

vi.mock(import("@earendil-works/pi-coding-agent"), async (original) => ({
	...(await original()),
	createCodemodeExtension: vi.fn(),
}));

it("resolves owner and codemodeMode from agent config", () => {
	expect(resolveAgentConfig({ mode: "classic" }).owner).toBe("argon");
	expect(resolveAgentConfig({ mode: "passthrough" })).toMatchObject({ owner: "extension", unsandboxed: true });
	expect(resolveAgentConfig({ mode: "codemode" }).codemodeMode).toBe("on");
	expect(resolveAgentConfig({ mode: "codemode_only" }).codemodeMode).toBe("only");
});

it("reads the current mode each time pi requests it", () => {
	let config = resolveAgentConfig({ mode: "classic" });
	createBuiltinExtensions(new ArgonSettingsStore("/unused"), () => config.codemodeMode);
	const options = vi.mocked(createCodemodeExtension).mock.lastCall?.[0];
	expect(options).toBeDefined();
	expect(options?.mode).toBeUndefined();
	config = resolveAgentConfig({ mode: "codemode" });
	expect(options?.mode).toBe("on");
	config = resolveAgentConfig({ mode: "codemode_only" });
	expect(options?.mode).toBe("only");
});
