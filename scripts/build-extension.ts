import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const generated = join(root, "dist", "generated");
mkdirSync(generated, { recursive: true });
const template = readFileSync(join(root, "src", "adapters", "templates", "pi-extension.ts.tmpl"), "utf8");
const coreImport = JSON.stringify(relative(generated, join(root, "src", "core", "index.ts")).replaceAll("\\", "/"));
const recallImport = JSON.stringify(relative(generated, join(root, "src", "recall", "index.ts")).replaceAll("\\", "/"));

async function buildExtension(harness: "pi" | "omp"): Promise<string> {
	const entry = template
		.replaceAll("__CLUE_CORE__", coreImport)
		.replaceAll("__CLUE_RECALL__", recallImport)
		.replaceAll("__CLUE_HOME__", JSON.stringify("__CLUE_INSTALL_HOME__"))
		.replaceAll("__CLUE_PI_TUI_IMPORT__", harness === "pi" ? '() => import("@earendil-works/pi-tui")' : "undefined")
		.replaceAll("__HARNESS__", harness);
	const entryPath = join(generated, `extension-entry-${harness}.ts`);
	writeFileSync(entryPath, entry);
	const extensionPath = join(generated, `clue-extension-${harness}.js`);
	const result = await Bun.build({
		entrypoints: [entryPath],
		target: "node",
		outdir: generated,
		naming: { entry: `clue-extension-${harness}.js` },
		...(harness === "pi" ? { external: ["@earendil-works/pi-tui"] } : {}),
	});
	if (!result.success) {
		for (const log of result.logs) console.error(log);
		process.exit(1);
	}
	return readFileSync(extensionPath, "utf8");
}

const extensions = {
	pi: await buildExtension("pi"),
	omp: await buildExtension("omp"),
};
const extensionPath = join(generated, "clue-extension.txt");
writeFileSync(extensionPath, JSON.stringify(extensions));
console.log(`Built ${extensionPath}`);
