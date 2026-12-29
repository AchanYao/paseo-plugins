#!/usr/bin/env node
// Dev-only reproducibility script for parse5.bundle.js. Runtime code imports the checked-in
// bundle only: no installed parser dependency and no network access are required to run Folio.
//
// Pin/update: parse5@7.3.0 + entities@6.0.1 (exact devDependency in package-lock.json).
// Usage (from plugins/folio, after `npm ci`):
//   node server/html-parser/build-parse5-bundle.mjs
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const parse5Entry = fileURLToPath(import.meta.resolve("parse5"));
const entitiesEntry = fileURLToPath(import.meta.resolve("entities"));
const parse5Dir = path.resolve(path.dirname(parse5Entry), "..");
const entitiesDir = path.resolve(path.dirname(entitiesEntry), "../..");
const parse5Pkg = JSON.parse(await readFile(path.join(parse5Dir, "package.json"), "utf8"));
const entitiesPkg = JSON.parse(await readFile(path.join(entitiesDir, "package.json"), "utf8"));

const { rolldown } = await import("rolldown");
const bundle = await rolldown({ input: parse5Entry });
const { output } = await bundle.generate({ format: "esm" });
await bundle.close();
const code = output[0].code;

const header = [
  "// GENERATED FILE - DO NOT EDIT BY HAND.",
  `// parse5@${parse5Pkg.version} (MIT, see LICENSE.parse5.txt) + entities@${entitiesPkg.version} (BSD-2-Clause, see LICENSE.entities.txt).`,
  "// Reproduce from plugins/folio with: node server/html-parser/build-parse5-bundle.mjs",
  "",
].join("\n");

await writeFile(path.join(here, "parse5.bundle.js"), `${header}${code}`, "utf8");
process.stdout.write(`wrote parse5.bundle.js (${Buffer.byteLength(header + code)} bytes)\n`);
