# Inbound duplicate reconciliation Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 核验重复邮件内容，关闭 817 的错误重试，并修复后续重复投递。

**Architecture:** 原有同步标记仍是首选。标记未找到时，在同一邮箱内按 Message-ID 查候选，并核验解码正文、地址及每个附件的摘要。仅完整一致的副本可确认成功。SMTP 已接收但放置未确认时保留 UNCERTAIN，避免盲目重发。

**Tech Stack:** Node.js、ImapFlow、PostalMime、Fastify、Cloudflare D1、Vitest。

---

## Task 1: 内容证据与失败测试

Files: mail-bridge/src/stalwart/mail-marker.js, inbound-client.js, sent-client.js;
mail-bridge/test/inbound-idempotency.spec.js, sent-client.spec.js。

1. 只读获取 816/817 原始 MIME；仅输出比较摘要，不输出正文。
2. 添加不同传输头相同正文附件可核验的测试。
3. 添加相同 Message-ID 但正文或附件不同必须拒绝的测试。
4. 添加 SMTP 成功后放置失败必须保留 UNCERTAIN 的测试。
5. 运行 `pnpm --dir mail-bridge test`，先确认新测试失败。

## Task 2: 最小实现与业务错误码

1. 创建专用邮件内容摘要函数，不改变原始 MIME 或 sourceKey。
2. 传递 rawMime 给放置和 UNCERTAIN 核验回调。
3. 标记未命中时只搜索同邮箱同 Message-ID 候选；逐一比较完整摘要。
4. 候选被去重但内容不同：保持失败，禁止凭 Message-ID 返回成功。
5. SMTP 成功后任何异常保留 UNCERTAIN；重试先核验不重发。
6. server.js 仅对白名单业务错误返回安全错误码，未知异常仍脱敏。
7. 更新触及文件 L3、局部 CLAUDE.md 和运行说明。
8. 执行 `pnpm --dir mail-bridge test` 与 `pnpm --dir mail-bridge run check`。

## Task 3: 部署与核验

1. 记录服务器实际部署文件差异和旧 Bridge 镜像标签。
2. 构建包含已测修复的 Bridge 镜像；只重建 Bridge 容器。
3. 验证 health/ready 和 SMTP/IMAP 连通；保留旧镜像回滚。
4. 对 817 先调用修复后的核验路径；确认完整内容一致后才结束重试。
5. Worker 记录成功只能基于 Bridge 核验结果和 sourceKey 条件更新。
6. 再读 D1，确认 817 为 SYNCED，异常扫描不再包含 817。
7. 核对其他队列积压，不清空队列，不关闭告警。
8. 提交代码和运行记录；记录内容核验摘要、上线镜像、回滚命令。

## Acceptance

- 816/817 完整内容经摘要核验一致，Stalwart 中已有副本被确认。
- 817 退出 RETRYING，后续告警 SQL 不再返回它。
- 同 Message-ID 不同正文或附件绝不误判成功。
- Bridge 原始 MIME 和附件不被改写；仅业务摘要用于核验。
- 任一部署健康检查失败即恢复旧 Bridge 镜像。

## Execution record (2026-10-14)

- Code commit: `eef5c9b`。
- Bridge tests: 87 passed；语法和 diff 检查通过。
- 内容证据：816/817 解码摘要一致。
- 旧镜像：`cloud-mail-bridge:e373e3d`。
- 新镜像：`cloud-mail-bridge:duplicate-20261014`。
- 新镜像摘要：`sha256:964fc135ab236db54564e2e070130b0705e1a21466faa02e17408334f80c087d`。
- 新版 ready 返回 200；Stalwart 和 Tunnel 未重建。
- 仅向入站队列重放 817 的六字段消息。
- Bridge 返回已有 INBOX 副本 UID 143；账本进入 DONE。
- Worker 于北京时间 12:23:02 将 817 更新为 SYNCED。
- 告警 SQL 返回空集；未直接修改 D1 同步状态。
- 原始 MIME 保留在 R2；未清空 Queue 或 DLQ。
- 生产 Compose 镜像及构建目录指向本次 release。
- 旧 Compose 留在 release 的 `docker-compose.before.yml`。

Rollback:

```bash
docker compose -f /opt/cloud-mail-bridge/releases/20261014-duplicate/docker-compose.before.yml up -d --no-deps --no-build mail-bridge
```
