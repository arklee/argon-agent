import { createRequire } from "node:module";

export function createLazyRequire<T>(specifier: string, fromUrl: string): () => T {
	let cached: T | undefined;
	return () => {
		if (cached === undefined) {
			const req = createRequire(fromUrl);
			cached = req(specifier) as T;
		}
		return cached;
	};
}
