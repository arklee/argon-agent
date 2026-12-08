import type { ToolCallState } from "@argon/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { isPinnedCall, ToolCallCard } from "@/components/ToolCallCard";
import "./renderers";

vi.mock("react-i18next", async (importOriginal) => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/stores/app", () => ({
	useApp: (selector: (state: unknown) => unknown) => selector({ activeSessionId: "session" }),
}));
vi.mock("@/components/Images", () => ({
	SessionImages: ({ toolCallId }: { toolCallId: string }) => <div data-image-preview={toolCallId} />,
}));

const call = {
	toolCallId: "image-call",
	name: "codex_imagegen",
	args: { prompt: "A landscape", path: "landscape.png" },
	display: { kind: "generic" as const, title: "codex_imagegen" },
};

describe("generated image pinned card", () => {
	it.each([false, true])("shows the preview without expanding details (extension view: %s)", (extension) => {
		const tool: ToolCallState = {
			...call,
			status: "done",
			imageCount: 1,
			...(extension ? { extensionView: { result: ["Saved image: landscape.png"] } } : {}),
		};
		expect(isPinnedCall(call)).toBe(true);
		const html = renderToStaticMarkup(<ToolCallCard call={call} tool={tool} pinned />);
		expect(html).toContain('data-image-preview="image-call"');
	});

	it.each(["running", "error"] as const)("does not show a successful preview while %s", (status) => {
		const tool: ToolCallState = { ...call, status, imageCount: 0 };
		const html = renderToStaticMarkup(<ToolCallCard call={call} tool={tool} pinned />);
		expect(html).not.toContain("data-image-preview");
	});
});
