/** Undo the previous preset once, without overwriting unrelated extension changes. */
export function presetBaseline(
	current: readonly string[],
	registered: readonly string[],
	added: Iterable<string>,
	removed: Iterable<string>,
): Set<string> {
	const baseline = new Set(current);
	for (const name of removed) if (registered.includes(name)) baseline.add(name);
	for (const name of added) baseline.delete(name);
	return baseline;
}

/** Reconcile tools owned by the active preset and mode policy. */
export function activeToolNames(
	current: Iterable<string>,
	options: {
		codemode: boolean;
		editTool?: "edit" | "apply_patch" | "none";
		shellTool?: string;
		registered: string[];
		requiredTools?: readonly string[];
		modeManagedTools?: readonly string[];
		include?: readonly string[];
		exclude?: readonly string[];
	},
): string[] {
	const registered = new Set(options.registered);
	const include = new Set(options.include ?? []);
	const exclude = new Set(options.exclude ?? []);
	const required = new Set(options.requiredTools ?? []);
	const modeManaged = new Set(options.modeManagedTools ?? ["exec", "wait", "run_code"]);
	if (options.codemode) required.add("codemode");

	const active = new Set(current);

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

	const unified =
		options.shellTool === "exec_command" && registered.has("exec_command") && registered.has("write_stdin");
	if (unified) {
		active.add("exec_command");
		active.add("write_stdin");
	} else {
		active.delete("exec_command");
		active.delete("write_stdin");
	}
	if (options.shellTool === "none" || unified) {
		active.delete("bash");
		active.delete("powershell");
	} else if (options.shellTool === "powershell" && active.delete("bash")) {
		if (registered.has("powershell") && !exclude.has("powershell")) active.add("powershell");
	}

	return [...active];
}
