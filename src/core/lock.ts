import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const LOCK_FALLBACK_STALE_MS = 5 * 60 * 1000;
const LOCK_TIMEOUT_MS = 5_000;
const SLEEP_STEP_MS = 25;

function sleepSync(ms: number): void {
	const buf = new SharedArrayBuffer(4);
	const view = new Int32Array(buf);
	Atomics.wait(view, 0, 0, ms);
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		const code = (err as NodeJS.ErrnoException)?.code;
		// EPERM means the process exists under another user/sandbox; ESRCH means it is gone.
		return code === "EPERM";
	}
}

function canReclaimStaleLock(lockDir: string): boolean {
	try {
		const ownerFile = join(lockDir, "owner");
		if (existsSync(ownerFile)) {
			const raw = readFileSync(ownerFile, "utf8").trim().split(/\r?\n/);
			const pid = Number.parseInt(raw[0] ?? "", 10);
			if (Number.isInteger(pid) && pid > 0) {
				// Never steal a lock held by a live process, even during a long recall index run.
				return !isPidAlive(pid);
			}
		}
		const st = statSync(lockDir);
		return Date.now() - st.mtimeMs > LOCK_FALLBACK_STALE_MS;
	} catch {
		// Lock disappeared between EEXIST and inspection; caller can retry immediately.
		return false;
	}
}

/**
 * Lightweight cross-process exclusive lock using atomic mkdir.
 * Reclaims locks only when the recorded owner PID is provably dead (or owner metadata
 * is missing past the fallback staleness window), preventing live-process lock theft.
 */
export function withMemoryLock<T>(lockDir: string, fn: () => T, timeoutMs = LOCK_TIMEOUT_MS): T {
	mkdirSync(dirname(lockDir), { recursive: true });
	const deadline = Date.now() + Math.max(50, timeoutMs);
	let acquired = false;

	while (!acquired) {
		try {
			mkdirSync(lockDir);
			writeFileSync(join(lockDir, "owner"), `${process.pid}\n${Date.now()}\n`, "utf8");
			acquired = true;
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw err;
			if (canReclaimStaleLock(lockDir)) {
				try {
					rmSync(lockDir, { recursive: true, force: true });
				} catch {
					// Another waiter may have already reclaimed it.
				}
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`无法获取记忆目录写入锁（${lockDir}），可能有另一个进程正在写入，请稍后重试。`);
			}
			sleepSync(SLEEP_STEP_MS);
		}
	}

	try {
		return fn();
	} finally {
		try {
			rmSync(lockDir, { recursive: true, force: true });
		} catch {
			// Best effort cleanup
		}
	}
}

export function setFileReadOnly(filePath: string): void {
	if (!existsSync(filePath)) return;
	try {
		chmodSync(filePath, 0o444);
	} catch {
		// Ignore permission errors on filesystems that don't support POSIX modes
	}
}

export function setFileWritable(filePath: string): void {
	if (!existsSync(filePath)) return;
	try {
		chmodSync(filePath, 0o644);
	} catch {
		// Ignore permission errors on filesystems that don't support POSIX modes
	}
}

export function lockFilesReadOnly(files: readonly string[]): string[] {
	const locked: string[] = [];
	for (const f of files) {
		if (!existsSync(f)) continue;
		setFileReadOnly(f);
		locked.push(f);
	}
	return locked;
}

export function unlockFilesWritable(files: readonly string[]): string[] {
	const unlocked: string[] = [];
	for (const f of files) {
		if (!existsSync(f)) continue;
		setFileWritable(f);
		unlocked.push(f);
	}
	return unlocked;
}

/**
 * Atomic file write via temp file + rename in the same directory.
 * Optionally marks the destination file read-only (0444) to deter direct edits bypassing clue.
 */
export function atomicWriteFileSync(targetPath: string, content: string, opts?: { readOnly?: boolean }): void {
	mkdirSync(dirname(targetPath), { recursive: true });
	const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
	writeFileSync(tmpPath, content, "utf8");
	if (existsSync(targetPath)) {
		// Ensure replacement works cleanly on platforms where overwriting a read-only target fails
		setFileWritable(targetPath);
	}
	renameSync(tmpPath, targetPath);
	if (opts?.readOnly) {
		setFileReadOnly(targetPath);
	}
}
