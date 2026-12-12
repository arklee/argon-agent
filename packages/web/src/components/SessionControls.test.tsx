import { applySessionEvent, createEmptySessionState } from "@argon/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ThinkingPicker } from "./SessionControls";

vi.mock("@/stores/app", () => ({ useApp: () => vi.fn() }));
vi.mock("@/components/ModelCombobox", () => ({ ModelCombobox: () => null }));
vi.mock("@/i18n", () => ({ t: (key: string) => key }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

it("shows the effective level from session events across model changes", () => {
	let session = createEmptySessionState({ sessionId: "test", cwd: "/" });
	function switchTo(id: string, level: string, availableLevels: string[]) {
		session = applySessionEvent(session, { type: "model_changed", model: { provider: "test", id } });
		session = applySessionEvent(session, { type: "thinking_level_changed", level, availableLevels });
		return renderToStaticMarkup(<ThinkingPicker session={session} />);
	}
	expect(switchTo("astra", "max", ["low", "max"])).toContain("thinking.max");
	expect(switchTo("sparse", "xhigh", ["low", "medium", "xhigh"])).toContain("thinking.xhigh");
	expect(switchTo("plain", "off", ["off"])).toBe("");
	expect(switchTo("astra", "max", ["low", "max"])).toContain("thinking.max");
});
