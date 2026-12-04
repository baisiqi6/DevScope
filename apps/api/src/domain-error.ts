import { AuthStoreError, type AuthStoreErrorCode } from "@devscope/db";
import { TRPCError, type TRPC_ERROR_CODE_KEY } from "@trpc/server";

const domainErrorCodes = {
  "仓库不存在或无权访问": "NOT_FOUND",
  "分组不存在或无权访问": "NOT_FOUND",
  "父分组不存在或无权访问": "NOT_FOUND",
  "不能把分组移动到自身或后代下": "BAD_REQUEST",
  "同级排序不能包含重复分组": "BAD_REQUEST",
  "必须提交目标父级下完整的同级分组集合": "BAD_REQUEST",
} as const;

const authErrorCodes: Partial<Record<AuthStoreErrorCode, TRPC_ERROR_CODE_KEY>> = {
  PAT_INVALID_LABEL: "BAD_REQUEST",
  PAT_INVALID_TTL: "BAD_REQUEST",
  INVITE_INVALID_TTL: "BAD_REQUEST",
  CANNOT_DISABLE_SELF: "BAD_REQUEST",
  PAT_NOT_FOUND: "NOT_FOUND",
  USER_NOT_FOUND: "NOT_FOUND",
  INVITE_NOT_FOUND: "NOT_FOUND",
  PAT_INACTIVE: "CONFLICT",
  SESSION_INVALID: "UNAUTHORIZED",
  ACCOUNT_INACTIVE: "FORBIDDEN",
};

export function rethrowDomainError(error: unknown): never {
  if (error instanceof AuthStoreError) {
    const code = authErrorCodes[error.code];
    if (code) throw new TRPCError({ code, message: error.message, cause: error });
  }
  if (error instanceof Error && !(error instanceof TRPCError) &&
    Object.hasOwn(domainErrorCodes, error.message)) {
    const code = domainErrorCodes[error.message as keyof typeof domainErrorCodes];
    throw new TRPCError({ code, message: error.message, cause: error });
  }
  throw error;
}
