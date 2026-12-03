# 航展地面体验的墨水牌叫号与失约返场

## 现场口径

panels 的 ack 随整机，paint 指对应等候区能读到的实际号码，deviceRevision 在移机换面后变化。counter 表示工作人员实到、改领及完成服务。tickets 的 comparableStations 是台面实际能力，private 只能人工核对。roster 的 promised 是已确定的安排；manual 的 acknowledged 为来客确已收到。 permissions 是对柜台发出的离线办理权。person 或 party 可有辅助员作为必须一同入台的成员，counter 中 completed 是实地退台。

## 本地终端

使用 Node.js 24 及 npm，现场资料为合成数据。启动时输出本地端口 port。每个终端可使用单独的 JSON 资料文件。第二个参数可指定本机端口。

    node tools/local-site.mjs inputs.json
    npm test

GET /observations 按 stream 指定资料中顶层数组，cursor 为已读取条数，size 为页长（1 至 100）。响应包含原 records、下一游标 next 与 complete。游标仅反映传输位置，同一游标重复读取不会推进任何设备动作。

POST /receipt 接收含 id、payload 的 JSON，先把收到的对象输出到终端，再以 HTTP 202 回同 id 的 received。该回执仅证明字节已收到，真实现场与业务进度分别由各端资料给出。
