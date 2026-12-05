import { readFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

const path = (value: string) => fileURLToPath(new URL(value, import.meta.url));

export default defineConfig({
	main: {
		plugins: [
			{
				name: "backend-skills",
				async writeBundle() {
					await cp(path("../backend/skills"), path("./out/main/skills"), { recursive: true });
				},
			},
		],
		define: {
			__ARGON_VERSION__: JSON.stringify(JSON.parse(readFileSync(path("./package.json"), "utf8")).version),
		},
		build: {
			externalizeDeps: false,
			rollupOptions: {
				// Compile workspace TS, but preserve every third-party package's runtime layout.
				external: [/^(?!@argon\/|\.{1,2}(?:\/|$)|[A-Za-z]:[\\/])[^/\\\0]/],
				input: {
					index: path("./src/main.ts"),
					backend: path("./src/backend.ts"),
					bridge: path("./src/bridge.ts"),
					askpass: path("./src/askpass.ts"),
				},
			},
		},
	},
	preload: {
		build: {
			// Sandboxed preloads must be CommonJS.
			rollupOptions: {
				input: { index: path("./src/preload.ts") },
				output: { format: "cjs", entryFileNames: "[name].cjs" },
			},
		},
	},
	renderer: {
		root: path("../web"),
		plugins: [react(), tailwindcss()],
		resolve: { alias: { "@": path("../web/src") } },
		build: { rollupOptions: { input: path("../web/index.html") } },
	},
});
