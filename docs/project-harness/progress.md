# DevScope Harness 进展

> 更新时间：2026-12-05（UTC）
> 生产运行基线：邀请制多用户内测（`API_AUTH_MODE=invite-beta` / `WORKER_AUTH_MODE=invite-beta`）已上线，server HEAD 与三业务镜像（`api`/`web`/`worker`）均为 `472229a6443ce57855b8bbc763b7acc56fce8b86`（`:rollback` 锚点 `4a3d0d756f6317844059dd93cd282b8169b2b957`）；已显式应用 `0017`–`0019` 迁移（`20` 条）
> 部署形态：Standalone
> 当前状态：生产已平滑切换为 **invite-only 多用户内测版**（GitHub OAuth + opaque Session/CSRF + 一次性邀请 + `DEVSCOPE_TOKEN` PAT + `user`/`system` Worker 隔离，`www.devscope.cn` 308 归拢至 `devscope.cn`，Nginx Basic Auth 已切为 `auth_basic off;`）；真人浏览器 OAuth 登录与密文凭据落库已实测通过。自助账号删除/导出、线上第二账号实测及公开注册前运维演练仍未启动。历史 dogfood 状态以对应 GitHub Issue/回执为准。

## 当前状态

2026-12-05（UTC）：完成邀请制多用户内测 v1 全链实现与生产平滑切流。6 个切片/配置 PR（#86、#88、#90、#92、#94、#95）全部首次绿灯合入 `main @ 472229a6443ce57855b8bbc763b7acc56fce8b86`。经受控本地镜像归档与 `SHA256SUMS` + `git bundle` 上传生产机，完成迁移前自定义逻辑备份（`pre-migration-20261205-132442.dump`，30 MB / 28 表可读）与 `0017`–`0019` 迁移（20 条迁移、9 张新表、29 条既有 `jobs` 回填），原子将既有 `users.id = 1`（172 条关注仓库）认领绑定至 `baisiqi6`（`170524062`）并升为 `admin`。先以 `invite-beta` 重建 `api`/`worker`/`web` 确认匿名 `401`/`403` 严格鉴权生效，再将 `devscope-auth.conf` 切为 `auth_basic off;`（保留 `.devscope.htpasswd` 与备份）并重载 `devscope-nginx`/`devscope-https`。外网 HTTPS 7 项冒烟与真人 `baisiqi6` GitHub OAuth 登录全部通过（`sessions.id = 1`、`github_credentials.id = 1` 密文落库、25 分钟零报错）；详细证据与未启动项见 [verification](tasks/product-6-public-multi-user-hardening/verification.md)。

2026-12-04（UTC）：PR #83（`4a3d0d756f6317844059dd93cd282b8169b2b957`）通过本地四门禁、OMP `glm-5.4` 异构只读审查 `APPROVE` 与 required `quality`/`integration` 后合入 `main`，并经受控部署 run `47291104370` 无迁移上线。服务器 HEAD、三业务镜像 revision 与目标 SHA 一致，`:rollback` 保留 `791ebab9`，`devscope-postgres`/`devscope-nginx`/`devscope-https` 未重建且健康；内部与公网 HTTPS 401/200 访问控制复核通过。随后经官方 API 受控串行重切并重向量化全部 170 个活跃正式仓库（总 chunks 由 138,123 降至 4,259，瘦身 96.92%），按 Issue #82 同口径复测全部 170 仓 1,589 条 Top-10 命中达成 0 空块、0 微碎块、170/170 干净，Issue #82 已关闭。

2026-11-11（UTC）：邀请制内测复用既有 `product-6-public-multi-user-hardening`。本人负责、小范围熟人试用已确认；在隔离分支修订 [唯一计划](tasks/product-6-public-multi-user-hardening/plan.md)，[独立复审](tasks/product-6-public-multi-user-hardening/phase-0-rereview.md) 已按实际计划与 packet 哈希登记。静态矩阵覆盖 64 个 tRPC procedure、7 条 Fastify 路径、3 个 Next handler 与 2 条 rewrite。未执行产品或 OAuth 真实验收，不代表已实现。2026-12-04 获用户开工授权并登记工程 Issue #85 后进入第一切片隔离实现。

2026-10-28（UTC）：PR #80通过required quality/integration与独立发布前审查后完成配置-only生产接入。`devscope.cn`/`www.devscope.cn` 可信HTTPS、认证首页/API/同源前端API/17静态资源、HTTP308、真实renew dry-run及服务器timer已验证；原五容器ID/image/StartedAt、原auth/.env/Compose和共享路由保持不变。初次离线镜像引用、一次CAA查询失败与SSH stdin问题均安全定位恢复，详细事实见 [verification](tasks/issue-79/verification.md)。独立生产Reviewer APPROVE并通过exact-packet gate，Harness已关闭；不把三业务镜像描述为本轮重建，不称未来真实到期换证已发生。备案号页脚留待独立Web发布。

2026-09-22（UTC）：PR #70 已通过 required checks 并完成无迁移生产部署（run `35684007072`）。服务器 HEAD 与 API/Web/Worker revision 均为 `791ebab9fd68f0e6866631d6450edec78134e660`；显式 `.env`/Nginx/custom dump 备份可用，健康、认证与配置不变量通过。生产复采 `msitarzewski/agency-agents` 得到 9 条 HN、无 warning，本次新 embedding 250/250、`completed / 100%`；独立 release closeout `APPROVED`，`DF-20260822-001` 与 release item 均已关闭。

2026-09-22（UTC，发布前阶段）：`DF-20260822-001` 的 HN enrichment 根因定位为 Algolia 合法可选字段缺失与本地 Zod `.nullable()` 契约不匹配。本地最小修复将标准列缺失值规范化为 `null`，同时保留原始 `rawJson`；focused tests、完整四项门禁和独立 Reviewer 均通过。该阶段尚未 push、部署或生产复采，随后由同日上述生产发布完成闭环。

2026-09-06（UTC）：PR #67 图谱材质与多视角黑洞升级已完成生产部署（run `34013772766`）。
服务器和三应用镜像均为 `d2c4db162acf5ac16f562c8915610f7a1de4ed07`，无数据库迁移。
业务库/Nginx/.env 备份可读，健康、访问控制与生产浏览器加载新版 shader 的检查通过。
发布节点已通过独立 closeout APPROVE 并关闭；[完整回执](tasks/graph-3d-release/verification.md)。
`DF-20260905-001` 保留待用户视觉反馈，不能用服务健康或局部 GPU 耗时代替审美/稳定 60 FPS 验收。


2026-09-03：外部资源正文采集模块已完成生产发布。PR #62 合并提交
`15d8abf7a26257bc08d7680c7fa9cdadb9c58101`，deploy run `33722303660` 显式应用
`0014`–`0016` migrations；备份、三服务重建、Nginx 校验均成功。生产只读复核确认
server/images revision 一致、正文表/claim 列/约束存在、认证 health/home `200`、未认证 `401`，
近期 API/Worker 无错误；正文采集尚未触发真实成功样本。
2026-09-03：product-11a 修复已发布（PR #64，deploy run `33727039540`）；生产资源 ID `2` 成功
通过 `content-enable`，随后显式请求进入 `pending` 并因 DNS 安全拒绝安全失败。`DF-20260902-001`
已关闭；失败 URL 未写入正文，未绕过 SSRF 防线。

- [Harness checklist](harness-checklist.json)：product-11a 已完成 `done` closeout，独立 Reviewer `APPROVED`；
- [Current task pointer](current/task_plan.md)：由Harness派生，当前任务以checklist/指针为准，不以历史发布段落判断；
- 三业务运行revision以本文顶端最近日期化基线为准；后续图谱/product-11a内容为历史快照；
- 本批次生产部署 run `33475333993` 已通过 Git bundle + 精确 SHA 镜像归档 + SSH 链路完成，并显式执行
  migration `0013`；服务器无需访问 GitHub/GHCR，数据库备份、迁移与业务服务健康检查均通过。

### Issue #54 生产 closeout

- 隔离分支 `codex/issue-54-tree-groups` 已实现单父级邻接树、组合外键、循环 trigger、按用户
  advisory lock、直接/聚合计数与真实 membership 来源；
- Shared、API、Client、CLI、MCP、首页和 `/groups` 已贯通树读取、聚合成员、创建子组、移动与
  完整同级重排，并保留旧扁平读取、直接成员与 `repoCount` 语义；
- 真实 PostgreSQL 16 + pgvector 集成门禁已连续两轮通过，每轮 9 个测试文件、57 项测试；
- 最终版本的 `lint/typecheck/test/build` 已全部通过；静态审查发现并修复一处 API 删除预检位置
  错误及聚合可见性 fallback，并补齐回归测试；Kimi K3 `thinking=max` 独立终审 `APPROVE`，
  无 P0–P3。完整证据见 [verification](tasks/issue-54/verification.md)。该本地验证记录本身不表示
  生产已具备 `0011` schema。
- PR #55 在 `quality` 与 `integration` 成功后合并，Issue #54 已关闭；生产 migration journal
  从 11 增至 12，15 个旧分组全部保持根级，86 条 membership 不变；组合外键、cycle trigger/function
  均存在；
- 发布前独立备份与 workflow 备份均验证可读；运行镜像为 `63ec7c5`，rollback 镜像为 `4772098`；
  API/Web、树读取、聚合读取、MCP 隧道认证、Nginx 与近期错误日志复核通过；详细回执见
  [verification](tasks/issue-54/verification.md)。

## 已完成整改

| 领域            | 已完成结果                                                                        | 详细证据                                                                                   |
| --------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Release ID      | GitHub Release ID 无损迁移为 `bigint`，生产迁移、回滚与大 ID 往返已验证           | [verification](tasks/data-correctness-1a-release-id-bigint/verification.md)                |
| 仓库身份        | 正式仓库统一使用 GitHub stable ID，rename、Radar 去重与 production cutover 已关闭 | [verification](tasks/data-correctness-1b-repository-identity/verification.md)              |
| 分组计数        | `repoCount` 已在 API 边界归一为 number，生产 MCP 复查通过                         | [verification](tasks/data-correctness-1c-group-count-contract/verification.md)             |
| 采集一致性      | chunks、Releases、HN、SBOM 与 embedding 改为版本安全的原子替换                    | [verification](tasks/data-correctness-2-atomic-replacement/verification.md)                |
| 技术栈 Phase A  | 独立实体、新表、backfill、dual-write 与 shadow zero-diff 完成                     | [verification](tasks/data-architecture-3-technology-stack-entities/verification.md)        |
| deps.dev 缓存   | `resolved/not_found/error` 恢复语义、timeout、有界并发、预算与冷暖 rebuild 完成   | [verification](tasks/data-correctness-4-deps-cache-recovery/verification.md)               |
| PostgreSQL 门禁 | 真实 PostgreSQL 16 + pgvector 的迁移、事务、锁与并发矩阵进入 CI required checks   | [verification](tasks/data-quality-5-postgres-integration-gates/verification.md)            |
| 技术栈 Phase B  | 图谱读取切换到新实体模型，分阶段生产切换与 closeout 完成                          | [verification](tasks/data-architecture-3b-technology-stack-read-cutover/verification.md)   |
| 技术栈 Phase C  | 停止旧写入，清理 79 条旧栈边、13 个伪仓库、13 个伪收藏和 `is_reference`           | [verification](tasks/data-architecture-3c-technology-stack-legacy-cleanup/verification.md) |
| AI Provider     | 默认分析模型切换为 MiniMax M3，durable/SSE canary 与 DeepSeek 回滚演练完成        | [verification](tasks/platform-ai-7-minimax-m3-default/verification.md)                     |
| 外部资源工作区 | Web 外部资源工作区、独立分组、分页/密度切换与正文异步采集/状态读取已部署；全文检索、embedding 和多用户仍未进入范围 | [product-11 plan](tasks/product-11-external-resource-content-ingestion/plan.md) |
| Dogfood 五项整改 | 分组摘要、许可证语义、仓库生命周期、Agent 分组操作面与 HN enrichment 已部署并完成只读复核；等待真实写入/采集样本 | [verification](tasks/dogfood-2026-08-remediation/verification.md) |
| 邀请制多用户内测 v1 | GitHub OAuth/Session/CSRF、一次性邀请、`DEVSCOPE_TOKEN` PAT、全路由租户隔离、`user`/`system` Worker 拆分与加密凭据已部署上线（`472229a`、`0017`–`0019`）并完成真人登录验收；自助删除/导出与公开注册演练留待后续 | [verification](tasks/product-6-public-multi-user-hardening/verification.md) |

## 当前生产基线

当前基线以本文顶端最近日期化记录为准；下列内容仅为历史快照。

### 2026-09-01 历史快照

2026-09-01（deploy run `33475333993`）完成 dogfood 五项整改的生产部署与只读回读：

- 目标为 PR #59 合并提交 `05aa9e192a5ca95cb49ffc628617afc0e36af83d`；`technology_stack_legacy_cleanup=false`，仅显式应用 migration `0013`，workflow 成功；
- migration `0013` 文件 SHA-256 为 `fe17db6ecf5eebdc06c77756c93b1173efb4973a90f5fac2a0ba8f8d795574ed`，与生产 journal 一致；迁移前 custom-format 备份权限为 mode `600`，`pg_restore --list` 可读；
- API、Web、Worker 均运行目标 revision，服务器工作树 clean；PostgreSQL 16 + pgvector healthy；
- SSH tunnel 未认证请求返回 `401`，Keychain 注入认证后的 health/home 只读请求返回 `200`；MCP 工具清单为 35 项，`technologyStacks` 删除影响预检可读；
- 本次未执行真实仓库 `archive`/`delete` mutation，也未重新采集仓库，因此五条 dogfood observation 继续保持 `fixed_pending_verification`；
- 未修改 DNS、证书、Nginx、凭据或同机其他站点。

历史快照（不作为当前运行基线）：2026-08-29 的 `67fc629` + migration `0012` 记录了外部资源工作区部署；更早的分组树/技术栈数据不变量仍见对应 task verification。以上均为日期化运行证据，不替代 [architecture.md](architecture.md)、[domain-model.md](domain-model.md) 或各 task verification 的稳定事实。

## 当前 handoff

- Issue #79 已完成独立生产closeout；后续备案号公示需要单独Web发布，本轮未重建业务服务。

- 图谱视觉升级 PR #67 已部署并完成独立发布收口；DF-20260905-001 等待用户视觉反馈。

- Dogfood 五项整改已通过完整门禁和独立 Reviewer `APPROVED` 并完成 Harness closeout；五条 observation 均为
  `fixed_pending_verification`；PR #59、migration `0013`、deploy run `33475333993` 已完成，未执行真实仓库删除或重新采集；
- Issue #54 已完成；后续 dogfood 可通过树状分组 UI/API/CLI/MCP 验证真实
  创建、移动、聚合与排序体验；
- 外部资源工作区与正文采集模块已通过 PR/CI、隔离 PostgreSQL 验证和生产 `0014`–`0016` 迁移部署；文章、论文和网站仍与 GitHub 仓库分别管理；
- `product-6-public-multi-user-hardening` 的**邀请制多用户内测 v1**（PR #86/#88/#90/#92/#94/#95）已于 2026-12-05 上线生产（`472229a`、`0017`–`0019`）并通过外网 HTTPS 冒烟与管理员 `baisiqi6` 真人登录验收，详见 [verification](tasks/product-6-public-multi-user-hardening/verification.md)；该 item 租约已规范释放，自助账号删除/导出、线上第二用户实测及公开注册前运维演练仍留在后续范围，待需要扩大开放范围时再按计划推进；
- 持久 dogfood 产品反馈自 2026-09-29 起直接创建带 `dogfood` label 的 GitHub Issue（未关闭项见 #72–#76）；[dogfood-observations.md](dogfood-observations.md) 已归档停用，仅保留历史证据；
- 自动部署的成功证据与回滚 revision 已写入 [operations-8 verification](tasks/operations-8-proxy-independent-deploy/verification.md)；后续性能优化不得恢复服务器侧 `git pull/docker pull`。

## 更新规则

- 只保留当前状态、日期化验证摘要、完成结果与下一 handoff；
- 稳定设计写入对应规范，详细 review/receipt 写入 task verification，历史过程由 Git 保存；
- item 状态只通过 checklist 和 `harnessctl` 更新；
- `harness-state.json` 只由 Harness runtime 派生，不手写成第二来源。
