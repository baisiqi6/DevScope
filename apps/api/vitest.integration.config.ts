import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

const dbSetup = resolve(__dirname, "../../packages/db/src/test-integration");

export default defineConfig({
  envDir: false,
  plugins: [tsconfigPaths()],
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/*.integration.test.ts"],
    pool: "forks",
    poolOptions: { forks: { singleFork: true } },
    globalSetup: [resolve(dbSetup, "global-setup.ts")],
    setupFiles: [resolve(dbSetup, "setup-file.ts")],
    testTimeout: 30_000,
    hookTimeout: 120_000,
    teardownTimeout: 60_000,
  },
});
