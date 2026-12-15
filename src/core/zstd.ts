import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const zstdDecompressSync = (data: Uint8Array): Uint8Array => {
	if (typeof Bun !== "undefined") {
		const bun = Bun as unknown as { zstdDecompressSync(input: Uint8Array): Uint8Array };
		return bun.zstdDecompressSync(data);
	}
	const zlib = require("node:zlib") as { zstdDecompressSync?: (input: Uint8Array) => Uint8Array };
	if (typeof zlib.zstdDecompressSync !== "function") {
		throw new Error("clue requires Node.js ^22.19 or >=23.8 for Zstandard transcript support.");
	}
	return zlib.zstdDecompressSync(data);
};

export { zstdDecompressSync };
