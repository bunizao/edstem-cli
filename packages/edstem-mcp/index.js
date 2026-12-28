#!/usr/bin/env node
// Runs the edstem-mcp server that ships inside edstem-cli.
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const manifestPath = createRequire(import.meta.url).resolve("edstem-cli/package.json");
const { default: manifest } = await import(pathToFileURL(manifestPath).href, { with: { type: "json" } });
const args = process.argv.slice(2);
const bin = join(dirname(manifestPath), manifest.bin["edstem-mcp"]);
process.argv = [process.execPath, bin, ...args];
await import(pathToFileURL(bin).href);
