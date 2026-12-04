import { afterEach, expect, it, vi } from "vitest";
import { GitHubClient } from "./github-client";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([
  [undefined, undefined],
  ["  ", undefined],
  ["  explicit-token  ", "Bearer explicit-token"],
])("uses only the explicit GitHub token with fallback disabled (%s)", async (token, authorization) => {
  vi.stubEnv("GITHUB_TOKEN", "server-token");
  const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal("fetch", fetch);

  await new GitHubClient(token, { allowEnvFallback: false }).getSbom("owner/repo");

  const [, request] = fetch.mock.calls[0];
  expect(new Headers(request.headers).get("authorization")).toBe(authorization ?? null);
});

it.each([
  [true, true],
  [false, false],
  [undefined, undefined],
  ["false", undefined],
])("maps GitHub repository visibility %s to %s", async (visibility, expected) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ id: 1, owner: { login: "owner" }, private: visibility }),
  }));

  const repo = await new GitHubClient(undefined, { allowEnvFallback: false }).getRepository("owner", "repo");

  expect(repo.isPrivate).toBe(expected);
});
