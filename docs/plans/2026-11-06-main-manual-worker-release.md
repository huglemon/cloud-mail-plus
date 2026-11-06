# Main Branch Manual Worker Release Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 将生产恢复分支合入本地 `main`，固定 Worker 的手动发布来源。

**Architecture:** 保留恢复分支的提交历史。GitHub 推送与 Cloudflare 发布独立。公开同步前审查全部待推送历史。

**Tech Stack:** Git、GitHub Actions、Wrangler、pnpm、Vitest。

---

### Task 1: 核对合并和发布边界

**Files:** `.github/workflows/deploy-cloudflare.yml`、`mail-worker/wrangler.production.toml`。

1. 运行 `git status --short`。预期没有未提交变更。
2. 运行 `git merge-base --is-ancestor main codex/production-recovery-20260903`。预期可快进合并。
3. 核对发布作业只接受 `main` 的手动触发。检查 GitHub 可见性和待推送历史；若公开历史含生产内部信息，停止推送。

### Task 2: 记录手动发布并验证

**Files:** `README.md` 的部署章节。

1. 记录从干净的 `main` 使用生产配置本地发布，不运行首次初始化脚本。
2. 分别在 `mail-worker/` 和 `mail-bridge/` 运行 `pnpm test`，在 `mail-vue/` 运行 `pnpm run build`。预期全部通过。
3. 运行 `git diff --check`，提交部署说明。
4. 切换到 `main`，运行 `git merge --ff-only codex/production-recovery-20260903`，核对两分支指向同一提交。
5. 仅当历史通过公开同步审查，才推送 `main`。本次不发布 Worker 或 Bridge。
