import { expect, it } from "vitest";
import { currentPage, popPage, pushPage, withoutSession } from "./navigation";

const first = { sessionId: "a", tab: "one", overlay: false };
const second = { ...first, tab: "two" };
const other = { ...first, sessionId: "b" };

it("backs up only the current session and ignores stale pages", () => {
	const history = pushPage(pushPage(pushPage([], first), other), second);
	expect(currentPage(history, "a")).toBe(second);
	expect(currentPage(history, "b")).toBe(other);
	expect(popPage(history, first)).toBe(history);
	expect(popPage(history, { ...second })).toBe(history);
	const back = popPage(history, second);
	expect(currentPage(back, "a")).toBe(first);
	expect(withoutSession(history, "a")).toEqual([other]);
	expect(withoutSession(history, "missing")).toBe(history);
});

it("doesn't duplicate an open page or leave another copy behind on revisit", () => {
	const history = pushPage([], first);
	expect(pushPage(history, { ...first })).toBe(history);
	const reopened = { ...first, overlay: true };
	const next = pushPage(pushPage(history, second), reopened);
	expect(next).toEqual([second, reopened]);
	expect(popPage(next, first)).toBe(next);
	expect(popPage(next, reopened)).toEqual([second]);
});
