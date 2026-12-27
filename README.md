# 生物闯关 · 三站点学习练习系统

当前仓库已实现学生、教师和题库三个独立静态站点、Worker 网关和 Python/SQLite 后端。**尚未部署，未取得可用的 Cloudflare/VPS 正式环境、域名与凭据，也未完成约 3000 人的容量测试。** 下图是预期生产拓扑，不是现有线上环境；架构和接口边界见 [ARCHITECTURE.md](ARCHITECTURE.md)。

```text
学生站 web/ ─────────┐
教师站 teacher-web/ ─┼─► Worker ─► HTTPS Nginx ─► 127.0.0.1:8787
题库站 bank-web/ ────┘     │                         │
                         公共缓存              Python + SQLite + assets/
```

SQLite 是账号、会话、题库和练习数据的权威来源；`questions/` 的单题 JSON 是兼容导出副本，不是账号或练习历史的备份替代品。

## 目录与交付边界

| 路径 | 用途 |
|---|---|
| `web/` | 学生站静态入口 |
| `teacher-web/`、`bank-web/` | 教师站、题库站静态入口，分别独立发布 |
| `worker/src/index.js` | 多来源 CORS、Bearer 透传、公共缓存 |
| `worker/wrangler.toml`、`worker/.dev.vars.example` | 公开配置与本地环境模板 |
| `server/app.py` | VPS 业务 HTTP 入口 |
| `server/deploy/run.sh`、`serve.py` | 生产启动定位、配置校验与全路径网关密钥验证 |
| `server/deploy/.env.example` | VPS 环境模板，不含可用密钥 |
| `server/deploy/bioquest.service`、`nginx.conf` | systemd 与 HTTPS 回源配置模板 |
| `server/deploy/backup.py` | SQLite 一致性快照、校验与恢复，恢复时撤销登录会话 |
| `tools/manage_users.py` | 离线建立四种角色账号，支持安全交互输入或标准输入密码 |
| `server/tools/seed.py` | 向显式指定的数据目录导入题集与哈希题图，拒绝覆盖已有题集或题目 |
| `server/tools/dev_server.py` | 三站本地静态服务，动态注入 `apiBase`，不改写 `config.js` |
| `server/tools/smoke.py`、`server/tests/` | 隔离 HTTP 冒烟入口与服务测试，使用临时数据 |

当前实现包括账号与角色校验、练习开始/判题/交卷与学情、教师学生管理与统计、题库可视化编辑、草稿/发布/下架、Word 导入和题图上传，以及三站前端 API 对接。Worker 负责来源校验、Bearer 透传、受信客户端 IP 传递和公共内容缓存；身份认证与角色授权由 VPS 后端完成。旧兼容数据结构和教师口令不能用于新版授权。

## 当前功能与限制

- 不开放注册。初始教师、编辑和管理员账号由 `tools/manage_users.py` 离线建立；教师可在教师站创建单个或批量学生账号、重置学生密码。
- 学生练习由服务端固定题目快照并判题，首答锁定，交卷结果和个人学情写入 SQLite。排名只纳入完整题集的排名模式；关卡及自由练习不上榜。
- 教师可以查看和管理本部署的全部班级与学生，班级筛选只是筛选，不是任教班级权限隔离。题库写权限仅授予 editor/admin。
- 教师站使用 `GET /api/teacher/sets` 获取已发布、未发布及仅剩练习历史的题集摘要，用于分析筛选；该接口仅 teacher/admin 可用且 `no-store`，不返回答案或完整编辑内容。
- 榜单仅在用户允许展示学号时返回脱敏值，遮罩末两位；未允许时不显示学号。受保护的教师界面可显示完整学号。
- 交卷 `accuracy`、教师逐题和考点 `accuracy` 均是 0..1 比例（例如 0.5 表示 50%），不是 0..100；三站前端负责格式化。重复交卷读取旧结果快照时也按 `correct / total` 返回比例。
- 题集和单题返回稳定内容哈希 `revision`。更新已有题集必须带最新题集 revision，更新或复用已有题目必须带各题最新 revision；缺失或过期返回 HTTP 409，须重新读取并核对，不能盲目覆盖。发布响应为包含 questions 和新 revision 的完整题集。
- 这是练习与学情系统，不含任务/作业分派、待办、提醒或任务跟踪系统。
- 登录令牌有效期为 24 小时，按站点分别保存在当前标签页的 `sessionStorage`，刷新后通过 `/api/auth/me` 恢复并校验登录身份；普通后端重启不撤销仍有效的会话。退出只撤销当前令牌，改密保留当前令牌并撤销其他会话，教师重置学生密码撤销该学生全部登录会话；401 会清理前端会话。
- 登录恢复不等于练习恢复：正在进行的练习界面、未确认请求键和交卷后复盘只在页面内存，刷新后不能接续原练习；没有练习恢复或历史完整题面回看接口。关闭标签页后的令牌存续还受浏览器会话行为影响。备份恢复工具会另行清空恢复库中的全部登录会话，要求所有人重新登录，不删除练习历史。

## 网关安全规则

- `ALLOWED_ORIGINS` 为逗号或空白分隔的精确 origin 列表，包含协议、主机和非默认端口，不带路径或末尾 `/`。不允许 `*`、`null`、通配子域或未知域名；旧 `ALLOWED_ORIGIN` 仅作单来源兼容。
- 生产来源使用 HTTPS，仅明确列出的 `localhost`、`127.0.0.1`、`[::1]` 可以使用 HTTP。未知、空或缺失 Origin 的业务请求一律 403，先校验来源再读缓存。无 Origin 的 `GET/HEAD /health` 只报告 Worker 存活，不检查 VPS。
- 预检仅允许 `GET/HEAD/POST` 及 `Content-Type, Authorization`。按当前来源返回 CORS，并保留 `Vary: Origin`，不使用 Cookie 跨站登录或 `Access-Control-Allow-Credentials`。
- `Authorization: Bearer <token>` 原样转发到 VPS，业务角色由 VPS 判断。Worker 不接收旧 `X-Teacher-Code` 授权，不透传浏览器提供的 `X-Content-Key`，并用自己的 secret 覆盖 `X-Worker-Key`。
- Worker 仅从 CF 提供的 `CF-Connecting-IP` 构造专用 `X-Worker-Client-IP`；Nginx 丢弃通用客户端 IP 头，生产入口先验网关密钥再校验唯一的 IPv4/IPv6 地址，供登录限流使用。缺失专用头时回退连接地址，不信任浏览器伪造的 `X-Forwarded-For`。
- 回源不跟随重定向，防止 Bearer 和网关密钥被带到其他主机；错误响应不泄漏异常详情。Worker 的 `fetch` 子请求关闭隐式 CDN 缓存，Nginx 也关闭代理缓存。
- `/api/internal`、`/api/internal/*`、旧完整答案入口 `/api/sets/:id` 和旧 `/api/stats` 对公网返回 404；后台使用 `/api/content/*` 和 `/api/teacher/*`。

Origin 可以被非浏览器客户端伪造，不能替代 Bearer 登录和角色权限。网关密钥只证明请求经过受信回源链路，不代表学生、教师或编辑身份。由于资源也检查 Origin，跨站题图需使用 CORS 模式加载（如 `<img crossorigin="anonymous">` 或 `fetch`），普通无 Origin 的图片请求会被拒绝。

### 缓存边界

只有以下白名单路径的匿名 GET 可能进入 Worker Cache API：

| 路径 | TTL |
|---|---|
| `/api/banks`、`/api/sets` | 当前后端为 30 秒；Worker 上限 60 秒，实际取上游较短值 |
| `/api/sets/:id/play`（仅发布题面，无答案） | 30 秒 |
| `/assets/*`（公共题图） | 86400 秒 |

带 `Authorization`、`Cookie`、`Range`、`Cache-Control` 或 `Pragma` 的请求连缓存查找也跳过。账号、个人进度、排行榜（含 `isMe`）、练习、判题、提交、教师、编辑及其他所有接口均 `no-store`，即使上游错误地声明 `public` 也不缓存。

公共白名单仍须响应为 200、没有 `Set-Cookie` / `WWW-Authenticate` / `Content-Range`、没有 `private/no-store/no-cache` 或零 TTL，且 `Vary` 不依赖 Cookie、Authorization 或其他个性化维度。当前后端公共题集 API 返回 `public, max-age=30`，Worker TTL 不能延长上游时间；私有响应仍保持 `no-store`。

缓存写入前移除上游 CORS 头，命中后按当前来源重建，键中保留完整查询参数。`X-Edge-Cache` 为 `MISS/HIT/BYPASS`；新命名空间隔离旧网关缓存。发布或下架后公共列表最多延迟上述 TTL；题图应使用内容哈希文件名。正式切换旧版本时还需清除旧浏览器/CDN 的排行榜及旧 API 缓存，不能仅依赖新缓存键。

## 环境模板

### Worker

仓库内 `wrangler.toml` 的业务配置默认留空、`workers_dev = false`，不会默认信任示例域名。取得正式域名后手工填写公开变量，例如：

```toml
[vars]
VPS_BASE = "https://origin.example.com"
ALLOWED_ORIGINS = "https://student.example.com,https://teacher.example.com,https://bank.example.com"
```

以上域名仅展示格式，不是已确认的线上环境。`VPS_BASE` 必须是不带路径、查询、用户信息的独立 HTTPS origin，本地回环开发可用 HTTP。Worker API 域名不要与 VPS 回源域名混淆，三个前端的 `apiBase` 均指向 Worker，而不是 VPS。

唯一必需的 Worker secret 是 `WORKER_KEY`，与 VPS 的 `BQ_WORKER_KEY` 完全一致；通过正式环境的 secret 管理入口录入，不写入 TOML、前端、日志或仓库。内容与教师接口均使用 Bearer 角色授权，不再配置额外内容密钥或共享教师口令；旧凭据应在确认切换后撤销。

本地使用 `worker/.dev.vars.example` 复制为 `worker/.dev.vars`，填入隔离测试密钥；`.dev.vars` 已在 `worker/.gitignore` 中忽略。不要把生产密钥复用于本地。

### VPS

将 `server/deploy/.env.example` 复制到 `/etc/bioquest/bioquest.env`，权限 `root:root 0600`，由 systemd 读取。`run.sh` 不自动 source 环境文件，手工启动时需显式导出变量。环境文件只使用 `KEY=value`，不要加 `export`。

| 变量 | 生产约束 |
|---|---|
| `BQ_WORKER_KEY` | 必填，至少 32 位字母/数字/`_`/`-`，推荐独立生成 64 位十六进制随机值，与 Worker secret 相同 |
| `BQ_TEACHER_CODE` | 必须为空，生产禁止旧教师口令旁路 |
| `BQ_BIND`、`BQ_PORT` | 固定回环 `127.0.0.1`，默认端口 `8787`；改端口须同步 Nginx |
| `BQ_DATA_DIR` | 必须为绝对路径；systemd 模板使用 `/var/lib/bioquest`，脚本未指定时定位到仓库 `server/data` |
| `BQ_REQUIRE_WORKER_KEY` | 生产入口强制设为 `1`，所有 HTTP 路径和方法（包括 health、assets、OPTIONS）都检查密钥 |
| `BQ_CORS_ORIGIN`、`BQ_CORS_ORIGINS` | 生产入口强制清空两者，只由 Worker 对浏览器输出 CORS |
| `BQ_MAX_BODY` | 默认 `33554432` 字节，Nginx `client_max_body_size 32m` 与之对齐 |

网关随机值可用 `python3 -c 'import secrets; print(secrets.token_hex(32))'` 生成并安全保存，不粘贴到日志或公开输出。禁止空值、`dev-*`、`change*`、`replace*`、`example*` 等默认或占位值。启动校验在导入业务模块之前执行，配置错误不会创建/迁移数据库，也不会在错误信息中输出密钥。`run.sh`/`serve.py` 和两个 VPS 环境模板均不再要求内容密钥。

## 本地验证与联调

以下命令均从仓库根目录执行，除非明确切换到 `worker/`。后端与本地工具只用 Python 标准库，要求 Python 3.11+；Worker 测试使用 Node.js 22+。三站是免构建静态页面；Worker 本地运行另需安装 Wrangler，浏览器契约测试另需 Playwright/Chromium，仓库不保证已安装这些工具。

### 隔离自动测试

```bash
python3 -B server/tools/smoke.py --quiet
python3 -B -m unittest server.tests.test_services server.tests.test_catalog_cache -v
python3 -B -m unittest discover -s server/deploy -p 'test_*.py' -v
node --test worker/test/gateway.test.mjs
bash -n server/deploy/run.sh
```

`smoke.py` 实际运行 `server/tests/test_http.py`，自动创建临时数据库、测试账号和回环 HTTP 服务，忽略继承的全部 `BQ_*` 配置，不连接外部环境、不写真实 `server/data`。服务测试和部署/备份测试同样使用临时目录。HTTP 冒烟直接测 Python API，不是三站浏览器或真实 Worker 全链路验收。

2026-12-07 本地回归：Worker 60 项、部署/备份 17 项、服务测试 34 项、目录缓存 9 项、隔离 HTTP 测试 38 项，共 158 项均通过。公共目录热路径不再读取题目正文；跨实例修改共享题目与考点会使相关元数据缓存失效。以上是隔离测试，不代表线上或容量验收。

Linux 且已安装 systemd 校验工具时可另行运行：

```bash
systemd-analyze verify server/deploy/bioquest.service
```

已配置 Playwright 模块及兼容 Chromium 时，运行 `node web/tests/contract.test.cjs` 验证前端契约，或运行 `node web/tests/live.test.cjs` 自动启动真实 Python 后端与三站。使用 `PLAYWRIGHT_PATH`、`CHROMIUM_PATH` 指定现有依赖；便携 Chromium 可使用 `SPARTICUZ_PATH`。依赖安装在项目外，不是产品运行依赖。

已配置 Miniflare 模块时，可运行真实本地混合链路，不需要 Cloudflare 登录，也不部署：

```bash
MINIFLARE_PATH=/tmp/btze-web-worker-runtime/node_modules/miniflare \
PLAYWRIGHT_PATH=/tmp/btze-web-contract-runtime/node_modules/playwright \
SPARTICUZ_PATH=/tmp/btze-web-contract-runtime/node_modules/@sparticuz/chromium/build/index.js \
node web/tests/live.test.cjs --worker
```

以上路径是本次环境的项目外临时依赖位置，清理临时目录后需自行安装并调整。Worker 模式使用 Miniflare/workerd 执行实际 `worker/src/index.js`，回源严格 `serve.py`，自动创建临时数据库、独立三站 origin，结束后关闭进程并清理数据。

最新实测：前端契约 23 组、749 项断言；直连真实后端 15 组、2553 项断言；本地 Worker 混合链路 17 组、3914 项断言，均通过，页面未捕获异常为 0。覆盖真实首答、交卷、角色、题库编辑与冲突、隐私、备份撤销及公共内容 MISS/HIT。公开目录使用浏览器默认缓存策略，私有请求始终 `no-store`；下架后服务端立即拒绝新练习，已缓存目录与题面允许在 30 秒内过期，测试实际等待 31 秒后核对移除。详细记录见 [`web/tests/VALIDATION.md`](web/tests/VALIDATION.md)。

这些结果不覆盖线上 CF、实际 Nginx/TLS/防火墙、真实用户网络或 2C4G 容量测试，不代表已上线。

### 准备临时数据与账号

在终端 A 创建独立数据目录，先建号、按需导入样例，再启动后端；不要复用生产路径或误用已有 `server/data`：

```bash
export PYTHONDONTWRITEBYTECODE=1
export BQ_DATA_DIR="$(mktemp -d /tmp/bioquest-local-XXXXXX)"
python3 tools/manage_users.py create --data-dir "$BQ_DATA_DIR" --role teacher --student-no teacher-local --name '本地教师'
python3 tools/manage_users.py create --data-dir "$BQ_DATA_DIR" --role editor --student-no editor-local --name '本地编辑'
python3 tools/manage_users.py create --data-dir "$BQ_DATA_DIR" --role student --student-no student-local --name '本地学生' --class-name '本地班'
python3 server/tools/seed.py external-example/bio-quest/data/week01.json week01 --data-dir "$BQ_DATA_DIR"
```

建号工具安全提示输入并确认密码，无默认账号密码；新密码为 8 至 256 位，首尾空格不会被裁剪。非交互执行必须加 `--password-stdin`，从受控标准输入读取一行，不能把密码放在命令参数、前端配置或仓库里。工具也支持 `--role admin`，仅按需要建立；学生还可由教师站单个或批量创建。

`seed.py` 的 `--data-dir` 必填；示例导入 30 题并校验、复制内容哈希题图。源文件和题集 ID 可省略以使用同一样例，但目标目录不能省略。已存在题集 ID、weekKey 或题目 ID 时拒绝覆盖，不用于生产恢复或重复覆盖内容。

### 方案一：直接联调 Python API

不需要 Wrangler。仍在终端 A 使用上述临时目录，仅对回环开放，并明确设置三个本地来源：

```bash
BQ_BIND=127.0.0.1 BQ_PORT=8787 BQ_REQUIRE_WORKER_KEY=0 BQ_WORKER_KEY='' \
BQ_CORS_ORIGIN='' \
BQ_CORS_ORIGINS='http://127.0.0.1:5500,http://127.0.0.1:5501,http://127.0.0.1:5502' \
python3 -B server/app.py
```

此路径主动关闭网关密钥要求，仅供本地临时数据联调，不用于生产。自动直连浏览器测试已覆盖三站与真实业务 API；此路径本身不覆盖 Worker 缓存和生产回源防护。

### 三站启动

分别在三个新终端从仓库根目录执行，每条命令独占一个终端：

```bash
python3 -B server/tools/dev_server.py --site student --api-base http://127.0.0.1:8787
```

```bash
python3 -B server/tools/dev_server.py --site teacher --api-base http://127.0.0.1:8787
```

```bash
python3 -B server/tools/dev_server.py --site bank --api-base http://127.0.0.1:8787
```

默认地址分别为 `http://127.0.0.1:5500`（学生）、`http://127.0.0.1:5501`（教师）、`http://127.0.0.1:5502`（题库），使用各自角色账号登录。工具支持 `--bind`、`--port`；`--site` 也接受目录名 `web`、`teacher-web`、`bank-web`。它仅在 HTTP 返回的 `config.js` 末尾注入 `apiBase` 并禁用缓存，不改源码。不要混用 `localhost` 与 `127.0.0.1`，它们是不同 origin；改端口须同步来源列表。

直连检查：

```bash
curl --fail-with-body http://127.0.0.1:8787/health
curl --fail-with-body -H 'Origin: http://127.0.0.1:5500' http://127.0.0.1:8787/api/sets
```

### 方案二：本地 Worker 链路

先停止方案一的后端，避免占用 8787；在终端 A 保留同一临时 `BQ_DATA_DIR`，改用严格部署入口：

```bash
unset BQ_TEACHER_CODE
export BQ_BIND=127.0.0.1 BQ_PORT=8787
export BQ_WORKER_KEY="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
bash server/deploy/run.sh
```

在另一终端将 `worker/.dev.vars.example` 复制为已忽略的 `worker/.dev.vars`，安全填入与本地 `BQ_WORKER_KEY` 相同的 `WORKER_KEY`；保留模板的回源 `http://127.0.0.1:8787` 和三站 5500/5501/5502 来源。不复用生产密钥、不修改正式 TOML 为空的业务变量。

确认已安装 Wrangler 后，从仓库根目录进入 `worker/` 启动本地网关，不执行发布：

```bash
cd worker
wrangler dev --local --ip 127.0.0.1 --port 8788
```

重启三站服务，将三条命令的 `--api-base` 改为 `http://127.0.0.1:8788`。通过 Worker 访问业务必须带允许的 Origin；直接访问严格后端的 health 也必须有网关密钥，不要将密钥给浏览器：

```bash
curl --fail-with-body http://127.0.0.1:8788/health
curl --fail-with-body -H 'Origin: http://127.0.0.1:5500' http://127.0.0.1:8788/api/sets
```

Worker health 只检查边缘进程；题集读取成功也不代表生产验收。本次通过 Miniflare/workerd 完成了实际 Worker 脚本的本地三站全链路测试，但未使用 Wrangler 执行上述手工命令，也未连接线上 CF 或真实 Nginx。

## 生产准备清单

以下仅是取得正式环境后供运维人员评估的模板步骤；仓库没有执行部署、服务安装、重启或生产验收，不能据此视为已上线：

1. 将代码放在 `/opt/bioquest`，由 root 管理且业务用户不可写。环境文件存放在 `/etc/bioquest/bioquest.env`，真实数据放在 `/var/lib/bioquest`。既有 `server/data` 的迁移须先停写并用后文备份恢复流程处理，不能直接改路径后误用新空库。
2. `bioquest.service` 使用 `www-data:www-data`，`StateDirectory=bioquest` 创建权限 0700 的状态目录，`UMask=0077`，代码目录只读；自定义数据路径时同步修改 unit 的 `ReadWritePaths`。`ExecStart` 通过 Bash 调用绝对脚本路径，`run.sh` 从自身位置定位仓库，避免生成 `server/server/data` 或依赖调用目录。
3. 使用 `run.sh` → `serve.py` 启动，不直接在生产运行 `python3 server/app.py`；后者绕过部署入口的全路径密钥检查。`serve.py` 保留既有 Handler 行为，只在 HTTP 请求解析后恒定时间比较唯一 `X-Worker-Key`，缺失、错误或重复头全部 401。
4. 修改 Nginx 示例中的回源域名、证书路径。`/etc/nginx/cloudflare-ips.conf` 必须列出 `allow <CIDR>;` 并以 `deny all;` 结尾；从 `https://www.cloudflare.com/ips-v4` 和 `https://www.cloudflare.com/ips-v6` 定期更新，不能只允许部分段或空文件放行。CF IP 白名单不是本部署身份，仍须服务端网关密钥验证。
5. VPS 防火墙禁止公网访问 8787；HTTPS 443 仅允许 CF 回源段，80 示例直接拒绝。Nginx 先拒绝空 `X-Worker-Key`，错误非空值由 Python 拒绝，显式透传 Bearer，并删除旧内容/教师凭据头。不要配置上游代理缓存、记录 Authorization 或密钥头，也不要盲目信任客户端 `X-Forwarded-For`。
6. 四个 Workers 分别以 `web/`（btze-student）、`teacher-web/`（btze-teacher）、`bank-web/`（btze-bank）、`worker/`（bio-quest-gateway）为项目根目录。无构建命令，在各根目录运行 `npx wrangler deploy`；先确认现有 Worker 名称匹配并分别绑定自定义域名。前三个使用 Static Assets，`.assetsignore` 仅允许首页、样式和三个脚本，新增公开资源须同步更新。发布前将三个 `config.js` 的 `apiBase` 指向网关 HTTPS origin，网关配置三个正式来源、VPS 回源和密钥。未知域名、预览分支和 `workers.dev` 不自动加入白名单。
7. 上线前由环境负责人执行 `nginx -t`、unit 校验和端到端验收，覆盖三个来源的预检、登录/退出、角色隔离、错误密钥、缓存与私有 `no-store`。本地模拟测试不能替代真实 CF Cache API、证书、回源防火墙与业务联调，也不能证明容量或 3000 人并发能力。

开始部署前仍须取得并核实：Cloudflare 账号/区域与三个静态站点项目、三站正式 HTTPS 域名及 Worker API 域名、VPS 主机和系统管理权限、VPS API 回源域名与 DNS、TLS 证书签发/续期方案、Cloudflare 回源 IP 更新责任、生产 Worker/VPS 密钥的安全注入方式、正式数据目录和既有数据迁移方案，以及备份保留/异地存放/恢复责任人。当前 `wrangler.toml` 和三个站点 `config.js` 中的线上地址仍为空；示例域名不可直接使用。未补齐这些输入前，不应发布或宣称生产可用。

## 备份

备份包含 `bq.sqlite3`、`assets/`、`questions/` 与 SHA-256 清单；数据库可能含账号、会话、练习快照及旧成绩，按敏感数据加密保管、限制权限并异地保存。配置、密钥和对应代码版本另行安全备份，不写入同一公开归档。

不能在运行时直接复制 `bq.sqlite3` 并忽略 WAL，也不能将不同时间点的 WAL/SHM 与数据库拼接。工具通过 SQLite backup API 合并已提交 WAL，再做 `quick_check`，不依赖外部 sqlite3 命令。SQLite 快照本身支持在线读取，但**数据库与题图不是同一事务，完整备份必须停止服务、导入器及全部其他写入者**；`--offline` 是操作者确认，工具不会自动停服或保证外部写入者已停止。

以下命令仅供已确认生产维护窗口时执行；本地演练必须替换为临时路径，不要操作真实数据：

```bash
sudo systemctl stop bioquest.service
sudo systemctl is-active bioquest.service
BACKUP="/var/backups/bioquest/$(date -u +%Y%m%dT%H%M%SZ)"
sudo python3 /opt/bioquest/server/deploy/backup.py snapshot /var/lib/bioquest "$BACKUP" --offline
sudo python3 /opt/bioquest/server/deploy/backup.py verify "$BACKUP"
sudo systemctl start bioquest.service
```

`is-active` 必须显示 `inactive`（该状态返回非零退出码）；还要人工确认没有命令行导入等写入。备份根目录应提前设为 root 管理的 0700，命令中的目标目录必须全新且位于数据目录之外。任一步骤失败即停止后续流程并检查日志；失败目录不视为成功备份，重试使用新目录。工具不覆盖旧备份、不删除源文件、不跟随数据中的符号链接。

备份成功后复制到受控异地存储，校验 SHA-256，并定期在隔离目录完整恢复演练；哈希清单用于检错，不提供对恶意篡改的密码学签名保证。

## 恢复与回滚

1. 停止业务及所有写入者，保持同一次维护窗口；记录当前数据路径、代码版本和环境文件。先确认 `BQ_DATA_DIR` 确实指向要恢复的目录。
2. 验证备份，恢复到数据目录外的全新暂存目录，保留现有生产目录。工具只复制备份中的一致性数据库、题图和 JSON，不带回旧 WAL/SHM，不覆盖现有文件：

```bash
BACKUP=/var/backups/bioquest/已验证的备份目录
RESTORE=/var/lib/bioquest-restore-唯一标识
sudo python3 /opt/bioquest/server/deploy/backup.py verify "$BACKUP"
sudo python3 /opt/bioquest/server/deploy/backup.py restore "$BACKUP" "$RESTORE" --offline
sudo chown -R www-data:www-data "$RESTORE"
sudo chmod 0700 "$RESTORE"
```

3. 保持服务停止，将整个旧 `/var/lib/bioquest` 目录重命名为一个唯一回滚目录，再把暂存目录重命名为 `/var/lib/bioquest`。这必须是同一文件系统上的完整目录替换；不要把新数据库放回残留旧 `bq.sqlite3-wal` / `bq.sqlite3-shm` 的目录，也不要删除唯一可用的旧目录。
4. 用与备份兼容的代码启动服务。经 Worker 检查 health、公共题集与题图、账号登录、角色权限及练习历史，确认目录权限、`quick_check` 和应用日志正常，再开放访问。`questions/` 不是权威来源，禁止反向 seed 覆盖恢复后的数据库。
5. 失败时再次停服，完整保留失败目录，把原回滚目录整体换回，再恢复对应代码和配置；不要在运行时交替复制单个数据库文件。确认新的恢复备份可用且演练完成之前，不清理回滚目录。

`backup.py restore` 先验证原备份，复制到全新目标目录，再在恢复库内事务性清空 `sessions` 登录会话表（存在时），最后执行 `quick_check`。所有旧 Bearer 令牌失效，账号和密码保留，用户须重新登录；`practice_sessions`、`practice_questions`、练习结果及旧成绩不因登录撤销而删除。原备份及其 SHA-256 清单不被改写，恢复库因主动撤销会话，不要求数据库字节哈希仍与原备份相同。

绕过工具直接复制数据库，或第 5 步直接换回原回滚目录，都不会执行上述会话撤销，可能重新启用其中尚有效的旧令牌；如需保持全员退出，应停写后通过工具恢复到新目录并核验，不能假定任何目录替换都会自动撤销。恢复后的发布/下架状态也可能与边缘缓存不同，应清理公共缓存或等待最长 TTL，并检查题图哈希。未取得正式环境前只能做隔离演练，不宣称已恢复生产或已上线。
