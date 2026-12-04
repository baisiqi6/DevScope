"use client";

import React, { useState, type FormEvent } from "react";
import Link from "next/link";
import { Github } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { authErrorMessage, startGitHubOAuth, type AuthSession } from "@/lib/auth";

export function LoginView({ mode = "invite-beta", authenticated = false }: {
  mode?: AuthSession["mode"];
  authenticated?: boolean;
}) {
  const [inviteToken, setInviteToken] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canEnter = mode === "single-user" || authenticated;

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      const authorizeUrl = await startGitHubOAuth(inviteToken.trim() || undefined);
      window.location.assign(authorizeUrl);
    } catch (cause) {
      setError(authErrorMessage(cause, "OAUTH_START_FAILED"));
      setPending(false);
    }
  }

  return (
    <main className="mx-auto w-full max-w-md px-4 py-16 sm:py-24">
      <Card className="command-surface">
        <CardHeader>
          <p className="command-kicker">DevScope 内测</p>
          <h1 className="text-2xl font-semibold tracking-tight">登录研究终端</h1>
          <CardDescription>
            {mode === "single-user" ? "当前为单用户模式，无需登录。"
              : authenticated ? "你已登录，可以返回研究终端。"
              : "使用 GitHub 账号继续。"}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {canEnter ? (
            <Button asChild><Link href="/">返回首页</Link></Button>
          ) : (
            <form onSubmit={signIn} className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <label className="text-sm font-medium" htmlFor="invite-token">邀请码（可选）</label>
                <Input
                  id="invite-token"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  aria-describedby="invite-help"
                  value={inviteToken}
                  disabled={pending}
                  onChange={(event) => setInviteToken(event.target.value)}
                />
                <p id="invite-help" className="text-sm text-muted-foreground">
                  首次加入内测请填写邀请码；已注册用户可直接登录。
                </p>
              </div>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <Button type="submit" disabled={pending}>
                <Github aria-hidden="true" />
                {pending ? "正在打开 GitHub…" : "使用 GitHub 登录"}
              </Button>
            </form>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
