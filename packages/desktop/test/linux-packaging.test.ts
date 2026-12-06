import { readFileSync } from "node:fs";
import { validateCriticalPathString } from "app-builder-lib/out/targets/appimage/appImageUtil.js";
import { expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

it("uses an explicit AppImage-safe executable name instead of the scoped npm package name", () => {
	expect(pkg.build.linux.executableName).toBe("argon");
	expect(() => validateCriticalPathString(pkg.build.linux.executableName, "executableName")).not.toThrow();
});

it("matches Electron's desktop identity to the installed Linux desktop filename", () => {
	expect(pkg.desktopName).toBe(`${pkg.build.linux.executableName}.desktop`);
	expect(pkg.build.linux.syncDesktopName).toBe(true);
});

it("configures Linux targets and artifact names for both x64 and arm64", () => {
	expect(pkg.build.linux.target).toEqual([
		{ target: "AppImage", arch: ["x64", "arm64"] },
		{ target: "deb", arch: ["x64", "arm64"] },
		{ target: "pacman", arch: ["x64", "arm64"] },
	]);
	expect(pkg.build.deb.artifactName).toBe("Argon-${version}-linux-${arch}.deb");
	expect(pkg.build.pacman.artifactName).toBe("Argon-${version}-linux-${arch}.pkg.tar.zst");
	expect(pkg.build.appImage.artifactName).toBe("Argon-${version}-linux-${arch}.AppImage");
});
