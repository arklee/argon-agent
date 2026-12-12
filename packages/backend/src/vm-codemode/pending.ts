import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { textPrefix } from "./output.ts";
import { mcpNamespace, sanitizeJsIdentifier } from "./sdk-declarations.ts";

type Entry = ReturnType<ExtensionAPI["getPendingNamespaces"]>[number];
const MAX_SUMMARY_CHARS = 250;

function pendingMcpEntries(pi: ExtensionAPI) {
	return pi.getPendingNamespaces().filter(({ namespace }) => namespace.name.startsWith("mcp__"));
}

export function pendingServers(pi: ExtensionAPI) {
	return new Map(pendingMcpEntries(pi).map((e) => [e.namespace.name, e.ready]));
}

export function connecting(pi: ExtensionAPI, flat = false) {
	return pendingMcpEntries(pi)
		.map(({ namespace: { name, description } }) => {
			const line = `\n- tools.${sanitizeJsIdentifier(name)}${flat ? "__<tool>" : ""} (connecting; calls wait for this server)`;
			const summary = description?.replace(/\s+/g, " ").trim();
			if (!summary) return line;
			const capped = summary.length > MAX_SUMMARY_CHARS ? `${textPrefix(summary, MAX_SUMMARY_CHARS - 1)}…` : summary;
			return `${line}: ${capped}`;
		})
		.join("");
}

/** pi strips namespace metadata from ctx.tools. Use this index only for metadata, never for callability. */
export function toolMetadata(pi: ExtensionAPI) {
	return new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
}

export function hasNamespaceTools(pi: ExtensionAPI, tools: readonly { name: string }[], namespace: string): boolean {
	const metadata = toolMetadata(pi);
	return tools.some(({ name }) => mcpNamespace(name, metadata.get(name)?.namespace) === namespace);
}

// A failed attempt can disappear from pi while the worker boots. Remember its reason,
// but prefer a live reconnect or tools that have arrived since then.
export function namespaceResolver(
	pi: ExtensionAPI,
	initial: Map<string, Entry["ready"]>,
	hasTools: (name: string) => boolean,
) {
	const failures = new Map<string, unknown>();
	const waiting = new Map<string, Promise<void>>();
	for (const [name, ready] of initial) {
		ready.catch((error) => failures.set(name, error));
	}
	return (name: string, signal: AbortSignal) => {
		const existing = waiting.get(name);
		if (existing) return existing;
		const ready = pendingServers(pi).get(name);
		if (!ready) {
			if (failures.has(name) && !hasTools(name)) throw connectionError(name, failures.get(name));
			return;
		}
		const promise = wait(name, ready, signal).finally(() => waiting.delete(name));
		waiting.set(name, promise);
		return promise;
	};

	async function wait(name: string, first: Promise<void>, signal: AbortSignal) {
		const stop = Promise.withResolvers<never>();
		const abort = () => stop.reject(signal.reason);
		const timer = setTimeout(() => stop.reject(new Error(`Timed out waiting for ${name} after 60s`)), 60_000);
		signal.addEventListener("abort", abort, { once: true });
		try {
			let attempt = first;
			for (;;) {
				signal.throwIfAborted();
				const result = await Promise.race([
					attempt.then(
						() => ({ ok: true as const }),
						(error) => ({ ok: false as const, error }),
					),
					stop.promise,
				]);
				signal.throwIfAborted();
				const replacement = pendingServers(pi).get(name);
				if (replacement && replacement !== attempt) {
					attempt = replacement;
					continue;
				}
				if (!result.ok) {
					failures.set(name, result.error);
					throw connectionError(name, result.error);
				}
				failures.delete(name);
				return;
			}
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
		}
	}
}

function connectionError(name: string, error: unknown) {
	return new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
}
