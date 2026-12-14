import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { chromeStatus } from "./chrome.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

it("probes without launching, then starts a detached browser and waits for CDP", async () => {
	const options = {
		profileDir: "my profile",
		executablePath: process.execPath,
		cdpEndpoint: "localhost:9777",
		autoLaunch: false,
	};
	const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
	vi.mocked(spawn).mockImplementation(() => {
		queueMicrotask(() => child.emit("spawn"));
		return child as never;
	});
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValueOnce(new Error("offline"))
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValueOnce(Response.json({}))
		.mockResolvedValueOnce(Response.json({ Browser: "Chrome/143" }));
	expect(await chromeStatus(options)).toMatchObject({ connected: false, canLaunch: true, autoLaunch: false });
	expect(spawn).not.toHaveBeenCalled();
	expect(await chromeStatus(options, true)).toMatchObject({ connected: true, browserVersion: "Chrome/143" });
	expect(fetch).toHaveBeenCalledTimes(4);
	expect(spawn).toHaveBeenCalledExactlyOnceWith(
		process.execPath,
		["--remote-debugging-port=9777", "--user-data-dir=my profile", "--no-first-run", "--no-default-browser-check"],
		{ detached: true, stdio: "ignore", windowsHide: false },
	);
	expect(child.unref).toHaveBeenCalledOnce();
});
