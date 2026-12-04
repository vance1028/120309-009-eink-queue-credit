# 航展地面体验的墨水牌叫号与失约返场

## 现场口径

panels 的 ack 随整机，paint 指对应等候区能读到的实际号码，deviceRevision 在移机换面后变化。counter 表示工作人员实到、改领及完成服务。tickets 的 comparableStations 是台面实际能力，private 只能人工核对。roster 的 promised 是已确定的安排；manual 的 acknowledged 为来客确已收到。permissions 是对柜台发出的离线办理权。person 或 party 可有辅助员作为必须一同入台的成员，counter 中 completed 是实地退台。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。

## 办理领域（lib/，事件溯源）

所有现场事实（panels / roster / manual / counter / panelMounts / permissions）在启动时归并为统一的只追加事件流（`lib/ingest.mjs`），新办理动作继续向同一事件存储追加（`lib/store.mjs`），状态全部由事件折叠得到（`lib/projection.mjs`），命令是读取投影、产出事件的纯函数（`lib/commands.mjs`）。

### 证据分通道，互不代证

- 柜台叫号 `CounterCalled`、屏幕画面 `ScreenPainted`、人工应答 `ManualDelivered` 各自留依据；整机签收 `DeviceAcknowledged` 只证明整机收到，**不证明任何一面等候区真的看到号**。
- 墨水屏掉电留旧号：物理滞留与证据效力分开。`displayedNumber` 给某面物理上滞留的号（含 stale 标记）；`validScreenEvidence` 要求 paint 的 deviceRevision 等于查询时在装版本、该面属于当前安装且朝向对应等候区。移机换面（新 PanelMounted）后，旧 revision 的 paint 立即丧失新等候区的证据效力。
- 静音票（private）只能人工核对：上屏请求/上屏均返回 `SCREEN_SUPPRESSED`；公屏屏蔽名单只影响今后上屏，不撤销已人工发出的通知。
- roster 的 promised/published 是后台内部安排，不是对持票人的真实送达；真实送达只认人工、柜台、有效屏幕画面三通道。

### 体验权与单次消费

- 一张票可收到多个通知，但只在实际被持有人领取（入台 `AdmissionGranted` 或正确台面的 arrived）的一处占用体验权；错台到场标记 misdirected，不占位。
- `ServiceCompleted` 是唯一一次真实消费，之后重复兑现、再判失约、重办一律 `TICKET_ALREADY_CONSUMED`；词条更正（TermCorrected）只改标签，入台实况不重办。
- 双入口同时入台用乐观并发：命令带 expectedRevision，过期基线得到 `REVISION_CONFLICT`（HTTP 409），重读后再办则得到 `ALREADY_IN_STATION`。

### 辅助席、陪同与离线柜台

- 辅助能力 = 台面设备安装确认（DeviceVerified）+ 陪同工作人员实际到位（StaffCheckedIn），缺一返回 `DEVICE_NOT_CONFIRMED` / `STAFF_NOT_PRESENT`；设备在库不等于机位有能力。
- 陪同出席是开台条件（split=false 的 party 票）；同意分批（split=true）才可 SplitArranged，分批轮仍需辅助到位。同 slot 的陪同名额被占用时他票返回 `SLOT_TAKEN`。
- 柜台只能在 permissions 授权并集内办理（`NO_DESK_PERMISSION`）；设备断开（DeviceDisconnected）不影响已领取的离线权限。他班没收到回执也不能重复兑现整张票或挪用陪同名额。

### 失约、迟到恢复与错台返场

- 过等候时限且人工/柜台/屏幕（含历史上已被移机覆盖的有效上屏）均无真实送达，才能 NoShowVerified；有实证返回 `DELIVERY_EVIDENCE`，时限未到返回 `WAIT_NOT_EXPIRED`。
- “已推送但从无有效上屏”（pushedWithoutPaint）不必等失约，可直接 TicketReinstated 恢复可办理，再走补叫（retryCall，静音票只能补人工通道）。
- 错台返场（offerRecovery）只有两个选项：`hold-original` 留原台已保留的下一时段；`compatible-b` 转入持票人明确接受的相容台，且 B 当前在台组合实际离台后才能确认（`STATION_OCCUPIED`）。
- 屏幕滞留的是另一张票的旧通知时，过预约时间也不能取消本票已承诺的辅助席。

### 终端 HTTP 办理路由

- `POST /commands`：body 为命令 JSON，可带 expectedRevision。成功 200 返回追加事件与新 revision；领域规则错误 422（带稳定 code），版本冲突 409。
- `GET /journey/:ticket`：来客实际经历（各通道通知、安排、错台、入台、唯一消费、可办项 actionable）。
- `GET /handover?at=`：交班视图——独立通知结果、真正在台的人、需要陪同的名额及就绪状态。
- `GET /delivery/:ticket?at=`：三通道送达依据汇总；`GET /display/:panel/:face?at=`：某面物理滞留号码与 stale 标记。

## 命令行（tools/queue.mjs）

    # 跑一个情景脚本，逐步返回 ok/错误码
    node tools/queue.mjs run inputs.json fixtures/scenario.json --no-journal
    # 单条命令
    node tools/queue.mjs cmd inputs.json '{"command":"issueTicket","at":1,"ticket":"N1","zone":"south","comparableStations":["A","B"]}'
    # 查询
    node tools/queue.mjs query inputs.json journey P
    node tools/queue.mjs query inputs.json handover --at 20
    node tools/queue.mjs query inputs.json delivery Q --at 12
    node tools/queue.mjs query inputs.json display D south --at 9

`--journal events.jsonl` 把归并事件与后续办理持久化为本地 JSONL：终端重启后先回放 journal 再续办；`--no-journal` 仅内存计算。

## 第二场地资料

`fixtures/offsite.json` 是另一组合成台面、独立离线名单与设备确认，用于实办新预约、分批、错台回流与补叫；`fixtures/scenario.json` 是在主资料上的连贯情景（含双入口复现所需的命令序列）。
