/** Headless display rendering. The caller owns components and converts pi data into protocol data. */
import type { Component } from "@earendil-works/pi-tui";
import { log } from "./log.ts";
import { toTerminalLine, WIDGET_COLUMNS } from "./ui-bridge.ts";

export class ExtensionRenderer {
	private failed = new Set<string>();

	guard<T>(key: string, run: () => T): T | undefined {
		try {
			return run();
		} catch (error) {
			if (!this.failed.has(key)) {
				this.failed.add(key);
				log.warn(`extension renderer ${key} failed`, error);
			}
			return undefined;
		}
	}

	render(key: string, factory: () => Component | undefined): string[] | undefined {
		return this.guard(key, () => factory()?.render(WIDGET_COLUMNS).slice(-200).map(toTerminalLine));
	}
}

export const displayHints = {
	keyText: () => "",
	keyHint: (_key: unknown, description: string) => description,
};
