# 邀请制多用户内测（`invite-beta`）生产上线验证记录

> 日期：2026-12-05（UTC）
> 生产目标 SHA：`472229a6443ce57855b8bbc763b7acc56fce8b86`（`:rollback` 锚点 `4a3d0d756f6317844059dd93cd282b8169b2b957`）
> 线上运行模式：`API_AUTH_MODE=invite-beta`、`WORKER_AUTH_MODE=invite-beta`、`APP_ORIGIN=https://devscope.cn`

## 1. 已合入代码与 CI 基线（全部首次绿灯）

| 切片 | Issue / PR | 合入提交 | 核心内容 |
| --- | --- | --- | --- |
| Slice 1 | #85 / PR #86 | `d612def` | `0017` 认证表、GitHub OAuth 状态/PKCE、opaque Session/CSRF、`/trpc` 与 `/api/trpc` 预检 |
| Slice 2 | #87 / PR #88 | `73133e5` | `invite-beta` 路由白名单注册表、48 个 DB procedure 租户迁移、报告与状态隔离 |
| Slice 3A | #89 / PR #90 | `3bd8708` | `0018` PAT 与 `audit_events`、`adminProcedure`、`DEVSCOPE_TOKEN`、`bootstrapAdminUser`、`disableUserAccount` |
| Slice 3B | #91 / PR #92 | `5fc029d` | `0019` `jobs` `user\|system` 主体拆分与回填、AES-256-GCM `github_credentials`、共享 `github_discovery_*`、限流/配额/SSE 上限、全量剩余业务路由开放 |
| Slice 3C | #93 / PR #94 | `cebc6ad` | 真实 GitHub OAuth HTTP provider、fail-closed 启动校验、Web `/login` `/auth/callback` `/settings`、Next 代理头透传 |
| Step A 生产配置 | PR #95 | `472229a` | `docker-compose.prod.yml` / `.env.example` `invite-beta` 透传、`https://www.devscope.cn/*` `308` 归拢至 `https://devscope.cn/*`（11/11 TLS 契约测试） |

## 2. 生产部署、迁移与管理员认领证据

- **镜像与代码交付**：经受控本地拉取 CI 构建的 `linux/amd64` 镜像（`api`、`web`、`worker`）并验证 `org.opencontainers.image.revision == 472229a6443ce57855b8bbc763b7acc56fce8b86`，通过 `SHA256SUMS` + `git bundle verify` 经 SSH 上传并 fast-forward 生产仓库 `/home/devscope/DevScope`（`4a3d0d75 → 472229a6`）；旧运行镜像保留 `:rollback` 标签。
- **迁移前逻辑备份**：`/home/devscope/backups/devscope/pre-migration-20261205-132442.dump`（30 MB，`chmod 600`），`pg_restore --list` 校验 `28` 项 `TABLE DATA` 可读。
- **显式迁移 `0017`–`0019`**：使用 `PGOPTIONS="-c lock_timeout=5s"` 执行 `pnpm --filter @devscope/db db:migrate` 成功；`drizzle.__drizzle_migrations` 计 `20` 条，9 张新表全部就绪，既有 `29` 条 `jobs` 全部回填为 `principal_kind = 'user'` / `owner_user_id = 1`。
- **管理员认领（单事务原子执行）**：将既有单用户 `users.id = 1`（`default@devscope.local`）绑定至 GitHub `provider_subject = '170524062'`（`baisiqi6`），角色升为 `admin`、`name = 'baisiqi6'`，写入 `audit_events`（`admin.bootstrap / success / user / 1`）；名下 `172` 条 `user_watched_repositories` 完整保留。
- **切流前配置备份与平滑切换**：
  - 原 `.env` 与 `devscope-auth.conf` 备份于 `/home/devscope/backups/devscope/pre-cutover-20261205-132749/`（`700`/`600`），`.devscope.htpasswd` 原样保留供随时回滚。
  - 先以 `invite-beta` 模式重建 `devscope-api`、`devscope-worker`、`devscope-web` 并验证本地 `401`/`403` 严格鉴权，再将 `nginx/conf.d/server-local/devscope-auth.conf` 切为 `auth_basic off;` 并优雅重载 `devscope-nginx`（未重启）与 `devscope-https`（重建以挂载新版单文件 `nginx/https/nginx.conf` 后再次 reload）。
  - 系统级定时共享发现使用 `SYSTEM_GITHUB_TOKEN`（独立于用户个人任务，普通用户任务零全局回退）。

## 3. 外网 HTTPS 与真实登录实测

- **外网 HTTPS 冒烟（全部通过）**：
  - `https://www.devscope.cn/login?invite=test` → `308 Permanent Redirect` → `https://devscope.cn/login?invite=test`
  - `GET https://devscope.cn/`、`/login`、`/settings` → `200`（无 `WWW-Authenticate: Basic`）
  - `GET https://devscope.cn/trpc/health` → `200`
  - 匿名访问 `/api/auth/me`、`/api/trpc/getFollowing`、`/trpc/groups.getAll`、`/api/reports/*`、`/api/workflow/status/*` → 全部 `401`（无 Basic Auth 头）
  - `/api/trpc/greet` → `403`
  - 跨站 `POST /api/auth/oauth/start`（伪造 `Origin`）→ `403 ORIGIN_FORBIDDEN`
  - 同源 `POST /api/auth/oauth/start` → `200`，生成 `github.com/login/oauth/authorize`（`redirect_uri=https://devscope.cn/auth/callback`、`code_challenge_method=S256`、`scope` 为空）并下发 `devscope_oauth_bind`（`Path=/api/auth/oauth; HttpOnly; Secure; SameSite=Lax`）。
- **真人浏览器登录验收（`baisiqi6`）**：
  - 通过真实 GitHub OAuth 回调登录成功，可见既有关注仓库与 `/settings` 管理员/PAT 界面。
  - 生产库核验：`sessions.id = 1` 活跃（`user_id = 1`），`github_credentials.id = 1` 已写入非空密文（`provider_subject = '170524062'`，`granted_scopes = ''`），`auth_identities.id = 1` 已刷新，`api`/`worker`/`web` 切流后 25 分钟日志零错误行。

## 4. 仍未启动的后续边界（不宣称已完成）

以下属于 `product-6-public-multi-user-hardening` 原计划中面向“更广公开多用户产品”的后续阶段，当前尚未实现，须在扩大公开注册前独立推进：

1. **自助账号删除与数据导出**：`deletion_requests` / `retention_holds`、7 天物理删除任务、30 天不可逆 tombstone 与一次性导出包下载链路；
2. **线上第二真实用户隔离复核**：双用户隔离已在真实 PostgreSQL 16 集成测试充分验证，线上目前仅有管理员 1 个真实账号，待首次发出邀请后补充线上第二账号实测；
3. **运营可观测与演练**：401/403/限流/任务堆积告警面板，以及密钥轮换与备份恢复专项演练。
