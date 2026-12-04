import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { AuthGate, AuthProvider } from "./auth-provider";

const { usePathname } = vi.hoisted(() => ({ usePathname: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname }));

function renderGate(path: string, children: React.ReactNode) {
  usePathname.mockReturnValue(path);
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <AuthProvider><AuthGate>{children}</AuthGate></AuthProvider>
    </QueryClientProvider>,
  );
}

describe("登录门控", () => {
  it("确认会话前不会渲染业务组件", () => {
    const BusinessPage = vi.fn(() => <p>业务页面</p>);
    const html = renderGate("/settings", <BusinessPage />);
    expect(html).toContain("正在确认登录状态");
    expect(BusinessPage).not.toHaveBeenCalled();
  });

  it("会话探测期间也允许 OAuth 回调处理一次性凭据", () => {
    const html = renderGate("/auth/callback", <p>回调处理中</p>);
    expect(html).toContain("回调处理中");
  });
});

describe("内测登录", () => {
  it("展示可选邀请码、说明与 GitHub 登录入口", async () => {
    const { LoginView } = await import("./login-view");
    const html = renderToStaticMarkup(<LoginView />);
    expect(html).toContain('for="invite-token"');
    expect(html).toContain('id="invite-token"');
    expect(html).toContain("首次加入内测请填写邀请码");
    expect(html).toContain("已注册用户可直接登录");
    expect(html).toContain("使用 GitHub 登录");
    expect(html).not.toMatch(/<input[^>]+\srequired/);
  });

  it.each([
    ["single-user", "当前为单用户模式，无需登录"],
    ["invite-beta", "你已登录"],
  ] as const)("%s 已放行时可返回首页，不再渲染登录表单", async (mode, text) => {
    const { LoginView } = await import("./login-view");
    const html = renderToStaticMarkup(<LoginView mode={mode} authenticated />);
    expect(html).toContain(text);
    expect(html).toContain('href="/"');
    expect(html).not.toContain('id="invite-token"');
  });
});
