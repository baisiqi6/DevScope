"use client";

import React, {
  createContext, Fragment, useCallback, useContext, useEffect, useRef, useState, type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { LoginView } from "@/components/login-view";
import { Button } from "@/components/ui/button";
import {
  authErrorMessage, clearUserWorkflowSessionStorage, fetchAuthSession, logoutSession, type AuthSession, type AuthUser,
} from "@/lib/auth";

interface AuthContextValue {
  status: "loading" | "ready" | "error";
  mode: AuthSession["mode"] | null;
  authenticated: boolean;
  user: AuthUser | null;
  error: string | null;
  refresh: (options?: { notifyOtherTabs?: boolean }) => Promise<AuthSession>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);
const sessionChannelName = "devscope:auth-session";

type SessionState =
  | { status: "loading"; session: null; error: null }
  | { status: "ready"; session: AuthSession; error: null }
  | { status: "error"; session: null; error: string };

export function AuthProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<SessionState>({ status: "loading", session: null, error: null });
  const requestVersion = useRef(0);
  const probePending = useRef(false);
  const currentSession = useRef<AuthSession | null>(null);
  const sessionChannel = useRef<BroadcastChannel | null>(null);

  const verifySession = useCallback(async (blockBusiness: boolean) => {
    const version = ++requestVersion.current;
    probePending.current = true;
    if (blockBusiness) setState({ status: "loading", session: null, error: null });
    try {
      const session = await fetchAuthSession();
      if (version === requestVersion.current) {
        const current = currentSession.current;
        if (current && (current.mode !== session.mode || current.user?.id !== session.user?.id ||
            current.user?.role !== session.user?.role)) {
          queryClient.clear();
          clearUserWorkflowSessionStorage();
        }
        currentSession.current = session;
        setState({ status: "ready", session, error: null });
      }
      return session;
    } catch (error) {
      if (version === requestVersion.current) {
        queryClient.clear();
        clearUserWorkflowSessionStorage();
        currentSession.current = null;
        setState({ status: "error", session: null, error: authErrorMessage(error, "AUTH_SESSION_FAILED") });
      }
      throw error;
    } finally {
      if (version === requestVersion.current) probePending.current = false;
    }
  }, [queryClient]);

  const refresh = useCallback((options?: { notifyOtherTabs?: boolean }) => {
    if (options?.notifyOtherTabs) sessionChannel.current?.postMessage("changed");
    return verifySession(true);
  }, [verifySession]);

  useEffect(() => {
    void verifySession(true).catch(() => {});

    // Each tab clears its own caches when the shared session changes.
    function onSessionChange(event: MessageEvent) {
      if (event.data !== "changed" || currentSession.current?.mode === "single-user") return;
      queryClient.clear();
      clearUserWorkflowSessionStorage();
      void verifySession(true).catch(() => {});
    }

    function onFocus() {
      if (currentSession.current?.mode === "invite-beta" && !probePending.current) {
        void verifySession(false).catch(() => {});
      }
    }

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== "undefined") {
        channel = new BroadcastChannel(sessionChannelName);
        sessionChannel.current = channel;
        channel.addEventListener("message", onSessionChange);
      }
    } catch {
      // Some browser contexts disallow channels. Focus still rechecks the session.
    }
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      channel?.close();
      sessionChannel.current = null;
    };
  }, [queryClient, verifySession]);

  const logout = useCallback(async () => {
    await logoutSession();
    requestVersion.current++;
    probePending.current = false;
    queryClient.clear();
    clearUserWorkflowSessionStorage();
    const session = { mode: "invite-beta", authenticated: false, user: null } as const;
    currentSession.current = session;
    setState({ status: "ready", session, error: null });
    sessionChannel.current?.postMessage("changed");
  }, [queryClient]);

  return (
    <AuthContext.Provider value={{
      status: state.status,
      mode: state.session?.mode ?? null,
      authenticated: state.session?.authenticated ?? false,
      user: state.session?.user ?? null,
      error: state.error,
      refresh,
      logout,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error("useAuth must be used within AuthProvider");
  return auth;
}

export function AuthGate({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { status, mode, authenticated, user, error, refresh } = useAuth();

  // Scrub the OAuth parameters without waiting for the initial session probe.
  if (pathname === "/auth/callback" || mode === "single-user") return children;

  if (status === "loading") {
    return <p role="status" className="px-4 py-16 text-center text-sm text-muted-foreground">正在确认登录状态…</p>;
  }

  if (status === "error") {
    return (
      <div className="command-surface mx-4 mt-12 flex max-w-md flex-col items-start gap-4 p-6 sm:mx-auto">
        <p role="alert" className="text-sm text-destructive">{error}</p>
        <Button variant="outline" onClick={() => { void refresh().catch(() => {}); }}>重试</Button>
      </div>
    );
  }

  if (!authenticated && pathname !== "/login") return <LoginView />;
  return <Fragment key={user?.id}>{children}</Fragment>;
}
