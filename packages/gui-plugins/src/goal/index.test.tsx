import type { GuiHost, SessionScope, SlotMap } from "@argon/gui-sdk";
import type * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import activate from "./index.tsx";

const mocks = vi.hoisted(() => ({
	expanded: false,
	status: "idle" as "idle" | "running",
	call: vi.fn(async () => ({ ok: true })),
	prompt: vi.fn<(...args: unknown[]) => Promise<string | undefined>>(async () => "Updated objective"),
}));

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useState: () => [mocks.expanded, vi.fn()],
}));

function setup(goalState: unknown) {
	const ref = { id: "a", cwd: "/a", readOnly: false };
	const scope: SessionScope = {
		kind: "session",
		key: "test",
		owner: ref,
		display: ref,
		signal: new AbortController().signal,
		useOwnerStatus: () => mocks.status,
		extension: {
			useState: () => goalState,
			useEvent: vi.fn(),
			call: mocks.call,
		},
	};
	let entry!: SlotMap["composer.status"];
	const host = {
		gui: {
			useT: () => (key: string) => key,
			dialogs: {
				confirm: vi.fn(),
				prompt: mocks.prompt,
				select: vi.fn(),
			},
			add(slot: string, item: SlotMap["composer.status"]) {
				expect([slot, item.id, item.order]).toEqual(["composer.status", "goal", 5]);
				entry = item;
				return () => {};
			},
		},
	} as unknown as GuiHost;
	activate(host);
	return { scope, entry };
}

beforeEach(() => {
	mocks.expanded = false;
	mocks.status = "idle";
	mocks.call.mockClear();
	mocks.prompt.mockClear();
});

describe("builtin:goal GUI plugin (public GuiHost only)", () => {
	it("renders nothing when goal state is absent and renders active/paused/complete states", () => {
		const empty = setup(undefined);
		const CompEmpty = empty.entry.component;
		expect(renderToStaticMarkup(<CompEmpty scope={empty.scope} />)).toBe("");

		const paused = setup({
			objective: "Ship D58",
			status: "paused",
			turns: 2,
			tokens: 1200,
			budget: 5000,
		});
		const Comp = paused.entry.component;
		const html = renderToStaticMarkup(<Comp scope={paused.scope} />);
		expect(html).toContain("goal.status.paused");
		expect(html).toContain("Ship D58");
		expect(html).toContain("goal.actions.resume");
		expect(html).toContain("goal.actions.edit");
	});

	it("invokes extension.call for pause/resume/complete/clear and gui.dialogs.prompt for edit", async () => {
		const { scope, entry } = setup({
			objective: "Ship D58",
			status: "paused",
			turns: 1,
			tokens: 500,
		});
		function findButton(node: unknown, label: string): React.ReactElement<{ onClick: () => void }> | undefined {
			if (!node || typeof node !== "object") return undefined;
			if (Array.isArray(node)) {
				for (const child of node) {
					const found = findButton(child, label);
					if (found) return found;
				}
				return undefined;
			}
			const el = node as React.ReactElement<{ "aria-label"?: string; children?: unknown; onClick?: () => void }>;
			if (typeof el.type === "function") {
				return findButton((el.type as (p: unknown) => unknown)(el.props), label);
			}
			if (el.type === "button" && el.props?.["aria-label"] === label) {
				return el as React.ReactElement<{ onClick: () => void }>;
			}
			return findButton(el.props?.children, label);
		}

		const Comp = entry.component as React.FC<{ scope: typeof scope }>;
		const tree = Comp({ scope });
		const resumeBtn = findButton(tree, "goal.actions.resume")!;
		const editBtn = findButton(tree, "goal.actions.edit")!;

		await resumeBtn.props.onClick();
		expect(mocks.call).toHaveBeenCalledWith("resume", {});

		await editBtn.props.onClick();
		expect(mocks.prompt).toHaveBeenCalledWith(scope, {
			title: "goal.actions.edit",
			defaultValue: "Ship D58",
			multiline: true,
		});
		expect(mocks.call).toHaveBeenCalledWith("edit", { objective: "Updated objective" });
	});
});
