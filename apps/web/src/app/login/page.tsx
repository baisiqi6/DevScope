"use client";

import { useAuth } from "@/components/auth-provider";
import { LoginView } from "@/components/login-view";

export default function LoginPage() {
  const { mode, authenticated } = useAuth();
  return <LoginView mode={mode ?? undefined} authenticated={authenticated} />;
}
