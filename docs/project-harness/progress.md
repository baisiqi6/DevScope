# DevScope 进展与生产基线

> 更新时间：2026-12-16（UTC）
> 生产运行基线：邀请制多用户内测（`API_AUTH_MODE=invite-beta` / `WORKER_AUTH_MODE=invite-beta`）+ 托管无状态 Remote MCP（`POST /mcp`）已上线；server HEAD 与三业务镜像（`api`/`web`/`worker`）均为 `2611428853a03de8bf4736c2c81d4d4fd80c4073`（`:rollback` 锚点 `472229a6443ce57855b8bbc763b7acc56fce8b86`）；数据库已显式应用 `0017`–`0019` 迁移（`20` 条）
> 部署形态：EXharness `github-first`（任务权威为 GitHub Issues / PRs；旧 Standalone 本地账本与历史 `tasks/` 已完整保留于 Git 历史基线 `2611428`）

## 近期滚动记录

- **2026-12-16（UTC）· EXharness 毕业至 `github-first`**：承接原 `product-6-public-multi-user-hardening` 未启动公开注册前置项至 Issue #99，从工作树退役停更的 `harness-checklist.json`、`harness-state.json`、`harness-config.json`、`events.jsonl`、`current/*`、`tasks/`（23 目录）、`dogfood-observations.md` 与 `scripts/harness/`，保留 5 份核心活文档，旧记录可按基线 commit `2611428` 在 Git 历史无损追溯。
- **2026-12-16（UTC）· AI Agent 零安装接入上线（PR #97 / PR #98）**：
  - 方案 1（PR #97，`5bb359a`）：发布 GitHub Releases 自包含零依赖工具包 [`agent-v0.1.0`](https://github.com/baisiqi6/DevScope/releases/tag/agent-v0.1.0)（`devscope-agent.tgz`，206 KB，包含 `devscope` CLI 与 39 工具 `devscope-mcp`）。
  - 方案 2（PR #98，`2611428`）：上线服务端无状态 Remote MCP（`POST /mcp`，PAT-only，进程内 `fastify.inject()` 复用 39 工具与全量权限/限流/审计）与 `/settings` 一键接入示例；经官方 `deploy.yml`（run `49704017663`，无迁移）完成生产部署并优雅重载 `devscope-nginx` 与 `devscope-https`（未重建数据库与 Nginx）。外网 HTTPS 冒烟通过：`GET /trpc/health` 与 `/settings` 返回 `200`、`GET /mcp` 返回 `405` + `Allow: POST`、匿名 `POST /mcp` 返回 `401`、`www.devscope.cn/mcp` 返回 `308 → https://devscope.cn/mcp`。
- **2026-12-05（UTC）· 邀请制多用户内测 v1 生产切流（PR #86/#88/#90/#92/#94/#95 → `472229a`）**：显式备份（`pre-migration-20261205-132442.dump`）并应用迁移 `0017`–`0019`，原子将既有 `users.id = 1`（172 条关注仓库）认领绑定为 `admin`（`baisiqi6`），切入 `invite-beta` 并将 Nginx Basic Auth 切为 `auth_basic off;`（保留 `.devscope.htpasswd` 供回滚）。外网 HTTPS 7 项冒烟与真人 `baisiqi6` GitHub OAuth 登录（`sessions.id = 1`、`github_credentials.id = 1` 密文落库）全部通过。

## 历史里程碑总表（归档基线 `2611428`）

以下已闭环阶段的过程计划与验收记录均已随 `github-first` 迁移退役，完整正文可通过 `git show 2611428:docs/project-harness/tasks/<item-id>/...` 追溯：

| 阶段 / 领域 | 交付结果 | 关联 PR / Issue |
| --- | --- | --- |
| 数据正确性与基础设施 | Release ID `bigint`、仓库稳定 GitHub ID 去重、分组计数契约、原子采集替换、技术栈独立实体 Phase A/B/C 清理、`deps.dev` 可恢复缓存、真实 PostgreSQL 16 集成门禁、AI 默认切 MiniMax M3 | 历史基线 `2611428`（`data-*`、`platform-ai-7`） |
| 代理无关自动部署 | Git bundle + 精确 SHA 镜像归档经 SSH 交付（禁止生产机主动访问 GitHub/GHCR） | 历史基线 `2611428`（`operations-8`） |
| 单父级仓库分组树 | 邻接表、组合外键、循环触发器、按用户 advisory lock 与聚合读取，穿透 API/Web/CLI/MCP（`0011`） | Issue #54 / PR #55 |
| 外部资源工作区与正文采集 | 独立外部资源收藏/分组（`preview_only` 默认）与异步正文抓取/SSRF 防护（`0012`、`0014`–`0016`） | PR #62 / PR #64 |
| Dogfood 整改与 3D 图谱 | 分组摘要、许可证语义、归档/删除、HN enrichment 规范化、3D 黑洞图谱升级（`0013`） | PR #59 / PR #67 / PR #70 |
| 独立 HTTPS 边缘接入 | `devscope.cn`/`www.devscope.cn` 可信 TLS、HTTP 308 与自动续期 timer（零重建原业务容器） | Issue #79 / PR #80 |
| 语义搜索分块修复 | 重切全部 170 个活跃仓库（chunks 138,123 → 4,259，瘦身 96.92%，170/170 零碎块） | Issue #82 / PR #83 |
| 邀请制多用户内测 v1 | GitHub OAuth/Session/CSRF、一次性邀请、PAT、全路由租户隔离、`user`/`system` Worker 拆分（`0017`–`0019`） | Issue #85/#87/#89/#91/#93；PR #86–#95 |
| AI Agent 零安装接入 | GitHub Releases 自包含双命令包（`agent-v0.1.0`：`devscope` + `devscope-mcp`）+ 托管无状态 Remote MCP（`POST /mcp`） | PR #97 / PR #98 |

## 当前 Handoff 与未清事项

- **公开注册前多用户剩余项（Issue #99）**：自助账号删除/导出、线上第二真实账号隔离实测、401/403/限流告警与恢复演练；当前不宣称已开放公开自由注册。
- **线上 PAT 端到端实测**：生产 `POST https://devscope.cn/mcp` 已通过 `405`/`401`/`308` 冒烟；后续管理员或首位受邀好友在 `/settings` 生成 PAT 后，顺手验证真实客户端（Claude Desktop / Cursor / Antigravity）连通 39 工具即可。
- **未关闭 Dogfood 验证项**：见本仓库带 `dogfood` label 的开放 Issues（#72–#76），以及此前待定备案号页脚（需独立 Web 变更）。
- **私有恢复材料边界**：本机非 Git 备份（如工作区治理备份、迁移前私有上下文）位于 `$MYHARNESS_ROOT/projects/devscope/`，按保留期管理，不入产品仓库。

## 更新规则

- 只保留最新生产基线、近期滚动记录、里程碑总表与当前 handoff；
- 稳定设计写入 `scope.md` / `architecture.md` / `domain-model.md` / `runbook.md`，任务过程与审查留在 GitHub Issues / PRs；
- 当正文明显拉长（约超过 200 行）或跨越重大里程碑时，将早期滚动记录折叠进总表。
