interface PromiseConstructor {
	withResolvers<T>(): {
		promise: Promise<T>;
		resolve: (value: T | PromiseLike<T>) => void;
		reject: (reason?: unknown) => void;
	};
}

declare module "bun:sqlite" {
	export interface Statement<ReturnType = unknown, ParamsType extends unknown[] = unknown[]> {
		all(...params: ParamsType): ReturnType[];
		get(...params: ParamsType): ReturnType | null;
		run(...params: ParamsType): { changes: number; lastInsertRowid: number | bigint };
	}

	export class Database {
		constructor(filename?: string, options?: { readonly?: boolean; create?: boolean; readwrite?: boolean });
		exec(sql: string): this;
		query<ReturnType = unknown, ParamsType extends unknown[] = unknown[]>(sql: string): Statement<ReturnType, ParamsType>;
		transaction<T extends (...args: any[]) => any>(fn: T): T;
		close(throwOnError?: boolean): void;
	}
}

declare module "bun:test" {
	export function describe(name: string, fn: () => void): void;
	export namespace describe {
		function skipIf(condition: boolean): (name: string, fn: () => void) => void;
	}
	export const test: {
		(name: string, fn: () => void | Promise<void>, timeout?: number): void;
		skip(name: string, fn: () => void | Promise<void>, timeout?: number): void;
	};
	export function beforeEach(fn: () => void | Promise<void>): void;
	export function afterEach(fn: () => void | Promise<void>): void;
	export interface Matchers<T> {
		toBe(expected: unknown): void;
		toEqual(expected: unknown): void;
		toMatchObject(expected: unknown): void;
		toBeTruthy(): void;
		toBeFalsy(): void;
		toBeNull(): void;
		toBeUndefined(): void;
		toHaveLength(expected: number): void;
		toContain(expected: unknown): void;
		toBeGreaterThan(expected: number): void;
		toBeGreaterThanOrEqual(expected: number): void;
		toBeLessThan(expected: number): void;
		toBeLessThanOrEqual(expected: number): void;
		toMatch(expected: RegExp | string): void;
		toThrow(expected?: string): void;
		not: Matchers<T>;
	}
	export function expect<T>(actual: T): Matchers<T>;
}

declare namespace Bun {
	namespace TOML {
		function parse(input: string): unknown;
		function stringify(value: unknown): string;
	}
	function zstdCompressSync(data: Uint8Array): Uint8Array;
	function zstdDecompressSync(data: Uint8Array): Uint8Array;
	function file(path: string): Blob;
	function serve(options: { hostname: string; port: number; fetch(request: Request): Response | Promise<Response> }): {
		port: number;
		stop(closeActiveConnections?: boolean): void;
	};
	function spawn(command: [string, ...string[]], options: {
		env: Record<string, string | undefined>;
		stdout: "pipe";
		stderr: "pipe";
	}): {
		stdout: ReadableStream<Uint8Array>;
		stderr: ReadableStream<Uint8Array>;
		exited: Promise<number>;
	};
}

interface ImportMeta {
	path: string;
	dir: string;
}

declare const process: {
	argv: string[];
	execPath: string;
	env: Record<string, string | undefined>;
	pid: number;
	platform: string;
	arch: string;
	cwd(): string;
	kill(pid: number, signal?: number | string): boolean;
	exit(code?: number): never;
	exitCode?: number;
	stdin: AsyncIterable<Uint8Array | string> & {
		isTTY?: boolean;
		on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
		on(event: "end", listener: () => void): unknown;
		on(event: "error", listener: (error: Error) => void): unknown;
		removeListener<T extends (...args: never[]) => unknown>(event: string, listener: T): unknown;
		pause(): unknown;
		resume(): unknown;
		unref?(): unknown;
	};
	stdout: { write(chunk: string | Uint8Array): boolean; isTTY?: boolean };
};

declare class Buffer extends Uint8Array {
	static alloc(size: number): Buffer;
	static byteLength(data: string | Uint8Array, encoding?: string): number;
	static from(data: string | Uint8Array | ArrayBuffer, encoding?: string): Buffer;
	static concat(list: readonly Uint8Array[]): Buffer;
	static isBuffer(obj: unknown): obj is Buffer;
	indexOf(value: string | number | Uint8Array, byteOffset?: number): number;
	subarray(start?: number, end?: number): Buffer;
	lastIndexOf(value: string | number): number;
	toString(encoding?: string, start?: number, end?: number): string;
}

declare namespace NodeJS {
	interface ErrnoException extends Error {
		code?: string;
	}
}

declare module "node:child_process" {
	export interface ChildProcess {
		stdin: {
			write(chunk: string | Uint8Array): boolean;
			end(): void;
			destroy?(): void;
		} | null;
		stdout: { on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown } | null;
		stderr: { on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown } | null;
		on(event: "close", listener: (code: number | null, signal: string | null) => void): unknown;
		on(event: "error", listener: (error: Error) => void): unknown;
		kill(signal?: string): boolean;
	}
	export function spawn(
		file: string,
		args: readonly string[],
		options: { encoding?: "utf8"; env?: Record<string, string | undefined>; cwd?: string; stdio?: readonly (string | number)[] | "pipe" | "inherit" | "ignore" },
	): ChildProcess;
	export function spawnSync(
		file: string,
		args: readonly string[],
		options: { encoding: "utf8"; env?: Record<string, string | undefined>; input?: string; timeout?: number; cwd?: string },
	): { status: number | null; stdout: string; stderr: string };
	export function execFileSync(
		file: string,
		args?: readonly string[],
		options?: { encoding?: "utf8"; stdio?: unknown; cwd?: string; input?: string; timeout?: number; maxBuffer?: number; env?: Record<string, string | undefined> },
	): string;
}

declare module "node:module" {
	export function createRequire(filename: string | URL): (id: string) => unknown;
}

declare module "node:url" {
	export function pathToFileURL(path: string): { href: string };
	export function fileURLToPath(url: string | URL): string;
}

declare module "*.json" {
	const value: { version: string };
	export default value;
}

declare module "*.md" {
	const content: string;
	export default content;
}

declare module "*.tmpl" {
	const content: string;
	export default content;
}

declare module "node:crypto" {
	export interface Hash {
		update(data: string | Uint8Array): this;
		digest(encoding: "hex"): string;
	}
	export function createHash(algorithm: string): Hash;
}

declare module "node:fs" {
	export interface Stats {
		isFile(): boolean;
		isDirectory(): boolean;
		mtimeMs: number;
		size: number;
		ino: number;
		mode: number;
	}
	export interface Dirent {
		name: string;
		isFile(): boolean;
		isDirectory(): boolean;
	}
	export function existsSync(path: string): boolean;
	export function openSync(path: string, flags: string | number): number;
	export function writeSync(fd: number, data: string, position?: number | null, encoding?: "utf8"): number;
	export function fsyncSync(fd: number): void;
	export function closeSync(fd: number): void;
	export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): number;
	export function fstatSync(fd: number): Stats;
	export function utimesSync(path: string, atime: number | Date, mtime: number | Date): void;
	export function readFileSync(path: string, encoding: "utf8"): string;
	export function readFileSync(path: string): Buffer;
	export function writeFileSync(path: string, data: string | Uint8Array, options?: "utf8" | { encoding?: "utf8"; flag?: "wx" }): void;
	export function appendFileSync(path: string, data: string | Uint8Array): void;
	export function copyFileSync(src: string, dest: string): void;
	export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
	export function mkdtempSync(prefix: string): string;
	export function renameSync(oldPath: string, newPath: string): void;
	export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
	export function readlinkSync(path: string): string;
	export function realpathSync(path: string): string;
	export function symlinkSync(target: string, path: string): void;
	export function statSync(path: string): Stats;
	export function lstatSync(path: string): Stats & { isSymbolicLink(): boolean };
	export function chmodSync(path: string, mode: number): void;
	export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
	export function readdirSync(path: string): string[];
}

declare module "node:os" {
	export function homedir(): string;
	export function tmpdir(): string;
	export function hostname(): string;
	export function uptime(): number;
}

declare module "node:path" {
	export const sep: string;
	export function basename(p: string, ext?: string): string;
	export function dirname(p: string): string;
	export function join(...paths: string[]): string;
	export function resolve(...paths: string[]): string;
	export function isAbsolute(p: string): boolean;
	export const posix: { join(...paths: string[]): string; normalize(p: string): string };
}

declare module "node:zlib" {
	export function gzipSync(buf: Uint8Array | string, options?: { level?: number }): Buffer;
	export function gunzipSync(buf: Uint8Array): Buffer;
	export function zstdCompressSync(buf: Uint8Array): Buffer;
	export function zstdDecompressSync(buf: Uint8Array): Buffer;
}
