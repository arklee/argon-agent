/** Reconcile tools owned by the active preset and mode policy. */
export function activeToolNames(
	current: string[],
	options: {
		codemode: boolean;
		editTool?: "edit" | "apply_patch" | "none";
		shellTool?: string;
		registered: string[];
		requiredTools?: readonly string[];
		modeManagedTools?: readonly string[];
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
	const modeManaged = new Set(options.modeManagedTools ?? ["exec", "wait", "run_code"]);
	if (options.codemode) required.add("codemode");

	const active = new Set(current);

	// Restore tools removed by a previous preset and drop tools added solely by a previous preset.
	for (const name of options.previousRemoved ?? []) if (registered.has(name)) active.add(name);
	for (const name of options.previousAdded ?? []) active.delete(name);

	for (const name of modeManaged) if (!required.has(name)) active.delete(name);
	if (options.codemode) active.add("codemode");
	else active.delete("codemode");
	for (const name of required) if (registered.has(name)) active.add(name);

	// Explicit preset include / exclude (requiredTools cannot be excluded).
	for (const name of include) if (registered.has(name)) active.add(name);
	for (const name of exclude) if (!required.has(name)) active.delete(name);

	if (options.editTool) {
		const patch =
			options.editTool === "apply_patch"
				? registered.has("apply_patch")
				: !registered.has("edit") && !registered.has("write");
		for (const name of ["edit", "write", "apply_patch"]) {
			if (options.editTool !== "none" && registered.has(name) && (name === "apply_patch" ? patch : !patch))
				active.add(name);
			else active.delete(name);
		}
	}

	if (options.shellTool === "none") {
		active.delete("bash");
		active.delete("powershell");
	}

	return [...active];
}
