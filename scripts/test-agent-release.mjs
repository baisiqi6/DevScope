import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    tarball: { type: "string" },
    "expected-version": { type: "string" },
  },
});
const { tarball, "expected-version": requestedVersion } = values;
if (tarball !== undefined || requestedVersion !== undefined) {
  if (!tarball || !requestedVersion ||
    requestedVersion.match(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)?.[0] !== requestedVersion) {
    throw new Error("用法: test-agent-release.mjs [--tarball <path> --expected-version <semver>]");
  }
}
const expectedVersion = requestedVersion ?? "0.0.1-smoke";
const workDir = await mkdtemp(join(tmpdir(), "devscope-agent-smoke-"));
const prefix = join(workDir, "install");
const binDir = join(prefix, "node_modules", ".bin");
const runOptions = {
  cwd: tmpdir(),
  env: { PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(":") },
  timeout: 10_000,
  encoding: "utf8",
};

async function checkMcp() {
  const child = spawn(join(binDir, "devscope-mcp"), [], {
    ...runOptions,
    stdio: ["pipe", "pipe", "pipe"],
    killSignal: "SIGKILL",
  });
  const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  const lines = createInterface({ input: child.stdout });
  const responses = lines[Symbol.asyncIterator]();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", () => lines.close());

  function send(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  async function receive(id) {
    const { value, done } = await responses.next();
    assert.ok(!done, `MCP 未返回响应 ID ${id}（进程已退出或超时）\n${stderr}`);
    const { jsonrpc, id: responseId, result, error } = JSON.parse(value);
    assert.equal(jsonrpc, "2.0");
    assert.equal(responseId, id);
    assert.equal(error, undefined, `MCP 请求失败: ${JSON.stringify(error)}`);
    return result;
  }

  try {
    await once(child, "spawn");
    const protocolVersion = "2025-11-25";
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "devscope-agent-smoke", version: "1.0.0" },
      },
    });
    const initialized = await receive(1);
    assert.equal(initialized.protocolVersion, protocolVersion);
    assert.equal(initialized.serverInfo.name, "devscope");
    assert.equal(initialized.serverInfo.version, expectedVersion);

    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    const { tools } = await receive(2);
    const names = new Set(tools.map(({ name }) => name));
    assert.ok(names.size >= 30, `MCP 工具数量不足: ${names.size}`);
    for (const name of [
      "devscope_health",
      "devscope_list_repositories",
      "devscope_semantic_search",
      "devscope_list_groups",
      "devscope_list_external_resources",
    ]) {
      assert.ok(names.has(name), `MCP 缺少工具: ${name}`);
    }

    child.stdin.end();
    const { code, signal } = await closed;
    assert.equal(code, 0, `MCP 退出失败（${signal ?? code}）\n${stderr}`);
    assert.equal(stderr, "", "MCP 冒烟时 stderr 应为空");
    console.log(`MCP stdio 握手通过（devscope ${expectedVersion}，${names.size} 个工具）`);
  } finally {
    lines.close();
    child.kill("SIGKILL");
    await closed;
  }
}

try {
  let archive;
  if (tarball) {
    archive = resolve(tarball);
  } else {
    execFileSync(process.execPath, [
      fileURLToPath(new URL("./pack-agent-release.mjs", import.meta.url)),
      "--version", expectedVersion, "--out-dir", workDir,
    ], { stdio: "inherit" });
    archive = join(workDir, "devscope-agent.tgz");
  }

  await mkdir(prefix);
  execFileSync("npm", [
    "install", "--prefix", prefix, "--no-audit", "--no-fund", "--offline",
    "--cache", join(workDir, "npm-cache"), archive,
  ], { cwd: workDir, stdio: "inherit" });
  const installedPkgDir = join(prefix, "node_modules", "devscope-agent");
  const manifest = JSON.parse(await readFile(join(installedPkgDir, "package.json"), "utf8"));
  assert.equal(manifest.name, "devscope-agent");
  assert.equal(manifest.version, expectedVersion);
  assert.equal(manifest.license, "SEE LICENSE IN LICENSE");
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    assert.equal(manifest[field], undefined, `发布包含有运行时依赖字段: ${field}`);
  }
  const licenseText = await readFile(join(installedPkgDir, "LICENSE"), "utf8");
  assert.ok(licenseText.includes("MIT + NO CLAUDE License (MITNC-1.0)"), "发布包缺少根目录 LICENSE");
  const noticeText = await readFile(join(installedPkgDir, "NOTICE"), "utf8");
  assert.ok(noticeText.includes("DevScope"), "发布包缺少根目录 NOTICE");
  const thirdPartyText = await readFile(join(installedPkgDir, "THIRD_PARTY_LICENSES.txt"), "utf8");
  for (const bundledPkg of ["@modelcontextprotocol/sdk@", "@trpc/client@", "zod@"]) {
    assert.ok(thirdPartyText.includes(bundledPkg), `THIRD_PARTY_LICENSES.txt 缺少内联依赖声明: ${bundledPkg}`);
  }

  const cli = join(binDir, "devscope");
  assert.equal(execFileSync(cli, ["--version"], runOptions), `${expectedVersion}\n`);
  const help = execFileSync(cli, ["--help"], runOptions);
  for (const entry of [
    "DEVSCOPE_TOKEN", "devscope health", "devscope repo list", "devscope search",
    "devscope group list", "devscope resource list", "devscope analyze start",
  ]) {
    assert.ok(help.includes(entry), `CLI 帮助缺少: ${entry}`);
  }
  console.log(`洁净离线安装成功，CLI --version（${expectedVersion}）和 --help 通过`);
  await checkMcp();
} finally {
  await rm(workDir, { recursive: true, force: true });
}
