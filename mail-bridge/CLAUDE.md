# mail-bridge/
> L2 | 父级: ../CLAUDE.md

成员清单
package.json: 固定运行依赖；PostalMime 与 Worker 使用同版本。
pnpm-lock.yaml: 镜像构建的冻结依赖图。
Dockerfile: Node 22 镜像和非 root 运行用户。
README.md: 服务边界和运行说明。
src/: HMAC API、操作账本与 Stalwart 适配器。
test/: 投递、内容核验及错误脱敏测试。

Bridge 不以 Message-ID 单独认定同步成功。
SMTP 已接收的异常进入 UNCERTAIN 并先核验。
[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
