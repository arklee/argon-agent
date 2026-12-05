import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TodoBar } from "./TodoBar";

const mocks = vi.hoisted(() => ({
	expanded: false,
	status: "running" as string | undefined,
	items: [
		{ step: "First step", status: "completed" },
		{ step: "Current step", status: "in_progress" },
		{ step: "Next step", status: "pending" },
	],
}));

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useState: () => [mocks.expanded, vi.fn()],
}));

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/slots/extension", () => ({
	useExtensionState: () => ({ items: mocks.items }),
	callExtension: vi.fn(),
}));

vi.mock("@/stores/app", () => ({
	useApp: (selector: (s: unknown) => unknown) =>
		selector(
			mocks.status === undefined
				? { activeSessionId: undefined, sessionStates: {} }
				: { activeSessionId: "s", sessionStates: { s: { status: mocks.status } } },
		),
}));

describe.each([false, true])("TodoBar (expanded: %s)", (expanded) => {
	beforeEach(() => {
		mocks.expanded = expanded;
		mocks.status = "running";
	});

	it("stops animating after the run settles, preserves progress, and resumes on the next run", () => {
		const originalItems = structuredClone(mocks.items);
		const render = () => renderToStaticMarkup(<TodoBar />);
		expect(render().match(/animate-spin/g)).toHaveLength(expanded ? 2 : 1);

		mocks.status = "idle";
		const settled = render();
		expect(settled).not.toContain("animate-spin");
		expect(settled).toContain("Current step");
		expect(mocks.items).toEqual(originalItems);

		mocks.status = "running";
		expect(render().match(/animate-spin/g)).toHaveLength(expanded ? 2 : 1);
	});

	it("does not animate a saved plan when no session is active", () => {
		mocks.status = undefined;
		expect(renderToStaticMarkup(<TodoBar />)).not.toContain("animate-spin");
	});
});
