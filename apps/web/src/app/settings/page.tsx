"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { Copy, KeyRound, ShieldCheck, Ticket, Users } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatAuthErrorMessage, type AuthUser } from "@/lib/auth";
import { trpc } from "@/lib/trpc";

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;
const pageSize = 50;
const accountStatusLabels = {
  active: "正常",
  disabled: "已停用",
  deletion_requested: "已申请注销",
  deleting: "注销中",
  deleted: "已注销",
};
const labelClass = "flex flex-col gap-2 text-sm font-medium";
const formClass = "flex flex-wrap items-end gap-3 border-b border-border/80 pb-4";

function displayDate(value: string | null) {
  return value ? new Date(value).toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }) : "—";
}

function SettingsSection({ title, description, icon, children }: {
  title: string;
  description: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="command-surface">
      <CardHeader>
        <h2 className="flex items-center gap-2 text-lg font-semibold">{icon}{title}</h2>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">{children}</CardContent>
    </Card>
  );
}

function ErrorMessage({ error }: { error: string | null }) {
  return error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null;
}

function ListFeedback({ loading, failed, retry, empty }: {
  loading: boolean; failed: boolean; retry: () => void; empty: string;
}) {
  if (loading) return <p role="status" className="text-sm text-muted-foreground">正在加载…</p>;
  if (!failed) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="flex items-center gap-2">
      <ErrorMessage error="列表加载失败，请重试。" />
      <Button variant="outline" size="sm" onClick={retry}>重试</Button>
    </div>
  );
}

function OnceSecret({ label, value, onDismiss }: { label: string; value: string; onDismiss: () => void }) {
  const [copyState, setCopyState] = useState<"copied" | "failed" | null>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  }

  return (
    <div className="flex flex-col gap-2 rounded-md border border-primary/30 bg-primary/5 p-4">
      <p className="text-sm font-semibold">{label}仅在此处显示一次，请妥善保存。</p>
      <code className="select-all break-all font-mono text-sm">{value}</code>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => void copy()}><Copy aria-hidden="true" />复制{label}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDismiss}>关闭提示</Button>
      </div>
      {copyState === "copied" && <p role="status" className="text-sm text-muted-foreground">已复制。</p>}
      {copyState === "failed" && <ErrorMessage error="无法访问剪贴板，请手动选择并复制。" />}
    </div>
  );
}

function ListPages({ offset, setOffset, hasNext, busy }: {
  offset: number; setOffset: (offset: number) => void; hasNext: boolean; busy: boolean;
}) {
  if (!offset && !hasNext) return null;
  return (
    <div className="flex items-center gap-2">
      <Button size="sm" variant="outline" disabled={!offset || busy} onClick={() => setOffset(offset - pageSize)}>上一页</Button>
      <span className="text-sm text-muted-foreground">第 {offset / pageSize + 1} 页</span>
      <Button size="sm" variant="outline" disabled={!hasNext || busy} onClick={() => setOffset(offset + pageSize)}>下一页</Button>
    </div>
  );
}

function CopySnippet({ label, content }: { label: string; content: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="mt-2">
      <div className="flex justify-end">
        <Button type="button" size="sm" variant="ghost" onClick={() => void copy()}>
          <Copy aria-hidden="true" />
          {copied ? "已复制" : `复制${label}`}
        </Button>
      </div>
      <pre className="mt-1 overflow-x-auto rounded-md bg-muted p-3 text-xs"><code>{content}</code></pre>
    </div>
  );
}

function AgentConnectionExamples({ secret }: { secret?: string }) {
  const [origin, setOrigin] = useState("https://devscope.cn");
  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);
  const token = secret ?? "dsk_your_personal_access_token";
  const remote = JSON.stringify({
    mcpServers: {
      devscope: {
        type: "http",
        url: origin + "/mcp",
        headers: { Authorization: "Bearer " + token },
      },
    },
  }, null, 2);
  const local = [
    "npm install -g https://github.com/baisiqi6/DevScope/releases/latest/download/devscope-agent.tgz",
    `export DEVSCOPE_BASE_URL='${origin}'`,
    "export DEVSCOPE_TOKEN='dsk_your_personal_access_token'",
    "devscope health",
  ].join("\n");

  return (
    <details key={secret ? "issued" : "reference"} open={Boolean(secret)} className="rounded-md border p-4 text-sm">
      <summary className="cursor-pointer font-medium">CLI / MCP 接入示例</summary>
      <h3 className="mt-4 font-medium">Remote MCP（推荐，零安装）</h3>
      <p className="mt-1 text-muted-foreground">在支持 Streamable HTTP 和自定义请求头的 MCP Host 中添加此连接。</p>
      <CopySnippet label=" Remote MCP 配置" content={remote} />
      <h3 className="mt-4 font-medium">GitHub Releases CLI / stdio MCP</h3>
      <CopySnippet label=" CLI 命令" content={local} />
      <p className="mt-2 text-muted-foreground">
        CLI 命令默认保留令牌占位符以避免明文写入 shell 历史；使用时请替换为上方生成的令牌。使用 stdio 时，将 MCP Host 的启动命令设为 <code>devscope-mcp</code>，并向该进程传入上述环境变量。
      </p>
    </details>
  );
}

function PersonalTokens() {
  const utils = trpc.useUtils();
  const tokens = trpc.personalAccessToken.list.useQuery();
  const create = trpc.personalAccessToken.create.useMutation({ gcTime: 0 });
  const rotate = trpc.personalAccessToken.rotate.useMutation({ gcTime: 0 });
  const revoke = trpc.personalAccessToken.revoke.useMutation();
  const [label, setLabel] = useState("");
  const [scope, setScope] = useState<"read" | "write">("read");
  const [days, setDays] = useState("90");
  const [secret, setSecret] = useState<{ id: number; value: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = create.isPending || rotate.isPending || revoke.isPending;

  async function createToken(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const ttlDays = Number(days);
    if (!label.trim() || !Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > 90) {
      setError("请输入令牌名称，有效期须为 1–90 天。");
      return;
    }
    setError(null);
    try {
      const result = await create.mutateAsync({ label: label.trim(), scope, ttlMs: ttlDays * dayMs });
      setSecret({ id: result.pat.id, value: result.token });
      setLabel("");
      void utils.personalAccessToken.list.invalidate();
    } catch {
      setError("创建令牌失败，请检查登录状态后重试。");
    } finally {
      create.reset();
    }
  }

  async function changeToken(tokenId: number, action: "rotate" | "revoke") {
    if (busy) return;
    const revokeAction = action === "revoke";
    if (!window.confirm(revokeAction ? "吊销后，使用此令牌的客户端将失去访问权限。确定吊销？"
      : "轮换后，旧令牌立即失效，请将新令牌替换到客户端。确定轮换？")) return;
    setError(null);
    try {
      if (revokeAction) {
        await revoke.mutateAsync({ tokenId });
        setSecret((current) => current?.id === tokenId ? null : current);
      } else {
        const result = await rotate.mutateAsync({ tokenId });
        setSecret({ id: result.pat.id, value: result.token });
      }
      void utils.personalAccessToken.list.invalidate();
    } catch {
      setError(revokeAction ? "吊销令牌失败，请刷新列表后重试。" : "轮换令牌失败，请刷新列表后重试。");
    } finally {
      if (!revokeAction) rotate.reset();
    }
  }

  return (
    <SettingsSection
      title="个人访问令牌"
      description="在 CLI 或 MCP 中通过 DEVSCOPE_TOKEN 使用。仅在需要修改数据时选择 write。"
      icon={<KeyRound className="size-4 text-primary" aria-hidden="true" />}
    >
      <form className={formClass} onSubmit={createToken}>
        <label className={`${labelClass} min-w-44 flex-1`}>
          令牌名称
          <Input value={label} onChange={(event) => setLabel(event.target.value)} maxLength={80} required placeholder="例如本地 CLI" />
        </label>
        <label className={labelClass}>
          权限
          <select
            className="h-10 rounded-md border border-input bg-background px-3 text-sm"
            value={scope}
            onChange={(event) => setScope(event.target.value === "write" ? "write" : "read")}
          >
            <option value="read">read · 只读</option>
            <option value="write">write · 可写</option>
          </select>
        </label>
        <label className={`${labelClass} w-28`}>
          有效天数
          <Input type="number" min={1} max={90} step={1} value={days} onChange={(event) => setDays(event.target.value)} required />
        </label>
        <Button type="submit" disabled={busy}>{create.isPending ? "正在创建…" : "创建令牌"}</Button>
      </form>
      <ErrorMessage error={error} />
      {secret && <OnceSecret key={secret.id} label="令牌" value={secret.value} onDismiss={() => setSecret(null)} />}
      <AgentConnectionExamples secret={secret?.value} />
      {tokens.data?.length ? (
        <Table>
          <TableHeader><TableRow>
            <TableHead>名称</TableHead><TableHead>前缀</TableHead><TableHead>权限</TableHead>
            <TableHead>过期时间</TableHead><TableHead>最近使用</TableHead><TableHead>状态</TableHead><TableHead>操作</TableHead>
          </TableRow></TableHeader>
          <TableBody>{tokens.data.map((token) => {
            const state = token.revokedAt ? "已吊销" : Date.parse(token.expiresAt) <= Date.now() ? "已过期" : "有效";
            return (
              <TableRow key={token.id}>
                <TableCell className="font-medium">{token.label}</TableCell>
                <TableCell><code>{token.tokenPrefix}…</code></TableCell>
                <TableCell>{token.scope}</TableCell>
                <TableCell className="whitespace-nowrap">{displayDate(token.expiresAt)}</TableCell>
                <TableCell className="whitespace-nowrap">{displayDate(token.lastUsedAt)}</TableCell>
                <TableCell><Badge variant="outline">{state}</Badge></TableCell>
                <TableCell>{state === "有效" && (
                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void changeToken(token.id, "rotate")}>轮换</Button>
                    <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => void changeToken(token.id, "revoke")}>吊销</Button>
                  </div>
                )}</TableCell>
              </TableRow>
            );
          })}</TableBody>
        </Table>
      ) : (
        <ListFeedback loading={tokens.isLoading} failed={tokens.isError} retry={() => void tokens.refetch()} empty="还没有个人访问令牌。" />
      )}
    </SettingsSection>
  );
}

function Invitations() {
  const utils = trpc.useUtils();
  const [offset, setOffset] = useState(0);
  const [hours, setHours] = useState("");
  const [secret, setSecret] = useState<{ id: number; value: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = trpc.invite.list.useQuery({ limit: pageSize, offset });
  const create = trpc.invite.create.useMutation({ gcTime: 0 });
  const revoke = trpc.invite.revoke.useMutation();
  const busy = create.isPending || revoke.isPending;

  async function createInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const ttlHours = hours === "" ? undefined : Number(hours);
    if (ttlHours !== undefined && (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > 720)) {
      setError("有效小时数须为 1–720，留空则使用默认有效期。");
      return;
    }
    setError(null);
    try {
      const result = await create.mutateAsync(ttlHours === undefined ? {} : { ttlMs: ttlHours * hourMs });
      setSecret({ id: result.invitation.id, value: result.token });
      setOffset(0);
      void utils.invite.list.invalidate();
    } catch {
      setError("创建邀请码失败，请检查登录状态后重试。");
    } finally {
      create.reset();
    }
  }

  async function revokeInvite(invitationId: number) {
    if (busy || !window.confirm("吊销后，此邀请码无法再用于注册。确定吊销？")) return;
    setError(null);
    try {
      await revoke.mutateAsync({ invitationId });
      setSecret((current) => current?.id === invitationId ? null : current);
      void utils.invite.list.invalidate();
    } catch {
      setError("吊销邀请码失败，请刷新列表后重试。");
    }
  }

  return (
    <SettingsSection
      title="邀请码管理"
      description="邀请码仅能用于一个 GitHub 账号。有效小时数留空时使用默认的 7 天。"
      icon={<Ticket className="size-4 text-primary" aria-hidden="true" />}
    >
      <form className={formClass} onSubmit={createInvite}>
        <label className={`${labelClass} w-44`}>
          有效小时数（可选）
          <Input type="number" min={1} max={720} step={1} value={hours} onChange={(event) => setHours(event.target.value)} placeholder="默认 168" />
        </label>
        <Button type="submit" disabled={busy}>{create.isPending ? "正在创建…" : "创建邀请码"}</Button>
      </form>
      <ErrorMessage error={error} />
      {secret && <OnceSecret key={secret.id} label="邀请码" value={secret.value} onDismiss={() => setSecret(null)} />}
      {list.data?.length ? (
        <Table>
          <TableHeader><TableRow>
            <TableHead>编号</TableHead><TableHead>创建时间</TableHead><TableHead>过期时间</TableHead>
            <TableHead>状态</TableHead><TableHead>操作</TableHead>
          </TableRow></TableHeader>
          <TableBody>{list.data.map((invite) => {
            const state = invite.revokedAt ? "已吊销" : invite.consumedAt ? "已使用"
              : Date.parse(invite.expiresAt) <= Date.now() ? "已过期" : "未使用";
            return (
              <TableRow key={invite.id}>
                <TableCell className="font-mono">#{invite.id}</TableCell>
                <TableCell className="whitespace-nowrap">{displayDate(invite.createdAt)}</TableCell>
                <TableCell className="whitespace-nowrap">{displayDate(invite.expiresAt)}</TableCell>
                <TableCell><Badge variant="outline">{state}</Badge></TableCell>
                <TableCell>{!invite.consumedAt && !invite.revokedAt && (
                  <Button variant="ghost" size="sm" className="text-destructive" disabled={busy} onClick={() => void revokeInvite(invite.id)}>吊销</Button>
                )}</TableCell>
              </TableRow>
            );
          })}</TableBody>
        </Table>
      ) : (
        <ListFeedback loading={list.isLoading} failed={list.isError} retry={() => void list.refetch()} empty="这一页没有邀请码。" />
      )}
      <ListPages offset={offset} setOffset={setOffset} hasNext={list.data?.length === pageSize} busy={list.isFetching} />
    </SettingsSection>
  );
}

function BetaUsers({ ownId }: { ownId: number }) {
  const utils = trpc.useUtils();
  const [offset, setOffset] = useState(0);
  const [target, setTarget] = useState<{ id: number; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = trpc.admin.users.list.useQuery({ limit: pageSize, offset });
  const disable = trpc.admin.users.disable.useMutation();

  async function disableUser() {
    if (!target || target.id === ownId || disable.isPending) return;
    setError(null);
    try {
      await disable.mutateAsync({ targetUserId: target.id });
      setTarget(null);
      void utils.admin.users.list.invalidate();
    } catch {
      setError("停用用户失败，请稍后再试。");
    }
  }

  return (
    <SettingsSection
      title="内测用户"
      description="停用会撤销目标用户的登录会话及个人访问令牌。"
      icon={<Users className="size-4 text-primary" aria-hidden="true" />}
    >
      {list.data?.length ? (
        <Table>
          <TableHeader><TableRow>
            <TableHead>姓名</TableHead><TableHead>GitHub 登录名</TableHead><TableHead>角色</TableHead>
            <TableHead>状态</TableHead><TableHead>操作</TableHead>
          </TableRow></TableHeader>
          <TableBody>{list.data.map((user) => (
            <TableRow key={user.id}>
              <TableCell className="font-medium">{user.name || "—"}{user.id === ownId ? "（你）" : ""}</TableCell>
              <TableCell>{user.providerLogin ? `@${user.providerLogin}` : "—"}</TableCell>
              <TableCell>{user.role === "admin" ? "管理员" : "成员"}</TableCell>
              <TableCell><Badge variant="outline">{accountStatusLabels[user.accountStatus]}</Badge></TableCell>
              <TableCell>{user.id !== ownId && user.accountStatus === "active" && (
                <Button
                  variant="ghost"
                  className="text-destructive"
                  size="sm"
                  disabled={disable.isPending}
                  onClick={() => {
                    setError(null);
                    setTarget({ id: user.id, name: user.name || user.providerLogin || `#${user.id}` });
                  }}
                >
                  停用
                </Button>
              )}</TableCell>
            </TableRow>
          ))}</TableBody>
        </Table>
      ) : (
        <ListFeedback loading={list.isLoading} failed={list.isError} retry={() => void list.refetch()} empty="这一页没有用户。" />
      )}
      <ListPages offset={offset} setOffset={setOffset} hasNext={list.data?.length === pageSize} busy={list.isFetching} />
      <Dialog open={Boolean(target)} onOpenChange={(open) => { if (!open && !disable.isPending) setTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认停用用户</DialogTitle>
            <DialogDescription>停用 {target?.name} 后，该账号将无法继续登录或使用现有令牌。</DialogDescription>
          </DialogHeader>
          <ErrorMessage error={error} />
          <DialogFooter>
            <Button variant="outline" disabled={disable.isPending} onClick={() => setTarget(null)}>取消</Button>
            <Button variant="destructive" disabled={disable.isPending} onClick={() => void disableUser()}>
              {disable.isPending ? "正在停用…" : "确认停用"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}

function AdminSettings({ user }: { user: AuthUser }) {
  return (
    <section className="flex flex-col gap-4" aria-label="管理员设置">
      <p className="flex items-center gap-2 text-sm font-semibold text-primary">
        <ShieldCheck className="size-4" aria-hidden="true" /> 管理员设置
      </p>
      <Invitations />
      <BetaUsers ownId={user.id} />
    </section>
  );
}

export default function SettingsPage() {
  const { mode, user } = useAuth();
  return (
    <main className="container mx-auto flex max-w-5xl flex-col gap-6 px-4 py-6 sm:py-10">
      <header className="command-page-header">
        <p className="command-kicker">DevScope 研究终端</p>
        <h1 className="text-2xl font-semibold tracking-tight">账号与令牌</h1>
        {user && <p className="mt-2 text-sm text-muted-foreground">当前账号 {user.name || "GitHub 用户"}</p>}
      </header>
      {mode === "single-user" ? (
        <div className="command-surface flex flex-col items-start gap-4 p-6">
          <p className="text-sm text-muted-foreground">当前为单用户模式，无需登录，也不提供个人访问令牌管理。</p>
          <Button asChild variant="outline"><Link href="/">返回首页</Link></Button>
        </div>
      ) : user ? (
        <>
          <PersonalTokens />
          {user.role === "admin" && <AdminSettings user={user} />}
        </>
      ) : (
        <ErrorMessage error={formatAuthErrorMessage("AUTHENTICATION_REQUIRED")} />
      )}
    </main>
  );
}
