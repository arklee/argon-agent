import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "@argon/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createRuntimeTransport } from "../src/runtime/transport.ts";
import { createSsh } from "../src/ssh.ts";
import { classifyAskpassPrompt, controlSocketPath, createSshAskpassServer } from "../src/ssh-askpass.ts";
import { ensureIdentityFileInConfig, parseSshSpec, previewSshHost, upsertSshHostConfig } from "../src/ssh-config.ts";
import { createSshSecretStore } from "../src/ssh-secrets.ts";

const dirs: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function directory() {
	const dir = await mkdtemp(join(tmpdir(), "argon-ssh-onboard-"));
	dirs.push(dir);
	return dir;
}

it("parses shorthand targets, IPv6, ssh:// URLs, and allowlisted ssh commands", () => {
	expect(parseSshSpec("example.com")).toEqual({
		alias: "example.com",
		defaultAlias: "example.com",
		hostname: "example.com",
	});
	expect(parseSshSpec("root@connect.westb.seetacloud.com:38192")).toEqual({
		alias: "connect.westb.seetacloud.com-38192",
		defaultAlias: "connect.westb.seetacloud.com-38192",
		hostname: "connect.westb.seetacloud.com",
		user: "root",
		port: 38192,
	});
	expect(parseSshSpec("ssh -p 2222 -i '~/.ssh/my key' -J bastion -l ubuntu 10.0.0.8", "gpu-box")).toEqual({
		alias: "gpu-box",
		defaultAlias: "10.0.0.8-2222",
		hostname: "10.0.0.8",
		user: "ubuntu",
		port: 2222,
		identityFile: "~/.ssh/my key",
		proxyJump: "bastion",
	});
	expect(parseSshSpec("admin@[2001:db8::1]:2200")).toEqual({
		alias: "2001-db8-1-2200",
		defaultAlias: "2001-db8-1-2200",
		hostname: "2001:db8::1",
		user: "admin",
		port: 2200,
	});
	expect(parseSshSpec("ssh://dev@example.org:2222")).toEqual({
		alias: "example.org-2222",
		defaultAlias: "example.org-2222",
		hostname: "example.org",
		user: "dev",
		port: 2222,
	});
});

it("rejects dangerous SSH flags, remote commands, and config injection payloads", () => {
	for (const bad of [
		"",
		"ssh -oProxyCommand='sh -c evil' user@host",
		"ssh -o StrictHostKeyChecking=no user@host",
		"ssh -F /etc/passwd user@host",
		"ssh -L 8080:localhost:80 user@host",
		"ssh user@host uname -a",
		"user@host\nProxyCommand evil",
		"ssh -p 99999 user@host",
		"ssh -i 'bad\"quote' user@host",
	]) {
		expect(() => parseSshSpec(bad), bad).toThrow();
	}
	expect(() => parseSshSpec("user@host", "-bad-alias")).toThrow();
	expect(() => parseSshSpec("user@host", "bad alias")).toThrow();
});

it("inserts before wildcard Host / Match blocks, preserves symlinks, handles conflicts, and rolls back on invalid validation", async () => {
	const dir = await directory();
	const dotfiles = join(dir, "dotfiles");
	await mkdir(dotfiles, { recursive: true });
	const realConfig = join(dotfiles, "ssh_config");
	const symlinkConfig = join(dir, "config");
	await writeFile(
		realConfig,
		["Host existing", "  HostName old.example.com", "  User alice", "", "Host *", "  ServerAliveInterval 30", ""].join(
			"\n",
		),
		{ mode: 0o600 },
	);
	await symlink(realConfig, symlinkConfig);

	// 1. Insert new host before `Host *` without breaking the symlink.
	const gpu = parseSshSpec("ssh -p 38192 root@gpu.example.com", "gpu");
	await upsertSshHostConfig(symlinkConfig, gpu, { validate: async () => {} });
	expect((await lstat(symlinkConfig)).isSymbolicLink()).toBe(true);
	const afterInsert = await readFile(realConfig, "utf8");
	expect(afterInsert.indexOf("Host gpu")).toBeGreaterThan(afterInsert.indexOf("Host existing"));
	expect(afterInsert.indexOf("Host gpu")).toBeLessThan(afterInsert.indexOf("Host *"));

	// 2. Detect conflict vs same_target and suggest next free alias.
	const samePreview = await previewSshHost(symlinkConfig, "ssh -p 38192 root@gpu.example.com", "gpu", new Set(["gpu"]));
	expect(samePreview).toMatchObject({ conflict: "same_target", alreadyAdded: true });

	const diffPreview = await previewSshHost(symlinkConfig, "ssh -p 40001 root@gpu.example.com", "gpu");
	expect(diffPreview).toMatchObject({
		conflict: "different_target",
		suggestedAlias: "gpu-2",
	});

	// Refuses to overwrite without overwriteExisting=true.
	const updatedGpu = parseSshSpec("ssh -p 40001 root@gpu.example.com", "gpu");
	await expect(upsertSshHostConfig(symlinkConfig, updatedGpu, { validate: async () => {} })).rejects.toThrow(
		/already exists/,
	);
	await upsertSshHostConfig(symlinkConfig, updatedGpu, { overwriteExisting: true, validate: async () => {} });
	expect(await readFile(realConfig, "utf8")).toContain("Port 40001");
	expect(await readFile(realConfig, "utf8")).not.toContain("Port 38192");

	// 3. Rolls back atomically when `ssh -G` validation rejects the edit.
	const snapshot = await readFile(realConfig, "utf8");
	await expect(
		upsertSshHostConfig(symlinkConfig, parseSshSpec("user@broken.example.com", "broken"), {
			validate: async () => {
				throw new Error("ssh -G failed");
			},
		}),
	).rejects.toThrow("ssh -G failed");
	expect(await readFile(realConfig, "utf8")).toBe(snapshot);

	// 4. Appends IdentityFile idempotently.
	await ensureIdentityFileInConfig(symlinkConfig, "gpu", "~/.ssh/argon_ed25519", async () => {});
	await ensureIdentityFileInConfig(symlinkConfig, "gpu", "~/.ssh/argon_ed25519", async () => {});
	const withKey = await readFile(realConfig, "utf8");
	expect(withKey.match(/IdentityFile ~\/\.ssh\/argon_ed25519/g)).toHaveLength(1);
});

it.skipIf(process.platform === "win32")(
	"preserves existing Host directives when adding an identity and rolls back ineffective Include overrides",
	async () => {
		const dir = await directory();
		const config = join(dir, "config");
		const included = join(dir, "included");
		const ssh = createSsh(false, { ...process.env, ARGON_SSH_CONFIG: config });

		const original =
			"Host demo\n  HostName old.example\n  User deploy\n  ProxyJump bastion\n  IdentityFile ~/.ssh/existing\n";
		await writeFile(config, original, { mode: 0o600 });
		await ssh.createHost({ spec: "ssh -i ~/.ssh/new deploy@old.example", alias: "demo" });
		const updated = await readFile(config, "utf8");
		expect(updated).toContain(original);
		expect(updated).toContain("IdentityFile ~/.ssh/new");

		await writeFile(included, original, { mode: 0o600 });
		const includeConfig = `Include "${included}"\n`;
		await writeFile(config, includeConfig, { mode: 0o600 });
		await expect(
			ssh.createHost({ spec: "deploy@new.example", alias: "demo", overwriteExisting: true }),
		).rejects.toThrow(/takes precedence/);
		expect(await readFile(config, "utf8")).toBe(includeConfig);
		expect(await ssh.target("demo")).toMatchObject({ hostname: "old.example" });
	},
);

it("encrypts passwords with 0600 permissions and trips a single-failure circuit breaker", async () => {
	const dir = await directory();
	const file = join(dir, "ssh-secrets.json");
	const cipher = {
		isAvailable: () => true,
		encrypt: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
		decrypt: (buf: Buffer) => buf.toString("utf8").replace(/^enc:/, ""),
	};
	const store = await createSshSecretStore(file, cipher);
	expect(store.canSave()).toBe(true);
	await store.savePassword("ssh:1", "super-secret-pw");
	expect((await stat(file)).mode & 0o777).toBe(0o600);
	expect(await readFile(file, "utf8")).not.toContain("super-secret-pw");
	expect(store.getAutoPassword("ssh:1")).toBe("super-secret-pw");

	// Circuit breaker prevents fail2ban loops after a rejected password.
	await store.markRejected("ssh:1");
	expect(store.getAutoPassword("ssh:1")).toBeUndefined();

	// Reload from disk preserves the tripped state until the user enters a new password.
	const reloaded = await createSshSecretStore(file, cipher);
	expect(reloaded.getAutoPassword("ssh:1")).toBeUndefined();
	await reloaded.savePassword("ssh:1", "updated-pw");
	expect(reloaded.getAutoPassword("ssh:1")).toBe("updated-pw");
	await reloaded.remove("ssh:1");
	expect(reloaded.hasSaved("ssh:1")).toBe(false);
});

it("classifies OpenSSH askpass prompts and keeps ControlMaster paths short", () => {
	expect(
		classifyAskpassPrompt(
			"The authenticity of host '[example.com]:2222 ([1.2.3.4]:2222)' can't be established.\nED25519 key fingerprint is SHA256:abcd1234efgh5678.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?",
			"confirm",
		),
	).toEqual({
		kind: "host_key",
		keyType: "ED25519",
		fingerprint: "SHA256:abcd1234efgh5678",
	});
	expect(classifyAskpassPrompt("Enter passphrase for key '/Users/me/.ssh/id_ed25519': ")).toEqual({
		kind: "passphrase",
	});
	expect(classifyAskpassPrompt("(root@host) Verification code: ")).toEqual({
		kind: "otp",
	});
	expect(classifyAskpassPrompt("root@example.com's password: ")).toEqual({
		kind: "password",
	});

	const sock = controlSocketPath(
		"/var/folders/0b/d9pmc14x5j7by49f56g8prcm0000gn/T/ag-501",
		"very-long-host-alias-name",
	);
	// Including OpenSSH's 17-byte `.XXXXXXXXXXXXXXXX` suffix, must remain under macOS's 104-byte limit.
	expect(Buffer.byteLength(`${sock}.1234567890123456`)).toBeLessThan(100);
});

it("bridges interactive SSH_ASKPASS prompts, saves keychain secrets on success, and trips circuit breaker on rejection", async () => {
	const dir = await directory();
	const config = join(dir, "config");
	await writeFile(config, "Host pwbox\n  HostName pwbox.example\n  User root\n", { mode: 0o600 });

	// Fake `ssh` binary that exercises `SSH_ASKPASS` just like OpenSSH (`SSH_ASKPASS_REQUIRE=force`).
	const fakeSsh = join(dir, "ssh");
	await writeFile(
		fakeSsh,
		`#!${process.execPath}
const { execFileSync } = require("node:child_process");
if (process.argv.includes("-G")) {
  process.stdout.write("hostname " + (process.env.EFFECTIVE_HOST || "pwbox.example") + "\\nuser root\\nport 22\\n");
  if (process.env.PROXY_JUMP) process.stdout.write("proxyjump " + process.env.PROXY_JUMP + "\\n");
  process.exit(0);
}
if (process.argv.includes("-O")) process.exit(0);
const askpass = process.env.SSH_ASKPASS;
if (!askpass) {
  process.stderr.write("Permission denied\\n");
  process.exit(255);
}
try {
  const answer = execFileSync(askpass, [process.env.ASKPASS_PROMPT || "root@pwbox.example's password: "], {
    env: process.env,
    encoding: "utf8",
  }).trim();
  if (answer === process.env.EXPECTED_PASSWORD) {
    process.stdout.write(JSON.stringify({ ok: true, token: "t1", protocolVersion: ${PROTOCOL_VERSION}, minProtocolVersion: ${MIN_PROTOCOL_VERSION}, persistent: true, version: "1.0.0", installedVersion: "1.0.0" }));
    process.exit(0);
  }
} catch {}
process.stderr.write("Permission denied, please try again.\\n");
process.exit(255);
`,
		{ mode: 0o700 },
	);

	const cipher = {
		isAvailable: () => true,
		encrypt: (plain: string) => Buffer.from(`enc:${plain}`, "utf8"),
		decrypt: (buf: Buffer) => buf.toString("utf8").replace(/^enc:/, ""),
	};
	const secrets = await createSshSecretStore(join(dir, "secrets.json"), cipher);
	const prompts: Array<import("@argon/shared").DesktopSshPrompt | undefined> = [];
	const askpass = await createSshAskpassServer({
		askpassEntry: resolve(import.meta.dirname, "../src/askpass.ts"),
		nodeImport: "tsx",
		env: { ...process.env, XDG_RUNTIME_DIR: dir },
		secrets,
		emit: (p) => prompts.push(p),
	});

	try {
		const env = {
			...process.env,
			PATH: `${dir}:${process.env.PATH ?? ""}`,
			ARGON_SSH_CONFIG: config,
			EXPECTED_PASSWORD: "correct-horse",
		};
		const ssh = createSsh(false, env, { askpass, secrets });

		// 1. Prompts user for password and saves to keychain upon login success.
		const startPromise = ssh.start("pwbox", { connectionId: "ssh:pwbox", alias: "pwbox" });
		void startPromise.catch(() => {});
		await vi.waitFor(() => expect(askpass.currentPrompt()?.kind).toBe("password"));
		const promptId = askpass.currentPrompt()!.id;
		askpass.respond(promptId, { accept: true, secret: "correct-horse", persistence: "save_password" });
		const started = await startPromise;
		expect(started.token).toBe("t1");
		expect(secrets.getAutoPassword("ssh:pwbox")).toBe("correct-horse");

		// 2. Subsequent reconnect uses stored keychain password automatically with zero UI prompts.
		prompts.length = 0;
		const second = await ssh.start("pwbox", { connectionId: "ssh:pwbox", alias: "pwbox" });
		expect(second.token).toBe("t1");
		expect(prompts.filter(Boolean)).toHaveLength(0);

		const prepared = await ssh.prepare("pwbox");
		const changedTarget = createSsh(false, { ...env, EFFECTIVE_HOST: "other.example" }, { askpass, secrets });
		const changed = await changedTarget.prepare("pwbox");
		const controlPath = (args: string[]) => args.find((arg) => arg.startsWith("-oControlPath="));
		expect(controlPath(prepared.args)).not.toBe(controlPath(changed.args));
		expect(controlPath(ssh.bridge("pwbox", prepared).args)).toBe(controlPath(prepared.args));

		const proxied = createSsh(
			false,
			{ ...env, PROXY_JUMP: "bastion", ASKPASS_PROMPT: "jump@bastion's password: " },
			{ askpass, secrets },
		);
		const proxiedStart = proxied.start("pwbox", { connectionId: "ssh:pwbox", alias: "pwbox" });
		void proxiedStart.catch(() => {});
		await vi.waitFor(() =>
			expect(askpass.currentPrompt()).toMatchObject({ kind: "password", canSavePassword: false, canInstallKey: false }),
		);
		askpass.respond(askpass.currentPrompt()!.id, { accept: false });
		await expect(proxiedStart).rejects.toMatchObject({ failure: "auth_canceled" });
		expect(secrets.getAutoPassword("ssh:pwbox")).toBe("correct-horse");

		// 3. Server password changes -> single automatic attempt fails with Permission denied -> trips circuit breaker.
		const rotatedSsh = createSsh(false, { ...env, EXPECTED_PASSWORD: "new-password" }, { askpass, secrets });
		await expect(rotatedSsh.start("pwbox", { connectionId: "ssh:pwbox", alias: "pwbox" })).rejects.toMatchObject({
			failure: "auth",
			fatal: true,
		});
		expect(secrets.getAutoPassword("ssh:pwbox")).toBeUndefined();

		const transport = createRuntimeTransport(false, env, undefined, { askpass, secrets }, ssh);
		const probing = transport.probe("pwbox", "true", "ssh:pwbox");
		void probing.catch(() => {});
		await vi.waitFor(() =>
			expect(askpass.currentPrompt()).toMatchObject({ kind: "password", canInstallKey: false, canSavePassword: true }),
		);
		askpass.respond(askpass.currentPrompt()!.id, {
			accept: true,
			secret: "correct-horse",
			persistence: "install_key",
		});
		await expect(probing).resolves.toContain('"ok":true');
		expect(secrets.getAutoPassword("ssh:pwbox")).toBeUndefined();

		await writeFile(join(dir, "ssh-keygen"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
		const onKeyInstallFallback = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		const installer = createSsh(false, env, { askpass, secrets, onKeyInstallFallback });
		for (const approved of [false, true]) {
			const installing = installer.start("pwbox", { connectionId: "ssh:pwbox", alias: "pwbox" });
			void installing.catch(() => {});
			await vi.waitFor(() => expect(askpass.currentPrompt()).toMatchObject({ kind: "password", canInstallKey: true }));
			askpass.respond(askpass.currentPrompt()!.id, {
				accept: true,
				secret: "correct-horse",
				persistence: "install_key",
			});
			await expect(installing).resolves.toMatchObject({ token: "t1" });
			expect(onKeyInstallFallback).toHaveBeenLastCalledWith("pwbox", true);
			expect(secrets.getAutoPassword("ssh:pwbox")).toBe(approved ? "correct-horse" : undefined);
		}
	} finally {
		await askpass.close();
	}
});
