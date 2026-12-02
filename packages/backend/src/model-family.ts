/** Reconcile tools owned by the active preset and mode policy. */
export function activeToolNames(
	current: string[],
	options: {
		codemode: boolean;
		patchMode: boolean;
		registered: string[];
		removed?: readonly string[];
		requiredTools?: readonly string[];
		include?: readonly string[];
		exclude?: readonly string[];
		previousAdded?: readonly string[];
		previousRemoved?: readonly string[];
	},
): string[] {
	const registered = new Set(options.registered);
	const include = new Set(options.include ?? []);
	const exclude = new Set(options.exclude ?? []);
	const required = new Set(options.requiredTools ?? []);
	if (options.codemode) required.add("codemode");

	const active = new Set(current);

	// Restore tools removed by a previous preset and drop tools added solely by a previous preset.
	for (const name of options.previousRemoved ?? []) if (registered.has(name)) active.add(name);
	for (const name of options.previousAdded ?? []) active.delete(name);

	if (options.codemode) active.add("codemode");
	else active.delete("codemode");
	for (const name of required) if (registered.has(name)) active.add(name);

	// Apply D17 patchMode only if the preset did not explicitly configure apply_patch / edit / write.
	const presetTouchesPatch =
		include.has("apply_patch") ||
		exclude.has("apply_patch") ||
		include.has("edit") ||
		exclude.has("edit") ||
		include.has("write") ||
		exclude.has("write");
	const patchMode = !presetTouchesPatch && options.patchMode && registered.has("apply_patch");
	if (patchMode) {
		active.add("apply_patch");
		active.delete("edit");
		active.delete("write");
	} else if (!presetTouchesPatch) {
		active.delete("apply_patch");
		for (const name of options.removed ?? []) if (registered.has(name)) active.add(name);
	}

	// Explicit preset include / exclude (requiredTools cannot be excluded).
	for (const name of include) if (registered.has(name)) active.add(name);
	for (const name of exclude) if (!required.has(name)) active.delete(name);

	return [...active];
}
