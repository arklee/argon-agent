import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MethodParams, OnboardingState } from "@argon/shared";

export const ONBOARDING_VERSION = 2;
const BACKEND_STEPS = ["presets", "permissions", "extensions", "models", "project"];
const REQUIRED_SINCE: Record<number, string[]> = { 2: ["presets"] };
const emptyState = (): OnboardingState => ({ version: 0, completedSteps: [], done: false });

/** Backend-owned progress. Initialize once at startup, before new configuration can affect migration. */
export class OnboardingStore {
	private state = emptyState();
	private readonly path: string;
	private pending: Promise<unknown> = Promise.resolve();

	constructor(argonHome: string) {
		this.path = join(argonHome, "onboarding.json");
	}

	async load(isConfigured: () => Promise<boolean>): Promise<void> {
		try {
			const raw = JSON.parse(await readFile(this.path, "utf8"));
			if (
				raw &&
				Number.isInteger(raw.version) &&
				raw.version >= 0 &&
				typeof raw.done === "boolean" &&
				Array.isArray(raw.completedSteps) &&
				raw.completedSteps.every((step: unknown) => typeof step === "string")
			)
				this.state = {
					version: raw.version,
					completedSteps: [
						...new Set<string>(raw.completedSteps.map((step: string) => (step === "profiles" ? "presets" : step))),
					],
					done: raw.done,
				};
		} catch (error) {
			// A corrupt file must not stop the backend: treat it like a missing one.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
			if (await isConfigured()) this.state = { version: 1, completedSteps: [...BACKEND_STEPS], done: true };
			await this.persist(this.state);
		}
		if (this.state.done && this.state.version < ONBOARDING_VERSION) {
			const required = new Set(
				Object.entries(REQUIRED_SINCE)
					.filter(([version]) => Number(version) > this.state.version && Number(version) <= ONBOARDING_VERSION)
					.flatMap(([, steps]) => steps),
			);
			this.state = {
				...this.state,
				completedSteps: [...new Set([...this.state.completedSteps, ...BACKEND_STEPS])].filter(
					(step) => !required.has(step),
				),
				done: false,
			};
			await this.persist(this.state);
		}
	}

	get(): { state: OnboardingState; currentVersion: number } {
		return { state: structuredClone(this.state), currentVersion: ONBOARDING_VERSION };
	}

	update(params: MethodParams<"onboarding.update">): Promise<{ state: OnboardingState }> {
		const operation = this.pending.then(async () => {
			const next = params.reset
				? emptyState()
				: {
						...this.state,
						completedSteps: [...new Set([...this.state.completedSteps, ...(params.completeSteps ?? [])])],
						...(params.done !== undefined ? { done: params.done } : {}),
						...(params.done === true ? { version: ONBOARDING_VERSION } : {}),
					};
			await this.persist(next);
			this.state = next;
			return { state: structuredClone(next) };
		});
		this.pending = operation.catch(() => {});
		return operation;
	}

	private async persist(state: OnboardingState): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true });
		const temporary = `${this.path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
			await rename(temporary, this.path);
		} finally {
			await unlink(temporary).catch(() => {});
		}
	}
}

export async function hasProviderCredentials(agentDir: string): Promise<boolean> {
	try {
		const auth: unknown = JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8"));
		if (!auth || typeof auth !== "object" || Array.isArray(auth)) return false;
		return Object.values(auth).some((value) => {
			if (!value || typeof value !== "object") return false;
			const entry = value as Record<string, unknown>;
			return ["key", "access", "refresh"].some((key) => typeof entry[key] === "string" && Boolean(entry[key]));
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
		return false;
	}
}
