# 邀请制内测 Phase 0 独立复核

- Item：`product-6-public-multi-user-hardening`；Reviewer：`invite_phase0_reviewer`。
- `limited-fresh`：按用户目标、当前 canonical plan、实际 packet 和源码独立判断，不采用历史 verdict。
- 基线：`ffd9127d95eb8d94366dc093e3e25e10124ebb64`；工作树 diff 是计划与 Harness 文档，产品源码未改。
- 实际读取的 [review packet](../../current/review-packet.md) SHA-256：`dd0a9333f8d37c424534a2eb6e5057641afdb8d354439994b73c21701fdffe12`；[canonical plan](plan.md) SHA-256：`504d7c7ed9b1c700ef50fef01490b54fad7a87877948af0fe094fbe0c911fd59`。内嵌 snapshot 逐字节等于当前计划。
- **Verdict：`changes_requested`。** 两条本地开工验收边界须在计划中明确；未发生实现、产品验收或任何真实内测。

## Findings

### P1 — 首切片未锁定实际 HTTP 分派与会话验收

- **证据**：`plan.md:74,91,112,185–188` 规定 CSRF、wrapper 继承授权和默认拒绝，却未把真实 HTTP 分派的 method/CSRF 检查写入首切片必测。`apps/api/src/index.ts:59–115,168–171` 两个路径均用 `fastify.all` 和 `createCaller` 手动分派，方法只影响输入解包，单条和批量均不区分 query/mutation；通用异常走 `500`，批量拒绝走通用错误（`:99–112,127–159`）。`apps/api/src/router.test.ts:100–105` 的直接 caller 测试不经过这些分支。`getRepositories`、`updateRepoNote` 当前依赖单用户解析（`router.ts:295–330,573–589`）。
- **影响 / 最小反例**：测试可以证明 resolver 按注入的用户过滤，却仍让真实 HTTP 写入口接受不应承载写操作的方法，或从未证明 B 的会话实际解析为 B。这样不能称为两个账号各自通过应用入口。
- **最小修正**：首切片列出握手、会话、两条业务 procedure 的允许方法和路由；通过与应用相同的 Fastify 注册/分派进行 `inject`，在两个别名的单项及批量覆盖错误方法、Cookie 写入的 CSRF 拒绝、未开放直连 handler 的拒绝和无副作用，区分认证/授权失败与服务器异常。A、B 都通过测试 provider 的真实应用登录/回调处理取得不同 Cookie，交替读写共享仓库各自备注并核对独占关系；不要用构造 context 替代 HTTP 验收。真实代理/Cookie 发布 smoke 仍留后续。

### P1 — 仅禁用业务路由不能保证零外呼，且后台改造的开工时序冲突

- **证据**：`plan.md:31,122,136,185–190` 同时要求零真实外呼、称 scheduler 改造必须在 Phase 1 前、又把 jobs 迁移列入 Phase 1 并排除在首切片验收外。`apps/api/src/env.ts:14–24` 读既有 env 文件；`index.ts:272–277` 根据 env 启 scheduler；`scheduler.ts:71–81,194–203,233–277` 表明定时刷新和 embedding 不需要 HTTP 请求。`runbook.md:149–157` 说明普通 `pnpm dev` 还会启动 Worker。
- **影响 / 最小反例**：即使全部未迁移路由拒绝，隔离测试进程若沿用启用 scheduler 的配置，也可能针对合成仓库发真实请求；反向按「Phase 1 前」理解则会把整套任务 schema 重构拖进最小首切片。
- **最小修正**：首切片只运行同一套 API 路由装配，不加载旧凭据或启动 scheduler/Worker；仅连接隔离 PostgreSQL，provider 由测试注入，其他出站默认拒绝并断言零真实调用。把 `ownerUserId`/`system`、scope 和幂等分流的迁移写成后续**启用相应任务之前**的门禁，不作为当前身份切片的先决实现。

### P2 — `getFollowing` 已纠正，但 OAuth 的最小权限与身份来源仍不准确

- **证据**：`plan.md:72–73,84` 写「回调返回」稳定 GitHub ID，同时固定请求 `read:user`、`user:email`，但没有依赖私有资料或邮箱的已确认功能。GitHub 回调只提供临时代码和 `state`，文档要求每次使用新换出的 token 通过 [`GET /user` 核对实际账号](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps#3-use-the-access-token-to-access-the-api)。[`GET /user` 文档](https://docs.github.com/en/rest/users/users#get-the-authenticated-user) 说明无额外 scope 的 OAuth token 仍认证其 owner，公开响应包含 `id`；`read:user` 增加非公开资料，[`user:email`](https://docs.github.com/en/rest/users/emails#list-email-addresses-for-the-authenticated-user) 允许读取非公开邮箱。`packages/db/src/github.ts:406–446` 确认读的是 Star，但当前投影没有保留或检查可见性；`apps/api/src/router.ts:173–224` 确认现有 query upsert 并解归档，计划将其改为纯读、同步走显式 owner mutation 的方向正确。[GitHub scope](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps#available-scopes) 与 [Star 列表](https://docs.github.com/en/rest/activity/starring#list-repositories-starred-by-the-authenticated-user) 不支持为此申请 `user:follow` 或 `public_repo` 写能力。
- **影响 / 最小反例**：只需绑定 stable ID 的用户仍须面对不必要的资料授权；以已经打开的 DevScope 会话或登录提示代替本次 token 所属账号，会在用户切换 GitHub 账号时错误绑定。不能单凭初次 scope 推导返回的仓库全部公开。
- **最小修正**：规定只从本次 code 换出的 token 所认证的 `GET /user` 取稳定 ID，不从回调请求、登录提示或旧会话取；不需要私有资料/邮箱就不请求其权限，无额外 scope 作为隔离联调候选，核对实际授予 scope，失败不回退到原站主 token。在 Star 数据进入输出或同步前验证仅为公开仓库；保留真实 GitHub OAuth 联调门禁，不把文档或合成 provider 当作已验证的 OAuth 权限。

### P2 — 全路由矩阵仍漏实际外呼和 execution owner

- **证据**：`plan.md:96` 对 `getRepositoryStats` 未标记 GitHub 外呼；`apps/api/src/router.ts:235–242` 实际调用 `createGitHubCollector().getRepositoryStats`，`packages/db/src/github.ts:283–286` 默认读取进程 token。`plan.md:113–115` 把状态和报告写成 `owner job`；但 SSE 在 `apps/api/src/routes/sse/agent-workflow.ts:90–93` 直接执行，不必创建 jobs 行，`packages/db/src/agent-workflow.ts:64–107` 直接持久化 owner execution。另有 Web 直连代理（`apps/web/src/app/api/agent/workflow/stream/route.ts:30–45`、`api/workflow/status/[executionId]/route.ts:19–27`、`api/reports/[executionId]/route.ts:19–30`），当前不转发应用会话凭据；同一路径名不等于经过同一 handler。
- **影响 / 最小反例**：按表迁移可能漏掉统计接口的用户凭据及外呼配额；已登录用户的 SSE 执行没有 jobs 行，若只查 job owner 则自己的状态和报告不可恢复；直接 API 测试成功也不能证明 Web 代理的会话有效。
- **最小修正**：把统计外呼标注为当前用户凭据/资源归属/配额门禁；把状态和报告按服务端持久化的 execution/report owner 校验，job owner 只用于 job 路径并保持一致。区分 Fastify 与 Next 注册/代理分支，未迁移一律关闭；启用时分别验证会话转发与拒绝，不增加首切片的功能面。

## Authority 与验证范围

`plan.md:14–16,28,155–160,238` 已明确：本人以个人身份负责内测是产品边界确认，不授予本地开工、公开认领、真实 OAuth 应用、生产变更或发邀请的权限。计划修订后仍需绑定新 packet 独立复核，再单独确认本地切片、刷新远端并在授权后登记认领、领取 lease；这些待办本身不是 finding。

本轮仅核对实际文件/哈希、Git diff、路由及任务源码和 GitHub 官方文档。没有运行产品测试、启动进程、调用真实 provider 或触及生产；现网、合规与真实 OAuth 当前状态未由本复核重新验证。
