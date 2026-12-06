# 电池灯组的节目传送与分段开播

水岸灯组通过分段中继接收小体积节目。低电节点会提前结束其可联系时段。 `site/contract.json` 为场地和设备资料，`site/capture.ndjson` 是现场接线台的合成录入记录。`site/desk-requests.json` 收录现场人员的来件，供选择相同场地的办理对象。各节目子目录中的二进制文件是相应大小的合成片段，可直接作为接线台传送内容。资料中的名称、测量值和设备标识均为合成内容。

## 接线台

支持 Node.js 22.14.0 及更新的 22.x，以及 24.x。`npm test` 核对资料编码、报文传输和断开后续发。`npm run feed` 在本机回环地址开启 TCP 接线台，并以 JSON 输出端口。也可以用 `npm run feed -- 9870` 指定端口。接线台通过 TCP 双向交换 UTF-8 NDJSON。连接方发来的每条报文都会显示在接线台输出中。

连接台架后，在台架输入下面的 JSON 行来控制现场信号。

- `{"op":"step","count":1}` 发送指定条数的已录入信号。没有连接时保持原进度。
- `{"op":"frame","frame":{"device":"operator","kind":"probe","data":{}}}` 发送一条新的信号。
- `{"op":"disconnect"}` 断开本轮连接，端口继续监听并保留录入进度。
- `{"op":"quit"}` 结束接线台。

两种送报方式都保留原始业务字段，回包由现场操作人员按设备契约输入。接线台对业务结果不作裁定。

## 报文和现场资料

信号包的 `device` 表示发报来源，`kind` 表示消息类别，`data` 是内容。记录中的 `arrival` 是接线台登记的到达序号。各数据时段使用从现场时基起算的毫秒，时段前闭后开。设备周期、版本和测量范围依消息内容解释。

- `store`。node、boot、slot、program、parts、storedMs 和 persistent，parts 指完整片段。offset 灯可报 offset 表明该片段连续收到的字节端点，ranges 灯可报 ranges 表明收到的字节范围和完整片段的 digest。范围以前闭后开表示。只有 persistent 表示电源故障后仍可查询的写入。节目修订取资料目录中的片段长度及 SHA-256 确定内容是否相同。
- `service`。node、battery、awakeThroughMs 和 syncErrorMs，用于判断下一段能否收包与同步。
- `play`。node、boot、program 和 sinceMs，描述灯端正在播出的版本和命令生效时间。
- `cue`。node、boot、program、scheduledMs 和 status。armed 表示设备承诺执行且占用存位，cancelled 或 ended 表示此次命令结束。旧启动周期的取消不能解锁新命令。
- `edge`。from、to、usable 和 atMs 是中继临时换路的线路状态。配置中列在同一个发射机上的链路不能同时发送。
- `sync`。node、boot、localMs、siteMs 和 toleranceMs 观测点用于换算节目生效时刻，随启动周期隔离。

## 旧灯连续写入端

`node tools/offset-lamp.mjs` 取本机回环端口，接收一段可包含半个包或多包的 TCP 字节流，并逐包回复。台架标准输入的 `restart` 模拟重新上电，断开现有连接，存位 3 丢失，存位 1 和 2 保持。`quit` 关闭端口。

两字节大端无符号帧体长度位于包首，帧体最长 512 字节。请求帧体依次为操作码 1 字节、存位 1 字节、请求编号 2 字节、写入起点 4 字节，余下为数据。操作码 1 读存位进度，2 写非空数据，3 清空存位。只能追加到当前字节端点，每个存位最多 8192 字节。成功写入的回复来自物理存位，即便发件方对整段节目的认定已经改变。

回复帧体长 13 字节，依次为结果 1 字节、原请求编号 2 字节、本次启动周期 2 字节、存位的字节端点 4 字节及本地毫秒 4 字节，均为大端无符号整数。结果 `0x80` 成功，`0x81` 起点不合，`0x82` 操作或数据无效，`0x83` 存位不存在。

旧灯的控制预置、开播与取消仍通过同一现场网关的 NDJSON 通道上报。`syncErrorMs` 与 `sync` 锚点误差描述同一时钟的不确定性，使用适用观测中能保证覆盖的边界。节目控制消息每台 48 字节，开播前至少提前 180 毫秒送达。`cue` 可带 `latestEndMs`，没有结束回报以前按最晚结束时间保留其播放影响，且不能复用仍被引用的存位。

## 新灯分段写入端

`node tools/range-lamp.mjs` 开启回环 HTTP。`PUT /slots/存位号/片段SHA256` 用标准 `Content-Range: bytes 起点-终点/总字节` 发送二进制片段。该 HTTP 标头含终点，返回的 `ranges` 使用不含终点的范围。允许乱序和重复，重叠内容不一致返回 409。收齐时端侧核实 SHA-256，失败返回 422。`X-Flush: yes` 在片段完整时请求掉电保留。`GET` 读回同路径当前片段和启动周期，`DELETE` 清除该片段。每个存位最多有四个片段且单片最多 8192 字节。

台架标准输入接受 `restart`、`offline`、`online`、`quit`。重新上电只留持久片段，同一路由中的状态查询应使用实际的新回报。HTTP 写入回复与灯的网关开播回执相互独立。灯端负责表示存储事实，不替节目台安排发射窗口或决定合播。

## 独立中继空口

`node tools/relay-link.mjs` 开启本机中继。在 `POST /relay/burst` 送本次原始字节，标头为 `X-Burst-Id`、`X-From`、`X-To`、`X-Offset`、`X-Start-Ms`、`X-Epoch`。字节包最长 8192。接线开始时由现场时钟约定被允许的最早发送时间。设备按资料速率向上取整计算结束毫秒，只受理同一发射机上互不相交的突发。

`GET /relay/status?after=0` 返回中继周期、现场时钟、掉线线路和指定序号之后的发送事实。`accepted`、`sent`、`interrupted` 分别表示已受理、空口实际已发、设备中断。`sent` 含字节长度和摘要，可以据实向接收灯交付，收到它时还没有取得灯端的存放确认。台架输入允许 `clock 毫秒`、`drop 源 目标`、`restore 源 目标`、`restart`、`quit`。失联或重启会终止尚未发完的突发，重启后的空口回报仍可查旧周期。

## 节目下发与运行服务（本项目新增）

在上述四类台架之上，`lib/` 实现了值班员可重复使用的节目台：受理来件、重建现场证据台账、按真实台架约束排程与下发、跟踪开播与回退，并提供 HTTP 值班面板、JSON API 与命令行入口。全部为 Node 内置模块，无外部依赖，要求 Node `^22.14.0` 或 `^24`。

### 一键整晚模拟（推荐先跑）

```bash
npm run night
# 等价于 node tools/desk.mjs night --verbose --json
```

该命令在进程内启动接线台、a1 旧灯、a2/b1 新灯与中继（全部走真实回环 TCP/HTTP），按 `site/capture.ndjson` 重建台账，然后脚本化演完同一晚：

1. 用真实写入协议按 capture 当前周期终态播种灯端（a1 三存位；a2 仅持久的 guide-1，**night-2 的完整回执 arrival 18 属于已丢失的旧 boot 3**；b1 两版齐全）；
2. 回放 19 条录入记录，值班台用灯端读回戳破旧回执——a2 当前 boot 4 上没有 night-2；
3. 受理 night-2（确认窗口 55100–58100）与 night-3（56600–59600）承诺，给出决策：**night-2 走事先认可的 west 小范围（b1）@55200；night-3 走 east（a1+a2）@57000**，并量化两节目在 `rB→a2` 同窗口/共用发射机上“各自能过、合发不可行”的竞争；
4. 经 `gateway→rB→a2` 补传 night-3：四跳突发全部按台架同款速率/窗口/互斥规则排程；`rB→a2` 中途 `drop` 中断 path 末跳，恢复后用**新突发编号**补传并取得 `sent`，片段以稀疏范围写入 a2、SHA-256 核验并 `X-Flush`；
5. a2 短时断电 `restart`（boot 4→5）：已 flush 的 guide-1 与 night-3 仍可核验；中继 `restart`（epoch 1→2）后旧周期事实仍可查、按 `originEpoch` 隔离；
6. 处理 40100 换路来件：在该业务时刻 `gateway→rB→a2` 剩余窗口装不下 night-2（path 结束 59732 > 56000），服务明确裁定本轮不可行，同时给出 west@55200 的可发布范围与“可回退上一轮”结论；
7. 在开播前 200ms（≥180ms 要求）经网关 NDJSON 发 cue，设备回报 armed/play；用各节点 sync 锚点把本地 `sinceMs` 换算回节目时间，east 组实际偏差名义 20ms、保守上界 123ms，在合同 `syncToleranceMs:140` 内且可保证；
8. 收到三笔 `ended` 后释放存位，再把 guide-1 发回三灯，完成同一晚闭环。

运行结束打印 34 项检查结果并把完整结构化报告写入 `var/night-report.json`（`var/` 已 gitignore）；任一断言失败进程以非零码退出。`node --test` 中的 `test/e2e-night.test.mjs` 复用同一运行器并额外冒烟 HTTP 入口，因此演示与验证是同一条路径。

### 接入独立台架 + 值班面板

```bash
npm run benches          # 固定端口拉起全部台架（见 site/desk.config.json）
npm run desk -- serve    # 启动 HTTP 服务，默认 http://127.0.0.1:8787
```

- 台架端口：接线台 NDJSON `9870`、旧灯 a1 `9101`（二进制）、新灯 a2 `9102` / b1 `9103`（HTTP）、中继 `9104`；值班 HTTP `8787`。
- `npm run benches` 把标准输入每行控制命令转发给所有台架，可直接输入 `{"op":"step","count":19}` 回放 capture，或 `restart`、`clock 42000`、`drop rB a2`、`restore rB a2`、`offline`、`online` 等（各台架只解释自己认识的命令）。
- 浏览器打开 `http://127.0.0.1:8787/` 是中文值班面板：发布选项与阻塞原因、节点/存位/片段台账（含 boot 与持久标记）、cue 生命周期与 play 换算、中继跳段事实、电池/窗口/发射机资源，并可受理来件、推进时钟、重新核验、下发节目、发开播/取消。面板每 5 秒轮询。

### HTTP/JSON API

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/health` | 服务与网关通道连接状态 |
| `GET /api/state` | 全量快照：台账计数、boot、片段树、cue/play、跳段、写入证据、请求与决策 |
| `GET/POST /api/plan` | 按当前时钟与台账生成发布选项；POST body `{"decisions":{"night-2":{"scope":["west"],"startMs":55200}}}` 可带入值班决定 |
| `POST /api/clock` | `{"ms":30000}` 推进单调现场时钟（持有进程内中继句柄时同步中继时钟） |
| `POST /api/assess` | 轮询中继并对所有灯做真实读回核验（offset 端点逐段边界、range GET ranges+digest） |
| `POST /api/requests` | 受理一条或多条 desk-requests 来件，返回换路/承诺裁定与新计划 |
| `POST /api/deliver` | `{program,node,slot,route,earliestMs?,flush?,chunkSize?,shuffle?}` 走完整排程→中继突发→落灯核验 |
| `POST /api/cue` | `{node,program,scheduledMs,latestEndMs?,boot?,force?}` 收齐核验前置校验通过后经网关发开播 |
| `POST /api/cancel` | 经网关发取消 |
| `GET /api/sync/<section>` | 用最新 play 回报与时钟模型核算一组连续灯的实际开播偏差区间 |
| `GET /api/trace/<node>` | 单节点片段/报告/cue/play/跳段/写入全证据链 |

CLI 也支持 `node tools/desk.mjs night [--verbose] [--json path]` 与 `node tools/desk.mjs serve [--config site/desk.config.json] [--port 8787]`。

### 模块地图

- `lib/clock.mjs`：现场逻辑时钟（单调）、按 `node#boot` 隔离的 sync 锚点、容差+漂移（ppm）保守区间换算、时基分类、组偏差保证核验。
- `lib/catalog.mjs`：读取 `site/<program>/<part>.bin`、合同长度核对与 SHA-256；`makeRevision` 生成替换片段修订（未替换片段摘要不变）。
- `lib/ledger.mjs`：证据台账。原始 NDJSON 原样留存；`store/service/edge/cue/play/sync` 分类入索引；灯端协议证据与中继事实独立记账；cue 按 `node|program#boot` 分实例，旧周期终结回报不能解锁新周期；`pinnedSlots()` 按“未证实 ended/cancelled 即占用”输出存位锁；`findVerifiedDigest()` 支持修订沿用。
- `lib/routing.mjs`：链路/发射机组索引、可用路径枚举（结合 edge 状态与台架 drop 集合）、与台架同公式的 `ceil(bytes*1000/bps)` 排程、共用发射机串行资源、窗口与电池可联系时段约束。
- `lib/planner.mjs`：承诺窗口（最早/最晚/时长/预认可分段范围）→ 逐范围逐节点就绪度 → 路径排程与阻塞 → 开始时刻选择（含开播前 180ms 提前量）→ 回退上一轮能力；换路来件裁定；两节目共享窗口竞争定量分析；下一轮资源摘要。
- `lib/clients/`：`feed-client.mjs`（NDJSON TCP 网关，自动重连）、`offset-client.mjs`（旧灯 2 字节帧二进制，≤504B/帧分帧、读端点断点续发）、`range-client.mjs`（新灯 Content-Range 稀疏写/乱序/flush/GET 核验）、`relay-client.mjs`（突发与状态游标轮询）。
- `lib/dispatcher.mjs`：三阶段执行（中继 accepted/sent/interrupted → 灯端字节确认 → cue/play 生效），含 `deliverProgram` 高层编排与逐片段落灯。
- `lib/desk-service.mjs`：门面；`lib/http-server.mjs` + `lib/dashboard.html`：HTTP/面板；`lib/night-scenario.mjs`：可复用整晚脚本（CLI 与 e2e 测试共用）。
- `tools/desk.mjs`、`tools/bench-all.mjs`：值班 CLI 与台架拉起；`site/desk.config.json`：独立部署端点配置。

### 规则与证据的对应

- **“各跳已发、落到灯的字节、可能生效的开播不是同一件事”**：中继 `sent` 只入 `hopEvents`；offset 回复端点 / range GET 的 ranges+digest 才入灯端片段 `verified`；cue armed 与 play 才是承诺/生效。`/api/trace/<node>` 与面板分三栏展示。
- **周期隔离**：所有时钟锚点、cue 实例、灯端 boot 都按启动周期隔离；offset 回复与 range GET 的 boot 会刷新台账；重启后非持久片段消失会被下一次 `assess` 发现，旧完整回执仅作历史。
- **不确定时钟**：换算区间取 `max(sync.toleranceMs, service.syncErrorMs)` 加漂移上界；组偏差同时给名义值与按区间端点计算的“最坏可能偏差”，只有后者 ≤ `syncToleranceMs` 才标记 `guaranteedWithin`。
- **存位不可提前复用**：cue 处于 commanded/armed 且没有同周期 ended/cancelled 时，其节目推断出的存位进入 `pinnedSlots`；planner 对落入锁的写入报 `SLOT_PINNED`。
- **修订沿用**：修订节目中摘要与已核验片段相同的部分标记 `reused`，只排程/写入被替换片段（见 `test/planner.test.mjs`）。
- **测试**：`npm test` 运行全部 `test/*.test.mjs`，包含随仓提供的 4 个台架测试与新增的时钟、规划、修订、客户端、操作规则与整晚端到端测试（共 21 项）。


