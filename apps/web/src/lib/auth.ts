export interface AuthUser {
  id: number;
  role: "member" | "admin";
  name: string | null;
}

export type AuthSession =
  | { mode: "single-user"; authenticated: true; user: null }
  | { mode: "invite-beta"; authenticated: false; user: null }
  | { mode: "invite-beta"; authenticated: true; user: AuthUser };

export class AuthRequestError extends Error {}

export function authErrorMessage(error: unknown, fallback: string): string {
  return error instanceof AuthRequestError ? error.message : formatAuthErrorMessage(fallback);
}

const authErrors: Readonly<Record<string, string>> = {
  INVITE_INVALID: "邀请码无效，请检查后重试。",
  INVITE_EXPIRED: "邀请码已过期，请向管理员索取新的邀请码。",
  INVITE_REVOKED: "邀请码已被吊销，请向管理员索取新的邀请码。",
  INVITE_REQUIRED: "首次加入内测需要邀请码。",
  INVITE_CONSUMED: "邀请码已被使用，请向管理员索取新的邀请码。",
  INVITE_BOUND_MISMATCH: "邀请码已绑定其他 GitHub 账号。",
  ACCOUNT_INACTIVE: "此账号已停用，请联系管理员。",
  OAUTH_SCOPE_FORBIDDEN: "GitHub 返回了超出内测范围的授权，请重新登录。",
  INVALID_OAUTH_STATE: "GitHub 登录已过期或浏览器状态不匹配，请重新登录。",
  INVALID_CALLBACK: "GitHub 回调缺少必要信息，请重新登录。",
  OAUTH_START_FAILED: "暂时无法发起 GitHub 登录，请稍后重试。",
  OAUTH_LOGIN_FAILED: "GitHub 登录失败，请重新登录。",
  GITHUB_CREDENTIAL_REQUIRED: "需要 GitHub 授权，请退出后重新登录。",
  RATE_LIMIT_EXCEEDED: "请求过于频繁，请稍后再试。",
  AUTHENTICATION_REQUIRED: "登录已失效，请重新登录。",
  SESSION_REQUIRED: "此操作需要浏览器登录会话，请重新登录。",
  WRITE_FORBIDDEN: "无法验证本次请求，请刷新页面后重试。",
  ORIGIN_FORBIDDEN: "请从 DevScope 的正确访问地址登录。",
  AUTH_SESSION_FAILED: "暂时无法确认登录状态，请重试。",
};

export function formatAuthErrorMessage(code?: string): string {
  return code && Object.hasOwn(authErrors, code) ? authErrors[code] : "操作未完成，请稍后重试。";
}

export function formatTrpcAuthErrorMessage(code?: string, fallback?: string): string {
  switch (code) {
    case "UNAUTHORIZED": return authErrors.AUTHENTICATION_REQUIRED;
    case "FORBIDDEN": return "你没有权限执行此操作。";
    case "PRECONDITION_FAILED": return authErrors.GITHUB_CREDENTIAL_REQUIRED;
    case "TOO_MANY_REQUESTS": return authErrors.RATE_LIMIT_EXCEEDED;
    default: return fallback || formatAuthErrorMessage();
  }
}

export function clearUserWorkflowSessionStorage(storage?: Pick<Storage, "length" | "key" | "removeItem">): void {
  try {
    const workflowStorage = storage ?? (typeof window === "undefined" ? undefined : window.sessionStorage);
    if (!workflowStorage) return;
    for (let index = workflowStorage.length - 1; index >= 0; index--) {
      const key = workflowStorage.key(index);
      if (key?.startsWith("devscope:workflow:user:")) workflowStorage.removeItem(key);
    }
  } catch {
    // Some browser contexts disallow access to session storage.
  }
}

export function readCsrfTokenFromCookie(cookieHeader?: string): string | null {
  const cookie = cookieHeader ?? (typeof document === "undefined" ? "" : document.cookie);
  const prefix = "devscope_csrf=";
  const matches = cookie.split(";").map((part) => part.trim()).filter((part) => part.startsWith(prefix));
  if (matches.length !== 1) return null;
  try {
    const value = decodeURIComponent(matches[0].slice(prefix.length));
    return /^[\x21-\x7e]+$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

export function buildClientWriteHeaders(base: Record<string, string> = {}): Record<string, string> {
  const csrf = readCsrfTokenFromCookie();
  if (!csrf) return { ...base };
  const headers = Object.fromEntries(Object.entries(base).filter(([name]) => name.toLowerCase() !== "x-csrf-token"));
  return { ...headers, "x-csrf-token": csrf };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function responseError(response: Response, fallback: string): Promise<AuthRequestError> {
  const body: unknown = await response.json().catch(() => null);
  const code = isRecord(body) && typeof body.error === "string" && Object.hasOwn(authErrors, body.error)
    ? body.error
    : response.status === 429 ? "RATE_LIMIT_EXCEEDED" : fallback;
  return new AuthRequestError(formatAuthErrorMessage(code));
}

export async function fetchAuthSession(): Promise<AuthSession> {
  const response = await fetch("/api/auth/me", { credentials: "include", cache: "no-store" });
  if (response.status === 404) return { mode: "single-user", authenticated: true, user: null };
  if (response.status === 401) return { mode: "invite-beta", authenticated: false, user: null };
  if (response.status !== 200) throw await responseError(response, "AUTH_SESSION_FAILED");

  const body: unknown = await response.json();
  const user = isRecord(body) && body.authenticated === true ? body.user : null;
  if (!isRecord(user) || typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id <= 0 ||
      (user.role !== "member" && user.role !== "admin") || (user.name !== null && typeof user.name !== "string")) {
    throw new AuthRequestError(formatAuthErrorMessage("AUTH_SESSION_FAILED"));
  }

  return { mode: "invite-beta", authenticated: true, user: { id: user.id, role: user.role, name: user.name } };
}

export async function startGitHubOAuth(inviteToken?: string): Promise<string> {
  const response = await fetch("/api/auth/oauth/start", {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ inviteToken }),
  });
  if (!response.ok) throw await responseError(response, "OAUTH_START_FAILED");

  const body: unknown = await response.json();
  if (isRecord(body) && typeof body.authorizeUrl === "string") {
    try {
      const url = new URL(body.authorizeUrl);
      if (url.protocol === "https:" || url.protocol === "http:") return url.href;
    } catch {
      // A malformed or relative URL must not be used for navigation.
    }
  }
  throw new AuthRequestError(formatAuthErrorMessage("OAUTH_START_FAILED"));
}

export async function completeGitHubOAuthCallback(code: string, state: string): Promise<void> {
  const params = new URLSearchParams({ code, state });
  const response = await fetch(`/api/auth/oauth/callback?${params}`, {
    credentials: "include",
    cache: "no-store",
  });
  if (!response.ok) throw await responseError(response, "OAUTH_LOGIN_FAILED");
}

export async function logoutSession(): Promise<void> {
  const response = await fetch("/api/auth/logout", {
    method: "POST",
    credentials: "include",
    headers: buildClientWriteHeaders(),
  });
  if (!response.ok && response.status !== 401) throw await responseError(response, "AUTH_SESSION_FAILED");
}
