import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");

function sandbox() {
	const root = mkdtempSync(join(tmpdir(), "clue-setup-test-"));
	const home = join(root, "home");
	const memory = join(root, "memory");
	mkdirSync(home, { recursive: true });
	return { root, home, memory };
}

function runSetupCli(root: string, home: string, memory: string, args: string[] = [], path?: string) {
	return spawnSync(process.execPath, [CLI, "setup", ...args], {
		encoding: "utf8",
		timeout: 30000,
		env: { ...process.env, HOME: home, USERPROFILE: home, CLUE_HOME: memory, ...(path ? { PATH: path } : {}) },
	});
}

describe("clue setup onboarding", () => {
	test("dry-run is read-only and emits one JSON report", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".claude"));
			const result = runSetupCli(root, home, memory, ["--dry-run", "--json"]);
			expect(result.status).toBe(0);
			const report = JSON.parse(result.stdout);
			expect(report.ok).toBe(true);
			expect(report.dryRun).toBe(true);
			expect(report.adapters.map((item: { harness: string }) => item.harness)).toEqual(["claude"]);
			expect(existsSync(memory)).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("sets up every detected tool, preserves private config, and is idempotent", () => {
		const { root, home, memory } = sandbox();
		try {
			for (const dir of [".claude", ".codex", ".gemini", ".omp", ".pi", ".config/opencode", ".hermes"]) {
				mkdirSync(join(home, dir), { recursive: true });
			}
			const first = runSetupCli(root, home, memory, ["--json"]);
			expect(first.status).toBe(0);
			const report = JSON.parse(first.stdout);
			expect(report.ok).toBe(true);
			expect(report.adapters).toHaveLength(7);
			expect(report.adapters.find((item: { harness: string }) => item.harness === "hermes").status).toBe("manual");
			expect(report.storage.status).toBe("verified");
			expect(report.index.status).toBe("applied");
			expect(existsSync(join(home, ".omp", "agent", "extensions", "clue-memory.ts"))).toBe(true);
			expect(existsSync(join(home, ".pi", "agent", "extensions", "clue-memory.ts"))).toBe(true);
			const tracked = execFileSync("git", ["-C", memory, "ls-files"], { encoding: "utf8" }).trim().split("\n").sort();
			expect(tracked).toEqual([".gitignore", "briefs.json", "memories.jsonl"]);

			writeFileSync(join(memory, "clue.config.json"), '{"limits":{"bootCoreChars":1800}}\n');
			const second = runSetupCli(root, home, memory, ["--json"]);
			expect(second.status).toBe(0);
			expect(JSON.parse(second.stdout).ok).toBe(true);
			expect(execFileSync("git", ["-C", memory, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim()).toBe("1");
			expect(execFileSync("git", ["-C", memory, "ls-files"], { encoding: "utf8" })).not.toContain("clue.config.json");
			expect(readFileSync(join(memory, "clue.config.json"), "utf8")).toContain("1800");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("installs without harnesses but strict mode reports the missing tools", () => {
		const { root, home, memory } = sandbox();
		try {
			const result = runSetupCli(root, home, memory, ["--json"]);
			expect(result.status).toBe(0);
			const report = JSON.parse(result.stdout);
			expect(report.ok).toBe(true);
			expect(report.adapters).toEqual([]);
			expect(existsSync(join(memory, ".git", "HEAD"))).toBe(true);

			const strict = runSetupCli(root, home, memory, ["--strict", "--json"]);
			expect(strict.status).toBe(1);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("preflight failure causes zero writes and strict mode rejects manual steps", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(memory, { recursive: true });
			writeFileSync(join(memory, "memories.jsonl"), "{broken json\n");
			mkdirSync(join(home, ".claude"));
			const failed = runSetupCli(root, home, memory, ["--json"]);
			expect(failed.status).toBe(1);
			const report = JSON.parse(failed.stdout);
			expect(report.preflight.ok).toBe(false);
			expect(report.storage.status).toBe("skipped");
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
			expect(existsSync(join(memory, ".git"))).toBe(false);

			const strictRoot = mkdtempSync(join(tmpdir(), "clue-setup-strict-"));
			try {
				const strictHome = join(strictRoot, "home");
				mkdirSync(join(strictHome, ".hermes"), { recursive: true });
				const strict = runSetupCli(strictRoot, strictHome, join(strictRoot, "memory"), ["--strict", "--json"]);
				expect(strict.status).toBe(1);
				const strictReport = JSON.parse(strict.stdout);
				expect(strictReport.adapters[0].status).toBe("manual");
				expect(strictReport.ok).toBe(false);
			} finally {
				rmSync(strictRoot, { recursive: true, force: true });
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("strict dry-run respects already-wired Hermes and rejects duplicate extensions", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".hermes"), { recursive: true });
			writeFileSync(join(home, ".hermes", "config.yaml"), 'memory_enabled: false\nhooks:\n  pre_llm_call:\n    - command: "clue hook prompt --harness hermes"\n');
			const wired = runSetupCli(root, home, memory, ["--strict", "--dry-run", "--json"]);
			expect(wired.status).toBe(0);
			expect(JSON.parse(wired.stdout).adapters[0].status).toBe("planned");

			const piDir = join(home, ".pi", "agent", "extensions");
			mkdirSync(piDir, { recursive: true });
			writeFileSync(join(piDir, "clue-memory.ts"), "// generated\n");
			writeFileSync(join(piDir, "other-clue.ts"), "import { buildBootSnapshot } from 'clue';\n");
			const duplicate = runSetupCli(root, home, memory, ["--dry-run", "--json"]);
			expect(duplicate.status).toBe(1);
			expect(JSON.parse(duplicate.stdout).adapters.find((item: { harness: string }) => item.harness === "pi").status).toBe("failed");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("unreadable memory paths produce a JSON failure report", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(memory, "memories.jsonl"), { recursive: true });
			mkdirSync(join(home, ".claude"));
			const result = runSetupCli(root, home, memory, ["--json"]);
			expect(result.status).toBe(1);
			const report = JSON.parse(result.stdout);
			expect(report.preflight.ok).toBe(false);
			expect(report.storage.status).toBe("skipped");
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("missing Git fails before creating memory or adapter files", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(join(home, ".claude"));
			const result = runSetupCli(root, home, memory, ["--json"], "/nonexistent");
			expect(result.status).toBe(1);
			const report = JSON.parse(result.stdout);
			expect(report.preflight.errors.join(" ")).toContain("Git");
			expect(existsSync(memory)).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	test("legacy stores require explicit migration instead of silent setup changes", () => {
		const { root, home, memory } = sandbox();
		try {
			mkdirSync(memory, { recursive: true });
			writeFileSync(join(memory, "PROFILE.md"), "# Preferences\n- Keep replies concise.\n");
			mkdirSync(join(home, ".claude"));
			const result = runSetupCli(root, home, memory, ["--json"]);
			expect(result.status).toBe(1);
			const report = JSON.parse(result.stdout);
			expect(report.preflight.errors.join(" ")).toContain("clue migrate");
			expect(existsSync(join(memory, "memories.jsonl"))).toBe(false);
			expect(existsSync(join(home, ".claude", "settings.json"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
});
