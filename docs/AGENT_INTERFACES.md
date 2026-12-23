# Agent 调用接口

DevScope 提供统一 API Client、`devscope` CLI 和 MCP stdio Server。CLI 与 MCP 都是现有 API 的薄适配层，不直接连接 PostgreSQL、GitHub、embedding 服务或 AI Provider。

本文只维护 Agent 接口契约和连接方式。项目范围与鉴权边界以 [Harness scope](project-harness/scope.md) 为准，生产访问控制和隧道操作以 [运行手册](project-harness/runbook.md) 为准。

## 当前边界

- 生产环境（`https://devscope.cn`）运行在邀请制多用户内测模式（`API_AUTH_MODE=invite-beta`），CLI/MCP 统一使用 Web `/settings` 生成的个人访问令牌 `DEVSCOPE_TOKEN`（`dsk_...`，区分 `read` / `write` 权限，按当前用户租户边界执行）。
- 本地开发或显式保留 `single-user` 的私有部署默认访问 `http://localhost:3100`；若仍使用 Nginx Basic Auth 保护，可成对设置 `DEVSCOPE_USERNAME` / `DEVSCOPE_PASSWORD`（**禁止与 `DEVSCOPE_TOKEN` 同时设置**，API 也会拒绝混合凭据）。
- `DEVSCOPE_TOKEN` 与 Basic Auth 均只允许发送到 `https://` 或本机回环地址；公网 `http://` 会被 Client 拒绝，避免凭据明文经过网络。
- 不支持 `--password` 参数，避免密码或令牌出现在 shell history 或进程列表。
- 健康分析、图谱重建和技术雷达发现任务使用 PostgreSQL 持久队列与独立 Worker；现有仓库采集和向量化路径仍由 API 调度，不应把二者混为同一可靠性等级。

## 连接配置

| 环境变量            | 必需性 | 说明                                                               |
| ------------------- | ------ | ------------------------------------------------------------------ |
| `DEVSCOPE_BASE_URL` | 可选   | API 或反向代理根地址，默认 `http://localhost:3100`                 |
| `DEVSCOPE_TOKEN`    | 推荐   | `invite-beta` Bearer PAT（`dsk_...`，不可与 Basic Auth 同时设置）  |
| `DEVSCOPE_USERNAME` | 成对   | 传统 `single-user` + Nginx Basic Auth 用户名                       |
| `DEVSCOPE_PASSWORD` | 成对   | 传统 `single-user` + Nginx Basic Auth 密码                         |

凭据从调用进程环境读取，不会自动从项目 `.env` 加载；`DEVSCOPE_TOKEN` 不可与 `DEVSCOPE_USERNAME` / `DEVSCOPE_PASSWORD` 混用。远程优先使用 `https://devscope.cn`，不得关闭 TLS 校验。原 SSH tunnel 的本机回环入口继续保留，适合受控运维场景；不要把带认证的 Client 指向公网 HTTP，也不要用公网 HTTP 的 308 代替安全连接。

本地示例：

```bash
export DEVSCOPE_BASE_URL=http://localhost:3100
```

生产 `invite-beta` 环境示例（推荐）：

```bash
export DEVSCOPE_BASE_URL=https://devscope.cn
export DEVSCOPE_TOKEN='dsk_your_personal_access_token'
```

传统 `single-user` + Basic Auth 环境示例：

```bash
export DEVSCOPE_BASE_URL=https://devscope.cn
export DEVSCOPE_USERNAME='your-username'
export DEVSCOPE_PASSWORD='your-password'
```

不要把真实凭据写进仓库、共享脚本或 MCP 配置模板。实际使用时优先由密码管理器、系统服务或 Agent Host 的密钥配置注入。

## CLI

### 从 GitHub Releases 安装

使用 Node.js 20 或更新版本，通过一条命令全局安装 `devscope` 和 `devscope-mcp`。安装无需 npm 账号，也无需 clone 源码。

```bash
npm install -g https://github.com/baisiqi6/DevScope/releases/latest/download/devscope-agent.tgz
```

在 DevScope 的 Web `/settings` 生成个人访问令牌后，配置 CLI 并检查连接。

```bash
export DEVSCOPE_BASE_URL=https://devscope.cn
export DEVSCOPE_TOKEN='dsk_your_personal_access_token'
devscope --version
devscope health
```

### 本地运行

```bash
pnpm install
pnpm build
node apps/cli/dist/index.js --help
```

如果希望在本机以 `devscope` 命令调用，可在构建后链接 workspace 包：

```bash
pnpm --dir apps/cli link --global
devscope --help
```

### 命令

```bash
devscope health
devscope repo list --limit 20 --offset 0
devscope repo list --group-id 3 --direct-only --language TypeScript --sort-by priority
devscope repo get 1
devscope repo priority 1 3
devscope repo releases 1 --limit 10
devscope repo delete-impact 1
devscope repo archive 1
devscope repo unarchive 1   # 需要从 list/delete-impact 记录 repo-id
devscope repo delete 1 --confirm
devscope repo collect vercel/next.js
devscope repo collect vercel/next.js --wait --timeout-ms 300000
devscope repo collect vercel/next.js --skip-embeddings
devscope repo embedding-status 1
devscope repo note 1 "重要项目"
devscope search vercel/next.js "如何部署" --limit 5
devscope search vercel/next.js "如何部署" --no-answer
devscope group list
devscope group tree
devscope group create "前端框架" --description "前端相关仓库"
devscope group create "Vue 生态" --parent-id 1
devscope group update 1 --name "前端框架" --description "前端相关仓库" --color blue --icon folder
devscope group delete 1 --confirm
devscope group members 1
devscope group aggregate-members 1
devscope group digest 1 --days 30 --direct-only
devscope group move 2 1
devscope group move 2 root
devscope group reorder 1 4 3 2
devscope group reorder root 5 1
devscope group add 1 5
devscope group remove 1 5
devscope resource list [--type article|paper|website]
devscope resource save https://example.com --type website --title "示例网站" --tags ui,素材
devscope resource get 1
devscope resource update 1 --read --pin
devscope resource remove 1
devscope resource content-enable 1
devscope resource content-request 1
devscope resource content-status 1
devscope resource content-read 1
devscope resource-group list
devscope resource-group create "UI 素材"
devscope resource-group members 1
devscope resource-group add 1 1
devscope resource-group remove 1 1
devscope analyze start vercel/next.js
devscope analyze status <execution-id>
devscope analyze report <execution-id>
devscope analyze report <execution-id> --wait --timeout-ms 300000
```

仓库列表、详情以及直接、聚合和未分组的仓库摘要通过现有 API 返回同一组外部贡献与 AI 协作信号。CLI 仓库读取、分组成员命令及 stdio、Remote MCP 对应工具保留这些字段。

- `openIssueCount`、`openPrCount` 分别统计开放 Issue 和开放 PR，兼容字段 `openIssues` 保留原口径。
- 按 `UPDATED_AT DESC` 抽样最多 20 条已合入 PR，再排除 Bot。`recentMergedPrCount`、`recentExternalMergedPrCount` 分别记录样本中的人工 PR 总数与外部人工 PR 数，`latestMergedPrAt` 为这些人工 PR 中最近的合入时间。
- `aiPolicyFiles` 是规则文件路径数组，`aiPolicyExcerpts` 是带来源 `path` 和脱敏文本 `excerpt` 的数组。`contributionSignalsFetchedAt` 为最近成功采集时间。

两个时间字段使用 ISO 字符串。8 个字段可为 `null`，旧版响应可以省略字段。成功采集后的零计数和空数组表示明确的空结果。采集口径见 [领域模型](project-harness/domain-model.md#外部贡献与-ai-协作信号)。

`0020` 回滚 SQL 在同一事务内确认没有已应用的更新迁移，并撤回 `0020` 的 Drizzle 迁移记录，支持再次应用该迁移。

正常结果以 JSON 写入 stdout。错误以 JSON 写入 stderr：

- `0`：成功；
- `1`：连接、API、校验或业务执行失败；
- `2`：命令或参数错误。

`repo list` 可以组合以下参数。stdio 与 Remote MCP 使用同一口径，默认按 Star 倒序，空值排在最后，同值按仓库 ID 倒序。

| CLI 参数 | MCP 参数 | 说明 |
| --- | --- | --- |
| `--limit <1-100>`、`--offset <n>` | `limit`、`offset` | 分页，默认 50 条、偏移 0 |
| `--search <text>` | `search` | 匹配仓库全名、描述或当前用户备注，忽略大小写 |
| `--language <lang>` | `language` | 主要语言，忽略大小写 |
| `--group-id <id>`、`--direct-only` | `groupId`、`includeSubgroups` | 默认含子分组，`--direct-only` 需要指定分组 |
| `--license-status <status>` | `licenseStatus` | `standard_open_source`、`source_available`、`no_license`、`unknown` |
| `--min-priority <0-100>` | `minPriority` | 最低优先级 |
| `--max-open-prs <n>` | `maxOpenPrs` | 最多开放 PR 数，只匹配已采集该指标的仓库 |
| `--min-external-pr-ratio <0-1>` | `minExternalPrRatio` | 外部人工 PR 占比下限，只匹配可计算占比的仓库 |
| `--has-ai-policy-file <name-or-path>` | `hasAiPolicyFile` | 匹配完整路径或斜杠后的后缀，忽略大小写 |
| `--sort-by <field>` | `sortBy` | `stars`（默认）、`name`（按仓库全名排序，忽略大小写）、`forks`、`priority`、`lastFetchedAt`、`starredAt`、`openPrCount`、`externalPrRatio`、`latestMergedPrAt` |
| `--sort-order <asc\|desc>` | `sortOrder` | 正序或倒序 |

`repo priority <repo-id> <0-100>` 写入当前用户关注仓库的优先级，PAT 需要 `write` scope。
`repo releases <repo-id> [--limit <1-50>]` 读取已采集的 Release，默认返回 10 条。Release `id` 是无损的正十进制字符串，`read` PAT 可调用。

`repo collect --wait` 会轮询向量化状态，默认间隔 `1000ms`、超时 `300000ms`。`--skip-embeddings` 与 `--wait` 不能同时使用。

`analyze report --wait` 会轮询分析执行状态直到完成或失败，默认间隔 `1000ms`、超时 `300000ms`。

`group delete` 是 destructive 操作，必须显式传入 `--confirm`；含子分组的目标会被 API 拒绝。
`group update` 至少传入一个可更新字段（`--name`、`--description`、`--color` 或 `--icon`）。
`group digest <group-id> [--days <1-90>] [--direct-only]` 读取当前用户的分组近期动态，默认回顾 7 天并包含所有子分组。CLI 与 stdio、Remote MCP 都返回 `groups.getActivityDigest` 的版本、活跃仓库和待刷新仓库数据，`read` PAT 即可调用。Release `id` 为正十进制字符串，列表最多 100 条，`summary.releaseCount` 保留窗口内总数。聚合口径见 [数据领域模型](project-harness/domain-model.md#分组近期动态简报)。

## MCP Server

### 远程托管 MCP（零安装推荐）

在 Web `/settings` 创建个人访问令牌，然后在支持 Streamable HTTP 和自定义请求头的 MCP Host 中添加 `https://devscope.cn/mcp`。以下为配置示例，请按 Host 格式填写 URL 和 `Authorization` 请求头。令牌优先通过 Host 的密钥配置注入。

```json
{
  "mcpServers": {
    "devscope": {
      "type": "http",
      "url": "https://devscope.cn/mcp",
      "headers": {
        "Authorization": "Bearer dsk_your_personal_access_token"
      }
    }
  }
}
```

远程入口使用无状态 JSON 响应，每次向 `POST /mcp` 发送请求都需携带 Bearer PAT。`read` 令牌可调用只读 API，写入需要 `write` 令牌。其他方法返回 `405` 和 `Allow: POST`。开发环境的 `single-user` 模式沿用部署侧的访问控制，API 层无需 PAT。

直接发送 JSON-RPC 时，设置 `Content-Type: application/json` 和 `Accept: application/json, text/event-stream`。仅声明接受 JSON 会返回 `406`。初始化后，后续请求携带协商出的 `MCP-Protocol-Version`。[Streamable HTTP 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

```bash
curl https://devscope.cn/mcp \
  -H "Authorization: Bearer ${DEVSCOPE_TOKEN}" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"devscope-check","version":"1.0.0"}}}'
```

### GitHub Releases 本地安装（CLI + stdio MCP）

使用 [GitHub Releases 安装命令](#从-github-releases-安装) 安装 `devscope` 与 `devscope-mcp`，然后在 MCP Host 中配置 stdio Server。将 Web `/settings` 生成的个人访问令牌通过 `DEVSCOPE_TOKEN` 传给该进程。

```json
{
  "mcpServers": {
    "devscope": {
      "command": "devscope-mcp",
      "env": {
        "DEVSCOPE_BASE_URL": "https://devscope.cn",
        "DEVSCOPE_TOKEN": "dsk_your_personal_access_token"
      }
    }
  }
}
```

如果 MCP Host 的 `PATH` 未包含 npm 全局可执行文件目录，可将 `command` 设为 `devscope-mcp` 的绝对路径。

### 工具列表

| 工具名称                               | 行为      | 说明                             |
| -------------------------------------- | --------- | -------------------------------- |
| `devscope_health`                      | 只读      | 检查 API 状态                    |
| `devscope_list_repositories`           | 只读      | 按分组、贡献指标等筛选和排序已采集仓库 |
| `devscope_get_repository`              | 只读      | 读取仓库详情                     |
| `devscope_update_repo_priority`        | 写入      | 更新当前用户关注仓库的优先级，PAT 需 `write` |
| `devscope_get_repository_releases`    | 只读      | 读取已采集的 Release，ID 为正十进制字符串 |
| `devscope_get_repository_delete_impact` | 只读     | 预览删除影响（含技术栈关系）     |
| `devscope_archive_repository`          | 写入      | 归档当前用户的仓库收藏           |
| `devscope_unarchive_repository`        | 写入      | 按 repoId 恢复归档仓库           |
| `devscope_delete_repository`           | 破坏性写入 | 需 `confirm=true` 的永久删除     |
| `devscope_collect_repository`          | 写入/外部 | 采集 GitHub 数据并写入数据库     |
| `devscope_get_embedding_status`        | 只读      | 查询向量化进度                   |
| `devscope_semantic_search`             | AI 查询（需 `write` 令牌） | 搜索仓库内容，可生成 AI 回答     |
| `devscope_list_groups`                 | 只读      | 列出当前用户的仓库分组           |
| `devscope_get_group_tree`              | 只读      | 读取单父级分组树与聚合计数       |
| `devscope_update_repo_note`            | 写入      | 更新仓库备注                     |
| `devscope_get_group_members`           | 只读      | 读取分组成员及关联仓库           |
| `devscope_get_aggregate_group_members` | 只读      | 读取分组及后代仓库与直接归属来源 |
| `devscope_get_group_activity_digest`   | 只读      | 读取分组发版、活跃和待刷新仓库，`days` 为 1–90，`includeSubgroups` 默认开启 |
| `devscope_create_group`                | 写入      | 创建仓库分组                     |
| `devscope_update_group`                | 写入      | 更新分组名称、样式和说明         |
| `devscope_delete_group`               | 破坏性写入 | 需 `confirm=true`，仅允许叶子组   |
| `devscope_move_group`                  | 写入      | 移动分组到父级或根级             |
| `devscope_reorder_group_siblings`      | 写入      | 按完整 ID 排列事务化重排同级分组 |
| `devscope_add_repo_to_group`           | 写入      | 添加仓库到分组                   |
| `devscope_remove_repo_from_group`      | 写入      | 从分组移除仓库                   |
| `devscope_list_external_resources`     | 只读      | 列出文章、论文和网站预览卡片     |
| `devscope_save_external_resource`      | 写入      | 保存外部资源 URL（当前 `preview_only`） |
| `devscope_get_external_resource`       | 只读      | 读取外部资源预览卡片             |
| `devscope_enable_external_resource_content` | 写入 | 将已收藏资源从 `preview_only` 单向启用为 `content`；不会联网或自动入队 |
| `devscope_update_external_resource`    | 写入      | 更新外部资源备注、标签和阅读状态 |
| `devscope_remove_external_resource`    | 写入      | 删除外部资源                     |
| `devscope_request_external_resource_content` | 写入/外部 | 显式异步请求采集外部资源正文 |
| `devscope_get_external_resource_content_status` | 只读 | 查询正文采集状态与脱敏错误 |
| `devscope_read_external_resource_content` | 只读 | 读取已完成的 HTML/PDF 正文 |
| `devscope_list_external_resource_groups` | 只读    | 列出外部资源专用分组             |
| `devscope_create_external_resource_group` | 写入    | 创建外部资源专用分组             |
| `devscope_get_external_resource_group_members` | 只读 | 读取外部资源分组成员      |
| `devscope_add_external_resource_to_group` | 写入   | 添加外部资源到专用分组           |
| `devscope_remove_external_resource_from_group` | 写入 | 从专用分组移除外部资源    |
| `devscope_start_health_analysis`       | 写入/外部 | 启动后台 Agent 健康度分析        |
| `devscope_get_analysis_status`         | 只读      | 查询分析执行状态                 |
| `devscope_get_health_report`           | 只读      | 获取健康度报告                   |

### 本地 MCP 配置

先运行 `pnpm build`，再让 MCP Host 通过 Node.js 启动构建产物。以下是通用配置结构；把路径和环境值替换为实际内容：

```json
{
  "mcpServers": {
    "devscope": {
      "command": "node",
      "args": ["/absolute/path/to/DevScope/apps/mcp/dist/index.js"],
      "env": {
        "DEVSCOPE_BASE_URL": "http://localhost:3100"
      }
    }
  }
}
```

连接 `invite-beta` 环境时由 MCP Host 注入 `DEVSCOPE_TOKEN`，连接传统 Basic Auth 环境时注入 `DEVSCOPE_USERNAME` 与 `DEVSCOPE_PASSWORD`。本地 stdio 进程的 stdout 只承载协议消息，启动失败信息写入 stderr。

## 开发与验证

```bash
pnpm --filter @devscope/client typecheck
pnpm --filter @devscope/client test
pnpm --filter @devscope/cli test
pnpm --filter @devscope/mcp test
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

新增 Agent 能力时，先在 API 中建立经过 Zod 校验的稳定业务接口，再扩展 `packages/client` facade，最后分别映射到 CLI 命令和 MCP tool。不要让 CLI/MCP 形成第二套业务逻辑或数据访问模型。

旧的原始 tRPC mutation `groups.reorder` 现按根级同级重排处理，并要求提交完整、无重复的根分组
ID 集合；原先只提交部分 ID 的请求会明确失败。新调用方应使用 `groups.reorderSiblings`（Client、
CLI 与 MCP 已统一映射到该契约），不要依赖旧的部分重排行为。

技术雷达的 `jobs` 与 `radar_candidates` 当前是内部执行基础，尚未暴露 CLI/MCP 工具。
后续增加 `radar run/status/candidates/feedback/digest` 时仍应先建立按 `userId` 隔离的
API 契约，再映射到 Client、CLI 和 MCP。
