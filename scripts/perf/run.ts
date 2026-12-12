import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { build, preview } from "vite";
import { benchIndex } from "./index.ts";

const tiers = [
	["normal", 100, 30, 100, 1000, 50, 10],
	["large", 1000, 300, 3000, 10000, 500, 100],
	["stress", 10000, 1000, 10000, 50000, 2000, 500],
] as const;
const { values } = parseArgs({
	options: {
		"index-only": { type: "boolean" },
		stress: { type: "boolean" },
		before: { type: "string" },
		out: { type: "string" },
	},
});
const baseline = values.before ? JSON.parse(readFileSync(values.before, "utf8")) : undefined;
const root = mkdtempSync(join(tmpdir(), "argon-perf-"));
function stats(a: number[]) {
	assert(a.length && a.every((ms) => Number.isFinite(ms) && ms >= 0));
	a.sort((x, y) => x - y);
	return {
		n: a.length,
		median: +a[Math.ceil(a.length / 2) - 1]!.toFixed(2),
		p95: +a[Math.ceil(a.length * 0.95) - 1]!.toFixed(2),
	};
}
const environment = { platform: platform(), arch: arch(), cpu: cpus()[0]?.model, node: process.version };
const report: Record<string, unknown> = { environment };
async function run() {
	const config = {
		root: resolve("scripts/perf"),
		configFile: resolve("packages/web/vite.config.ts"),
		logLevel: "error" as const,
		build: { outDir: join(root, "dist"), emptyOutDir: true },
		plugins: [
			{
				name: "perf-only",
				enforce: "pre" as const,
				// The perf HTML, not packages/web, is Vite's root. Explicitly scan the real components.
				load(id: string) {
					if (id.endsWith("/web/src/index.css")) return `${readFileSync(id, "utf8")}\n@source "./";`;
				},
				transform(source: string, id: string) {
					if (id.endsWith("/stores/app.ts")) {
						const mock = source.replace(/new WebSocketAgentClient\([^;]+\)/, "window.perfClient");
						assert.notEqual(source, mock);
						return mock;
					}
					if (id.endsWith("/components/Transcript.tsx")) {
						const start = "const pendingApprovals =",
							end = "const toolsFor =";
						assert(
							source.includes(start) && source.indexOf(start) < source.indexOf(end),
							"Update Transcript timing hooks",
						);
						return source
							.replace(start, `const perfStart = performance.now(); ${start}`)
							.replace(end, `window.recordProjection?.(performance.now()-perfStart, session); ${end}`);
					}
				},
			},
		],
	};
	const indexOnly = values["index-only"];
	if (!indexOnly) await build(config);
	const server = indexOnly
		? null
		: await preview({ ...config, preview: { host: "127.0.0.1", port: 0, strictPort: false } });
	try {
		const browser = indexOnly
			? null
			: await chromium.launch(
					process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" },
				);
		try {
			Object.assign(environment, { chrome: browser?.version() });
			console.log(environment);
			if (baseline) console.log("Baseline environment:", baseline.environment);
			for (const [tier, sessions, turns, tools, files, git, children] of tiers.slice(0, values.stress ? 3 : 2)) {
				const size = { sessions, turns, tools, files, git, children };
				const samples = await benchIndex(root, sessions);
				const results: Record<string, unknown> = { size };
				report[tier] = results;
				if (browser && server) {
					const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
					const errors: string[] = [];
					page.on("pageerror", (e) => {
						errors.push(e.message);
						console.error(e.stack);
					});
					page.on("console", (m) => {
						if (m.type() === "error") console.error(m.text().slice(0, 300));
					});
					const cdp = await page.context().newCDPSession(page);
					await page.exposeFunction("gcHeap", async () => {
						await cdp.send("HeapProfiler.collectGarbage");
						return Math.round(((await cdp.send("Runtime.getHeapUsage")).usedSize / 1048576) * 10) / 10;
					});
					const url = server.resolvedUrls!.local[0]!;
					await page.route("**/*", (route) =>
						route.request().url().startsWith(url) ? route.continue() : route.abort(),
					);
					await page.goto(url);
					const { metrics, ...counts } = await page.evaluate((size) => window.runPerf(size), size);
					assert.deepEqual(errors, []);
					Object.assign(samples, metrics);
					Object.assign(results, counts);
					await page.close();
				}
				const summary = Object.fromEntries(Object.entries(samples).map(([k, v]) => [k, stats(v)]));
				Object.assign(results, { summary });
				console.log(tier, results);
				const old = baseline?.[tier];
				if (old) {
					assert.deepEqual(old.size, size, "Baseline sizes differ");
					for (const [name, s] of Object.entries(summary)) {
						const prev = old.summary[name];
						if (prev)
							console.log(name, "Δ median / p95", (s.median - prev.median).toFixed(2), (s.p95 - prev.p95).toFixed(2));
					}
					for (const [name, n] of Object.entries(results)) {
						if (typeof n === "number" && typeof old[name] === "number")
							console.log(name, "Δ", +(n - old[name]).toFixed(2));
					}
				}
			}
			if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
		} finally {
			await browser?.close();
		}
	} finally {
		await server?.close();
	}
}
try {
	await run();
} finally {
	rmSync(root, { recursive: true, force: true });
}
