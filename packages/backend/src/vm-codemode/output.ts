export function renderReturnValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

export function textPrefix(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (text.length <= maxChars) return text;
	let end = Math.floor(maxChars);
	const before = text.charCodeAt(end - 1);
	const after = text.charCodeAt(end);
	if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
	return text.slice(0, end);
}
