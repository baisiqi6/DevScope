"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { KeyRound, LogOut, Menu, X } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { AmbientToggle } from "@/components/ambient-toggle";
import { Navigation } from "@/components/navigation";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { authErrorMessage } from "@/lib/auth";
import { cn } from "@/lib/utils";

export function AppHeader() {
  const pathname = usePathname();
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const { mode, authenticated, user, logout } = useAuth();
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const account = mode === "invite-beta" && authenticated ? user : null;
  const showNavigation = mode === "single-user" || Boolean(account);

  async function signOut() {
    setLoggingOut(true);
    setLogoutError(null);
    try {
      await logout();
      setIsMenuOpen(false);
    } catch (error) {
      setLogoutError(authErrorMessage(error, "AUTH_SESSION_FAILED"));
    } finally {
      setLoggingOut(false);
    }
  }

  useEffect(() => {
    setIsMenuOpen(false);
  }, [pathname]);

  return (
    <>
      <a
        href="#main-content"
        className="sr-only z-[60] rounded-md bg-background px-3 py-2 text-sm font-medium focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:outline-none focus:ring-2 focus:ring-ring"
      >
        跳到主要内容
      </a>
      <header className="sticky top-0 z-50 border-b border-border/80 bg-background/95 supports-[backdrop-filter]:bg-background/90 supports-[backdrop-filter]:backdrop-blur-sm">
        <div className={cn(
          "container mx-auto flex min-h-16 items-center justify-between gap-4 px-4",
          account && "max-sm:flex-wrap max-sm:gap-y-0 max-sm:py-2",
        )}>
          <Link
            href="/"
            aria-label="DevScope 仓库列表"
            onClick={() => setIsMenuOpen(false)}
            className="inline-flex min-h-10 shrink-0 items-center gap-2 rounded-md text-lg font-semibold tracking-tight text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            <span className="relative flex h-8 w-8 items-center justify-center rounded-md border border-primary/45 bg-primary/10 text-sm font-bold text-primary">
              <span aria-hidden="true">DS</span>
              <span className="absolute -right-1 -top-1 h-2 w-2 rounded-full border border-background bg-signal shadow-[0_0_10px_oklch(var(--signal)/0.7)]" />
            </span>
            <span className="flex items-center gap-2">
              <span>DevScope</span>
              <span className="hidden rounded border border-border/80 px-1.5 py-0.5 text-[10px] font-semibold tracking-[0.12em] text-muted-foreground lg:inline-flex">
                研究终端
              </span>
            </span>
          </Link>

          {showNavigation && <Navigation className={account ? "hidden 2xl:flex" : "hidden md:flex"} />}

          <div className={cn("flex items-center gap-1", account && "max-sm:ml-auto max-sm:flex-wrap max-sm:justify-end")}>
            {account && (
              <>
                <div className="flex min-w-0 items-center gap-1.5 px-1 text-sm">
                  <span className="max-w-24 truncate sm:max-w-36" title={account.name ?? undefined}>{account.name || "GitHub 用户"}</span>
                  {account.role === "admin" && (
                    <span className="rounded border border-primary/30 px-1.5 text-xs text-primary">Admin</span>
                  )}
                </div>
                <Button asChild variant="ghost" size="sm">
                  <Link href="/settings" aria-label="账号与令牌">
                    <KeyRound aria-hidden="true" />
                    <span className="hidden sm:inline">账号与令牌</span>
                  </Link>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={loggingOut ? "正在退出" : "退出"}
                  disabled={loggingOut}
                  onClick={() => void signOut()}
                >
                  <LogOut aria-hidden="true" />
                  <span className="hidden sm:inline">{loggingOut ? "正在退出…" : "退出"}</span>
                </Button>
              </>
            )}
            {showNavigation && <AmbientToggle />}
            <ThemeToggle />
            {showNavigation && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={account ? "2xl:hidden" : "md:hidden"}
                aria-label={isMenuOpen ? "收起导航" : "展开导航"}
                aria-controls="mobile-navigation"
                aria-expanded={isMenuOpen}
                onClick={() => setIsMenuOpen((open) => !open)}
              >
                {isMenuOpen ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
              </Button>
            )}
          </div>
        </div>

        {account && logoutError && (
          <p role="alert" className="container mx-auto px-4 pb-2 text-right text-sm text-destructive">{logoutError}</p>
        )}
        {showNavigation && isMenuOpen && (
          <div id="mobile-navigation" className={cn(
            "border-t border-border/80 bg-background px-4 py-3",
            account ? "2xl:hidden" : "md:hidden",
          )}>
            <Navigation mobile />
          </div>
        )}
      </header>
    </>
  );
}
