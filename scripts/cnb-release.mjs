import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";

// Official API explorer and authentication schema: https://api.cnb.cool/swagger.json
const API_BASE = process.env.CNB_API_BASE ?? "https://api.cnb.cool";
const REPO = process.env.CNB_REPO ?? "ark1ee/argon";
const TOKEN = process.env.CNB_TOKEN;
const USERNAME = process.env.CNB_USERNAME ?? "cnb";
const GIT_REPO_URL = process.env.CNB_GIT_URL ?? `https://cnb.cool/${REPO}.git`;

export async function cnbApiRequest(path, options) {
	const fetchFn = options.fetch ?? globalThis.fetch;
	const base = (options.apiBase ?? API_BASE).replace(/\/+$/, "");
	const url = path.startsWith("http://") || path.startsWith("https://") ? path : `${base}/${path.replace(/^\/+/, "")}`;
	const response = await fetchFn(url, {
		method: options.method ?? "GET",
		headers: {
			Authorization: `Bearer ${options.token}`,
			Accept: "application/vnd.cnb.api+json, application/json",
			...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
		},
		...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
	});
	const text = await response.text();
	let data;
	if (text) {
		try {
			data = JSON.parse(text);
		} catch {
			data = undefined;
		}
	}
	if (!response.ok && response.status !== 404) {
		throw new Error(`CNB API ${options.method ?? "GET"} ${url} failed (${response.status}): ${text.slice(0, 300)}`);
	}
	return { status: response.status, data };
}

export async function ensureCnbRelease(options) {
	const existing = await cnbApiRequest(`/${options.repo}/-/releases/tags/${encodeURIComponent(options.tag)}`, {
		token: options.token,
		apiBase: options.apiBase,
		fetch: options.fetch,
	});
	const makeLatest = options.prerelease ? "false" : "true";
	if (existing.status === 200 && existing.data?.id) {
		await cnbApiRequest(`/${options.repo}/-/releases/${encodeURIComponent(existing.data.id)}`, {
			method: "PATCH",
			token: options.token,
			apiBase: options.apiBase,
			fetch: options.fetch,
			body: {
				name: options.title,
				body: options.body,
				draft: false,
				prerelease: options.prerelease,
				make_latest: makeLatest,
			},
		});
		return existing.data;
	}
	const created = await cnbApiRequest(`/${options.repo}/-/releases`, {
		method: "POST",
		token: options.token,
		apiBase: options.apiBase,
		fetch: options.fetch,
		body: {
			tag_name: options.tag,
			target_commitish: options.commitish ?? options.tag,
			name: options.title,
			body: options.body,
			draft: false,
			prerelease: options.prerelease,
			make_latest: makeLatest,
		},
	});
	if (!created.data?.id) throw new Error("CNB release creation returned no release id");
	return created.data;
}

export async function uploadCnbReleaseAsset(options) {
	const fetchFn = options.fetch ?? globalThis.fetch;
	const fileName = basename(options.filePath);
	const fileStat = await stat(options.filePath);
	const urlResult = await cnbApiRequest(
		`/${options.repo}/-/releases/${encodeURIComponent(options.releaseId)}/asset-upload-url`,
		{
			method: "POST",
			token: options.token,
			apiBase: options.apiBase,
			fetch: fetchFn,
			body: {
				asset_name: fileName,
				size: fileStat.size,
				overwrite: true,
				ttl: 0,
			},
		},
	);
	if (!urlResult.data?.upload_url || !urlResult.data?.verify_url) {
		throw new Error(`CNB did not return upload_url/verify_url for ${fileName}`);
	}
	const putResponse = await fetchFn(urlResult.data.upload_url, {
		method: "PUT",
		headers: {
			"Content-Length": String(fileStat.size),
			"Content-Type": "application/octet-stream",
		},
		body: createReadStream(options.filePath),
		duplex: "half",
	});
	if (!putResponse.ok) {
		const errorText = await putResponse.text().catch(() => "");
		throw new Error(`CNB asset PUT failed for ${fileName} (${putResponse.status}): ${errorText.slice(0, 300)}`);
	}
	const verifyUrl = urlResult.data.verify_url.includes("?")
		? `${urlResult.data.verify_url}&ttl=0`
		: `${urlResult.data.verify_url}?ttl=0`;
	await cnbApiRequest(verifyUrl, {
		method: "POST",
		token: options.token,
		apiBase: options.apiBase,
		fetch: fetchFn,
	});
}

async function main() {
	if (!TOKEN) {
		console.error("CNB_TOKEN is not set; skipping CNB release sync.");
		return;
	}
	const args = process.argv.slice(2);
	const tagIndex = args.indexOf("--tag");
	const notesIndex = args.indexOf("--notes");
	const assetsIndex = args.indexOf("--assets");
	const tag = (tagIndex >= 0 ? args[tagIndex + 1] : undefined) ?? process.env.TAG;
	if (!tag) throw new Error("Missing --tag or TAG environment variable");
	const notes = (notesIndex >= 0 ? args[notesIndex + 1] : undefined) ?? process.env.RELEASE_BODY ?? "";
	const assetPaths = assetsIndex >= 0 ? args.slice(assetsIndex + 1) : [];

	const { execFileSync } = await import("node:child_process");
	const authHeader = `AUTHORIZATION: basic ${Buffer.from(`${USERNAME}:${TOKEN}`).toString("base64")}`;
	console.error(`Pushing commit and tag ${tag} to ${GIT_REPO_URL}...`);
	try {
		execFileSync(
			"git",
			[
				"-c",
				`http.extraHeader=${authHeader}`,
				"push",
				"--force",
				GIT_REPO_URL,
				"HEAD:refs/heads/main",
				`refs/tags/${tag}:refs/tags/${tag}`,
			],
			{ stdio: "inherit" },
		);
	} catch (error) {
		console.error("Warning: git push to CNB failed, continuing with API release creation:", error);
	}

	const prerelease = tag.includes("-");
	const commitish = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	console.error(`Creating/updating release ${tag} on CNB (${REPO})...`);
	const release = await ensureCnbRelease({
		repo: REPO,
		token: TOKEN,
		tag,
		title: tag,
		body: notes,
		prerelease,
		commitish,
	});
	for (const filePath of assetPaths) {
		console.error(`Uploading ${basename(filePath)} to CNB release ${tag}...`);
		await uploadCnbReleaseAsset({
			repo: REPO,
			token: TOKEN,
			releaseId: release.id,
			filePath,
		});
	}
	console.error(`CNB release ${tag} synced (${assetPaths.length} assets).`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	await main();
}
