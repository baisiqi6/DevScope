import { defineConfig } from "tsup";

const common = {
  format: "esm" as const,
  splitting: false,
  sourcemap: true,
  minify: false,
  target: "node20",
};

export default defineConfig([
  {
    ...common,
    entry: ["src/index.ts"],
    dts: false,
    clean: true,
    banner: { js: "#!/usr/bin/env node" },
  },
  {
    ...common,
    entry: ["src/server.ts"],
    dts: true,
    clean: false,
  },
]);
