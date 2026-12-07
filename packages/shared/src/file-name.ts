/** A single project entry name, validated for the backend's platform. */
export function isValidFileName(value: string, windows: boolean): boolean {
	return (
		typeof value === "string" &&
		!!value.trim() &&
		value !== "." &&
		value !== ".." &&
		value.toLowerCase() !== ".git" &&
		!value.includes("/") &&
		!value.includes("\0") &&
		(!windows ||
			(!/[\\<>:"|?*]|[. ]$/.test(value) &&
				![...value].some((character) => character.charCodeAt(0) < 32) &&
				!/^(CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])(?:\.|$)/i.test(value)))
	);
}
