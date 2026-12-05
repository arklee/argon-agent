import type { ArgonSettings } from "@argon/shared";

import { baseProviderOf } from "./accounts.ts";

export function openaiFeaturesEnabled(mode: ArgonSettings["openaiFeatures"], provider?: string): boolean {
	provider = provider ? baseProviderOf(provider) : undefined;
	return mode === "on" || (mode === "openai" && (provider === "openai" || provider === "openai-codex"));
}
export function isOpenaiFeaturesMode(value: unknown): value is ArgonSettings["openaiFeatures"] {
	return value === "off" || value === "on" || value === "openai";
}
