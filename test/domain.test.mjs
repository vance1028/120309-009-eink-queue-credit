import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  QueueService,
  buildStore,
  ingestFeed,
  replay,
  DomainError,
  RevisionConflict,
} from '../lib/index.mjs';

const inputPath = fileURLToPath(new URL('../inputs.json', import.meta.url));
const offsitePath = fileURLToPath(new URL('../fixtures/offsite.json', import.meta.url));
const input = JSON.parse(await readFile(inputPath, 'utf8'));
const offsite = JSON.parse(await readFile(offsitePath, 'utf8'));

const cmd = (command, at, extra = {}) => ({ command, at, ...extra });

test('资料归并：所有现场事实进入同一事件流且保留来源', () => {
  const events = ingestFeed(input);
  const types = new Set(events.map((e) => e.type));
  assert.ok(types.has('PanelMounted'));
  assert.ok(types.has('SlotPromised'));
  assert.ok(types.has('RosterPublished'));
  assert.ok(types.has('NextSlotHeld'));
  assert.ok(types.has('ScreenPainted'));
  assert.ok(types.has('DeviceAcknowledged'));
  assert.ok(types.has('ManualDelivered'));
  assert.ok(types.has('GuestArrived'));
  assert.ok(types.has('ServiceCompleted'));
  // 安装事件先于所有 paint
  assert.ok(events.findIndex((e) => e.type === 'PanelMounted') < events.findIndex((e) => e.type === 'ScreenPainted'));
  const state = replay(events, input);
  assert.equal(state.tickets.R.completion.station, 'B');
  assert.equal(state.tickets.P.arrival.misdirected, true); // 承诺 A，实际到 B
});

test('墨水屏：物理滞留旧号，但换面后旧 revision 不再有证据效力；ack 不证明某侧看到', () => {
  const svc = new QueueService(input);
  // at=9 时 rev2 已装（fromAt=6），south 面物理显示 P（x1@7），且证据有效
  const display9 = svc.physicalDisplay('D', 'south', 9);
  assert.equal(display9.ticket, 'P');
  assert.equal(display9.stale, false);
  assert.ok(svc.screenEvidence('P', 'south', 9));
  // 移机换面（rev3 只朝 north）后，south 物理上仍滞留 P 的旧号
  svc.handle(cmd('mountPanel', 11, { id: 'm1', panel: 'D', deviceRevision: 3, faces: ['north'] }));
  const stale = svc.physicalDisplay('D', 'south', 12);
  assert.equal(stale.ticket, 'P');
  assert.equal(stale.stale, true);
  // 但 south 等候区不再有 P 的有效画面证据
  assert.equal(svc.screenEvidence('P', 'south', 12), null);
  // north 面 rev1 的旧 paint（x3）对 rev3 在装版本同样失效
  assert.equal(svc.screenEvidence('P', 'north', 12), null);
  // 整机 ack（x2，Q 的签收）永远不能证明某侧看到
  assert.ok(svc.deviceAcks('Q', 12).length >= 1);
  assert.equal(svc.screenEvidence('Q', 'south', 12), null);
});

test('静音票：只能人工应答，公屏请求与上屏均拒绝；人工通知不被屏蔽撤销', () => {
  const svc = new QueueService(input);
  assert.throws(() => svc.handle(cmd('requestScreen', 11, { id: 'q1', ticket: 'Q', station: 'C' })), (e) => e.code === 'SCREEN_SUPPRESSED');
  assert.throws(
    () => svc.handle(cmd('paintScreen', 11, { id: 'q2', ticket: 'Q', panel: 'D', face: 'south', deviceRevision: 2 })),
    (e) => e.code === 'SCREEN_SUPPRESSED',
  );
  // 已有人工应答 a1 仍然成立
  const summary = svc.delivery('Q', 12);
  assert.equal(summary.manual.length, 1);
  assert.equal(summary.screen, null);
  assert.equal(summary.delivered, true);
  svc.handle(cmd('suppressScreen', 12, { id: 'q3', panel: 'D', ticket: 'Q' }));
  assert.equal(svc.delivery('Q', 13).manual.length, 1);
});

test('推送但未上屏：可恢复，且不能据此取消另一张已承诺的辅助席', () => {
  const svc = new QueueService(input);
  // 新票 U：只推送、从不上屏
  svc.handle(cmd('issueTicket', 1, { ticket: 'U', zone: 'south', comparableStations: ['A', 'C'] }));
  svc.handle(cmd('requestScreen', 3, { id: 'u1', ticket: 'U', station: 'A' }));
  const summary = svc.delivery('U', 20);
  assert.equal(summary.pushedWithoutPaint.length, 1);
  assert.equal(summary.delivered, false);
  // 无需等到失约判定，凭“补到屏没生效”即可恢复
  const events = svc.handle(cmd('reinstate', 20, { id: 'u2', ticket: 'U' }));
  assert.equal(events[0].type, 'TicketReinstated');
  // Q 的辅助席（C，promised until 14）不受任何屏幕滞留影响，仍然有效
  const q = svc.state.tickets.Q;
  assert.equal(q.reservation.station, 'C');
  assert.equal(q.reservation.status, 'promised');
});

test('单次真实消费：R 完成后重复兑现、重办、再判失约全部拒绝', () => {
  const svc = new QueueService(input);
  assert.equal(svc.state.tickets.R.completion.at, 16);
  assert.throws(() => svc.handle(cmd('complete', 17, { id: 'r1', ticket: 'R', desk: 'b' })), (e) => e.code === 'TICKET_ALREADY_CONSUMED');
  assert.throws(() => svc.handle(cmd('verifyNoShow', 17, { id: 'r2', ticket: 'R' })), (e) => e.code === 'TICKET_ALREADY_CONSUMED');
  assert.throws(() => svc.handle(cmd('admit', 17, { id: 'r3', ticket: 'R', station: 'B', desk: 'b' })), (e) => e.code === 'TICKET_ALREADY_CONSUMED');
  // 词条更正可以做，且不重办
  svc.handle(cmd('correctTerm', 18, { id: 'r4', ticket: 'R', corrections: { displayName: '嘉宾R' } }));
  assert.equal(svc.state.tickets.R.labels.displayName, '嘉宾R');
  assert.equal(svc.state.tickets.R.completion.at, 16);
});

test('辅助能力：在库不等于有能力，设备确认与人员到位缺一不可', () => {
  const svc = new QueueService(input);
  // S 需要陪同，A 台两项确认都没有
  assert.throws(() => svc.handle(cmd('bookSlot', 5, { id: 's1', ticket: 'S', station: 'A', slot: 14 })), (e) => e.code === 'DEVICE_NOT_CONFIRMED');
  svc.handle(cmd('verifyDevice', 6, { id: 's2', station: 'A' }));
  assert.throws(() => svc.handle(cmd('bookSlot', 7, { id: 's3', ticket: 'S', station: 'A', slot: 14 })), (e) => e.code === 'STAFF_NOT_PRESENT');
  svc.handle(cmd('staffCheckIn', 8, { id: 's4', station: 'A' }));
  const booked = svc.handle(cmd('bookSlot', 9, { id: 's5', ticket: 'S', station: 'A', slot: 14 }));
  assert.equal(booked[0].type, 'SlotBooked');
  assert.equal(booked[0].needsAssistant, true);
  // 陪同名额已占用：另一票不能再拿同一 slot
  svc.handle(cmd('issueTicket', 2, { ticket: 'T', zone: 'south', comparableStations: ['A'] }));
  assert.throws(() => svc.handle(cmd('promiseSlot', 10, { id: 't1', ticket: 'T', station: 'A', slot: 14 })), (e) => e.code === 'SLOT_TAKEN');
});

test('离线权限：设备断开后授权柜台仍能在权限内接人；无回执的他班不得重复兑现', () => {
  const svc = new QueueService(input);
  svc.handle(cmd('disconnectDevice', 8, { id: 'd1', station: 'A' }));
  // desk a 有 P 的离线授权
  const called = svc.handle(cmd('callCounter', 9, { id: 'p1', ticket: 'P', station: 'A', desk: 'a' }));
  assert.equal(called[0].type, 'CounterCalled');
  // desk b 没有 P 的权限
  assert.throws(() => svc.handle(cmd('callCounter', 9, { id: 'p2', ticket: 'P', station: 'A', desk: 'b' })), (e) => e.code === 'NO_DESK_PERMISSION');
  // R 已真实消费，他班即使没收到回执也不能再兑现
  assert.throws(() => svc.handle(cmd('admit', 17, { id: 'p3', ticket: 'R', station: 'B', desk: 'b' })), (e) => e.code === 'TICKET_ALREADY_CONSUMED');
});

test('P 错台返场：原台下一时段与相容 B 两条路径，B 须等当前组合离台', () => {
  const svc = new QueueService(input);
  // 资料里 P 承诺 A(until 10)、实际到 B（c1@12 错台），并留有 A 的 nextSlot 14
  assert.equal(svc.state.tickets.P.arrival.misdirected, true);
  // 路径一：留原台 A 的下一时段
  svc.handle(cmd('offerRecovery', 13, { id: 'o1', ticket: 'P', station: 'A', option: 'hold-original' }));
  const accepted = svc.handle(cmd('acceptRecovery', 13, { id: 'o2', ticket: 'P', option: 'hold-original' }));
  assert.equal(accepted[0].station, 'A');
  assert.equal(accepted[0].slot, 14);

  // 路径二（新服务实例重放资料，保持初始状态）：转相容 B，但 B 的 R 组合 16 才离台
  const svc2 = new QueueService(input);
  assert.throws(
    () => svc2.handle(cmd('offerRecovery', 13, { id: 'o3', ticket: 'P', station: 'B', option: 'compatible-b', slot: 16 })),
    (e) => e.code === 'STATION_OCCUPIED',
  );
  // R 在 16 完成离台后才能确认
  const offered = svc2.handle(cmd('offerRecovery', 17, { id: 'o4', ticket: 'P', station: 'B', option: 'compatible-b', slot: 20 }));
  assert.equal(offered[0].slot, 20);
  assert.throws(() => svc2.handle(cmd('acceptRecovery', 17, { id: 'o5', ticket: 'P', option: 'hold-original' })), (e) => e.code === 'NO_OFFER');
  const ok = svc2.handle(cmd('acceptRecovery', 17, { id: 'o6', ticket: 'P', option: 'compatible-b' }));
  assert.equal(ok[0].station, 'B');
});

test('下一位新票：已承诺 vs 仅发布，可办范围不同', () => {
  const svc = new QueueService(input);
  // S 在资料中仅 published：内部发布不等于对持票人的真实送达
  assert.equal(svc.state.tickets.S.reservation.status, 'published');
  assert.equal(svc.delivery('S', 17).delivered, false);
  // 过时限且无任何通道实证 -> 可判无送达失约
  const noShow = svc.handle(cmd('verifyNoShow', 17, { id: 's6', ticket: 'S', grace: 0 }));
  assert.equal(noShow[0].type, 'NoShowVerified');
  // 已承诺票 Q：承诺保留席位，不能被转到不相容台面；且 Q 有人工应答实证
  assert.equal(svc.state.tickets.Q.reservation.status, 'promised');
  assert.equal(svc.delivery('Q', 12).delivered, true);
  assert.throws(() => svc.handle(cmd('bookSlot', 12, { id: 'q4', ticket: 'Q', station: 'A', slot: 14 })), (e) => e.code === 'INCOMPATIBLE_STATION');
  // 另一张只推送、从不上屏的新票：不走失约判定也能凭“未生效上屏”恢复
  svc.handle(cmd('issueTicket', 1, { ticket: 'V', zone: 'north', comparableStations: ['B'] }));
  svc.handle(cmd('requestScreen', 5, { id: 'v2', ticket: 'V', station: 'B' }));
  const rein = svc.handle(cmd('reinstate', 30, { id: 'v3', ticket: 'V' }));
  assert.equal(rein[0].type, 'TicketReinstated');
});

test('失约恢复：过时限且三通道均无真实送达才可判失约，恢复后可重新办理', () => {
  const svc = new QueueService(input);
  svc.handle(cmd('issueTicket', 1, { ticket: 'W', zone: 'north', comparableStations: ['B'] }));
  svc.handle(cmd('promiseSlot', 2, { id: 'w1', ticket: 'W', station: 'B', slot: 16 }));
  // 时限未到
  assert.throws(() => svc.handle(cmd('verifyNoShow', 10, { id: 'w2', ticket: 'W' })), (e) => e.code === 'WAIT_NOT_EXPIRED');
  // 过了时限：roster 承诺只是内部安排，无三通道实证时可判无送达失约
  const marked = svc.handle(cmd('verifyNoShow', 20, { id: 'w3', ticket: 'W' }));
  assert.equal(marked[0].type, 'NoShowVerified');
  // 若期间产生了真实人工送达，则失约判定必须被拒绝
  svc.handle(cmd('issueTicket', 1, { ticket: 'Z', zone: 'north', comparableStations: ['B'] }));
  svc.handle(cmd('notifyManual', 18, { id: 'z1', ticket: 'Z' }));
  assert.throws(() => svc.handle(cmd('verifyNoShow', 25, { id: 'z2', ticket: 'Z', until: 20 })), (e) => e.code === 'DELIVERY_EVIDENCE');
  // 另一票：无承诺、无通知，用显式 until 判定
  svc.handle(cmd('issueTicket', 1, { ticket: 'X', zone: 'north', comparableStations: ['B'] }));
  const noShow = svc.handle(cmd('verifyNoShow', 25, { id: 'x1', ticket: 'X', until: 20 }));
  assert.equal(noShow[0].type, 'NoShowVerified');
  assert.equal(svc.state.tickets.X.noShow.reason.includes('无任何真实送达'), true);
  // 恢复后能重新订座
  svc.handle(cmd('reinstate', 26, { id: 'x2', ticket: 'X' }));
  assert.equal(svc.state.tickets.X.reinstated, true);
  const rebook = svc.handle(cmd('bookSlot', 27, { id: 'x3', ticket: 'X', station: 'B', slot: 20 }));
  assert.equal(rebook[0].type, 'SlotBooked');
});

test('双入口同时入台：乐观并发只允许一处占用体验权', () => {
  const svc = new QueueService(input);
  svc.handle(cmd('grantPermission', 1, { id: 'g1', desk: 'a', tickets: ['P', 'S'] }));
  const baseline = svc.revision;
  // 入口 1 先成功
  const first = svc.handle(cmd('admit', 15, { id: 'a-in', ticket: 'P', station: 'A', desk: 'a' }), baseline);
  assert.equal(first[0].type, 'AdmissionGranted');
  // 入口 2 持同一基线 -> 版本冲突
  assert.throws(
    () => svc.handle(cmd('admit', 15, { id: 'b-in', ticket: 'P', station: 'B', desk: 'a' }), baseline),
    (e) => e instanceof RevisionConflict,
  );
  // 重读后再试 -> 票已入台，不能第二处占用体验权
  assert.throws(() => svc.handle(cmd('admit', 16, { id: 'b-in2', ticket: 'P', station: 'B', desk: 'a' })), (e) => e.code === 'ALREADY_IN_STATION');
});

test('两入口同时主动要求入台：失联恢复、真实到场、初始叫号、恢复承诺四要素可复现', () => {
  const svc = new QueueService(offsite);
  // 1) 失联柜台恢复：设备断开后，授权柜台在已领取权限内继续叫号接人
  svc.handle(cmd('disconnectDevice', 4, { id: 'dc1', station: 'X' }));
  const call = svc.handle(cmd('callCounter', 5, { id: 'call1', ticket: 'T1', station: 'X', desk: 'east-1' }));
  assert.equal(call[0].type, 'CounterCalled');
  // 2) 另一次初始叫号（补叫）留独立依据
  const retry = svc.handle(cmd('retryCall', 6, { id: 'call2', ticket: 'T1', channel: 'counter', station: 'X', desk: 'east-1' }));
  assert.equal(retry[0].type, 'CallRetried');
  // 3) 真实到场确认：正确台面到场即入台实况
  const beforeArrival = svc.revision;
  const arrival = svc.handle(cmd('arrive', 7, { id: 'arr1', ticket: 'T1', station: 'X' }));
  assert.equal(arrival[0].type, 'GuestArrived');
  assert.equal(svc.state.tickets.T1.arrival.misdirected, false);
  // 4) 此刻第二个入口持旧基线要求入台 -> 冲突；重读后 -> 已在台
  assert.throws(() => svc.handle(cmd('admit', 7, { id: 'race1', ticket: 'T1', station: 'Y', desk: 'east-1' }), beforeArrival), (e) => e instanceof RevisionConflict);
  assert.throws(() => svc.handle(cmd('admit', 8, { id: 'race2', ticket: 'T1', station: 'Y', desk: 'east-1' })), (e) => e.code === 'ALREADY_IN_STATION');
  // 5) 当前恢复承诺：活动方查到实际经历与未来可办席位
  const journey = svc.journey('T1');
  assert.equal(journey.admission.station, 'X');
  assert.deepEqual(journey.actionable, ['complete-service']);
});

test('分批：只有同意分批的票可安排，且仍受辅助能力约束', () => {
  const svc = new QueueService(offsite);
  // T3 split=false：拒绝分批
  assert.throws(() => svc.handle(cmd('arrangeSplit', 9, { id: 'sp1', ticket: 'T3', stations: ['X', 'Y'] })), (e) => e.code === 'SPLIT_NOT_ALLOWED');
  // T4 同意分批，但 Y 台辅助未确认
  assert.throws(() => svc.handle(cmd('arrangeSplit', 9, { id: 'sp2', ticket: 'T4', stations: ['Y'] })), (e) => e.code === 'DEVICE_NOT_CONFIRMED');
  svc.handle(cmd('verifyDevice', 10, { id: 'sp3', station: 'Y' }));
  svc.handle(cmd('staffCheckIn', 10, { id: 'sp4', station: 'Y' }));
  const arranged = svc.handle(cmd('arrangeSplit', 11, { id: 'sp5', ticket: 'T4', stations: ['Y'] }));
  assert.equal(arranged[0].type, 'SplitArranged');
});

test('第二场地：移机换面证据、私票人工、失约恢复、补叫全链路', () => {
  const svc = new QueueService(offsite);
  // rev1（朝 east/west）时 T1 在 east 上屏（y1@5），证据有效
  assert.ok(svc.screenEvidence('T1', 'east', 8));
  // rev2（fromAt 10，只朝 west）后 east 旧 paint 失效；y3 是 west 面新 paint
  assert.equal(svc.screenEvidence('T1', 'east', 12), null);
  assert.ok(svc.screenEvidence('T1', 'west', 12));
  // 私票 T2：整机 ack（y2）不算看到，人工 m1 才是依据
  assert.equal(svc.screenEvidence('T2', 'east', 12), null);
  assert.equal(svc.delivery('T2', 12).manual.length, 1);
  // T1 过时限后：曾有有效 screen 送达，不能判无送达失约
  assert.throws(() => svc.handle(cmd('verifyNoShow', 30, { id: 'n1', ticket: 'T1' })), (e) => e.code === 'DELIVERY_EVIDENCE');
  // 新票走“推送未上屏”恢复，再补叫人工
  svc.handle(cmd('issueTicket', 3, { ticket: 'T5', zone: 'east', comparableStations: ['X'] }));
  svc.handle(cmd('requestScreen', 4, { id: 't5a', ticket: 'T5', station: 'X' }));
  svc.handle(cmd('grantPermission', 4, { id: 'g2', desk: 'east-1', tickets: ['T5'] }));
  svc.handle(cmd('reinstate', 30, { id: 't5b', ticket: 'T5' }));
  const retry = svc.handle(cmd('retryCall', 31, { id: 't5c', ticket: 'T5', channel: 'manual', station: 'X', desk: 'east-1' }));
  assert.equal(retry[0].type, 'CallRetried');
  assert.throws(
    () => svc.handle(cmd('retryCall', 31, { id: 't5d', ticket: 'T2', channel: 'screen', station: 'X', desk: 'east-1' })),
    (e) => e.code === 'SCREEN_SUPPRESSED',
  );
});

test('交班视图与来客经历：通知结果、在台人员、陪同名额分别独立呈现', () => {
  const svc = new QueueService(input);
  const handover = svc.handover(20);
  // R 在 B 台已完成（不在台）；B 台当前无 admitted
  assert.deepEqual(handover.stations.B.inStation, []);
  // 通知视图里 Q 只有 manual，screen 为 null；P 有 south 有效画面
  const q = handover.notifications.find((n) => n.ticket === 'Q');
  assert.equal(q.screen, null);
  assert.equal(q.manual.length, 1);
  const p = handover.notifications.find((n) => n.ticket === 'P');
  assert.ok(p.screen);
  const journeyP = svc.journey('P');
  assert.equal(journeyP.arrival.misdirected, true);
  assert.equal(journeyP.consumedOnce, false);
  assert.ok(journeyP.actionable.includes('offer-recovery'));
  const journeyR = svc.journey('R');
  assert.equal(journeyR.consumedOnce, true);
  assert.deepEqual(journeyR.actionable, []);
});

test('事件存储：appendMany 原子性与冲突时不落账', () => {
  const store = buildStore(input);
  const before = store.revision;
  assert.throws(() => store.appendMany([{ type: 'X' }, { type: 'Y' }], before - 1), (e) => e instanceof RevisionConflict);
  assert.equal(store.revision, before);
  const added = store.appendMany([{ type: 'X' }, { type: 'Y' }]);
  assert.equal(added.length, 2);
  assert.equal(store.revision, before + 2);
});

test('DomainError 均带稳定错误码', () => {
  const svc = new QueueService(input);
  for (const failing of [
    () => svc.handle(cmd('admit', 1, { id: 'z', ticket: 'NOPE', station: 'A', desk: 'a' })),
    () => svc.handle(cmd('paintScreen', 1, { id: 'z', ticket: 'P', panel: 'NOPE', face: 'south', deviceRevision: 2 })),
  ]) {
    assert.throws(failing, (e) => e instanceof DomainError && typeof e.code === 'string');
  }
});
