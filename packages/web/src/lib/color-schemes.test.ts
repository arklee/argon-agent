import { describe, expect, it } from "vitest";
import {
	BUILTIN_SCHEMES,
	DEFAULT_DARK_SCHEME_ID,
	DEFAULT_LIGHT_SCHEME_ID,
	isSafeCssColor,
	SCHEME_TOKEN_VARS,
	terminalAnsiPalette,
} from "./color-schemes";

describe("BUILTIN_SCHEMES", () => {
	it("has unique ids and includes both default light and dark schemes", () => {
		const ids = BUILTIN_SCHEMES.map((s) => s.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids).toContain(DEFAULT_LIGHT_SCHEME_ID);
		expect(ids).toContain(DEFAULT_DARK_SCHEME_ID);
	});

	it("provides valid preview colors, tokens, and 16-color terminal palettes", () => {
		for (const scheme of BUILTIN_SCHEMES) {
			expect(scheme.preview).toHaveLength(4);
			for (const color of scheme.preview) {
				expect(isSafeCssColor(color)).toBe(true);
			}
			const isDefault = scheme.id === DEFAULT_LIGHT_SCHEME_ID || scheme.id === DEFAULT_DARK_SCHEME_ID;
			if (isDefault) {
				expect(scheme.tokens).toBeUndefined();
			} else {
				expect(scheme.tokens).toBeDefined();
				for (const [key] of SCHEME_TOKEN_VARS) {
					expect(isSafeCssColor(scheme.tokens![key])).toBe(true);
				}
			}
			expect(scheme.terminal).toBeDefined();
			const palette = terminalAnsiPalette(scheme.terminal!);
			expect(palette).toHaveLength(16);
			for (const color of palette) {
				expect(isSafeCssColor(color)).toBe(true);
			}
		}
	});
});

describe("isSafeCssColor", () => {
	it("accepts hex and safe CSS color functions", () => {
		expect(isSafeCssColor("#fff")).toBe(true);
		expect(isSafeCssColor("#2e3440")).toBe(true);
		expect(isSafeCssColor("#434c5ecc")).toBe(true);
		expect(isSafeCssColor("rgb(10, 20, 30)")).toBe(true);
		expect(isSafeCssColor("oklch(0.6 0.2 150 / 80%)")).toBe(true);
		expect(isSafeCssColor("color-mix(in oklch, #fff 50%, transparent)")).toBe(true);
	});

	it("rejects CSS injection payloads and invalid syntax", () => {
		expect(isSafeCssColor("red; background: url(https://evil)")).toBe(false);
		expect(isSafeCssColor("url(https://evil.com)")).toBe(false);
		expect(isSafeCssColor("var(--background)")).toBe(false);
		expect(isSafeCssColor("#123456 } body {")).toBe(false);
		expect(isSafeCssColor("")).toBe(false);
	});
});
