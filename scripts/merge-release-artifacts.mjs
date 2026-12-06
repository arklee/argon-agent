import { copyFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import yaml from "js-yaml";

function mergeWindowsManifests(manifests) {
	const parsed = manifests.map(({ subdir, content }) => {
		const data = yaml.load(content);
		if (!data || typeof data !== "object") {
			throw new Error(`Invalid latest.yml in ${subdir}`);
		}
		return { subdir, data };
	});

	const versions = new Set(parsed.map((item) => item.data.version));
	if (versions.size > 1) {
		throw new Error(`Version mismatch across latest.yml files: ${[...versions].join(", ")}`);
	}

	const preferred =
		parsed.find(
			(item) => item.subdir.includes("x64") || (typeof item.data.path === "string" && item.data.path.includes("-x64")),
		) ?? parsed[0];

	const seenUrls = new Set();
	const files = [];
	for (const { data } of parsed) {
		const entries = Array.isArray(data.files) ? data.files : [];
		for (const entry of entries) {
			if (!entry || typeof entry !== "object" || typeof entry.url !== "string") continue;
			if (seenUrls.has(entry.url)) continue;
			seenUrls.add(entry.url);
			files.push(entry);
		}
	}

	const merged = {
		...preferred.data,
		files,
	};
	return yaml.dump(merged, { lineWidth: -1 });
}

/**
 * Merge per-platform artifact directories downloaded from CI into a flat output directory.
 * Combines multiple Windows `latest.yml` manifests and rejects any other filename collisions.
 */
export function mergeReleaseArtifacts(inputDir, outputDir) {
	mkdirSync(outputDir, { recursive: true });
	const seenFiles = new Map();
	const windowsManifests = [];

	const entries = readdirSync(inputDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const subdirPath = join(inputDir, entry.name);
		for (const file of readdirSync(subdirPath, { withFileTypes: true })) {
			if (!file.isFile()) continue;
			const srcPath = join(subdirPath, file.name);
			if (file.name === "latest.yml") {
				windowsManifests.push({
					subdir: entry.name,
					content: readFileSync(srcPath, "utf8"),
				});
				continue;
			}
			const existing = seenFiles.get(file.name);
			if (existing) {
				throw new Error(`Duplicate release artifact "${file.name}" found in both "${existing}" and "${entry.name}"`);
			}
			seenFiles.set(file.name, entry.name);
			copyFileSync(srcPath, join(outputDir, file.name));
		}
	}

	if (windowsManifests.length === 1) {
		writeFileSync(join(outputDir, "latest.yml"), windowsManifests[0].content);
	} else if (windowsManifests.length > 1) {
		writeFileSync(join(outputDir, "latest.yml"), mergeWindowsManifests(windowsManifests));
	}
}

function parseArgs(argv) {
	let input;
	let output;
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (!value || (flag !== "--input" && flag !== "--output")) {
			throw new Error("Usage: merge-release-artifacts.mjs --input <dir> --output <dir>");
		}
		if (flag === "--input") input = value;
		else output = value;
	}
	if (!input || !output) {
		throw new Error("Usage: merge-release-artifacts.mjs --input <dir> --output <dir>");
	}
	return { input, output };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href;

if (isMain) {
	const { input, output } = parseArgs(process.argv.slice(2));
	mergeReleaseArtifacts(input, output);
}
