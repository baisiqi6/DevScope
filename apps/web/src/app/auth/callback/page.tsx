"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/auth-provider";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { authErrorMessage, completeGitHubOAuthCallback, formatAuthErrorMessage } from "@/lib/auth";

export default function AuthCallbackPage() {
  const router = useRouter();
  const { refresh } = useAuth();
  const started = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const query = new URLSearchParams(window.location.search);
    const code = query.get("code");
    const state = query.get("state");
    window.history.replaceState({}, "", "/auth/callback");

    if (!code || !state) {
      setError(query.get("error") === "access_denied"
        ? "GitHub 授权已取消，可以返回登录页重试。"
        : formatAuthErrorMessage("INVALID_CALLBACK"));
      return;
    }

    void (async () => {
      try {
        await completeGitHubOAuthCallback(code, state);
        const session = await refresh({ notifyOtherTabs: true });
        if (session.mode !== "invite-beta" || !session.authenticated) {
          setError(formatAuthErrorMessage("AUTHENTICATION_REQUIRED"));
          return;
        }
        router.replace("/");
      } catch (cause) {
        setError(authErrorMessage(cause, "OAUTH_LOGIN_FAILED"));
      }
    })();
  }, [refresh, router]);

  return (
    <main className="mx-auto w-full max-w-md px-4 py-16 sm:py-24">
      <Card className="command-surface">
        <CardHeader>
          <p className="command-kicker">DevScope 内测</p>
          <h1 className="text-2xl font-semibold tracking-tight">GitHub 登录</h1>
        </CardHeader>
        <CardContent className="flex flex-col items-start gap-4">
          {error ? (
            <>
              <p role="alert" className="text-sm text-destructive">{error}</p>
              <Button asChild variant="outline"><Link href="/login">返回登录</Link></Button>
            </>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">正在完成 GitHub 登录…</p>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
