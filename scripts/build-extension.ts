import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const generated = join(root, "dist", "generated");
mkdirSync(generated, { recursive: true });
const template = readFileSync(join(root, "src", "adapters", "templates", "pi-extension.ts.tmpl"), "utf8");
const entry = template
	.replaceAll("__CLUE_CORE__", JSON.stringify(relative(generated, join(root, "src", "core", "index.ts")).replaceAll("\\", "/")))
	.replaceAll("__CLUE_RECALL__", JSON.stringify(relative(generated, join(root, "src", "recall", "index.ts")).replaceAll("\\", "/")))
	.replaceAll("__CLUE_HOME__", JSON.stringify("__CLUE_INSTALL_HOME__"))
	.replaceAll("__HARNESS__", "__CLUE_INSTALL_HARNESS__");
const entryPath = join(generated, "extension-entry.ts");
writeFileSync(entryPath, entry);
const extensionPath = join(generated, "clue-extension.js");
const result = await Bun.build({
	entrypoints: [entryPath],
	target: "node",
	outdir: generated,
	naming: { entry: "clue-extension.js" },
});
if (!result.success) {
	for (const log of result.logs) console.error(log);
	process.exit(1);
}
copyFileSync(extensionPath, join(generated, "clue-extension.txt"));
console.log(`Built ${extensionPath}`);
