import { useSyncExternalStore } from "react";

/** Client-local pet preferences (D59). Off until the user turns it on. */
export interface PetPrefs {
	enabled: boolean;
	/** Display scale of the pet, 0.5–2. */
	scale: number;
	/** Where it lives when desktop windows are available; elsewhere it is always in the window. */
	placement: "desktop" | "window";
}

const key = "argon.pet";
const defaults: PetPrefs = { enabled: false, scale: 1, placement: "desktop" };
export const scales = [0.75, 1, 1.25, 1.5] as const;

export function parsePrefs(raw: string | null): PetPrefs {
	const prefs = { ...defaults };
	try {
		const value = JSON.parse(raw ?? "null");
		if (!value || typeof value !== "object") return prefs;
		if (typeof value.enabled === "boolean") prefs.enabled = value.enabled;
		if (Number.isFinite(value.scale)) prefs.scale = Math.min(2, Math.max(0.5, value.scale));
		if (value.placement === "window" || value.placement === "desktop") prefs.placement = value.placement;
	} catch {
		/* Invalid stored preferences. */
	}
	return prefs;
}

const listeners = new Set<() => void>();
let current: PetPrefs | undefined;

function read(): PetPrefs {
	if (!current) {
		try {
			current = parsePrefs(localStorage.getItem(key));
		} catch {
			current = { ...defaults };
		}
	}
	return current;
}

function subscribe(listener: () => void) {
	listeners.add(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key !== key && event.key !== null) return;
		current = parsePrefs(event.newValue);
		for (const l of listeners) l();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

export function updatePrefs(change: Partial<PetPrefs>) {
	current = { ...read(), ...change };
	try {
		localStorage.setItem(key, JSON.stringify(current));
	} catch {
		/* Session only. */
	}
	for (const l of listeners) l();
}

export function usePrefs(): PetPrefs {
	return useSyncExternalStore(subscribe, read);
}
