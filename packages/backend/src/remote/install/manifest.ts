/**
 * Runtime release manifest (docs/remote.md "运行包、发行清单与安装契约"): what a desktop may install on a
 * remote. Signed with Ed25519 over the manifest's exact bytes; shared by the build scripts (signing) and
 * the desktop (verification). Node built-ins only, so main can import it without the agent SDK.
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";

export const MANIFEST_FILE = "argon-runtime-manifest.json";
export const SIGNATURE_FILE = `${MANIFEST_FILE}.sig`;

export interface RuntimeArtifact {
	platform: "linux";
	arch: "x64" | "arm64";
	file: string;
	size: number;
	sha256: string;
	/** Highest GLIBC symbol version the Node binary and native modules need, e.g. "2.28". */
	glibcMin: string;
	nodeVersion: string;
}

export interface RuntimeManifest {
	schema: 1;
	version: string;
	protocolVersion: number;
	minProtocolVersion: number;
	artifacts: RuntimeArtifact[];
}

export function artifactFile(version: string, arch: RuntimeArtifact["arch"]): string {
	return `argon-runtime-${version}-linux-${arch}.tar.gz`;
}

/** Ed25519 public keys as base64 of the raw 32 bytes. */
function publicKey(raw: string) {
	const bytes = Buffer.from(raw, "base64");
	if (bytes.length !== 32) throw new Error("Ed25519 public key must be 32 bytes (base64)");
	// SPKI prefix for Ed25519 (RFC 8410).
	const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), bytes]);
	return createPublicKey({ key: der, format: "der", type: "spki" });
}

/** PKCS#8 PEM private key → base64 raw signature over `data`. */
export function signManifest(data: Buffer, privateKeyPem: string): string {
	return sign(null, data, createPrivateKey(privateKeyPem)).toString("base64");
}

/** Raw base64 public key of a PKCS#8 PEM private key (for publishing the matching public key). */
export function publicKeyOf(privateKeyPem: string): string {
	const der = createPublicKey(createPrivateKey(privateKeyPem)).export({ format: "der", type: "spki" });
	return Buffer.from(der).subarray(-32).toString("base64");
}

const SHA256 = /^[a-f0-9]{64}$/;
const VERSION = /^(\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?)$/;

/**
 * Verify `signature` (base64) over `data` with any trusted key, then parse and validate the manifest.
 * Throws with a short reason on any mismatch; never returns an unverified manifest.
 */
export function verifyManifest(data: Buffer, signature: string, trustedKeys: readonly string[]): RuntimeManifest {
	const sig = Buffer.from(signature.trim(), "base64");
	if (sig.length !== 64) throw new Error("Malformed runtime manifest signature");
	if (!trustedKeys.some((key) => verify(null, data, publicKey(key), sig)))
		throw new Error("Runtime manifest signature is not from a trusted key");
	const manifest = JSON.parse(data.toString("utf8")) as RuntimeManifest;
	if (manifest.schema !== 1) throw new Error(`Unsupported runtime manifest schema ${String(manifest.schema)}`);
	if (typeof manifest.version !== "string" || !VERSION.test(manifest.version))
		throw new Error("Runtime manifest has an invalid version");
	if (!Number.isInteger(manifest.protocolVersion) || !Number.isInteger(manifest.minProtocolVersion))
		throw new Error("Runtime manifest has invalid protocol versions");
	if (!Array.isArray(manifest.artifacts)) throw new Error("Runtime manifest has no artifacts");
	for (const a of manifest.artifacts) {
		if (
			a.platform !== "linux" ||
			(a.arch !== "x64" && a.arch !== "arm64") ||
			a.file !== artifactFile(manifest.version, a.arch) ||
			!Number.isSafeInteger(a.size) ||
			a.size <= 0 ||
			!SHA256.test(a.sha256) ||
			!/^\d+\.\d+$/.test(a.glibcMin)
		)
			throw new Error("Runtime manifest has an invalid artifact entry");
	}
	return manifest;
}

export function sha256Hex(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

/** Compare dotted versions like "2.28" (glibc) numerically. */
export function versionAtLeast(actual: string, minimum: string): boolean {
	const a = actual.split(".").map(Number);
	const b = minimum.split(".").map(Number);
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		if (x !== y) return x > y;
	}
	return true;
}
