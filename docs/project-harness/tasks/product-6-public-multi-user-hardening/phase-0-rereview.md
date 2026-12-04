# 邀请制内测 Phase 0 连续复审

- Item：`product-6-public-multi-user-hardening`；Reviewer：`invite_phase0_reviewer`；上下文：`continuity`，只验证[首轮复核](phase-0-review.md)四项问题的修订。
- 基线 `ffd9127d95eb8d94366dc093e3e25e10124ebb64`。独立计算实际 [packet](../../current/review-packet.md) SHA-256：`9a250c0f8ce8b0b38f8cfcf0d6eb556d96af706f832d610452a9522880b6fa91`；[canonical plan](plan.md) SHA-256：`67b607c7a74e644ea3e356b9479ecfca0d75520ad3a566f472bfef64287738a8`；`cmp` 确认内嵌计划与实际文件逐字节一致。
- **Verdict：`approved`（计划设计复审）。** 首轮两项 P1、两项 P2 均已在计划中闭环；没有剩余阻塞 finding。

## 四项闭环证据

1. `plan.md:95,113,187–190`：两别名均走真实 Fastify 注册和分派的 `inject`；单项/批量覆盖方法、CSRF/Origin 和默认拒绝，预检失败在分派前拒绝且无副作用。A、B 从实际应用邀请与模拟 OAuth 回调各自取得 Cookie，交替通过 HTTP 验证列表、共享仓库备注及 owner 隔离；不能只测 resolver。
2. `plan.md:123,137–139,186`：只连隔离 PostgreSQL，不走进程启动入口、不加载旧 `.env`/凭据、不启动 scheduler/Worker；显式注入 provider、拒绝未授权出站并断言零真实外呼。任务主体改造属于启用相应后台任务的门禁，不阻塞首个身份切片。
3. `plan.md:72–73,84,98`：稳定 ID 只来自用本次交换所得 token 请求 `GET /user`；不预先申请私有资料或邮箱权限，无附加 scope 只是隔离联调候选。核对实际授予 scope，Star 输出或同步先验证公开，不走服务器 token 兜底；纯读与显式写入分离。
4. `plan.md:97,114–116`：`getRepositoryStats` 明列真实外呼、用户凭据、公开范围和配额；状态/报告按持久 execution/report owner 校验，job 存在时才比对 owner；三条 Next 直接路径和两条 rewrite 分开列出，均需验证转发与拒绝。

复核仅涵盖计划、包字节、Git diff 和相关源码。未运行产品或集成测试、未调用真实 provider，也未验收真实 OAuth/代理/生产。`plan.md:14–16,161,240` 保留用户确认本地开工、随后授权认领与领取租约的门禁；此批准不授予开工、真实 OAuth 应用、邀请、生产迁移或发布权限。
