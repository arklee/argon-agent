import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { tsImport } from "tsx/esm/api";

if (process.argv.length > 3) throw new Error("Usage: keygen.mjs [directory]");
const directory = resolve(process.argv[2] ?? join(homedir(), ".argon-dev-signing"));
const { publicKeyOf } = await tsImport("../../packages/backend/src/remote/install/manifest.ts", import.meta.url);
await mkdir(directory, { recursive: true, mode: 0o700 });
const { privateKey } = generateKeyPairSync("ed25519");
const pem = privateKey.export({ type: "pkcs8", format: "pem" });
// Never overwrite an existing signing identity.
await writeFile(join(directory, "private.pem"), pem, { mode: 0o600, flag: "wx" });
await chmod(join(directory, "private.pem"), 0o600);
await writeFile(join(directory, "public.txt"), `${publicKeyOf(pem)}\n`, { mode: 0o644, flag: "wx" });
console.log(`Development signing keys: ${directory}`);
