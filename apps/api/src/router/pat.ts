import {
  createPersonalAccessToken,
  listPersonalAccessTokens,
  revokePersonalAccessToken,
  rotatePersonalAccessToken,
  type PersonalAccessToken,
} from "@devscope/db";
import { z } from "zod";
import { rethrowDomainError } from "../domain-error";
import { router, sessionOnlyProcedure } from "../trpc";

const patLabel = z.string().trim().min(1).max(80);
const patScope = z.enum(["read", "write"]);
const patTtlMs = z.number().int().positive().optional();
const tokenId = z.number().int().positive();

function serializePat(pat: Omit<PersonalAccessToken, "tokenHash" | "userId">) {
  return {
    id: pat.id,
    tokenPrefix: pat.tokenPrefix,
    label: pat.label,
    scope: pat.scope,
    createdAt: pat.createdAt.toISOString(),
    expiresAt: pat.expiresAt.toISOString(),
    revokedAt: pat.revokedAt?.toISOString() ?? null,
    lastUsedAt: pat.lastUsedAt?.toISOString() ?? null,
    rotatedFromId: pat.rotatedFromId,
  };
}

export const personalAccessTokenRouter = router({
  create: sessionOnlyProcedure
    .input(z.object({ label: patLabel, scope: patScope.default("read"), ttlMs: patTtlMs }))
    .mutation(async ({ ctx, input }) => {
      const { pat, token } = await createPersonalAccessToken(ctx.db, {
        ...input,
        pepper: ctx.sessionPepper,
        userId: ctx.principal.userId,
        now: ctx.now?.(),
      }).catch(rethrowDomainError);
      return { pat: serializePat(pat), token };
    }),

  list: sessionOnlyProcedure.query(async ({ ctx }) => {
    const pats = await listPersonalAccessTokens(ctx.db, { userId: ctx.principal.userId });
    return pats.map(serializePat);
  }),

  revoke: sessionOnlyProcedure
    .input(z.object({ tokenId }))
    .mutation(async ({ ctx, input }) => {
      const { pat, revoked } = await revokePersonalAccessToken(ctx.db, {
        userId: ctx.principal.userId,
        tokenId: input.tokenId,
        now: ctx.now?.(),
      }).catch(rethrowDomainError);
      return { pat: serializePat(pat), revoked };
    }),

  rotate: sessionOnlyProcedure
    .input(z.object({ tokenId, label: patLabel.optional(), scope: patScope.optional(), ttlMs: patTtlMs }))
    .mutation(async ({ ctx, input }) => {
      const now = ctx.now?.() ?? new Date();
      const { pat, token, rotatedSession } = await rotatePersonalAccessToken(ctx.db, {
        ...input,
        pepper: ctx.sessionPepper,
        userId: ctx.principal.userId,
        currentSessionToken: ctx.sessionToken,
        now,
      }).catch(rethrowDomainError);
      if (rotatedSession) {
        ctx.onSessionRotated?.({
          sessionToken: rotatedSession.sessionToken,
          csrfToken: rotatedSession.csrfToken,
          expiresAt: rotatedSession.session.expiresAt,
          now,
        });
      }
      return {
        pat: serializePat(pat),
        token,
        sessionRotated: Boolean(rotatedSession),
        csrfToken: rotatedSession?.csrfToken ?? null,
      };
    }),
});
