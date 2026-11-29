import type { GlobalPackageInfo } from "@argon/shared";

/**
 * Mirrors pi's core/package-manager.ts parseSource and utils/{paths,git}.ts:
 * npm first, local paths next, then parseable Git sources. These helpers are not
 * public exports. Like pi 1.7, a bare SCP source (git@host:repo) is a local path;
 * it is Git only with the git: prefix (git:git@host:repo).
 */
export function packageKind(source: string): GlobalPackageInfo["kind"] {
	if (source.startsWith("npm:")) return "npm";
	const value = source.trim();
	// pi's isLocalPath treats anything without a known non-local prefix as local.
	if (!/^(npm:|git:|github:|http:|https:|ssh:|builtin:)/.test(value)) return "local";
	const prefixed = value.startsWith("git:") && !value.startsWith("git://");
	let url = prefixed ? value.slice(4).trim() : value;
	// hosted-git-info also accepts host aliases and GitHub owner/repo shorthand.
	if (prefixed) {
		url = url
			.replace(/^github:/, "github.com/")
			.replace(/^gitlab:/, "gitlab.com/")
			.replace(/^bitbucket:/, "bitbucket.org/");
		if (/^[^.:/@]+\/[^/]+$/.test(url)) url = `github.com/${url}`;
	}
	if (/^git@[^:]+:.+/.test(url)) return "git";
	try {
		const parsed = new URL(/^(https?|ssh|git):\/\//.test(url) ? url : `https://${url}`);
		const path = decodeURIComponent(parsed.pathname)
			.replace(/^\/+/, "")
			.replace(/\.git$/, "");
		if (
			!parsed.hostname ||
			!path ||
			path.split("/").length < 2 ||
			/[\\\0]/.test(path) ||
			path.split("/").includes("..")
		)
			return "local";
		if (
			!/^(https?|ssh|git):\/\//.test(url) &&
			(!value.startsWith("git:") || (!parsed.hostname.includes(".") && parsed.hostname !== "localhost"))
		)
			return "local";
		return "git";
	} catch {
		return "local";
	}
}
