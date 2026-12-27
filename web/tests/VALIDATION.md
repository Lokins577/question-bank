# 三站前端验证

## 本次结果

- 验证日期：2026-12-07；运行环境：Node.js 22.22.1、Python 3.14.4、Playwright 1.65.2、@sparticuz/chromium 158.0.0、Chromium 158.0.8127.0；Worker 使用 Miniflare 4.20260730.0、workerd 1.20260730.1，兼容日期来自仓库配置，为 2024-11-01。
- 本次只修改 `live.test.cjs` 和本文档，适配已有的公共 GET `cache: 'default'`；三站产品文件、后端、Worker、配置和 `contract.test.cjs` 均未修改。
- 所有 live 请求使用真实 HTTP、真实 Python API 和隔离临时 SQLite，不模拟业务响应、不拦截或禁用浏览器 HTTP 缓存。Worker 模式使用仓库原始 Worker 与严格入口 `server/deploy/serve.py`，直连模式使用 `server/app.py`。

| 测试 | 最终结果 | 请求与错误 |
|---|---|---|
| `live.test.cjs --worker` | 17 组流程、3914 项断言通过 | 149 次浏览器 API 响应、104 次预检、43 次辅助 API 核对、110 次 HTTP 探测、5 次预期 409 |
| `live.test.cjs` | 15 组流程、2553 项断言通过 | 149 次浏览器 API 响应、104 次预检、43 次辅助 API 核对、6 次 HTTP 探测、5 次预期 409 |
| `contract.test.cjs` | 23 组流程、749 项断言通过 | 222 次模拟 API 请求、5 次预期 409、0 个页面异常 |
| `worker/test/gateway.test.mjs` | 60 项通过、0 项失败 | 使用既有单元测试的模拟上游和缓存，不代替 live 验证 |

- 两种 live 模式均无页面异常、请求失败、非预期 HTTP 错误、网关密钥泄漏或绕过 Worker 的浏览器 API 请求。每轮结束后 4 个 Python 服务均退出、临时库和 WAL/SHM 均删除；Worker 运行时及临时缓存也已释放。
- `live.test.cjs`、`contract.test.cjs` 均通过 `node --check`，live 测试编辑器诊断为 0。计数为本次运行实测值，预检、健康检查轮询和异步缓存写入可能使其他环境的计数略有不同。

## 公共缓存适配

| 路径 | 真实响应 TTL | 验证 |
|---|---|---|
| `/api/sets`、`/api/banks` | 30 秒 | Worker 上限虽为 60 秒，但必须尊重上游较短的 30 秒；首次 MISS、后续 HIT、浏览器本地复用与过期重新读取 |
| `/api/sets/:id/play` | 30 秒 | 公共题面无答案或解析，下架窗口内复用，过期后 404 且 no-store |
| `/assets/live/image.png` | 86400 秒 | 真实 Cache API MISS/HIT、TTL 响应头、图像字节一致；不等待一天验证过期 |

- 删除辅助 API 请求统一注入的 `Cache-Control: no-store`；仅私有请求携带 Bearer，匿名公共请求按真实响应分类断言。草稿核对使用独立查询键，不污染随后发布场景的目录缓存。
- 测试在页面加载前记录前端传给原生 fetch 的 `Request.cache`、`credentials` 和头部是否存在，保持原调用参数、响应及缓存行为不变。断言公共 GET 为 `default`、其余请求为 `no-store`、全部 `credentials: 'omit'`，不显式注入 Cache-Control 或 Pragma。
- CDP 同时采集 `requestServedFromCache` 与 `fromDiskCache`。页面“刷新”操作验证两个公共目录都命中浏览器本地缓存；独立上下文首次读取必须经过网络，Worker 模式必须为 HIT，再次读取必须是浏览器本地复用。
- 两种 live 模式均观察到 29 次浏览器本地缓存命中。Worker 的真实网络响应为 MISS 9 次、HIT 4 次、BYPASS 107 次；本地复用的历史 `X-Edge-Cache` 头不计入这些边缘统计。直连模式没有边缘缓存状态。
- 页面重载会重建当前文档的 fetch 观测数组，本次结束时各当前文档合计 `default` 25 次、`no-store` 81 次；完整浏览器网络与缓存证据另存报告的 `browserNetwork`，不将前者声称为全部生命周期请求计数。
- 私有账号、学情、榜单、练习、判题、交卷、教师和题库接口始终断言 no-store；Worker 额外断言 BYPASS 及两个 CDN 缓存头均为 no-store。CDP 中进入浏览器缓存的仅有白名单公共 200 GET，私有缓存命中为 0。
- 保留真实 Cache API 存储检查、缓存项剥离 CORS、三来源 HIT 精确重建 CORS、完整查询键、Authorization/Cookie/Range/Cache-Control/Pragma 跳过热缓存、HEAD 不复用、非法来源拒绝以及 401/404 不缓存。
- 浏览器本地复用可能不提供网络 Origin 请求头，仅在 CDP 已确认缓存且请求是公共成功 GET 时采用本地分支；真实网络请求仍严格核对 Origin，所有响应仍严格核对精确 CORS。首轮因此在最终审计失败，修正该证据分类后 Worker 与直连全流程均通过，没有放宽私有缓存或 CORS 要求。

## 下架窗口

- 下架前用唯一查询键预热 `/api/sets`、`/api/banks`、`/api/sets/:id/play` 的真实浏览器和 Worker 缓存，断言 30 秒 TTL 与已发布题集内容。
- 下架立即读取相同键：浏览器继续本地复用旧公共响应，Worker 网络探测仍为 HIT，符合公共缓存非同步失效的行为；直连后端无边缘缓存，相同键实时返回不含题集的目录或 404 题面。
- 独立新查询键确认后端已经下架；原学生界面允许在 TTL 内暂时保留目录，但新 `POST /api/practice/start` 立即返回 400、no-store。教师私有目录立即显示 `published:false`，两个历史练习及统计仍保留。
- 使用真实时钟等待下架确认后的 31 秒，其中 1 秒用于过期边界余量；不改 TTL、不推进虚拟时间、不删除缓存。实测 Worker 在 31038–31113 ms、直连在 31021–31094 ms 重新读取相同键，CDP 均确认不再来自浏览器缓存。
- 过期后两个目录均不含题集，Worker 为 MISS；题面为 404、no-store，Worker 为 BYPASS。学生点击“刷新”后目录移除并显示暂无可用题集；连续两次题面 404 均重新走网络，不进入浏览器缓存。
- 这是本地单轮预热、窗口内和约 31 秒后的边界验证，不是正式 CDN 清除、所有分层缓存组合或严格毫秒级 30 秒 SLA 的证明。

## 保留契约覆盖

- 主模拟与真实 CORS 模拟均提供受 Bearer 保护的 `GET /api/teacher/sets`，返回 `{sets:[{id,title,published}]}`。教师目录包含已发布、未发布和仅历史练习题集；学生公共目录仍只包含已发布题集。
- 浏览器验证教师目录不回退 `/api/sets`，未发布和仅历史题集均可按班级查看统计、练习记录；刷新保留选中项和“全部题集”，选中题集移除后回退有效项。跨域场景额外检查教师目录的 Bearer、精确 origin 和页面无错误提示。
- 题目与题集 fixture 均携带 revision。`POST /api/content/publish` 返回完整题集及 `questions[].revision`，不再仅返回元数据；单题列表和保存响应也包含 revision，并在内存题库中保留规范化结果。
- 模拟服务按已有题集 revision、已有单题 revision 校验更新，缺失或过期返回 HTTP 409；题集所有 revision 校验通过后才写入，冲突时不产生部分更新。题目更新同步到引用题集，但保留各题集的题号、关卡和分值。
- 验证读取后首次保存携带原 revision，保存成功回读后连续保存携带新的题集和单题 revision；新建题集、新建单题和新导入题目首次无需 revision，后续保存使用服务端返回的 revision。
- 冲突覆盖三类：已有题集保存草稿及发布共 2 次、全新题集复用过期单题 1 次、单题连续保存 2 次。逐次断言 409、原 revision、全部表单值、模拟服务端数据不变；新题集冲突不创建题集。取消丢弃确认后仍留在编辑器且草稿完整，明确丢弃并重新打开才读取服务端新内容。
- revision 在浏览器中作为不透明值传递；测试模拟用 SHA-256 生成变化值，不声称验证了 Python 后端的规范化、哈希算法或并发事务实现。

## 保留的既有契约

- 榜单 `studentNo` 是服务端已经脱敏的字符串，前端仅 HTML 转义并直接展示，不再截取末两位或补遮罩；空字符串、null 和缺失值显示“不公开”。测试覆盖 `**01`、`***`、`20****001`、HTML 字符与两种榜单范围。
- `/api/submit` 的 `accuracy`、`/api/teacher/stats` 的 `questions[].accuracy` 和 `knowledge[].accuracy` 统一约定为 0..1 比例，不是 0..100 数值。三站 `percent` 负责夹取、乘 100 与四舍五入；教师考点进度条也复用同一函数，文字与宽度一致。
- 百分比测试覆盖 0、0.5、1、1/3、越界与无效输入；结果页实测显示 0%、50%、100%，教师逐题和考点实测显示 0%、50%、100%、33%。交卷模拟数据改为按真实作答计算比例，不再固定答对数。
- `POST /api/practice/start` 请求为 `{setId,level,mode,requestId}`。页面内按题集、关卡和模式保留未确认请求的 UUID；503、网络中断、非 JSON 或无效题目响应后仍复用，成功确认后删除，下一次练习生成新值；退出或会话清理时移除全部待确认键。
- 幂等测试先创建模拟会话再丢弃响应，交错切换两个题集、两种模式和两个关卡，验证重试请求体相同且会话总数不增加；另验证成功后的新训练、再练一次和退出重登使用新键。
- 幂等键与练习状态均仅保存在当前页面内存，不承诺页面重载、关闭标签页或退出后恢复此前请求；界面“刷新”操作不会清除待确认键。

## 复现

在项目根目录执行：

```bash
node web/tests/live.test.cjs --worker
node web/tests/live.test.cjs
PLAYWRIGHT_PATH=/tmp/btze-web-contract-runtime/node_modules/playwright \
SPARTICUZ_PATH=/tmp/btze-web-contract-runtime/node_modules/@sparticuz/chromium/build/index.js \
node web/tests/contract.test.cjs
node --test worker/test/gateway.test.mjs
node --check web/tests/live.test.cjs
node --check web/tests/contract.test.cjs
```

本机外置依赖已保留，可直接复用，无需重复安装。需要重建时执行：

```bash
npm install --prefix /tmp/btze-web-contract-runtime --no-package-lock --no-save playwright@1.65.2 @sparticuz/chromium@158.0.0
npm install --prefix /tmp/btze-web-worker-runtime --no-package-lock --no-save miniflare@4.20260730.0
```

本次最终通过的运行日志和报告：

- Worker：`/tmp/btze-web-worker-runtime/cache-worker.log`；结构化报告 `/tmp/bioquest-live-report-vEfoRS/result.json`。
- 直连：`/tmp/btze-web-contract-runtime/cache-direct.log`；结构化报告 `/tmp/bioquest-live-report-wD5Ime/result.json`。
- Contract：`/tmp/btze-web-contract-runtime/cache-contract.log`。
- 网关单元测试：`/tmp/btze-web-worker-runtime/cache-gateway.log`。

Playwright 模块位于 `/tmp/btze-web-contract-runtime/node_modules/playwright`，便携浏览器加载模块位于 `/tmp/btze-web-contract-runtime/node_modules/@sparticuz/chromium/build/index.js`，解压后的浏览器为 `/tmp/chromium`。这些都是项目外临时路径，清理临时目录或重启后可能需要重建；产品无运行依赖变更。

已安装 Playwright 和兼容浏览器时，也可运行 `node web/tests/contract.test.cjs`；自定义模块位置用 `PLAYWRIGHT_PATH`，自定义浏览器用 `CHROMIUM_PATH`。

live 默认复用上述项目外 Playwright、便携 Chromium 和 `/tmp/btze-web-worker-runtime/node_modules/miniflare`，可用 `PLAYWRIGHT_PATH`、`SPARTICUZ_PATH`、`CHROMIUM_PATH`、`MINIFLARE_PATH`、`PYTHON` 覆盖。每轮 live 会实际等待下架缓存窗口，整体超时为 180 秒。

测试会排除便携 Chromium 默认参数中的关闭 Web 安全、站点隔离和允许不安全内容的参数，避免跨域验证假通过。各测试自行启动并关闭 HTTP 服务与浏览器；live 的配置响应由本地开发服务器动态生成，只向浏览器公开 API origin，不写入三站 `config.js`。本次未在项目内新增 `.runtime/`、`node_modules/`、package manifest 或 lockfile。

## 覆盖范围

| 范围 | 已验证内容 |
|---|---|
| 三站公共能力 | 独立登录、会话恢复、角色拒绝、服务端退出请求、资料隐私、密码修改、401 清理、非法 API 配置拒绝、Bearer 与旧口令隔离、0..1 百分比边界 |
| 学生站 | 完整题集排名、关卡练习、start 响应丢失幂等重试与作用域隔离、退出清理、首答锁定、判题失败原答重试、权威交卷、结果百分比、四选项复盘、最近结果回看、原关卡再练、学情与服务端脱敏字符串原样展示 |
| 教师站 | 私有 teacher/sets、未发布与仅历史题集、班级筛选、卷面分与逐题/考点分析、比例与进度条一致性、练习记录、刷新选中项保持与失效回退、单个/批量建立学生、部分失败、批次响应丢失防盲重试、密码首尾空格保留、重置会话提示 |
| 题库站 | 题集与单题 revision 回读和连续保存、新建资源首次无 revision、三类冲突保留草稿与取消离开、冲突无部分写入、可视化编辑、题目排序移除复用、考点关联、空草稿和不完整草稿、严格发布、正整数分值、不连续题号追加、发布下架、四类目录实体与引用删除错误 |
| Word 与题图 | .docx 文件头与 8 MiB 前端限制、服务端导入失败不追加、警告保留、缺答案禁止发布、图片扩展名和文件头校验、禁止 SVG、同源资源路径限制、匿名 CORS |
| 页面 | 390px 移动端页面无水平溢出、每站仅引用本目录脚本、题干 HTML 转义、页面未捕获异常检查 |
| 真实缓存 | default/no-store 实参、公共目录 Worker HIT、CDP 浏览器本地复用、30 秒真实 TTL、下架窗口与过期移除、题面 404 不缓存、私有始终 no-store、严格回源和三站 CORS |

## 真实联调限制

本次 live 已启动真实 Python 后端和本地 Worker 运行时，使用临时数据库验证发布、练习、真实统计、会话撤销、5 次 revision 冲突与无部分写入、下架和缓存。Contract 仍使用内存业务模拟及本地 CORS 专项，不用它替代 live 结论。本次未执行全部 Python 测试、正式环境联调或 3000 人压测，也未部署到 Cloudflare，不对正式网关与线上缓存作通过结论。

缓存专项只读原 `server/data/assets/week01/image1.png` 并复制到项目外临时 assets，真实库、WAL/SHM 和原始题图均不由测试修改；临时目录、随机测试账号和网关密钥在每轮独立创建，报告不保留密码或密钥。

三站 `config.js` 的 `apiBase` 仍为空，默认同源请求；正式联调时由维护者填写已确认的 Worker HTTPS origin，并配置三个精确允许来源。未写入未知线上域名、账号密码或网关密钥。

当前练习和最近一次结果仅保留在页面内存，刷新前提示；历史快照回看接口不在当前契约内，因此不伪造历史题干或客户端恢复记录。

## 修改范围核对

工作目录没有 Git 元数据。本次实际写入的交付文件只有：

- `web/tests/live.test.cjs`
- `web/tests/VALIDATION.md`

三站共 15 个产品文件的 SHA-256 均与开始前一致，所有新增测试均未添加代码注释；产品代码、配置和依赖不作修改。现有 `contract.test.cjs` 只运行不编辑；项目外旧契约备份属于此前工作，不作为本次修改基线。

开始前，`web/tests` 以外共 96 个文件，按排序后的“相对路径、NUL、文件 SHA-256、换行”计算的组合 SHA-256 为：

```text
8b0e14b86f78caf6a3f0e73b64b5bea5d28cc1aff87bf08a4161c5489e3b824b
```

最终回归后，原 96 个文件摘要仍与开始前完全相同。另观察到并发新增的 `server/tests/test_catalog_cache.py`，目录外共 97 个文件，组合摘要为：

```text
51dcbfa9f1b05f7e2ed61ca03abd5bfcce16bfcb5056640afbb4c53b953f9987
```

并发新增文件不是本次写入，已保留且未编辑、删除或回退；排除该文件后原 96 个目录外文件的组合摘要已核对一致。不能将包含并发新增文件的目录整体声称为未变化。

未部署、未提交；本次未写入后端、Worker、数据库或原始题图，也未向根文档写入。运行日志与临时依赖保留在项目外以供复用。
