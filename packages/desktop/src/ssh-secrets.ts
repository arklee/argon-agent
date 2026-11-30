import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface SecretCipher {
	isAvailable(): boolean;
	encrypt(plainText: string): Buffer;
	decrypt(encrypted: Buffer): string;
}

interface StoredSecretRecord {
	ciphertext: string;
	needsReauth?: boolean;
}

interface SecretStoreFile {
	version: 1;
	entries: Record<string, StoredSecretRecord>;
}

/**
 * Encrypted SSH password storage backed by Electron `safeStorage` (OS keychain).
 * Never falls back to plaintext on disk; trips a circuit breaker (`needsReauth`) after one
 * rejected login so background reconnects cannot trigger `fail2ban` lockouts.
 */
export async function createSshSecretStore(filePath: string, cipher?: SecretCipher) {
	let records: Record<string, StoredSecretRecord> = {};
	let writeQueue = Promise.resolve();

	try {
		const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<SecretStoreFile>;
		if (raw && raw.version === 1 && raw.entries && typeof raw.entries === "object") {
			for (const [id, entry] of Object.entries(raw.entries)) {
				if (entry && typeof entry.ciphertext === "string" && entry.ciphertext) {
					records[id] = {
						ciphertext: entry.ciphertext,
						...(entry.needsReauth === true ? { needsReauth: true } : {}),
					};
				}
			}
		}
	} catch (error) {
		if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}

	function persist(): Promise<void> {
		const next = writeQueue.then(async () => {
			await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
			const temp = `${filePath}.${randomUUID()}.tmp`;
			const data: SecretStoreFile = { version: 1, entries: records };
			try {
				await writeFile(temp, `${JSON.stringify(data)}\n`, { mode: 0o600, flag: "wx" });
				await rename(temp, filePath);
			} finally {
				await rm(temp, { force: true });
			}
		});
		writeQueue = next.catch(() => {});
		return next;
	}

	return {
		canSave(): boolean {
			return cipher?.isAvailable() === true;
		},
		hasSaved(connectionId: string): boolean {
			return records[connectionId] !== undefined;
		},
		/** Returns the stored password only when encryption is available and it has not been rejected. */
		getAutoPassword(connectionId: string): string | undefined {
			const record = records[connectionId];
			if (!record || record.needsReauth || !cipher?.isAvailable()) return undefined;
			try {
				return cipher.decrypt(Buffer.from(record.ciphertext, "base64"));
			} catch {
				return undefined;
			}
		},
		async savePassword(connectionId: string, secret: string): Promise<boolean> {
			if (!cipher?.isAvailable() || !secret) return false;
			const encrypted = cipher.encrypt(secret);
			records = {
				...records,
				[connectionId]: { ciphertext: encrypted.toString("base64") },
			};
			await persist();
			return true;
		},
		/** Trips the circuit breaker after `Permission denied` so reconnects ask the user instead of retrying a stale password. */
		async markRejected(connectionId: string): Promise<void> {
			const record = records[connectionId];
			if (!record || record.needsReauth) return;
			records = {
				...records,
				[connectionId]: { ...record, needsReauth: true },
			};
			await persist();
		},
		async remove(connectionId: string): Promise<void> {
			if (!(connectionId in records)) return;
			const next = { ...records };
			delete next[connectionId];
			records = next;
			await persist();
		},
	};
}

export type SshSecretStore = Awaited<ReturnType<typeof createSshSecretStore>>;
