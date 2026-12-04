/**
 * @package @devscope/web
 * @description Providers 组件
 *
 * 包装 tRPC 和 React Query providers。
 */

"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { isTRPCClientError } from "@trpc/client";
import { httpBatchLink, loggerLink } from "@trpc/react-query";
import { AuthProvider } from "@/components/auth-provider";
import { buildClientWriteHeaders } from "@/lib/auth";
import { trpc } from "@/lib/trpc";
import { useState } from "react";

/**
 * tRPC Provider 组件
 */
export function TRPCProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60 * 1000, // 1 minute
        refetchOnWindowFocus: false,
        retry(failureCount, error) {
          const code = isTRPCClientError(error) ? error.data?.code : undefined;
          if (code === "UNAUTHORIZED" || code === "FORBIDDEN" || code === "PRECONDITION_FAILED") return false;
          return failureCount < 3;
        },
      },
    },
  }));

  const [trpcClient] = useState(() =>
    trpc.createClient({
      links: [
        // Never log responses with one-time credentials.
        loggerLink({
          enabled: (operation) => process.env.NODE_ENV === "development" &&
            "path" in operation && typeof operation.path === "string" &&
            !operation.path.startsWith("personalAccessToken.") && !operation.path.startsWith("invite."),
        }),
        httpBatchLink({
          // 使用相对路径，通过 Next.js 代理转发到后端
          url: "/api/trpc",
          fetch(url, options) {
            return fetch(url, { ...options, credentials: "include" });
          },
          headers() {
            return buildClientWriteHeaders();
          },
        }),
      ],
    })
  );

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>{children}</AuthProvider>
      </QueryClientProvider>
    </trpc.Provider>
  );
}
