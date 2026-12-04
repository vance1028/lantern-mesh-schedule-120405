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
