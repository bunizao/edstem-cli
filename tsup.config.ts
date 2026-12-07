import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    edstem: "src/cli-bin.ts",
    "edstem-mcp": "src/mcp-bin.ts",
  },
  format: ["esm"],
  target: "node20",
  platform: "node",
  bundle: true,
  minify: true,
  noExternal: ["@bunizao/cli-kit"],
  clean: true,
  sourcemap: false,
  dts: false,
  splitting: true,
  banner: {
    js: "#!/usr/bin/env node",
  },
  outExtension: () => ({ js: ".js" }),
  outDir: "dist",
});
