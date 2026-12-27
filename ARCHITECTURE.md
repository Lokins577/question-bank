# 当前架构与接口边界

## 目标与边界

- 产品定位为分散自主练习，不按集中考试建设；约 3000 名用户是目标规模，不是已验证容量。
- 预期由 CF 托管三个独立静态站点，Worker 统一 API、来源校验和公共内容缓存；VPS 保留 Python、SQLite 与题图。当前未部署，未取得可用的 CF/VPS 正式环境、域名与凭据，配置仅为待填写模板。
- `web/` 为学生站，`teacher-web/` 为教师站，`bank-web/` 为题库站。独立入口、独立发布、独立登录。
- 当前使用 SQLite 与本地题图，不使用 D1/R2；保留旧设备成绩但不自动认领为账号历史，不将未知域名当作线上环境。
- 角色为 `student`、`teacher`、`editor`、`admin`；教师管理学生和学情，编辑维护内容，管理员拥有全部权限。教师可查看、管理本部署的全部学生和班级；班级筛选不是任教班级级权限隔离。
- 暂将知识点统一称为考点，保留 `knowledge` 文本兼容；考点集与考点是独立实体。
- 不开放注册；当前没有任务/作业分派、待办、提醒或任务跟踪系统。

## API 约定

业务 API 请求与响应均为 JSON；错误为 `{error: "可读信息"}`；受保护请求通过 `Authorization: Bearer <token>`。题图返回相应图片类型，HEAD/204 无响应体。未登录为 401、角色不允许为 403、未找到为 404、普通参数错误为 400、revision 缺失或过期为 409、限流为 429、数据库繁忙为 503。
每站将令牌存于本站当前标签页的 `sessionStorage`，启动或刷新时用 `/api/auth/me` 恢复并重新校验登录身份；401 清理前端身份和页面状态，不向其他域名传递令牌。令牌有效期为 24 小时；退出只撤销当前令牌，改密保留当前令牌并撤销其他会话，教师重置学生密码撤销该学生全部登录会话。登录会话摘要持久化到 SQLite，普通后端重启不会撤销仍有效的令牌。
标签页刷新通常保留该标签页的 `sessionStorage` 令牌，但学生站练习状态、未确认请求幂等键和最近一次结果只在页面内存，刷新、关闭标签页或退出后都不能恢复练习界面或接续未交卷练习。服务端保存已提交历史与答题记录不等于存在练习恢复 API。
备份恢复与普通重启不同：`backup.py restore` 会清空恢复库的 `sessions` 登录会话表，所有旧令牌失效、须重新登录；保留账号密码和全部练习记录，详见恢复边界。
数据库是在线唯一权威来源，单题 JSON 是兼容导出副本。

### 账号（server/auth.py）

- `POST /api/auth/login`：`{studentNo,password}` → `{token,user}`。
- `GET /api/auth/me` → `{user}`。
- `POST /api/auth/logout` → `{ok:true}`，只撤销当前 Bearer 令牌。
- `POST /api/auth/profile`：`{name,showStudentNo}` → `{user}`。
- `POST /api/auth/password`：`{oldPassword,newPassword}` → `{ok:true}`，修改密码后其他会话失效。
- user：`{id,studentNo,name,className,role,showStudentNo}`；学号不允许学生修改。
- `GET /api/teacher/students` → `{students:[user...]}`，仅 teacher/admin。
- `POST /api/teacher/students`：`{studentNo,password,name,className}` 或 `{students:[...]}`；只能建立 student；批量返回 `{created,errors}`，errors 为 `{studentNo,error}`。
- `POST /api/teacher/students/reset-password`：`{id,password}` → `{ok:true}`，撤销该学生所有会话。
- 无开放注册。教师可建立学生账号，批量最多 200 人；管理员、教师和编辑等初始账号使用 `tools/manage_users.py create` 离线建立，也可离线建立学生。工具使用与后端相同的 `--data-dir`；未指定时依次使用 `BQ_DATA_DIR` 或仓库 `server/data`，因此隔离操作应始终显式传参。密码安全交互确认，非交互必须 `--password-stdin`；无默认密码，新密码为 8 至 256 位，不裁剪首尾空格。

### 公共题库

- `GET /api/banks` → `{banks:[{id,name,libraries:[{id,bank_id,name,sets:[meta]}]}]}`。
- `GET /api/sets` → `{sets:[meta...]}`，仅发布内容。
- `GET /api/sets/:id/play` → meta + 无答案 questions，仅公开已发布题面的兼容接口；题目去掉 `answer`、`explanation`。
- meta：`{id,weekKey,title,subtitle,libraryId,bankId,durationSec,totalScore,questionCount,levels:[{id,count,from,to}],published,revision}`。
- 完整 question：`{id,bankId,number,type,stem,options:{A,B,C,D},answer,explanation,difficulty,source,knowledge:[],knowledgeIds:[],image,level,score,revision}`；公共题面与开始练习响应不含答案、解析。
- 当前支持 single_choice；题集关联持有 number、level、score，不再因复用题目相互覆盖。

### 练习（server/practice.py）

- 所有练习必须登录。练习范围和题目快照由服务器在开始时固定。
- `POST /api/practice/start`：`{setId,level:"",mode:"ranked"|"practice",requestId}` → `{sessionId,set,questions}`，questions 不含答案、解析。`requestId` 按用户去重，同键同范围返回同一服务端快照，同键改题集/关卡/模式会拒绝；前端按题集、关卡和模式保留未确认请求键，响应丢失时复用，确认成功或退出后清除。键只在页面内存，不提供刷新恢复保证。排名模式不能指定关卡。
- `POST /api/check`：`{sessionId,qid,answer}` → `{qid,isCorrect,userAnswer,correctAnswer,explanation,knowledge,score,currentScore,combo,comboMax}`；首答锁定，重试不重复计分。
- `POST /api/submit`：`{sessionId}` → `{score,baseScore,correct,total,accuracy,comboMax,detail,durationSec,setId,sessionId,ranked}`；从已保存作答计算，不接受客户端分数、学生身份或题目范围。首次与重复提交均返回 0..1 的 `accuracy = correct / total`（无题时 0）；重复读取旧结果快照时也重新计算该比例，不保留旧百分数量纲。0.5 表示 50%，三站前端格式化为百分比。
- detail：`{qid,number,userAnswer,correctAnswer,isCorrect,score,baseScore,explanation,knowledge}`。
- 每次练习与逐题明细持久化；题干、答案快照与内容修订号随练习保存，不随之后改题变化。
- 仅完整题集的 ranked 练习上榜；关卡与 practice 不上榜但保留历史。
- `GET /api/me/progress?set=<id>` → `{attempts:{qid:{selected,correct,level,at}},best,history:[{id,setId,title,score,baseScore,correct,total,durationSec,createdAt,mode,level}]}`。
- `GET /api/board?scope=week&set=<id>` 或 `scope=total` → `{rows:[{rank,name,className,studentNo,score,correct,total,isMe}]}`；仅当用户选择公开学号时返回其末两位以 `**` 遮罩的值，否则为空；不返回内部用户 ID 或旧设备 ID。

### 教师分析（server/app.py、server/practice.py）

- 以下接口仅 teacher/admin，全部 `no-store`；教师可查询本部署全部班级，`className` 只是筛选条件。
- `GET /api/teacher/sets` → `{sets:[{id,title,published}]}`：包含当前 `sets` 表的已发布/未发布题集，并按题集 ID 补充仅在 `practice_sessions` 中保留的历史题集，历史补项标记 `published:false`；按 ID 排序，不返回题目或答案。教师站分析下拉列表使用此接口，而非仅有已发布内容的公共 `/api/sets`。
- `GET /api/teacher/stats?set=<id>&className=<optional>` → `{attempts,students,avgScore,maxScore,minScore,questions:[{qid,number,stem,answered,correct,accuracy,options:{A,B,C,D}}],knowledge:[{name,answered,correct,accuracy}]}`，分数以卷面 baseScore 统计；未提交但已作答记录计入逐题分析。逐题及考点 `accuracy` 同为 0..1 比例。
- `GET /api/teacher/attempts?set=<optional>&className=<optional>` → `{attempts:[{id,studentNo,name,className,setId,title,score,baseScore,correct,total,durationSec,createdAt,mode,level}]}`，最多最近 100 条。teacher/admin 可查询本部署全部班级；`className` 仅作查询筛选。

### 题库管理（server/catalog.py）

- 仅 editor/admin，教师不自动拥有内容修改权。
- `GET /api/content/catalog` → `{banks,pointSets,points,sets}`，包含未发布题集。
- `POST /api/content/banks`：`{id,name}`；`POST /api/content/libraries`：`{id,bankId,name}`。
- `POST /api/content/point-sets`：`{id,bankId,name}`；`POST /api/content/points`：`{id,pointSetId,name}`。
- 上述为按 ID 新建／重命名；`POST /api/content/delete`：`{kind:"bank"|"library"|"pointSet"|"point",id}`；有子项或题目引用时拒绝删除。
- `GET /api/content/sets/:id` → 完整题集；`GET /api/content/questions?bank=<optional>&q=<optional>` → `{questions}`，有数量上限。
- `POST /api/content/publish`：meta + questions；`published:false` 可保存空草稿或选项/答案不完整的草稿，发布需完整题目。最多 1000 题，题号及分值为正整数，校验所属库、题库和考点引用；同 ID 题目复用不复制。更新已有题集须带最新题集 revision，已有题目也各自带最新 revision；返回**完整题集（meta + questions）**，含题集及各题的新 revision。
- `POST /api/content/questions`：完整 question，用于建立或修改单题；已有题目须带最新 revision，返回规范化 question 及新 revision。
- `POST /api/content/unpublish`：`{id}` → `{ok:true}`，按 ID 下架题集；此接口不要求 revision，下架后应重新读取完整题集再编辑。
- `POST /api/content/import-docx`：`{setId,fileName,contentBase64}` → `{setId,questions,warnings}`；仅受限格式导入，图片采用内容哈希文件名避免覆盖已发布图。
- `POST /api/content/upload-image`：`{fileName,contentBase64}` → `{image}`；仅允许验证后的栅格图，禁止 SVG。

### revision 与写入冲突

- 题集与单题 revision 均为服务端计算的 SHA-256 内容哈希（64 位十六进制），不是时间戳或客户端版本计数。内容不变的重读/重发不应产生新 revision；仅改 `created_at` 不影响 revision。
- 单题 revision 基于规范化题目内容、默认题号/关卡/分值与考点关联计算；题集内展示的 number/level/score 来自关联，不改变单题 revision。题集 revision 包括元信息、发布状态、有序题目和各题 revision；共享题目内容、关联或考点名称变化可能使相关题集 revision 改变。
- 修改已有题集，先 `GET /api/content/sets/:id`，保留顶层与每道已有题目的 revision；修改已有单题，使用内容查询或保存响应中的 revision。即使只是把已有题目加入新题集，也必须携带该题当前 revision。全新 ID 不要求旧 revision。
- 校验在写事务内完成；顶层或任一已有题目的 revision 缺失/过期均抛出冲突并映射 HTTP 409，不部分覆盖题集。客户端应重新读取、比较并合并后再提交；不得删除 revision、静默刷新后重试覆盖或假定失败意味着未曾成功写入。
- `publish_set` 和 `save_question` 返回完整规范化内容及新 revision，前端后续保存应使用返回值；已开始练习继续使用原快照，不受后续改题或下架影响。

## 模块协作契约

- `CatalogStore` 继承原 `Store`，保留原始表和 legacy attempts；调用 `super().__init__` 后执行增量迁移，不破坏已有内容。
- `CatalogStore` 对外方法：`list_banks()`、`list_sets(include_unpublished=False)`、`get_set(id,include_unpublished=False)`、`get_question(id)`、`play_set(id)`、`publish_set(payload)`、`catalog()`、`save_entity(kind,payload)`、`delete_entity(kind,id)`、`list_questions(bank='',query='')`、`save_question(payload)`、`unpublish(id)`、`save_asset(set_id,filename,blob)`。
- 未找到对象返回 None，HTTP 路由映射为 404；输入或依赖错误抛 ValueError，普通错误映射 400、revision 冲突映射 409、登录频率限制映射 429，不向客户端泄露堆栈。
- `get_set` 包含完整 answers、稳定内容 revision（内容发生变化应变化），供练习快照；不应把修改时间造成的噪声当作题目变化。
- SQLite 每次连接关闭，WAL + busy_timeout；写操作事务化。不得导入 app.py 作为测试准备，避免写真实 data。
- 不引入未确认依赖、不增加代码注释、不覆盖真实数据；测试使用临时目录。

## 本地工具与隔离验证

所有命令从仓库根目录执行；完整建号、三站及可选 Worker 联调顺序见 [README.md](README.md#本地验证与联调)。后端与工具只依赖 Python 3.11+ 标准库；Worker 测试需要 Node.js 22+，浏览器测试另需 Playwright/Chromium，本地 Worker 另需 Wrangler。

| 工具/入口 | 实际行为与边界 |
|---|---|
| `python3 -B tools/manage_users.py create --data-dir <目录> --role <角色> --student-no <账号> --name <姓名>` | 离线建号；可选 `--class-name`、`--password-stdin`，不提供公开注册或默认密码 |
| `python3 -B server/tools/seed.py [source] [set_id] --data-dir <目录>` | 默认源为 `external-example/bio-quest/data/week01.json`，默认 ID 为 `week01`；显式目标目录，拒绝覆盖题集 ID、weekKey 或已有题目，题图校验后按内容哈希存放 |
| `python3 -B server/tools/dev_server.py --site <站点> --api-base <origin>` | 站点选 student/teacher/bank，默认回环端口分别为 5500/5501/5502，也可用目录名；HTTP 动态注入 config，不改源文件，响应 `no-store` |
| `python3 -B server/app.py` | 只用于本地回环与临时数据；直连需显式 `BQ_DATA_DIR`、`BQ_REQUIRE_WORKER_KEY=0` 和三个 `BQ_CORS_ORIGINS` |
| `bash server/deploy/run.sh` | 严格启动入口，校验网关密钥、绝对数据路径、端口和回环绑定，强制密钥检查并清空单/多来源 CORS 配置；不再要求额外内容密钥 |
| `python3 -B server/tools/smoke.py --quiet` | 清除继承的 `BQ_*`，在临时工作目录启动真实 Python HTTP 测试和临时账号，不依赖外部服务，不写真实数据 |
| `python3 -B -m unittest server.tests.test_services -v` | 临时目录内验证迁移、账号、内容与练习服务 |
| `python3 -B -m unittest discover -s server/deploy -p 'test_*.py' -v` | 临时目录内验证严格启动、网关密钥/IP 链路和备份恢复 |
| `node --test worker/test/gateway.test.mjs` | Node 模拟上游与缓存的 Worker 测试，不等于真实 CF Cache API 验收 |
| `node web/tests/contract.test.cjs` | 已安装浏览器依赖时运行三站模拟 API 与跨域专项，不等于真实后端或 Worker 全链路 |

本地直连模式主动关闭网关要求，绝不用于生产；本地 Worker 模式使用严格后端、`worker/.dev.vars.example` 的回环配置和独立随机网关密钥，三站 `apiBase` 改指向 `http://127.0.0.1:8788`。所有路径共用显式临时数据目录，不修改已留空的正式配置。

2026-12-07 按核对期间更新后的测试文件重跑，Worker 60 项、部署/备份 17 项、服务测试 34 项、隔离 HTTP 测试 38 项均通过，包含题集/单题 revision 冲突、teacher/sets 历史补项、0..1 比例与会话撤销验证。历史前端记录中的旧后端限制不代表当前实现；本地自动测试通过也不能证明全链路或生产验收完成。Wrangler 本地启动和真实三站浏览器全链路本次未执行。

## 备份恢复边界

- `python3 -B server/deploy/backup.py snapshot <数据目录> <全新备份目录> --offline` 通过 SQLite backup API 合并已提交 WAL，复制 assets/questions，生成 SHA-256 清单并校验；同一入口的 `verify <备份目录>` 校验文件清单与数据库 `quick_check`。
- 同一入口的 `restore <备份目录> <全新恢复目录> --offline` 先验证原备份、复制数据库与资源，再在恢复库中事务性执行 `DELETE FROM sessions`（表存在时），最后做 `quick_check`。原备份及清单不变，恢复库因撤销会话而允许与备份数据库字节不同。
- 只撤销登录会话，不删除账号密码、`practice_sessions`、`practice_questions`、结果或旧成绩；用户必须重新登录。普通重启不会清会话，直接复制数据库或换回旧目录也不会触发撤销，不能将这几种操作混为一谈。
- 快照与资源不是同一事务；完整 snapshot/restore 均须停止服务、导入器及全部写入者。`--offline` 仅确认，不代替停服；不覆盖现有目标、不混入 WAL/SHM、不跟随符号链接。完整生产维护与回滚顺序见 README，当前只具备隔离演练条件。

## 部署状态与验收

- 当前仓库包含三站前端、Worker 网关、VPS 业务 API、账号/练习/教师/题库模块及部署模板；实际线上域名与环境尚未提供，配置中的 `VPS_BASE`、`ALLOWED_ORIGINS`、三个前端 `apiBase` 仍需填入确认值。
- 开始部署仍需确认 Cloudflare 账号/区域与 四个 Worker 项目（三个 Static Assets 站点和一个 API 网关）、三站 HTTPS 域名和 Worker API 域名、VPS 主机及管理员权限、回源域名/DNS、TLS 证书及续期、Cloudflare 回源 IP 维护、生产密钥注入方式、数据迁移与备份保留/异地恢复责任人。
- 仓库中存在部署脚本、Nginx/systemd 模板和备份工具，但这不代表已执行部署或生产验收。没有真实环境信息及联调证据，不宣称已上线。
- 目标规模约 3000 人不代表已压测或具备相应并发能力；未完成容量测试前不得宣称压测通过。

取得正式环境后还需逐项验收：

- 新旧数据库增量迁移、账号与角色隔离、学号隐私、服务端范围与身份校验、重复请求幂等、修改内容后历史稳定。
- 三站页面操作、可视化完整题目编辑、考点关联、教师分析、Word 导入失败和大小限制。
- Worker 多来源 CORS、认证头透传、私有响应不缓存、来源不可绕过；VPS 生产强制校验 Worker 网关密钥，用户授权仍使用 Bearer 会话。
- 部署脚本定位正确、生产禁止开发默认凭据、SQLite 一致性备份、恢复后全部旧登录令牌失效且练习历史保留。
- 未取得 CF/VPS 正式环境前，仅能进行本地验证与隔离演练，不宣称上线或 3000 人压测通过。
