# DevScope

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

DevScope 是一个面向技术投资人和独立开发者的开源生态智能分析平台。它把 GitHub 数据采集、项目健康度分析、趋势检索、报告生成和语义搜索集中到一个单用户私有工作台中。

> 当前状态：生产已以**邀请制多用户内测（`invite-beta`）**运行（GitHub OAuth、一次性邀请码、用户级加密 GitHub 凭据与 `DEVSCOPE_TOKEN` PAT），支持 Web、CLI 与零安装托管 Remote MCP（`POST /mcp`）；公开自由注册尚未开放。本地开发默认仍以 `single-user` 模式启动。

## 已实现能力

- GitHub 仓库采集、关注列表、分组与笔记
- 仓库健康度、竞争格局和趋势分析
- DeepSeek / OpenAI-compatible AI 调用
- BGE-M3 向量嵌入与语义搜索
- Agent 流式健康分析、PostgreSQL 报告历史与报告重开
- 统一 API Client、`devscope` CLI、stdio MCP（GitHub Releases 零依赖安装包）与服务端无状态 Remote MCP（`POST /mcp`）
- 按用户隔离的仓库关系图谱、SBOM 技术栈节点与持久重建状态
- PostgreSQL 持久任务、独立 Worker、健康分析与 GitHub Search 技术候选池
- 独立的 GitHub Trending 快照榜与带可解释确定性评分的 DevScope 发现榜
- `repo-fetch`、`repo-analyze`、`report-generate` 三个 CLI Skills

健康分析报告已使用 PostgreSQL 持久化，容器内文件只作为可选导出缓存。
技术雷达当前使用已关注仓库的语言分布形成轻量兴趣信号，并保存可解释确定性评分；Agent 深度研究、日报和反馈闭环尚未完成。后续工作流接入应通过独立适配边界实现。

## 技术栈

| 层级 | 技术                                           |
| ---- | ---------------------------------------------- |
| Web  | Next.js 15、React、Tailwind CSS、shadcn/ui     |
| API  | Fastify 5、tRPC、Zod                           |
| 数据 | PostgreSQL 16、pgvector、Drizzle ORM           |
| AI   | OpenAI-compatible、DeepSeek、BGE-M3            |
| 工程 | TypeScript、pnpm、Turborepo、Vitest            |

## 本地启动

环境要求：Node.js 20+、pnpm 9+、Docker。

```bash
pnpm install
cp .env.example .env
docker compose up -d postgres
pnpm db:push
pnpm dev
```

默认地址：

- Web：`http://localhost:3000`
- API：`http://localhost:3100`
- PostgreSQL：`localhost:5432`

`pnpm db:push` 只用于本地开发。生产环境必须使用经过审查的迁移，不允许在部署脚本中隐式推送 schema。

完整配置和排障说明见 [运行手册](docs/project-harness/runbook.md)。

## 常用命令

```bash
pnpm dev          # 启动所有开发服务
pnpm lint         # ESLint 检查
pnpm typecheck    # TypeScript 与 Skills 类型检查
pnpm test         # 全量测试
pnpm build        # 全量构建
pnpm db:generate  # 生成 Drizzle 迁移
pnpm db:push      # 仅本地开发环境同步 schema
pnpm db:studio    # 打开 Drizzle Studio
```

## 项目结构

```text
apps/
  web/                    Next.js 前端
  api/                    Fastify + tRPC 后端
  cli/                    面向人类与 Agent 的 devscope 命令行
  mcp/                    基于 stdio 的 MCP Server
  worker/                 健康分析、图谱重建与技术雷达后台 Worker
packages/
  ai/                     OpenAI-compatible AI 能力
  client/                 API 调用、认证头与响应校验
  db/                     Drizzle、GitHub 数据与分析管道
  shared/                 Zod schema、共享类型与 GitHub 客户端
skills/
  repo-fetch/             仓库数据采集 CLI
  repo-analyze/           AI 健康度分析 CLI
  report-generate/        报告生成 CLI
docs/
  AGENT_INTERFACES.md     CLI、MCP 与 Agent 接入
  project-harness/
    scope.md              项目范围、非目标与渐进导航
    architecture.md       当前实现架构
    domain-model.md       数据模型与演进约束
    progress.md           基线、进展与 handoff
    runbook.md            开发、生产、回滚与 dogfood 操作
```

项目范围从 [Harness 导航](docs/project-harness/scope.md) 开始渐进读取；协作约束见 [AGENTS.md](AGENTS.md)，任务与反馈通过 GitHub Issues / PRs 跟踪。

## 当前边界与下一阶段

本地开发默认使用 `single-user` 兼容模式（`publicProcedure`），不适合直接裸露公网；生产运行于 `invite-beta` 邀请制多用户模式（fail-closed 路由注册表、GitHub OAuth + opaque Session/CSRF + PAT 租户隔离）。完整范围和非目标只维护在 [scope.md](docs/project-harness/scope.md)，数据约束只维护在 [domain-model.md](docs/project-harness/domain-model.md)，活跃任务与后续公开注册里程碑跟踪在 GitHub Issues（见 Issue #99）。

生产部署与反向代理边界见 [运行手册](docs/project-harness/runbook.md)。

CLI 与 MCP（含 Remote MCP `POST /mcp`）都复用现有 API 鉴权、配额与租户隔离，不直接连接数据库或 AI Provider。命令、环境变量和 MCP 客户端配置见 [Agent 调用接口](docs/AGENT_INTERFACES.md)。

## 贡献与提交

提交信息采用 Conventional Commits，例如：

```text
feat(api): 添加仓库分析接口
fix(web): 修复报告加载状态
docs: 更新中文开发文档
```

提交前至少运行：

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

## 许可证

本项目自有代码和文档采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。第三方组件、独立授权素材及外部数据的范围见 [第三方授权说明](THIRD_PARTY_NOTICES.md)；版权声明见 [NOTICE](NOTICE)。
