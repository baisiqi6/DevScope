import { execFileSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

async function collectThirdPartyLicenses(inputPaths, repoRoot) {
  const seenDirs = new Set();
  const packages = new Map();

  for (const relInput of inputPaths) {
    const absInput = resolve(repoRoot, relInput);
    if (!absInput.includes(`${sep}node_modules${sep}`)) continue;
    let dir = dirname(absInput);
    while (dir.includes("node_modules") && !seenDirs.has(dir)) {
      seenDirs.add(dir);
      try {
        const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
        if (pkg.name && pkg.version) {
          const key = `${pkg.name}@${pkg.version}`;
          if (!packages.has(key)) packages.set(key, { dir, pkg });
          break;
        }
      } catch {
        // Keep walking up to nearest package root.
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  const sections = [];
  for (const key of [...packages.keys()].sort()) {
    const { dir, pkg } = packages.get(key);
    const entries = await readdir(dir);
    const licenseFiles = entries
      .filter((name) => /^(licen[cs]e|notice|copying)(\..+)?$/i.test(name))
      .sort();
    const parts = [];
    for (const file of licenseFiles) {
      parts.push((await readFile(join(dir, file), "utf8")).trim());
    }
    const licenseId = typeof pkg.license === "string" ? pkg.license : pkg.license?.type ?? "UNKNOWN";
    if (parts.length === 0) {
      if (licenseId === "UNKNOWN") {
        throw new Error(`内联第三方依赖缺少许可证声明: ${key}`);
      }
      const author = typeof pkg.author === "string" ? pkg.author : pkg.author?.name ?? "";
      parts.push(`License: ${licenseId}${author ? `\nAuthor: ${author}` : ""}`);
    }
    sections.push(`========================================================================\n${key} (${licenseId})\n========================================================================\n\n${parts.join("\n\n---\n\n")}`);
  }
  return `Third-Party Licenses Bundled in devscope-agent\n\n${sections.join("\n\n")}\n`;
}

const { values } = parseArgs({
  options: {
    version: { type: "string", default: "0.0.1" },
    "out-dir": { type: "string", default: ".artifacts/agent-release" },
  },
});
const { version } = values;
if (version.match(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)?.[0] !== version) {
  throw new Error("--version 必须为 x.y.z 或 x.y.z-prerelease");
}
const outDir = resolve(values["out-dir"]);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));

// 通过 CLI 的 tsup 定位 pnpm 已安装的 esbuild。
const cliRequire = createRequire(join(repoRoot, "apps/cli/package.json"));
const { build } = createRequire(cliRequire.resolve("tsup"))("esbuild");
const bin = { devscope: "./bin/devscope.mjs", "devscope-mcp": "./bin/devscope-mcp.mjs" };

const stagingDir = await mkdtemp(join(tmpdir(), "devscope-agent-pack-"));
try {
  const packageDir = join(stagingDir, "package");
  const { metafile } = await build({
    absWorkingDir: repoRoot,
    entryPoints: {
      devscope: "apps/cli/src/index.ts",
      "devscope-mcp": "apps/mcp/src/index.ts",
    },
    alias: {
      "@devscope/client": join(repoRoot, "packages/client/src/index.ts"),
      "@devscope/shared": join(repoRoot, "packages/shared/src/index.ts"),
    },
    outdir: join(packageDir, "bin"),
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    metafile: true,
    define: { __DEVSCOPE_AGENT_VERSION__: JSON.stringify(version) },
    banner: {
      js: '#!/usr/bin/env node\nimport { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);',
    },
  });
  for (const output of Object.values(metafile.outputs)) {
    for (const { path } of output.imports) {
      if (!isBuiltin(path)) {
        throw new Error(`发布入口含有未内联的导入: ${path}`);
      }
    }
  }
  for (const executable of Object.values(bin)) {
    await chmod(join(packageDir, executable), 0o755);
  }

  await copyFile(join(repoRoot, "LICENSE"), join(packageDir, "LICENSE"));
  await copyFile(join(repoRoot, "NOTICE"), join(packageDir, "NOTICE"));
  const thirdPartyLicenses = await collectThirdPartyLicenses(Object.keys(metafile.inputs), repoRoot);
  await writeFile(join(packageDir, "THIRD_PARTY_LICENSES.txt"), thirdPartyLicenses);

  await writeFile(
    join(packageDir, "package.json"),
    JSON.stringify({
      name: "devscope-agent",
      version,
      license: "SEE LICENSE IN LICENSE",
      type: "module",
      engines: { node: ">=20.0.0" },
      bin,
      files: ["bin", "README.md", "LICENSE", "NOTICE", "THIRD_PARTY_LICENSES.txt"],
    }, null, 2) + "\n",
  );
  await writeFile(
    join(packageDir, "README.md"),
    "# DevScope Agent\n\n需要 Node.js 20 或更新版本。安装后可使用 `devscope` CLI 和 `devscope-mcp` stdio Server。\n\n[连接配置与命令说明](https://github.com/baisiqi6/DevScope/blob/main/docs/AGENT_INTERFACES.md)\n",
  );

  const [{ filename }] = JSON.parse(execFileSync(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--cache", join(stagingDir, "npm-cache")],
    { cwd: packageDir, encoding: "utf8" },
  ));
  await mkdir(outDir, { recursive: true });
  const tarball = join(outDir, "devscope-agent.tgz");
  await copyFile(join(packageDir, filename), tarball);
  console.log(`已打包 devscope-agent ${version} → ${tarball}`);
} finally {
  await rm(stagingDir, { recursive: true, force: true });
}
