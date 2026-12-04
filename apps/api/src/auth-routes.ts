import {
  AuthStoreError,
  DEFAULT_OAUTH_STATE_TTL_MS,
  completeGitHubOAuthLogin,
  consumeOAuthState,
  createOAuthState,
  extractPersonalAccessTokenPrefix,
  recordAuditEvent,
  resolveActivePersonalAccessToken,
  resolveActiveSession,
  revokeSessionByToken,
  upsertGitHubCredential,
  verifySecretTokenHash,
  type Db,
} from "@devscope/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ExternalServicesOverrides, PatPrincipal, RotatedSession, SessionPrincipal } from "./context";
import type { RateLimitConfig } from "./rate-limit";

export interface GitHubOAuthProvider {
  /** Builds GitHub's authorization URL using code_challenge_method=S256. */
  buildAuthorizeUrl(input: {
    state: string;
    codeChallenge: string;
    redirectUri: string;
    scope: string;
  }): string;
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<{ accessToken: string; grantedScope: string }>;
  fetchViewer(input: { accessToken: string }): Promise<{
    id: string | number;
    login: string;
    name?: string | null;
    email?: string | null;
  }>;
}

export interface InviteBetaOptions {
  db: Db;
  origin: string;
  sessionPepper: string;
  oauthCallbackUrl: string;
  oauthProvider: GitHubOAuthProvider;
  allowedScopes?: string[];
  cookieSecure?: boolean;
  now?: () => Date;
  credentialEncryptionKey?: string | Buffer;
  rateLimits?: Partial<RateLimitConfig>;
  externalServices?: ExternalServicesOverrides;
}

export type InviteBetaConfig = InviteBetaOptions & Required<Pick<InviteBetaOptions, "allowedScopes" | "cookieSecure" | "now">>;

const bindingCookie = "devscope_oauth_bind";
const sessionCookie = "devscope_session";
const csrfCookie = "devscope_csrf";
const oauthPath = "/api/auth/oauth";
const startBody = z.object({ inviteToken: z.string().optional() }).default({});
const callbackQuery = z.object({ code: z.string().min(1), state: z.string().min(1) });

function readCookie(req: FastifyRequest, name: string): string | undefined {
  const prefix = name + "=";
  const matches = req.headers.cookie?.split(";").map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(prefix));
  if (matches?.length !== 1) return undefined;

  const token = matches[0].slice(prefix.length);
  return token.length >= 32 && token.length <= 128 && /^[a-z0-9_-]+$/i.test(token) ? token : undefined;
}

function hasSessionCookie(req: FastifyRequest): boolean {
  return readCookie(req, sessionCookie) !== undefined;
}

export function hasSessionCookieHeader(req: FastifyRequest): boolean {
  return /(?:^|;)\s*devscope_session=/.test(req.headers.cookie ?? "");
}

export function hasAuthorizationHeader(req: FastifyRequest): boolean {
  return req.headers.authorization !== undefined;
}

export function hasMixedCredentials(req: FastifyRequest): boolean {
  return hasSessionCookieHeader(req) && hasAuthorizationHeader(req);
}

export function readBearerPatToken(req: FastifyRequest): string | undefined {
  const authorization = req.headers.authorization;
  return typeof authorization === "string"
    ? /^Bearer\s+(dsk_[a-z0-9_-]{32,128})$/i.exec(authorization)?.[1]
    : undefined;
}

export function hasSupportedCredential(req: FastifyRequest): boolean {
  return !hasMixedCredentials(req) && (hasSessionCookie(req) || readBearerPatToken(req) !== undefined);
}

function cookie(name: string, value: string, config: InviteBetaConfig, maxAge: number): string {
  const path = name === bindingCookie ? oauthPath : "/";
  return [
    name + "=" + value,
    "Path=" + path,
    "Max-Age=" + maxAge,
    "SameSite=Lax",
    ...(name === csrfCookie ? [] : ["HttpOnly"]),
    ...(config.cookieSecure ? ["Secure"] : []),
  ].join("; ");
}

export function setSessionCookies(reply: FastifyReply, config: InviteBetaConfig, rotated: RotatedSession) {
  const maxAge = Math.floor((rotated.expiresAt.getTime() - rotated.now.getTime()) / 1000);
  reply.header("Set-Cookie", [
    cookie(sessionCookie, rotated.sessionToken, config, maxAge),
    cookie(csrfCookie, rotated.csrfToken, config, maxAge),
  ]);
}

function scopes(value: string): string[] {
  return [...new Set(value.toLowerCase().split(/[\s,]+/).filter(Boolean))];
}

/** Resolve cookie identity without extending a session during authorization checks. */
async function readRequestSession(req: FastifyRequest, config: InviteBetaConfig) {
  const sessionToken = readCookie(req, sessionCookie);
  if (!sessionToken) return null;
  const active = await resolveActiveSession(config.db, {
    pepper: config.sessionPepper,
    sessionToken,
    now: config.now(),
    touch: false,
  });
  if (!active) return null;

  const principal: SessionPrincipal = {
    kind: "user",
    authMethod: "session",
    userId: active.user.id,
    role: active.user.role,
    name: active.user.name,
    sessionId: active.session.id,
    csrfTokenHash: active.session.csrfTokenHash,
  };
  return { principal, sessionToken };
}

async function touchRequestSession(config: InviteBetaConfig, sessionToken: string) {
  await resolveActiveSession(config.db, {
    pepper: config.sessionPepper,
    sessionToken,
    now: config.now(),
    touch: true,
  }).catch(() => undefined);
}

type ActiveRequestPrincipal =
  | { ok: true; principal: SessionPrincipal; sessionToken: string }
  | { ok: true; principal: PatPrincipal; patToken: string };

export async function readRequestPrincipal(
  req: FastifyRequest,
  config: InviteBetaConfig,
): Promise<ActiveRequestPrincipal | { ok: false; status: 401 }> {
  const unauthorized = { ok: false, status: 401 } as const;
  if (hasMixedCredentials(req)) return unauthorized;

  const token = readBearerPatToken(req);
  if (token === undefined) {
    const active = await readRequestSession(req, config);
    return active ? { ok: true, ...active } : unauthorized;
  }

  const now = config.now();
  const active = await resolveActivePersonalAccessToken(config.db, {
    pepper: config.sessionPepper, token, now, touch: false,
  });
  if (!active) {
    const tokenPrefix = extractPersonalAccessTokenPrefix(token);
    await recordAuditEvent(config.db, {
      actorKind: "anonymous",
      action: "pat.auth_failed",
      outcome: "failed",
      targetType: "pat",
      targetId: tokenPrefix,
      metadata: { tokenPrefix, method: req.method, path: req.url.split("?")[0] },
      now,
    }).catch(() => undefined);
    return unauthorized;
  }

  return {
    ok: true,
    principal: {
      kind: "user",
      authMethod: "pat",
      userId: active.user.id,
      role: active.user.role,
      name: active.user.name,
      patId: active.pat.id,
      patScope: active.pat.scope,
    },
    patToken: token,
  };
}

export async function touchRequestPrincipal(config: InviteBetaConfig, resolved: ActiveRequestPrincipal) {
  if ("sessionToken" in resolved) {
    await touchRequestSession(config, resolved.sessionToken);
  } else {
    await resolveActivePersonalAccessToken(config.db, {
      pepper: config.sessionPepper, token: resolved.patToken, now: config.now(), touch: true,
    }).catch(() => undefined);
  }
}

export async function recordPatScopeDenied(
  config: InviteBetaConfig,
  principal: PatPrincipal,
  req: FastifyRequest,
  reason: "session_required" | "write_scope_required",
) {
  await recordAuditEvent(config.db, {
    actorUserId: principal.userId,
    actorKind: principal.role === "admin" ? "admin" : "user",
    action: "pat.scope_denied",
    outcome: "denied",
    targetType: "pat",
    targetId: String(principal.patId),
    metadata: { reason, method: req.method, path: req.url.split("?")[0] },
    now: config.now(),
  }).catch(() => undefined);
}

export function hasClaimedRequestUserId(req: FastifyRequest): boolean {
  return Object.hasOwn(req.headers, "x-user-id") || Object.hasOwn(req.query as object, "userId");
}

export function isAuthorizedWrite(req: FastifyRequest, config: InviteBetaConfig, principal: SessionPrincipal): boolean {
  const csrfToken = req.headers["x-csrf-token"];
  return req.headers.origin === config.origin && typeof csrfToken === "string" &&
    verifySecretTokenHash(csrfToken, principal.csrfTokenHash, config.sessionPepper);
}

function requireMethod(method: "GET" | "POST") {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method !== method) {
      await reply.header("Allow", method).code(405).send({ error: "METHOD_NOT_ALLOWED" });
    }
  };
}

export const inviteBetaReadPreflight = [
  requireMethod("GET"),
  async (req: FastifyRequest, reply: FastifyReply) => {
    if (!hasSupportedCredential(req)) {
      await reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
    } else if (hasClaimedRequestUserId(req)) {
      await reply.code(403).send({ error: "FORBIDDEN" });
    }
  },
];

export function registerAuthRoutes(app: FastifyInstance, config: InviteBetaConfig) {
  const { db, sessionPepper: pepper, oauthProvider, oauthCallbackUrl, now } = config;
  const requestedScope = config.allowedScopes.join(" ");
  const allowedScopeSet = new Set(scopes(requestedScope));
  const clearBinding = cookie(bindingCookie, "", config, 0);

  app.all(oauthPath + "/start", {
    onRequest: [requireMethod("POST"), async (req, reply) => {
      if (req.headers.origin !== config.origin) {
        await reply.code(403).send({ error: "ORIGIN_FORBIDDEN" });
        return;
      }
      const query = req.query as Record<string, unknown>;
      if (Object.hasOwn(query, "invite") || Object.hasOwn(query, "inviteToken")) {
        await reply.code(400).send({ error: "INVITE_IN_QUERY" });
      }
    }],
  }, async (req, reply) => {
    const body = startBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "INVALID_REQUEST" });
    try {
      const state = await createOAuthState(db, { pepper, inviteToken: body.data.inviteToken, now: now() });
      const authorizeUrl = oauthProvider.buildAuthorizeUrl({
        state: state.state,
        codeChallenge: state.pkceCodeChallenge,
        redirectUri: oauthCallbackUrl,
        scope: requestedScope,
      });
      const params = new URL(authorizeUrl).searchParams;
      if (params.get("code_challenge_method") !== "S256" ||
          params.get("code_challenge") !== state.pkceCodeChallenge) {
        return reply.code(500).send({ error: "OAUTH_START_FAILED" });
      }
      return reply
        .header("Set-Cookie", cookie(bindingCookie, state.browserBindingToken, config, DEFAULT_OAUTH_STATE_TTL_MS / 1000))
        .send({ authorizeUrl, state: state.state });
    } catch (error) {
      if (error instanceof AuthStoreError && error.code === "INVITE_INVALID") {
        return reply.code(400).send({ error: error.code });
      }
      return reply.code(500).send({ error: "OAUTH_START_FAILED" });
    }
  });

  app.all(oauthPath + "/callback", { onRequest: requireMethod("GET") }, async (req, reply) => {
    reply.header("Set-Cookie", clearBinding).header("Referrer-Policy", "no-referrer");
    const query = callbackQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: "INVALID_CALLBACK" });
    const browserBindingToken = readCookie(req, bindingCookie);
    if (!browserBindingToken) return reply.code(401).send({ error: "INVALID_OAUTH_STATE" });

    let completingLogin = false;
    try {
      const { code, state } = query.data;
      const consumed = await consumeOAuthState(db, { pepper, state, browserBindingToken, now: now() });
      if (!consumed) return reply.code(401).send({ error: "INVALID_OAUTH_STATE" });

      const { accessToken, grantedScope } = await oauthProvider.exchangeCode({
        code,
        codeVerifier: consumed.pkceCodeVerifier,
        redirectUri: oauthCallbackUrl,
      });
      if (!accessToken) return reply.code(401).send({ error: "OAUTH_LOGIN_FAILED" });
      const grantedScopes = scopes(grantedScope);
      if (grantedScopes.some((scope) => !allowedScopeSet.has(scope))) {
        return reply.code(403).send({ error: "OAUTH_SCOPE_FORBIDDEN" });
      }

      const viewer = await oauthProvider.fetchViewer({ accessToken });
      const providerSubject = typeof viewer.id === "number" && Number.isSafeInteger(viewer.id) && viewer.id > 0
        ? String(viewer.id)
        : viewer.id;
      if (typeof providerSubject !== "string" || !providerSubject.trim()) {
        return reply.code(401).send({ error: "OAUTH_LOGIN_FAILED" });
      }
      const loginAt = now();
      completingLogin = true;
      const loginInput = {
        pepper,
        providerSubject,
        providerLogin: viewer.login,
        displayName: viewer.name ?? undefined,
        email: viewer.email?.trim() || null,
        grantedScopes: grantedScopes.join(" "),
        inviteTokenHash: consumed.inviteTokenHash,
        previousSessionToken: readCookie(req, sessionCookie),
        now: loginAt,
      };
      const encryptionKey = config.credentialEncryptionKey;
      const { user, session, sessionToken, csrfToken } = encryptionKey === undefined
        ? await completeGitHubOAuthLogin(db, loginInput)
        : await db.transaction(async (tx) => {
            const login = await completeGitHubOAuthLogin(tx as unknown as Db, loginInput);
            await upsertGitHubCredential(tx, {
              userId: login.user.id, providerSubject, accessToken,
              grantedScopes: loginInput.grantedScopes, encryptionKey, now: loginAt,
            });
            return login;
          }, { isolationLevel: "read committed" });
      setSessionCookies(reply, config, { sessionToken, csrfToken, expiresAt: session.expiresAt, now: loginAt });
      return reply.send({ authenticated: true, user: { id: user.id, role: user.role, name: user.name }, csrfToken });
    } catch (error) {
      if (completingLogin && error instanceof AuthStoreError &&
          (error.code.startsWith("INVITE_") || error.code === "ACCOUNT_INACTIVE")) {
        return reply.code(403).send({ error: error.code });
      }
      return reply.code(401).send({ error: "OAUTH_LOGIN_FAILED" });
    }
  });

  app.all("/api/auth/me", { onRequest: inviteBetaReadPreflight }, async (req, reply) => {
    const active = await readRequestPrincipal(req, config);
    if (!active.ok) return reply.code(active.status).send({ error: "AUTHENTICATION_REQUIRED" });

    const { userId: id, role, name } = active.principal;
    return reply.send({ authenticated: true, user: { id, role, name } });
  });

  app.all("/api/auth/logout", {
    onRequest: [requireMethod("POST"), async (req, reply) => {
      if (!hasSupportedCredential(req)) {
        await reply.code(401).send({ error: "AUTHENTICATION_REQUIRED" });
      }
    }],
  }, async (req, reply) => {
    const active = await readRequestPrincipal(req, config);
    if (!active.ok) return reply.code(active.status).send({ error: "AUTHENTICATION_REQUIRED" });
    if ("patToken" in active) {
      await recordPatScopeDenied(config, active.principal, req, "session_required");
      return reply.code(403).send({ error: "SESSION_REQUIRED" });
    }
    if (!isAuthorizedWrite(req, config, active.principal)) {
      return reply.code(403).send({ error: "WRITE_FORBIDDEN" });
    }
    await revokeSessionByToken(db, { pepper, sessionToken: active.sessionToken, now: now() });
    return reply.header("Set-Cookie", [cookie(sessionCookie, "", config, 0), cookie(csrfCookie, "", config, 0)])
      .send({ ok: true });
  });
}
