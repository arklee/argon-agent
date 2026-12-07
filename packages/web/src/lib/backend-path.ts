/** Compare backend path strings for UI updates. Only Windows treats backslashes as separators. */
export function backendPathSuffix(parent: string, path: string, windows: boolean): string | undefined {
	const normalize = (value: string) => (windows ? value.replaceAll("\\", "/").toLowerCase() : value);
	const root = normalize(parent);
	const candidate = normalize(path);
	if (candidate === root) return "";
	if (!candidate.startsWith(root.endsWith("/") ? root : `${root}/`)) return undefined;
	return path.slice(parent.length);
}
