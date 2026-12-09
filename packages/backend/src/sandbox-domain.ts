import { isIP } from "node:net";

interface ParsedPattern {
	wildcard: boolean;
	host: string;
	port?: number;
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function splitPort(raw: string): { hostPart: string; port?: number } | undefined {
	if (!raw || /\s/.test(raw) || raw.includes("/") || raw.includes("@")) return undefined;

	// Bracketed IPv6, e.g. [::1] or [::1]:8080
	if (raw.startsWith("[")) {
		const close = raw.indexOf("]");
		if (close <= 1) return undefined;
		const hostPart = raw.slice(1, close);
		const rest = raw.slice(close + 1);
		if (!rest) return { hostPart };
		if (!rest.startsWith(":")) return undefined;
		const port = parsePort(rest.slice(1));
		return port === undefined ? undefined : { hostPart, port };
	}

	const firstColon = raw.indexOf(":");
	const lastColon = raw.lastIndexOf(":");
	if (firstColon === -1) return { hostPart: raw };
	// Bare IPv6 without brackets (multiple colons, no port)
	if (firstColon !== lastColon) return isIP(raw) === 6 ? { hostPart: raw } : undefined;

	const hostPart = raw.slice(0, firstColon);
	const port = parsePort(raw.slice(firstColon + 1));
	return port === undefined ? undefined : { hostPart, port };
}

function parsePort(value: string): number | undefined {
	if (!/^\d+$/.test(value)) return undefined;
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
	return port;
}

function normalizeHost(host: string): string {
	const trimmed = host.trim().toLowerCase();
	return trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
}

function isValidDnsHostname(host: string): boolean {
	if (!host || host.length > 253) return false;
	const labels = host.split(".");
	return labels.every((label) => DNS_LABEL.test(label));
}

function parsePattern(entry: string): ParsedPattern | undefined {
	if (typeof entry !== "string" || !entry) return undefined;
	const split = splitPort(entry.trim());
	if (!split) return undefined;

	const host = normalizeHost(split.hostPart);
	if (!host) return undefined;

	if (host.startsWith("*.")) {
		const base = host.slice(2);
		if (!isValidDnsHostname(base)) return undefined;
		// Require at least two labels after `*.` (rejects `*`, `*.`, `*.com`).
		if (base.split(".").length < 2) return undefined;
		return { wildcard: true, host: base, port: split.port };
	}

	if (host.includes("*")) return undefined;

	if (isIP(host) !== 0) {
		return { wildcard: false, host, port: split.port };
	}

	if (!isValidDnsHostname(host)) return undefined;
	return { wildcard: false, host, port: split.port };
}

export function isValidAllowedDomainEntry(entry: string): boolean {
	return parsePattern(entry) !== undefined;
}

export function matchesDomainPatternWithPort(host: string, port: number, pattern: string): boolean {
	const parsed = parsePattern(pattern);
	if (!parsed) return false;
	if (parsed.port !== undefined && parsed.port !== port) return false;

	const normalized = normalizeHost(host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host);
	if (!normalized) return false;

	if (!parsed.wildcard) {
		return normalized === parsed.host;
	}

	// Subdomain wildcard `*.example.com` matches `a.example.com` and `a.b.example.com`, NOT `example.com`.
	return normalized.endsWith(`.${parsed.host}`);
}

function parseIpv4(ip: string): number | undefined {
	const parts = ip.split(".");
	if (parts.length !== 4) return undefined;
	let value = 0;
	for (const part of parts) {
		if (!/^\d+$/.test(part)) return undefined;
		const octet = Number(part);
		if (octet < 0 || octet > 255) return undefined;
		value = (value << 8) | octet;
	}
	return value >>> 0;
}

function isPrivateOrLoopbackIpv4(ip: string): boolean {
	const addr = parseIpv4(ip);
	if (addr === undefined) return true;
	const first = (addr >>> 24) & 0xff;
	const second = (addr >>> 16) & 0xff;
	if (first === 127) return true; // 127.0.0.0/8 loopback
	if (first === 10) return true; // 10.0.0.0/8 RFC1918
	if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 RFC1918
	if (first === 192 && second === 168) return true; // 192.168.0.0/16 RFC1918
	if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local
	if (first === 0) return true; // 0.0.0.0/8 unspecified
	if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
	return false;
}

export function isPrivateOrLoopbackIp(ip: string): boolean {
	const trimmed = ip.trim().toLowerCase();
	const withoutZone = trimmed.includes("%") ? trimmed.slice(0, trimmed.indexOf("%")) : trimmed;
	const version = isIP(withoutZone);
	if (version === 4) return isPrivateOrLoopbackIpv4(withoutZone);
	if (version !== 6) return true;

	if (
		withoutZone === "::1" ||
		withoutZone === "::" ||
		withoutZone === "0:0:0:0:0:0:0:1" ||
		withoutZone === "0:0:0:0:0:0:0:0"
	) {
		return true;
	}

	// IPv4-mapped IPv6: ::ffff:a.b.c.d or ::ffff:xxxx:yyyy
	if (withoutZone.startsWith("::ffff:")) {
		const tail = withoutZone.slice(7);
		if (isIP(tail) === 4) return isPrivateOrLoopbackIpv4(tail);
		const hexParts = tail.split(":");
		if (hexParts.length === 2 && hexParts[0] && hexParts[1]) {
			const hi = Number.parseInt(hexParts[0], 16);
			const lo = Number.parseInt(hexParts[1], 16);
			if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
				const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
				return isPrivateOrLoopbackIpv4(ipv4);
			}
		}
	}

	// Expand first 16-bit group to check fc00::/7 (ULA) and fe80::/10 (link-local).
	const firstSegment = withoutZone.split(":")[0];
	if (firstSegment) {
		const firstWord = Number.parseInt(firstSegment, 16);
		if (!Number.isNaN(firstWord)) {
			if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7
			if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10
		}
	}

	return false;
}
