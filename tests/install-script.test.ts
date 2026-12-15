import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const INSTALLER = resolve(import.meta.dir, "..", "install", "install.sh");
const VERSION = "v0.1.0";

interface FixtureOptions {
	checksum?: "valid" | "invalid";
}

interface InstallerFixture {
	root: string;
	home: string;
	release: string;
	server: ReturnType<typeof Bun.serve>;
	marker: string;
}

interface InstallerResult {
	status: number;
	stdout: string;
	stderr: string;
}

function makeFixture(options: FixtureOptions = {}): InstallerFixture {
	if (process.platform === "win32") throw new Error("POSIX installer fixture requires a POSIX host");
	const root = mkdtempSync(join(tmpdir(), "clue installer 用户 "));
	const home = join(root, "home dir");
	const release = join(root, "release");
	const stage = join(root, "stage");
	mkdirSync(home, { recursive: true });
	mkdirSync(release, { recursive: true });
	mkdirSync(stage, { recursive: true });
	const executable = join(stage, "clue");
	writeFileSync(executable, `#!/bin/sh
if [ "$1" = "version" ]; then
  printf 'clue 0.1.0\\n'
  exit 0
fi
if [ "$1" = "setup" ]; then
  printf '%s\\n' "$*" >> "$CLUE_TEST_MARKER"
  exit "\${CLUE_TEST_SETUP_EXIT:-0}"
fi
exit 2
`);
	chmodSync(executable, 0o755);
	const assetOs = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
	const assetArch = process.arch === "arm64" ? "arm64" : "x64";
	const assetName = `clue_0.1.0_${assetOs}_${assetArch}.tar.gz`;
	const archive = join(release, assetName);
	execFileSync("tar", ["-czf", archive, "-C", stage, "clue"]);
	const digest = execFileSync("shasum", ["-a", "256", archive], { encoding: "utf8" }).split(" ")[0]!;
	writeFileSync(join(release, "SHA256SUMS"), `${options.checksum === "invalid" ? "0".repeat(64) : digest}  ${assetName}\n`);
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
		const name = new URL(request.url).pathname.split("/").pop() ?? "";
		return existsSync(join(release, name)) ? new Response(Bun.file(join(release, name))) : new Response("not found", { status: 404 });
	} });
	return { root, home, release, server, marker: join(root, "setup.log") };
}

async function runInstaller(fixture: InstallerFixture, setupExit = 0): Promise<InstallerResult> {
	const child = Bun.spawn(["sh", INSTALLER], {
		env: {
			...process.env,
			HOME: fixture.home,
			SHELL: "/bin/bash",
			CLUE_VERSION: VERSION,
			CLUE_RELEASE_BASE_URL: `http://127.0.0.1:${fixture.server.port}`,
			CLUE_TEST_MARKER: fixture.marker,
			CLUE_TEST_SETUP_EXIT: String(setupExit),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, status] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { status, stdout, stderr };
}

describe.skipIf(process.platform === "win32")("one-command POSIX installer", () => {
	test("installs, runs setup, persists PATH once, and is idempotent", async () => {
		const fixture = makeFixture();
		try {
			const first = await runInstaller(fixture);
			expect(first.status).toBe(0);
			const link = join(fixture.home, ".local", "bin", "clue");
			const target = join(fixture.home, ".local", "share", "clue", VERSION, "clue");
			expect(existsSync(target)).toBe(true);
			expect(readlinkSync(link)).toBe(target);
			expect(readFileSync(join(fixture.home, ".bashrc"), "utf8").match(/export PATH=/g)).toHaveLength(1);
			expect(readFileSync(fixture.marker, "utf8").trim().split("\n").every(line => line.startsWith("setup --bin "))).toBe(true);

			const second = await runInstaller(fixture);
			expect(second.status).toBe(0);
			expect(readFileSync(join(fixture.home, ".bashrc"), "utf8").match(/export PATH=/g)).toHaveLength(1);
			expect(readFileSync(fixture.marker, "utf8").trim().split("\n")).toHaveLength(2);
		} finally {
			fixture.server.stop(true);
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	test("checksum failure installs nothing", async () => {
		const fixture = makeFixture({ checksum: "invalid" });
		try {
			const result = await runInstaller(fixture);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("checksum verification failed");
			expect(existsSync(join(fixture.home, ".local", "bin", "clue"))).toBe(false);
			expect(existsSync(fixture.marker)).toBe(false);
		} finally {
			fixture.server.stop(true);
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	test("setup failure keeps a working activation and reports incomplete onboarding", async () => {
		const fixture = makeFixture();
		try {
			const result = await runInstaller(fixture, 1);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("setup is incomplete");
			expect(existsSync(join(fixture.home, ".local", "bin", "clue"))).toBe(true);
			expect(existsSync(fixture.marker)).toBe(true);
		} finally {
			fixture.server.stop(true);
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	test("setup failure preserves the previous managed activation", async () => {
		const fixture = makeFixture();
		try {
			const first = await runInstaller(fixture);
			expect(first.status).toBe(0);
			const link = join(fixture.home, ".local", "bin", "clue");
			const oldTarget = readlinkSync(link);
			const failed = await runInstaller(fixture, 1);
			expect(failed.status).toBe(1);
			expect(failed.stderr).toContain("setup is incomplete");
			expect(readlinkSync(link)).toBe(oldTarget);
		} finally {
			fixture.server.stop(true);
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});

	test("does not overwrite an unmanaged command", async () => {
		const fixture = makeFixture();
		try {
			const link = join(fixture.home, ".local", "bin", "clue");
			mkdirSync(join(fixture.home, ".local", "bin"), { recursive: true });
			writeFileSync(link, "user command\n");
			const result = await runInstaller(fixture);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("not managed by clue");
			expect(readFileSync(link, "utf8")).toBe("user command\n");
			expect(existsSync(fixture.marker)).toBe(false);
		} finally {
			fixture.server.stop(true);
			rmSync(fixture.root, { recursive: true, force: true });
		}
	});
});
