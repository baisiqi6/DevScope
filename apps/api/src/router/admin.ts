import {
  createInvitation,
  disableUserAccount,
  listInvitations,
  listUsersForAdmin,
  revokeInvitation,
  type Invitation,
} from "@devscope/db";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { rethrowDomainError } from "../domain-error";
import { adminProcedure, router } from "../trpc";

const pagination = z.object({
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
}).default({});

function serializeInvitation(invitation: Omit<Invitation, "tokenHash">) {
  return {
    id: invitation.id,
    createdByUserId: invitation.createdByUserId,
    boundGithubUserId: invitation.boundGithubUserId,
    consumedByUserId: invitation.consumedByUserId,
    expiresAt: invitation.expiresAt.toISOString(),
    consumedAt: invitation.consumedAt?.toISOString() ?? null,
    revokedAt: invitation.revokedAt?.toISOString() ?? null,
    createdAt: invitation.createdAt.toISOString(),
  };
}

export const inviteRouter = router({
  create: adminProcedure
    .input(z.object({ ttlMs: z.number().int().positive().optional() }).default({}))
    .mutation(async ({ ctx, input }) => {
      const { userId } = ctx.principal;
      const { invitation, token } = await createInvitation(ctx.db, {
        pepper: ctx.sessionPepper,
        createdByUserId: userId,
        ttlMs: input.ttlMs,
        now: ctx.now?.(),
        audit: { actorUserId: userId, actorKind: "admin" },
      }).catch(rethrowDomainError);
      return { invitation: serializeInvitation(invitation), token };
    }),

  list: adminProcedure.input(pagination).query(async ({ ctx, input }) => {
    const invitations = await listInvitations(ctx.db, input);
    return invitations.map(serializeInvitation);
  }),

  revoke: adminProcedure
    .input(z.object({ invitationId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const invitation = await revokeInvitation(ctx.db, {
        invitationId: input.invitationId,
        now: ctx.now?.(),
        audit: { actorUserId: ctx.principal.userId, actorKind: "admin" },
      }).catch(rethrowDomainError);
      if (!invitation) throw new TRPCError({ code: "NOT_FOUND", message: "Invitation not found" });
      return serializeInvitation(invitation);
    }),
});

export const adminRouter = router({
  users: router({
    list: adminProcedure.input(pagination).query(async ({ ctx, input }) => {
      const users = await listUsersForAdmin(ctx.db, input);
      return users.map((user) => ({
        ...user,
        createdAt: user.createdAt?.toISOString(),
        updatedAt: user.updatedAt?.toISOString(),
      }));
    }),

    disable: adminProcedure
      .input(z.object({ targetUserId: z.number().int().positive() }))
      .mutation(({ ctx, input }) => disableUserAccount(ctx.db, {
        adminUserId: ctx.principal.userId,
        targetUserId: input.targetUserId,
        now: ctx.now?.(),
      }).catch(rethrowDomainError)),
  }),
});
