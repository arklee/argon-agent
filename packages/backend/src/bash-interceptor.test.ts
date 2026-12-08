import { describe, expect, it } from "vitest";
import { checkBashInterception, extractNonPipedSegments } from "./bash-interceptor.ts";

const ALL_TOOLS = ["read", "grep", "find", "edit", "write", "bash"];

describe("extractNonPipedSegments", () => {
	it("splits chained commands and skips piped downstream stages", () => {
		expect(extractNonPipedSegments("git diff | head -n 20")).toEqual(["git diff"]);
		expect(extractNonPipedSegments("npm test | grep FAIL && cat foo.ts")).toEqual(["npm test", "cat foo.ts"]);
		expect(extractNonPipedSegments("FOO=1 BAR='a b' cat foo.ts")).toEqual(["cat foo.ts"]);
	});

	it("preserves delimiters inside quotes", () => {
		expect(extractNonPipedSegments('echo "a | b && c"')).toEqual(['echo "a | b && c"']);
	});
});

describe("checkBashInterception", () => {
	it("blocks file-reading commands when read tool is active", () => {
		for (const cmd of [
			"cat file.ts",
			"head -n 20 file.ts",
			"tail -n 20 file.ts",
			"FOO=1 cat file.ts",
			"cd dir && cat file.ts",
		]) {
			const res = checkBashInterception(cmd, ALL_TOOLS);
			expect(res.block, cmd).toBe(true);
			expect(res.suggestedTool).toBe("read");
		}
	});

	it("allows piped downstream stages and tail -f", () => {
		for (const cmd of ["git diff | head -n 20", "npm test | grep FAIL", "ls | cat", "tail -f app.log"]) {
			expect(checkBashInterception(cmd, ALL_TOOLS).block, cmd).toBe(false);
		}
	});

	it("blocks grep/find/in-place edit/write redirection when target tools are active", () => {
		expect(checkBashInterception("rg foo src/", ALL_TOOLS)).toMatchObject({ block: true, suggestedTool: "grep" });
		expect(checkBashInterception("grep -rn foo .", ALL_TOOLS)).toMatchObject({ block: true, suggestedTool: "grep" });
		expect(checkBashInterception("find . -name '*.ts'", ALL_TOOLS)).toMatchObject({
			block: true,
			suggestedTool: "find",
		});
		expect(checkBashInterception("sed -i 's/a/b/' file.ts", ALL_TOOLS)).toMatchObject({
			block: true,
			suggestedTool: "edit",
		});
		expect(checkBashInterception("perl -pi -e 's/a/b/' file.ts", ALL_TOOLS)).toMatchObject({
			block: true,
			suggestedTool: "edit",
		});
		expect(checkBashInterception("echo hi > out.txt", ALL_TOOLS)).toMatchObject({
			block: true,
			suggestedTool: "write",
		});
		expect(checkBashInterception("cat <<EOF > out.txt\nhi\nEOF", ALL_TOOLS)).toMatchObject({
			block: true,
			suggestedTool: "write",
		});
	});

	it("allows /dev/null redirection and commands whose target tool is not active", () => {
		expect(checkBashInterception("echo ok > /dev/null", ALL_TOOLS).block).toBe(false);
		expect(checkBashInterception("cat file.ts", ["bash"]).block).toBe(false);
		expect(checkBashInterception("rg foo", ["read", "edit", "write", "bash"]).block).toBe(false);
	});

	it("falls back to apply_patch when edit is not active", () => {
		const res = checkBashInterception("sed -i 's/a/b/' file.ts", ["read", "apply_patch", "bash"]);
		expect(res).toMatchObject({ block: true, suggestedTool: "apply_patch" });
	});
});

it("allows processing pipelines, heredocs, advanced searches and explicit escape comments", () => {
	for (const cmd of [
		"ssh host <<EOF\ncat /etc/hosts\nEOF",
		"cat package.json | jq .scripts",
		"tail -n 50 build.log | grep error",
		"grep -r foo . | wc -l",
		"find . -name x | xargs rm",
		"find . -name x -delete",
		"find . -name x -exec echo {} \\;",
		"fd --exec echo",
		"fd --changed-within 2d",
		"cat x # argon:allow-bash",
	])
		expect(checkBashInterception(cmd, ALL_TOOLS).block, cmd).toBe(false);
	expect(checkBashInterception("cat x '# argon:allow-bash'", ALL_TOOLS).block).toBe(true);
	expect(checkBashInterception("cat <<'EOF' > out\na\nEOF", ALL_TOOLS).suggestedTool).toBe("write");
	expect(checkBashInterception("cat x", ALL_TOOLS).message).toContain("# argon:allow-bash");
});
