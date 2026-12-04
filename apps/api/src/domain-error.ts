import { TRPCError } from "@trpc/server";

const domainErrorCodes = {
  "仓库不存在或无权访问": "NOT_FOUND",
  "分组不存在或无权访问": "NOT_FOUND",
  "父分组不存在或无权访问": "NOT_FOUND",
  "不能把分组移动到自身或后代下": "BAD_REQUEST",
  "同级排序不能包含重复分组": "BAD_REQUEST",
  "必须提交目标父级下完整的同级分组集合": "BAD_REQUEST",
} as const;

export function rethrowDomainError(error: unknown): never {
  if (error instanceof Error && !(error instanceof TRPCError) &&
    Object.hasOwn(domainErrorCodes, error.message)) {
    const code = domainErrorCodes[error.message as keyof typeof domainErrorCodes];
    throw new TRPCError({ code, message: error.message, cause: error });
  }
  throw error;
}
