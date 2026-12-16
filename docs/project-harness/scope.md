# DevScope 项目范围与 Harness 导航

本文是 DevScope 长期目标、当前范围、非目标和文档权威边界的唯一事实来源。新会话先读本文件，再按任务需要渐进读取其他文件。

## 项目目标

DevScope 是面向技术投资人和独立开发者的开源生态分析平台，集中处理 GitHub 仓库采集、关注与分组、外部资源收藏、健康分析、趋势发现、关系图谱和语义搜索。

当前生产以**邀请制多用户内测（`invite-beta`）**稳定运行（GitHub OAuth、服务端 opaque Session/CSRF、一次性邀请码、`DEVSCOPE_TOKEN` PAT、用户级加密 GitHub 凭据与 `user`/`system` Worker 隔离），并向人类与 AI Agent 提供 Web、CLI、stdio MCP 与托管无状态 Remote MCP（`POST /mcp`）。公开自由注册前的剩余加固事项在 GitHub Issue #99 跟踪；规划能力不得描述为已经实现。

## 当前范围

- 维护现有 Web、API、Worker、Client、CLI、MCP（stdio + 托管 Remote MCP `POST /mcp`）与 CLI Skills；
- 维护 GitHub Releases 自包含 Agent 工具包（`devscope` CLI + `devscope-mcp`）的打包与分发；
- 保持 GitHub Trending 与 DevScope 发现榜两条独立管线，并维持 `user` / `system` 后台任务与共享发现表边界；
- 严格执行 `invite-beta` 多用户租户隔离、PAT `read|write` scope、限流与审计；
- 通过本仓库 GitHub Issues（`dogfood` label）持续收集和验证真实使用反馈。

## 非目标

- 不把本地开发默认 `single-user` 模式的 `publicProcedure` 解释为公共匿名访问或公开鉴权；
- 当前不开放无邀请的公开自由注册（自助账号删除/数据导出、告警演练等见 Issue #99）；
- 不引入 CQRS、事件溯源、图数据库、第二套任务队列、通用 Repository 框架或插件系统；
- 不因为使用 Harness 就接入 Coordinate、MultiNexus executor 或 Discord/KOOK bridge；
- 不让 dogfood 或常规维护会话绕过 API/MCP 直接修改 PostgreSQL；
- 不在没有独立授权时执行生产迁移、部署、删除、push、merge 或公开发布。

## 部署形态（EXharness `github-first`）

- **Harness profile**：`github-first`（以本仓库 GitHub Issues / PRs 为任务权威，停止维护本地 `harness-checklist.json`、`events.jsonl`、`current/*`、历史 `tasks/` 与 `scripts/harness/`；旧账本完整保存在 Git 历史退役基线 `2611428`）；
- **风险模式**：普通可逆改动按 `ordinary` 轻量执行；生产迁移、部署、删除、身份权限与 secret 边界等变更按 `high-risk` 执行，在 Issue/PR 留存独立方案、备份/回滚、独立审查与执行回执；
- **私有恢复材料**：含生产环境/凭据上下文的回滚单、本机备份与大体积日志不入产品 Git，统一留存在本机私有目录 `$MYHARNESS_ROOT/projects/devscope/recovery/`（按保留窗口管理），不在该目录维护平行任务账本；
- **单主线隔离开发**：每个改动使用独立 branch / worktree，合并后按授权清理 worktree 与已合入分支。

## 文档权威映射

| 文件 | 唯一职责 | 不负责 |
| --- | --- | --- |
| `scope.md` | 长期目标、范围、非目标、authority 和文档导航 | 组件实现、执行进度 |
| `architecture.md` | 当前已实现架构、目录职责、依赖和数据流 | 任务状态、操作步骤 |
| `domain-model.md` | 数据实体边界、历史整改约束与多用户数据模型 | 当前进度、部署操作 |
| `progress.md` | 生产运行基线、阶段里程碑总表、近期进展与 handoff | 稳定设计规范 |
| `runbook.md` | 本地开发、验证、生产部署、回滚和 dogfood 流程 | 架构设计、任务状态 |
| `../AGENT_INTERFACES.md` | CLI、stdio MCP、Remote MCP 契约与接入方式 | 应用业务逻辑、生产部署 |
| `../../README.md` | 面向使用者的项目概览和最短启动入口 | 详细架构与工程状态 |
| `../../AGENTS.md` | Agent 必须先读取的协作约束与路由 | 重复维护上述规范正文 |
| GitHub Issues / PRs | 活跃任务状态、dogfood 反馈、审查与收口记录 | 稳定架构与运行手册 |

同一事实只允许一个权威正文。其他文件需要该事实时使用链接或极短摘要，不复制可独立演化的表格、步骤、状态或验收条件。若源码、运行状态与文档冲突，先以源码和实测为准，再在同一批次修正对应权威文件。

## 渐进读取顺序

1. 所有任务：`scope.md` → `progress.md` → 当前目标 GitHub Issue / PR；
2. 编码与架构任务：再读 `architecture.md`；
3. 数据库任务：再读 `domain-model.md`；
4. 本地、迁移、部署或 dogfood：再读 `runbook.md`（dogfood 产品反馈直接创建带 `dogfood` label 的 GitHub Issue）；
5. CLI/MCP 操作：只在需要时读 `../AGENT_INTERFACES.md`。

## Authority 边界

- 文档与 Issue 讨论不授予生产写入、部署、删除、push、merge 或公开发布权限；
- Worker 可以在明确的文件白名单与独立 worktree 内实现，不能自行扩大到生产；
- Reviewer 的 verdict 是独立质量证据，不是 mutation authority；
- 生产迁移必须逐批取得明确授权并遵循 `runbook.md` 的备份、验证和回滚门禁；
- 凭据、生产备份、原始 provider 日志和私有数据不得进入 Git。
