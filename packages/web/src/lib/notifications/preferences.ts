import { create } from "zustand";

export interface Preferences {
	enabled: boolean;
	timing: "background" | "unviewed" | "always";
	preview: "hidden" | "name" | "full";
	completed: boolean;
	input: boolean;
	error: boolean;
	extension: boolean;
	sound: boolean;
}

const storageKey = "argon.systemNotifications";
export function parsePreferences(raw: string | null, desktop: boolean): Preferences {
	const prefs: Preferences = {
		enabled: desktop,
		timing: "background",
		preview: "name",
		completed: true,
		input: true,
		error: true,
		extension: true,
		sound: true,
	};
	try {
		const v = JSON.parse(raw ?? "null");
		if (!v || typeof v !== "object") return prefs;
		for (const key of ["enabled", "completed", "input", "error", "extension", "sound"] as const) {
			if (typeof v[key] === "boolean") prefs[key] = v[key];
		}
		if (v.timing === "always" || v.timing === "unviewed") prefs.timing = v.timing;
		if (v.preview === "full" || v.preview === "hidden") prefs.preview = v.preview;
	} catch {
		/* Invalid stored preferences. */
	}
	return prefs;
}
const desktop = typeof window !== "undefined" && !!window.argonDesktop?.notifications;
export const useNotificationPreferences = create<Preferences>(() => {
	try {
		return parsePreferences(localStorage.getItem(storageKey), desktop);
	} catch {
		return parsePreferences(null, desktop);
	}
});
export function updateNotifications(change: Partial<Preferences>) {
	useNotificationPreferences.setState(change);
	try {
		localStorage.setItem(storageKey, JSON.stringify(useNotificationPreferences.getState()));
	} catch {
		/* Session only. */
	}
}
if (typeof window !== "undefined")
	window.addEventListener("storage", (event) => {
		if (event.key === storageKey || event.key === null)
			useNotificationPreferences.setState(parsePreferences(event.newValue, desktop));
	});
