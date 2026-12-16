# DevScope 架构

本文是当前代码架构、组件职责与依赖方向的唯一事实来源，只描述已经实现的结构。项目范围与非目标见 [scope.md](scope.md)，数据实体和演进约束见 [domain-model.md](domain-model.md)，阶段进展见 [progress.md](progress.md)，活跃任务跟踪在 GitHub Issues / PRs。

## 系统边界

```text
浏览器
  │
  ▼
Next.js Web :3000
  │  /api/trpc 与 /api/agent 反向代理
  ▼
Fastify + tRPC API :3100
  ├── PostgreSQL + pgvector :5432
  ├── GitHub API
  ├── DeepSeek 或其他 OpenAI-compatible API
  ├── BGE-M3 embedding 服务

后台执行面
  API / Scheduler → PostgreSQL jobs → Worker
    ├── analysis.health → workflow_executions / workflow_reports
    ├── graph.rebuild   → repo_relationships
    ├── trending.sync.github → github_trending_snapshots / entries
    ├── radar.discover.github → radar_candidates
    └── external-resource.content → external_resource_contents

统一 Agent 调用面
  CLI / MCP → API Client → tRPC API

独立 CLI Skills
  repo-fetch → repo-analyze → report-generate
```

生产环境由 Nginx 作为唯一公开入口。Web、API 和 PostgreSQL 只绑定到回环地址，不能直接暴露到公网。

### 独立 HTTPS 入口

仓库提供 `docker-compose.https.yml`，以独立 project/container `devscope-https` 仅发布
TCP 443，通过显式 external network 连接现有 `api:3100`、`web:3000`，不包含业务服务、
数据库、共享 HTTP Nginx 或 `depends_on`。`nginx/https/nginx.conf` 只接受
`devscope.cn` / `www.devscope.cn`，使用 TLS 1.2/1.3，不加载同机其他应用的 shared routes。

HTTP 与 TLS 共用 `nginx/conf.d/devscope-locations.inc` 中原有四类代理路径，保留 SSE、WebSocket
和基于真实 `$scheme` 的 `X-Forwarded-Proto`。`nginx/https/nginx.conf` 将 `https://www.devscope.cn/*`
统一 `308` 归拢至 `https://devscope.cn$request_uri`，保证浏览器 `Origin` 与 `APP_ORIGIN` 一致。
TLS 精确加载服务器 `devscope-auth.conf`（缺失则配置检查失败）：在 `single-user` 模式下启用 Basic Auth，
在生产 `invite-beta` 模式下切换为 `auth_basic off;`（由应用层 OAuth/Session/PAT 鉴权，`.devscope.htpasswd`
留作回滚备份）。注意 `./nginx/https/nginx.conf` 为单文件 bind mount，变更后须重建 `devscope-https`
才能看到新 inode。
完整证书目录只读挂入 TLS 容器，使 Certbot `live → archive` 轮换 symlink 持续可见。

HTTP 入口的服务器专属片段分为 ACME bootstrap 和精确域名 redirect 两阶段，未安装时保留
原默认 HTTP 行为。ACME 只从独立 webroot 公开单段 token 文件；TLS 外部验收后才启用域名
308（共享应用的 HTTP locations 在两个目标域名仍保留原路由），IP/loopback/其他 Host 仍落
默认 HTTP server。Certbot 为 profile-gated one-shot，
只使用 `certonly` / `renew`，其 state/work/logs 持久化在服务器；无容器挂载 Docker socket。
服务器 systemd timer 每日两次检查续期，wrapper 在成功后先 `nginx -t` 再 reload 独立 TLS
edge；dry-run 不 reload。部署与验收状态不由本节推导，操作见 [运行手册](runbook.md#独立-https-入口与续期)。

## Monorepo 职责

| 目录              | 职责                                                            |
| ----------------- | --------------------------------------------------------------- |
| `apps/web`        | Next.js App Router 页面、组件、tRPC 客户端和 SSE 交互           |
| `apps/api`        | Fastify 入口、tRPC 路由、Agent/Workflow SSE 路由和调度器        |
| `apps/worker`     | 持久任务领取、续租/恢复、健康分析、图谱重建与候选入箱          |
| `apps/cli`        | 可安装的 `devscope` CLI、JSON 输出和退出码                     |
| `apps/mcp`        | MCP stdio Server 与工具注册                                    |
| `packages/ai`     | OpenAI-compatible 的统一文本、流式和结构化输出接口              |
| `packages/client` | tRPC transport、认证请求头、公开调用 facade 与响应校验          |
| `packages/db`     | Drizzle schema、数据库访问、GitHub 数据采集和分析管道           |
| `packages/shared` | Zod schema、共享 TypeScript 类型、GitHub 客户端                 |
| `skills`          | 可独立执行或通过管道组合的命令行工具                            |

主要依赖方向：

```text
apps/web ───────────────► packages/shared
apps/api ───────────────► packages/ai, packages/db, packages/shared
apps/worker ─────────────► packages/db, packages/shared
apps/cli ───────────────► packages/client ───────────────► tRPC API
apps/mcp ───────────────► packages/client ───────────────► tRPC API
packages/db ────────────► packages/ai, packages/shared
skills/repo-analyze ────► packages/ai, packages/shared
skills/repo-fetch ──────► packages/shared
skills/report-generate ─► packages/shared
```

共享包不能反向依赖应用层；Web 不直接连接数据库。CLI 与 MCP 也不能直接依赖数据库或 AI 包，所有业务行为都经 API 执行。这样可以让未来应用鉴权、租户隔离、限流和审计在服务端统一生效。

## 请求与数据流

### Web 请求

浏览器统一访问同源路径：

- tRPC：`/api/trpc/*`
- Agent SSE：`/api/agent/*`

Next.js 根据 `API_REWRITE_TARGET` 将请求转发到 API 服务，开发默认值为 `http://localhost:3100`，生产容器中为 `http://api:3100`。

### 仓库分析

```text
GitHub 数据 → 数据库存储/聚合 → AI 结构化分析 → Zod 校验 → 页面或报告
```

仓库详情页可以启动单仓库健康分析。交互式 Agent 路径通过 SSE 推送过程事件，
请求取消会沿 Web proxy、API、workflow runner 传到模型请求；流意外中断不会伪装成完成。
需要跨进程恢复的健康分析则先创建 `analysis.health` job，由 Worker 领取、续租和重试。
两条入口最终共用同一个数据库 workflow runner：结构化报告先经过 Zod 校验，再通过
数据库事务写入 `workflow_reports` 并把对应 `workflow_executions` 标记为 `completed`。

```text
仓库详情页
  → SSE: POST /api/agent/workflow/stream
    或 tRPC startHealthAnalysis → jobs → Worker
  → workflow_executions (pending / running)
  → Agent 分析 + Zod 校验
  → PostgreSQL 事务：workflow_reports + execution completed
  → 仓库报告历史 / 报告详情页
```

PostgreSQL 是报告的事实来源。`reports/<executionId>` 仍可生成 JSON/Markdown，
但只作为可选导出缓存；容器文件写入失败或容器重建不会影响已入库报告的读取。
报告列表和详情查询都显式按服务端解析的 `userId` 过滤：本地 `single-user` 来自兼容单用户上下文，生产 `invite-beta` 来自服务端已校验的 Session 或 PAT 主体。

### 持久后台任务

API 内 scheduler 按日创建带 `userId` 和 `idempotencyKey` 的
`radar.discover.github` 与 `trending.sync.github` 任务，不直接调用外部发现源；“发现”页面的
两个手动同步入口也只创建相同的持久任务。用户发起的健康分析和图谱重建同样进入 `jobs`
队列。独立 Worker 使用 PostgreSQL
lease 与 `FOR UPDATE SKIP LOCKED` 领取任务，失败后进入 `retry_wait`，超过最大尝试
次数后进入 `dead`；进程中断留下的过期 lease 会被重新排队。

```text
API / Scheduler → jobs → Worker → workflow / graph / radar 数据
```

两条发现管线互不混算：

```text
GitHub Trending HTML（主源）/ GitHub 托管快照（网络回退）
  → trending.sync.github
  → github_trending_snapshots + github_trending_entries
  → GitHub Trending 页面

GitHub Search + 已关注仓库语言分布
  → radar.discover.github
  → radar_candidates + deterministic_score + score_breakdown
  → DevScope 发现榜
```

Trending 是全局来源快照，保留 GitHub 的 `daily`、`weekly`、`monthly` 原始排名，不承载
用户偏好。解析器只识别仓库链接、描述、语言、stars、forks 和周期新增 stars 等稳定语义；
空页面或关键指标结构变化会使任务失败并重试，不会覆盖上一份成功快照。同日同周期重试在
数据库事务中整体替换 entries，避免半份榜单。

Worker 优先抓取 GitHub 官方 Trending HTML。若生产网络无法连接 `github.com`，才回退读取
MIT 许可的 `isboyjc/github-trending-api` 由 GitHub Actions 生成并托管在
`raw.githubusercontent.com` 的 JSON 快照；回退数据必须通过字段、仓库 URL、指标和 48 小时
新鲜度校验，否则任务继续失败并保留上一份成功快照。GitHub Search 不参与这条回退路径。

解析行为参考了 MIT 许可项目
[`ecrmnn/trending-github`](https://github.com/ecrmnn/trending-github)、
[`doforce/github-trending`](https://github.com/doforce/github-trending) 和
[`antonkomarev/github-trending-archive`](https://github.com/antonkomarev/github-trending-archive)、
[`isboyjc/github-trending-api`](https://github.com/isboyjc/github-trending-api)
的字段选择、周期参数与失败重试思路；DevScope 实现为独立编写的薄 TypeScript 解析器，
没有复制第三方代码或内部 API 结构。

Radar 候选按 `(userId, fullName)` 去重，并保留查询条件、topics、创建/更新时间等发现证据。
确定性评分由 GitHub stars、最近 push、forks 和用户已关注仓库的语言分布组成，四项贡献写入
`score_breakdown`，总分可复算且不依赖模型。候选不会自动写入正式 `repositories`，只有用户在
发现页明确采集后才进入仓库工作区。研究 Agent、digest 和反馈闭环仍属于后续迭代。

AI 层统一使用 `openai-compatible` provider：优先读取 `OPENAI_COMPATIBLE_*`，
`DEEPSEEK_*` 保留为显式回滚配置，当前生产默认为 MiniMax M3（大陆站
`api.minimaxi.com/v1`）。provider 请求差异（`max_completion_tokens`、
`thinking: disabled`、`response_format` 取舍）统一收敛在 `packages/ai` 的
request builder，调用点不散落 provider 判断；结构化输出走严格 JSON prompt +
Zod fail closed。未配置 API Key 时会在初始化阶段明确失败。BGE-M3 embedding
与 pgvector 1024 维独立配置，不随文本模型切换变化。

### 语义搜索

BGE-M3 生成 1024 维向量，数据库通过 pgvector 保存和检索。服务可使用硅基流动或其他 OpenAI-compatible embedding endpoint。

### 关系图谱

图谱包含仓库、语言和技术栈三类节点。仓库相似边来自仓库级向量，语言边来自仓库主语言；
依赖重建会从 SBOM 识别 React、Vue、Spring Boot 等稳定技术栈，并写入
`tech-stack/<slug>` 轻量节点。`deps.dev` 的 `SOURCE_REPO` 只用于连接已经采集的仓库，
不会再把 lodash 等公共库的源码仓库提升为技术栈节点。技术栈轻量行不参与采集、向量化或仓库列表。
前端默认使用 2D 渲染，并在桌面 WebGL 可用且未开启减少动态效果时允许手动切换到 3D；
两种模式分别持久化布局，切换时会卸载未使用的渲染器，避免 3D 的 WebGL 与动画循环在后台继续运行。

3D 渲染沿用 Three.js / `react-force-graph-3d`：仓库球体使用程序化表面颜色与粗糙度，技术栈
使用受光的八面体，环境反射仅在挂载时生成一次。普通节点和文字不做全场景 Bloom，画布与后处理缓冲区统一限制为最多 1.5 倍像素比。
初始取景优先包含至少两条连接的主图节点（不足三个时取全图），孤立节点仍保留在场景中，可缩放查看。
语言黑洞由可遮挡背景几何体的黑色核心、面向相机的观测图像组成；固定轨道平面的投影与
近似后方光弧随相机角度变化，光子环不随平面吸积盘退化成侧面的细线。
`apps/web/src/lib/graph-black-hole.ts` 维护对应 shader 与透镜筛选。

所有可见黑洞保留轮廓，近处增加盘面纹理；背景扭曲共用一次场景采样 pass，每帧最多
处理 8 个投影半径至少 2 CSS px 的黑洞，优先焦点及较大投影，离屏剔除，重叠区域只取
最强透镜。半径随世界尺寸和相机距离变化，不使用固定像素圈。搜索定位同时设置选中状态。
这是实时视觉近似，不求解相对论光线轨迹；屏幕空间扭曲不区分前景/背景深度，不重建
画面外或被遮挡的信息。减少动态效果时页面回退 2D；3D 组件自身也冻结盘面时间并关闭透镜。


### CLI Skills

```bash
echo "vercel/next.js" \
  | npx tsx skills/repo-fetch/index.ts --include-issues --include-commits \
  | npx tsx skills/repo-analyze/index.ts \
  | npx tsx skills/report-generate/index.ts --title "Next.js 分析报告"
```

三个工具以 JSON/stdin 为主要衔接方式，适合单独使用，也适合脚本编排。
`repo-analyze` 同时接受逐行 `owner/repo` 和 `repo-fetch` 输出的 JSON 数组；JSON 中的采集结果
会作为受长度限制的分析上下文，而不是被丢弃。

### 用户数据边界

`repositories` 表示可共享的 GitHub 仓库实体；`user_watched_repositories` 表示用户与仓库的
关联，并承载备注、star 时间和关注设置。列表、详情、搜索、分组、任务、报告和图谱都以该关联
或显式 `userId` 作为可见性边界：本地默认 `single-user` 使用单用户兼容解析器，生产 `invite-beta` 使用服务端已校验的 Session / PAT 主体与用户级加密 `github_credentials`。

外部资源（文章、论文、网站）使用独立的 `external_resources`、
`external_resource_saves`、`external_resource_groups`、`external_resource_group_members` 和
`external_resource_contents` 表，不复用仓库表或仓库分组成员表。保存行为默认仍为
`preview_only`：只保存 URL 与预览元数据，不自动触发正文抓取、分块或 embedding；用户可通过显式
`enableContent` 将其单向切换为 `content`，随后再通过正文请求触发采集；正文请求通过
`jobs` 由 Worker 抓取 HTML/PDF 并持久化正文状态。Web `/resources` 提供预览卡片工作区、类型/状态/关键词筛选、收藏元数据编辑、正文状态和独立分组管理；外部资源分组与 GitHub 仓库分组暂不互通。

### CLI 与 MCP

`packages/client` 是面向外部调用面的稳定 facade。它通过 tRPC HTTP transport 调用 API，并使用 Zod 再次校验响应。`apps/cli` 将该 facade 映射为稳定 JSON 命令；`apps/mcp` 导出 MCP Server，既可通过 `devscope-mcp` 以本地 stdio 运行，也由 `apps/api` 在 `POST /mcp` 以无状态 Streamable HTTP（进程内 `fastify.inject()`，复用全部 PAT 鉴权/scope/限流/审计与租户隔离）直接托管。

```text
人类 / shell / Agent ──► devscope CLI ─┐
MCP Host / Agent ──────► MCP stdio ────┼──► API Client ──► Fastify + tRPC API
MCP Host / Agent ──────► POST /mcp ────┘    (进程内 inject，PAT-only)
```

当前范围包含健康检查、仓库列表/详情/采集、向量化状态、语义搜索、仓库备注、健康分析，
以及分组的扁平兼容读取、树读取、聚合成员、创建、移动、同级重排和成员增删。分组树的递归、
计数、membership 来源与事务规则位于 `packages/db` 领域函数和 API 边界；Web、Client、CLI 与
MCP 只消费同一契约，不各自复制第二套树业务逻辑。采集仍由 API 执行业务逻辑；MCP 工具不会
在本地直接调用 GitHub、数据库或模型服务。

`repository_groups` 使用单父级邻接表。`groups.getAll`、`groups.getWithMembers` 和 `repoCount`
保留旧扁平/直接成员语义；`groups.getTree` 和 `groups.getAggregateWithMembers` 承载树与后代
聚合语义。这样旧调用方不会因层级功能静默改变结果，新调用面又能获得真实 membership 来源。

现有 Agent 接口也包含外部资源预览收藏、正文启用、正文请求/状态/读取和独立分组。保存默认仍为
`preview_only`；启用和正文请求只写入状态/任务，不在 CLI/MCP/API 请求线程直接联网，MCP 工具不会在本地直接调用
GitHub、数据库或模型服务。

## 类型与验证边界

- TypeScript：编译期类型检查；
- Zod：API 输入、输出与 AI 结构化结果的运行时校验；
- tRPC：Web 与 API 的类型共享；
- Drizzle：数据库 schema 和查询类型推断。

这些机制不能替代鉴权和租户隔离。应用支持两种显式认证模式：

- `single-user`（本地开发默认）：保留历史单用户兼容解析与 `publicProcedure`，只适合本地或外层访问控制保护下运行；
- `invite-beta`（当前生产模式）：通过 fail-closed 路由注册表、GitHub OAuth（PKCE S256 + 浏览器绑定 state + 最小权限）、服务端 opaque Session + CSRF/Origin 校验、一次性邀请、`DEVSCOPE_TOKEN` PAT、用户级加密 `github_credentials` 与 `user`/`system` Worker 主体拆分实现邀请制多用户隔离。

## 当前风险与演进方向

### 多用户内测与公开产品边界

生产已进入邀请制多用户内测（`invite-beta`），未认证请求默认 fail-closed 拒绝，用户任务不会回退到进程级 `GITHUB_TOKEN`。但面向公开自由注册的自助账号删除/数据导出（`deletion_requests` / `retention_holds` / tombstone）、告警面板与恢复演练尚未实现，扩大到公开注册前仍须完成对应阶段。

### 数据库演进

Drizzle baseline 及后续显式迁移已纳入版本控制。迁移 `0004` 把历史误用 `serial` 的外键改回
普通 `integer`，建立用户仓库真实唯一约束，并把备注/star 时间和图边回填到用户边界。
当前已确认的仓库稳定 ID、Release ID 容量、采集原子性、技术栈节点解耦、
deps.dev 缓存恢复与邀请制多用户数据边界统一维护在 [数据领域模型](domain-model.md)，后续演进任务跟踪在 GitHub Issues（公开注册前剩余项见 Issue #99）。
后续 schema 变化仍必须生成、实测和审查显式迁移；公开版前还需进行多用户数据演练。

### 实验能力

仓库健康分析的报告入库、历史列表和详情读取已经形成可恢复的数据库链路。
调度器和 Worker 已通过持久 jobs 解耦；Trending 快照和带确定性评分的 Radar 候选已形成两条
独立基础管线，但 Radar 尚未包含研究 Agent、digest 和反馈闭环。其他报告类型仍包含可选配置
或未完成路径，应继续与稳定核心解耦，
不应阻塞仓库、搜索和基础分析功能。未来接入自研工作流系统时，应通过独立适配层接入，
不要把外部执行器协议写入现有报告数据模型。

### 生产边界

- Nginx 是唯一公网入口；
- Web、API、PostgreSQL 仅绑定回环地址；
- `single-user` 部署在应用鉴权未启用时使用反向代理访问控制；生产 `invite-beta` 由应用层 OAuth/Session/PAT 鉴权；
- 密钥只进入服务器环境文件或密钥系统，不进入 Git；
- 部署必须使用干净工作树、可追溯镜像和显式迁移。

具体操作见 [运行手册](runbook.md)。
