# 认证模块测试

认证集成测试需要 Node.js 22+、Python 3 和 Miniflare。Python 仅用于测试中解析 SQL 迁移与校验密码互通，Worker 运行时不依赖 Python。

在仓库根目录执行，已在项目外安装 Miniflare 时指定其绝对路径：

```bash
MINIFLARE_PATH=/path/to/node_modules/miniflare \
node --test worker/test/auth.test.mjs worker/test/gateway.test.mjs
```

如果 Node 可以直接解析 `miniflare`，可省略 `MINIFLARE_PATH`。测试在临时 workerd/D1 中应用全部迁移，不连接远程 D1，也不修改 `server/data`。

认证模块使用 `env.DB`，需先应用已有 `0002_auth.sql` 和新增 `0005_login_limits.sql`；后者新增与 Python 固定窗口语义一致的 `login_limits`，不删除已有表或账号。`0002_auth.sql` 中预留的 `login_attempts` 表不参与此实现。迁移只建立结构，不自动复制 Python SQLite 账号。

账号接口与 `server/auth.py` 保持一致：登录、当前用户、退出、个人资料、修改密码，以及 teacher/admin 查询学生、单个或最多 200 个批量建号和学生密码重置。不开放注册或在线建立教师/编辑/管理员账号；现有 `worker/tools/staff.mjs` 使用 `accountValues` 离线生成建号 SQL，密码从标准输入读取。

完整原生入口测试还依赖 `catalog.mjs`、`practice.mjs`、`cloze.mjs`、`docx.mjs` 等业务模块；这些模块缺失时，`native.test.mjs` 无法加载，认证独立集成测试仍可运行。
