import type { ArgonSettings } from "@argon/shared";

export function isOpenaiFeaturesMode(value: unknown): value is ArgonSettings["openaiFeatures"] {
	return value === "off" || value === "on" || value === "openai";
}
