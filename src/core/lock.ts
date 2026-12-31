import {
	chmodSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { hostname, uptime } from "node:os";
import { dirname, join } from "node:path";
import { t } from "./i18n.ts";

const LOCK_OWNER_GRACE_MS = 2_500;
const LOCK_FALLBACK_STALE_MS = 5 * 60 * 1000;
const LOCK_TIMEOUT_MS = 5_000;

interface LockOwnerMeta {
	pid: number;
	hostname?: string;
	bootTimeSec?: number;
	startedAt: number;
	nonce?: string;
}

function currentHostBootTimeSec(): number {
	return Math.round((Date.now() - uptime() * 1000) / 1000);
}

function makeNonce(): string {
	return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function sleepSync(ms: number): void {
	const buf = new SharedArrayBuffer(4);
	const view = new Int32Array(buf);
	Atomics.wait(view, 0, 0, Math.max(1, Math.floor(ms)));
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

function readOwnerMeta(lockDir: string): LockOwnerMeta | null {
	const ownerFile = join(lockDir, "owner");
	if (!existsSync(ownerFile)) return null;
	try {
		const raw = readFileSync(ownerFile, "utf8").trim();
		if (!raw) return null;
		if (raw.startsWith("{")) {
			const parsed = JSON.parse(raw) as Partial<LockOwnerMeta>;
			if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
				return {
					pid: parsed.pid,
					hostname: typeof parsed.hostname === "string" ? parsed.hostname : undefined,
					bootTimeSec: typeof parsed.bootTimeSec === "number" ? parsed.bootTimeSec : undefined,
					startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
					nonce: typeof parsed.nonce === "string" ? parsed.nonce : undefined,
				};
			}
			return null;
		}
		// Backward compatibility with legacy plain-text `pid\nstartedAt` owner files.
		const lines = raw.split(/\r?\n/);
		const pid = Number.parseInt(lines[0] ?? "", 10);
		const startedAt = Number.parseInt(lines[1] ?? "0", 10);
		if (Number.isInteger(pid) && pid > 0) {
			return { pid, startedAt: Number.isFinite(startedAt) ? startedAt : 0 };
		}
		return null;
	} catch {
		return null;
	}
}

function writeOwnerMetaAtomic(lockDir: string, meta: LockOwnerMeta): void {
	const ownerFile = join(lockDir, "owner");
	const tmpOwner = join(lockDir, `owner.tmp.${process.pid}.${meta.nonce ?? "0"}`);
	const payload = `${JSON.stringify(meta)}\n`;
	const fd = openSync(tmpOwner, "w");
	try {
		writeSync(fd, payload, 0, "utf8");
	} finally {
		closeSync(fd);
	}
	renameWithRetry(tmpOwner, ownerFile);
}

function canReclaimStaleLock(lockDir: string): boolean {
	try {
		const meta = readOwnerMeta(lockDir);
		if (meta) {
			const curHost = hostname();
			if (meta.hostname && meta.hostname === curHost && typeof meta.bootTimeSec === "number") {
				if (Math.abs(currentHostBootTimeSec() - meta.bootTimeSec) > 5) {
					// Host rebooted since lock was acquired; PID may have been recycled.
					return true;
				}
			}
			// Never steal a lock held by a provably live process on this boot.
			return !isPidAlive(meta.pid);
		}
		// Owner file missing: allow a short grace window for atomic owner rename, then reclaim crash leftovers.
		const st = statSync(lockDir);
		const age = Date.now() - st.mtimeMs;
		return age > LOCK_OWNER_GRACE_MS || age > LOCK_FALLBACK_STALE_MS;
	} catch {
		// Lock disappeared between EEXIST and inspection; caller can retry immediately.
		return false;
	}
}

/**
 * Atomically quarantine a stale lock directory via rename before deleting it.
 * Prevents the TOCTOU double-waiter race where Waiter B deletes Waiter A's newly acquired lock.
 */
function quarantineAndRemoveLock(lockDir: string): void {
	const quarantined = `${lockDir}.stale.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
	try {
		renameSync(lockDir, quarantined);
	} catch {
		// Another waiter already reclaimed or released the lock.
		return;
	}
	try {
		rmSync(quarantined, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup of quarantined dir.
	}
}

function renameWithRetry(tmpPath: string, targetPath: string): void {
	const maxAttempts = 5;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		try {
			renameSync(tmpPath, targetPath);
			return;
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
			if (!retryable || attempt === maxAttempts - 1) throw err;
			// Windows Defender / indexers can briefly hold handles on temp/target files.
			sleepSync(15 * (attempt + 1) + Math.floor(Math.random() * 15));
		}
	}
}

/**
 * Hardened cross-process exclusive lock using atomic `mkdir` + atomic owner metadata +
 * quarantine-rename stale reclamation + nonce-checked unlock.
 */
export function withMemoryLock<T>(lockDir: string, fn: () => T, timeoutMs = LOCK_TIMEOUT_MS): T {
	mkdirSync(dirname(lockDir), { recursive: true });
	const deadline = Date.now() + Math.max(50, timeoutMs);
	const nonce = makeNonce();
	let acquired = false;
	let backoffMs = 10;

	while (!acquired) {
		try {
			mkdirSync(lockDir);
			try {
				writeOwnerMetaAtomic(lockDir, {
					pid: process.pid,
					hostname: hostname(),
					bootTimeSec: currentHostBootTimeSec(),
					startedAt: Date.now(),
					nonce,
				});
			} catch (err) {
				try {
					rmSync(lockDir, { recursive: true, force: true });
				} catch {
					// ignore
				}
				throw err;
			}
			acquired = true;
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw err;
			if (canReclaimStaleLock(lockDir)) {
				quarantineAndRemoveLock(lockDir);
				backoffMs = 10;
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(
					t(
						`无法获取记忆目录写入锁（${lockDir}），可能有另一个进程正在写入，请稍后重试。`,
						`Could not acquire the memory directory write lock (${lockDir}); another process may be writing. Try again later.`,
					),
				);
			}
			const jitter = Math.floor(Math.random() * 15);
			const remaining = Math.max(1, deadline - Date.now());
			sleepSync(Math.min(remaining, backoffMs + jitter));
			backoffMs = Math.min(50, backoffMs * 2);
		}
	}

	try {
		return fn();
	} finally {
		// Verify we still own the lock (matching nonce) before releasing.
		try {
			const meta = readOwnerMeta(lockDir);
			if (!meta || !meta.nonce || meta.nonce === nonce) {
				quarantineAndRemoveLock(lockDir);
			}
		} catch {
			// Best-effort cleanup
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
 * Crash-durable atomic file write via temp file + fsync + retryable rename in the same directory.
 * Cleans up temp files on failure and optionally marks the destination read-only (0444).
 */
export function atomicWriteFileSync(targetPath: string, content: string, opts?: { readOnly?: boolean }): void {
	mkdirSync(dirname(targetPath), { recursive: true });
	const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
	const existed = existsSync(targetPath);
	let unlockedTarget = false;

	try {
		const fd = openSync(tmpPath, "w");
		try {
			writeSync(fd, content, 0, "utf8");
			try {
				fsyncSync(fd);
			} catch {
				// Some virtual/network filesystems do not support fsync on regular files
			}
		} finally {
			closeSync(fd);
		}
		if (existed) {
			// Ensure replacement works cleanly on platforms where overwriting a read-only target fails
			setFileWritable(targetPath);
			unlockedTarget = true;
		}
		renameWithRetry(tmpPath, targetPath);
		if (opts?.readOnly) {
			setFileReadOnly(targetPath);
		}
	} catch (err) {
		try {
			if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
		} catch {
			// best effort
		}
		if (unlockedTarget && opts?.readOnly && existsSync(targetPath)) {
			setFileReadOnly(targetPath);
		}
		throw err;
	}
}
