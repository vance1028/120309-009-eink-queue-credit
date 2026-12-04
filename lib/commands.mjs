// 办理规则：每个命令是纯函数，读取投影状态并返回将追加的事件（或抛 DomainError）。
// 关键口径：
//  - 一张票只在实际被持有人领取（入台）的一处占用体验权，全程只有一次真实消费；
//  - 静音票（private）只能人工核对，公屏请求一律拒绝；
//  - 辅助能力 = 台面设备安装确认 + 陪同工作人员实际到位，在库/可装不等于有能力；
//  - 柜台在设备断开时，仍可在已领取的离线权限内接人；
//  - 错台返场只能“留原台下一时段”或“持票人明确接受相容 B 且等 B 当前组合离台”。

import { DomainError, deliverySummary, everOnScreen } from './evidence.mjs';

const ACTIVE_SEAT = new Set(['promised', 'published', 'booked', 'admitted']);

function ticket(state, id) {
  const found = state.tickets[id];
  if (!found) throw new DomainError('UNKNOWN_TICKET', `票 ${id} 不存在`);
  return found;
}

function station(state, id) {
  const found = state.stations[id];
  if (!found) throw new DomainError('UNKNOWN_STATION', `台面 ${id} 不存在`);
  return found;
}

function assertNotConsumed(t) {
  if (t.completion) throw new DomainError('TICKET_ALREADY_CONSUMED', `票 ${t.id} 已完成一次真实体验，不得重复兑现或重办`);
}

// 已入台（且未退台）的票不能再被别处占用体验权
function assertNotAdmitted(state, t, at) {
  if (t.admission && (!t.completion || t.completion.at > at)) {
    throw new DomainError('ALREADY_IN_STATION', `票 ${t.id} 已在台入位，体验权已被一处占用`);
  }
}

// 柜台离线权限：合并该柜在 at 前的全部授权名单（授权只增不减），票在并集内即可
function assertDeskAllowed(state, desk, ticketId, at) {
  if (!desk) throw new DomainError('DESK_REQUIRED', '柜台办理必须带 desk 标识');
  const allowed = new Set();
  for (const grant of state.permissions) {
    if (grant.desk === desk && grant.at <= at) for (const id of grant.tickets) allowed.add(id);
  }
  if (!allowed.has(ticketId)) {
    throw new DomainError('NO_DESK_PERMISSION', `柜台 ${desk} 没有票 ${ticketId} 的离线办理权`);
  }
}

function assertComparable(t, stationId) {
  if (!t.comparableStations.includes(stationId)) {
    throw new DomainError('INCOMPATIBLE_STATION', `票 ${t.id} 不接受台面 ${stationId}，相容台面为 ${t.comparableStations.join('/') || '无'}`);
  }
}

// 同 slot 名额（含陪同席）被别的票占用。按票的在台/承诺时间点在逻辑时间 at 判断：
// 已完成退台、已失约的历史安排不占位；未来才生效的安排也不阻止当前办理
function slotTaken(state, stationId, slot, ticketId, at) {
  const s = state.stations[stationId];
  return s.reservations.some((row) => {
    if (row.ticket === ticketId || row.slot !== slot) return false;
    if (!ACTIVE_SEAT.has(row.status)) return false;
    const other = state.tickets[row.ticket];
    if (!other || other.completion || other.noShow) return false;
    if (other.admission && other.admission.at > at) return false;
    return true;
  });
}

function assertSeatFree(state, stationId, slot, ticketId, at) {
  if (slotTaken(state, stationId, slot, ticketId, at)) {
    throw new DomainError('SLOT_TAKEN', `台面 ${stationId} 时段 ${slot} 已被其他持票人（含陪同名额）占用`);
  }
}

// 某台在逻辑时间 at 是否仍有在台组合：
// 投影只保留最终行状态，因此按票的 admission.at / completion.at 时间点判断
function stationOccupiedAt(state, stationId, at) {
  return Object.values(state.tickets).some((t) => {
    if (!t.admission || t.admission.station !== stationId) return false;
    if (t.admission.at > at) return false;                 // 尚未入台
    if (t.completion && t.completion.at <= at) return false; // 已退台
    return true;
  });
}

// 辅助能力两道现场确认，缺一不可
function assertAssistReady(s) {
  if (!s.deviceConfirmed) throw new DomainError('DEVICE_NOT_CONFIRMED', `台面 ${s.id} 的辅助设备未完成安装确认，不能承诺辅助机位`);
  if (!s.staffOnDuty) throw new DomainError('STAFF_NOT_PRESENT', `台面 ${s.id} 的陪同工作人员未实际到位，不能开台`);
}

// 持票人是否需要陪同（party 中的 assistant 角色；无角色信息时除 guest 外都视为陪同）
function needsAssistant(t) {
  return t.party.length > 0 && t.party.some((m) => m === 'assistant' || m !== 'guest');
}

export function decide(state, command) {
  const { command: kind, at } = command;
  switch (kind) {
    case 'issueTicket': {
      if (state.tickets[command.ticket]) throw new DomainError('TICKET_EXISTS', `票 ${command.ticket} 已存在`);
      for (const stationId of command.comparableStations ?? []) {
        if (!state.stations[stationId]) throw new DomainError('UNKNOWN_STATION', `台面 ${stationId} 不存在`);
      }
      return [{
        type: 'TicketIssued',
        ticket: command.ticket,
        zone: command.zone,
        private: command.private === true,
        comparableStations: [...(command.comparableStations ?? [])],
        party: command.party ? [...command.party] : [],
        split: command.split === true,
        at,
      }];
    }

    case 'requestScreen': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      if (t.private || t.suppressScreen) throw new DomainError('SCREEN_SUPPRESSED', `静音票 ${t.id} 不得上公屏，只能人工应答`);
      return [{ type: 'ScreenRequested', id: command.id, ticket: t.id, station: command.station, at }];
    }

    case 'paintScreen': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      if (t.private || t.suppressScreen) throw new DomainError('SCREEN_SUPPRESSED', `静音票 ${t.id} 禁止公屏显示`);
      const panel = state.panels[command.panel];
      if (!panel) throw new DomainError('UNKNOWN_PANEL', `屏幕 ${command.panel} 未安装`);
      if (panel.suppressed.has(t.id)) throw new DomainError('SCREEN_SUPPRESSED', `票 ${t.id} 在该屏的屏蔽未撤销`);
      const mount = panel.mounts.filter((m) => m.fromAt <= at).at(-1);
      if (!mount) throw new DomainError('PANEL_NOT_MOUNTED', `屏幕 ${command.panel} 在 ${at} 时尚无有效安装`);
      if (mount.deviceRevision !== command.deviceRevision) {
        throw new DomainError('REVISION_MISMATCH', `上屏版本 ${command.deviceRevision} 与在装版本 ${mount.deviceRevision} 不符`);
      }
      if (!mount.faces.includes(command.face)) {
        throw new DomainError('FACE_NOT_PRESENT', `当前安装不含朝向 ${command.face}，移机后该面无本区确认效力`);
      }
      return [{
        type: 'ScreenPainted',
        id: command.id,
        panel: command.panel,
        face: command.face,
        ticket: t.id,
        deviceRevision: command.deviceRevision,
        at,
      }];
    }

    case 'ackDevice': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      if (!state.panels[command.panel]) throw new DomainError('UNKNOWN_PANEL', `屏幕 ${command.panel} 未安装`);
      return [{
        type: 'DeviceAcknowledged',
        id: command.id,
        panel: command.panel,
        ticket: t.id,
        deviceRevision: command.deviceRevision,
        at,
      }];
    }

    case 'notifyManual': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      if (state.manual.some((m) => m.id === command.id)) {
        throw new DomainError('DUPLICATE_ID', `人工通知 ${command.id} 已存在`);
      }
      return [{ type: 'ManualDelivered', id: command.id, ticket: t.id, kind: command.kind ?? 'acknowledged', at }];
    }

    case 'callCounter': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      assertDeskAllowed(state, command.desk, t.id, at);
      return [{ type: 'CounterCalled', id: command.id, ticket: t.id, station: command.station, desk: command.desk, at }];
    }

    case 'retryCall': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      assertDeskAllowed(state, command.desk, t.id, at);
      const channel = command.channel;
      if (!['counter', 'manual', 'screen'].includes(channel)) {
        throw new DomainError('BAD_CHANNEL', '补叫通道只能是 counter、manual 或 screen');
      }
      if (channel === 'screen' && (t.private || t.suppressScreen)) {
        throw new DomainError('SCREEN_SUPPRESSED', `静音票 ${t.id} 不能补叫到公屏`);
      }
      return [{ type: 'CallRetried', id: command.id, ticket: t.id, channel, station: command.station, desk: command.desk, at }];
    }

    case 'arrive': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      const s = station(state, command.station);
      assertComparable(t, s.id);
      return [{ type: 'GuestArrived', id: command.id, ticket: t.id, station: s.id, at }];
    }

    case 'complete': {
      const t = ticket(state, command.ticket);
      // 资料口径：counter 的 completed 是实地退台，arrived 即入台实况的充分记录
      if (!t.admission && !t.arrival) throw new DomainError('NOT_ADMITTED', `票 ${t.id} 尚未到场/入台，不能记录完成`);
      assertNotConsumed(t);
      assertDeskAllowed(state, command.desk, t.id, at);
      return [{ type: 'ServiceCompleted', id: command.id, ticket: t.id, station: t.admission?.station ?? t.arrival.station, at }];
    }

    case 'verifyNoShow': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      if (t.admission) throw new DomainError('ALREADY_IN_STATION', `票 ${t.id} 已入台，不能判失约`);
      const grace = command.grace ?? 0;
      const deadline = (t.reservation?.until ?? command.until) + grace;
      if (at < deadline) {
        throw new DomainError('WAIT_NOT_EXPIRED', `等候时限 ${deadline} 未到，不能判失约`);
      }
      const summary = deliverySummary(state, t.id, at);
      // 当前有效画面，或历史上（含已被移机覆盖的旧版本）确曾有效上屏，都算真实送达
      if (summary.delivered || everOnScreen(state, t.id, at)) {
        throw new DomainError('DELIVERY_EVIDENCE', '已有私下/屏幕/人工的真实送达依据，不能按无送达失约处理');
      }
      return [{
        type: 'NoShowVerified',
        id: command.id,
        ticket: t.id,
        station: t.reservation?.station ?? command.station,
        reason: '无任何真实送达证据且已过等候时限',
        at,
      }];
    }

    case 'reinstate': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      if (!t.noShow) {
        const summary = deliverySummary(state, t.id, at);
        const stalePush = summary.pushedWithoutPaint.length > 0 && !summary.delivered;
        if (!stalePush) {
          throw new DomainError('NOT_RECOVERABLE', `票 ${t.id} 既非失约也没有“推送未上屏”证据，无需恢复`);
        }
      }
      return [{ type: 'TicketReinstated', id: command.id, ticket: t.id, at, reason: command.reason ?? '恢复可办理状态' }];
    }

    case 'bookSlot': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      const s = station(state, command.station);
      assertComparable(t, s.id);
      if (!s.slots.includes(command.slot)) throw new DomainError('NO_SUCH_SLOT', `台面 ${s.id} 无时段 ${command.slot}`);
      assertSeatFree(state, s.id, command.slot, t.id, at);
      const assistant = needsAssistant(t);
      if (assistant) assertAssistReady(s);
      return [{ type: 'SlotBooked', id: command.id, ticket: t.id, station: s.id, slot: command.slot, needsAssistant: assistant, at }];
    }

    case 'promiseSlot': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      const s = station(state, command.station);
      assertComparable(t, s.id);
      assertSeatFree(state, s.id, command.slot, t.id, at);
      if (needsAssistant(t)) assertAssistReady(s);
      return [{
        type: 'SlotPromised',
        id: command.id,
        ticket: t.id,
        station: s.id,
        slot: command.slot,
        until: command.slot,
        at,
        source: 'counter',
      }];
    }

    case 'holdNextSlot': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      const s = station(state, command.station);
      assertComparable(t, s.id);
      if (!s.slots.includes(command.slot)) throw new DomainError('NO_SUCH_SLOT', `台面 ${s.id} 无时段 ${command.slot}`);
      return [{ type: 'NextSlotHeld', id: command.id, ticket: t.id, station: s.id, slot: command.slot, at }];
    }

    case 'offerRecovery': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      if (!t.arrival?.misdirected && !t.noShow && !t.reinstated) {
        throw new DomainError('NOT_RECOVERABLE', `票 ${t.id} 没有错台/失约/恢复事由，不能给恢复方案`);
      }
      const s = station(state, command.station);
      assertComparable(t, s.id);
      if (command.option === 'hold-original') {
        const hold = t.holds.find((h) => h.station === s.id && h.status === 'held');
        if (!hold) throw new DomainError('NO_HELD_SLOT', `台面 ${s.id} 没有为票 ${t.id} 保留的下一时段`);
        return [{ type: 'RecoveryOffered', id: command.id, ticket: t.id, option: command.option, station: s.id, slot: hold.slot, at }];
      }
      if (command.option === 'compatible-b') {
        // B 当前组合（含陪同）必须已实际离台：在逻辑时间 at 仍有 admitted 且未完成的组合即占用
        if (stationOccupiedAt(state, s.id, at)) {
          throw new DomainError('STATION_OCCUPIED', `台面 ${s.id} 的当前组合尚未离台，不能确认相容转入`);
        }
        if (!s.slots.includes(command.slot)) throw new DomainError('NO_SUCH_SLOT', `台面 ${s.id} 无时段 ${command.slot}`);
        if (needsAssistant(t)) assertAssistReady(s);
        return [{ type: 'RecoveryOffered', id: command.id, ticket: t.id, option: command.option, station: s.id, slot: command.slot, at }];
      }
      throw new DomainError('BAD_OPTION', '恢复方案只能是 hold-original 或 compatible-b');
    }

    case 'acceptRecovery': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      const offer = t.offers.find((o) => o.option === command.option && o.status === 'offered');
      if (!offer) throw new DomainError('NO_OFFER', `票 ${t.id} 没有待接受的 ${command.option} 方案`);
      assertSeatFree(state, offer.station, offer.slot, t.id, at);
      return [{ type: 'RecoveryAccepted', id: command.id, ticket: t.id, option: command.option, station: offer.station, slot: offer.slot, at }];
    }

    case 'admit': {
      const t = ticket(state, command.ticket);
      assertNotConsumed(t);
      assertNotAdmitted(state, t, at);
      const s = station(state, command.station);
      assertDeskAllowed(state, command.desk, t.id, at);
      assertComparable(t, s.id);
      const slot = command.slot ?? t.reservation?.slot;
      if (!slot) throw new DomainError('NO_RESERVATION', `票 ${t.id} 没有可入台的时段安排`);
      assertSeatFree(state, s.id, slot, t.id, at);
      if (needsAssistant(t)) {
        if (t.splitAllowed && t.split) {
          assertAssistReady(s); // 分批也仍需本轮陪同到位
        } else {
          if (!t.party.every(Boolean)) throw new DomainError('PARTY_INCOMPLETE', '陪同成员未齐');
          assertAssistReady(s);
        }
      }
      return [{ type: 'AdmissionGranted', id: command.id, ticket: t.id, station: s.id, slot, at }];
    }

    case 'arrangeSplit': {
      const t = ticket(state, command.ticket);
      if (!t.splitAllowed) throw new DomainError('SPLIT_NOT_ALLOWED', `票 ${t.id} 未同意分批`);
      assertNotConsumed(t);
      for (const stationId of command.stations) {
        const s = station(state, stationId);
        assertComparable(t, s.id);
        if (needsAssistant(t)) assertAssistReady(s);
      }
      return [{ type: 'SplitArranged', id: command.id, ticket: t.id, stations: [...command.stations], at }];
    }

    case 'verifyDevice':
      return [{ type: 'DeviceVerified', id: command.id, station: command.station, at }];

    case 'staffCheckIn':
      return [{ type: 'StaffCheckedIn', id: command.id, station: command.station, at }];

    case 'disconnectDevice':
      return [{ type: 'DeviceDisconnected', id: command.id, station: command.station, at }];

    case 'grantPermission':
      return [{ type: 'PermissionGranted', id: command.id, desk: command.desk, tickets: [...command.tickets], at }];

    case 'mountPanel':
      return [{ type: 'PanelMounted', id: command.id, panel: command.panel, deviceRevision: command.deviceRevision, faces: [...command.faces], at }];

    case 'suppressScreen': {
      const t = ticket(state, command.ticket);
      // 屏蔽只影响今后上屏，不撤销已经人工发出的通知
      const events = [{ type: 'ScreenSuppressed', id: command.id, panel: command.panel, ticket: t.id, at }];
      return events;
    }

    case 'correctTerm': {
      const t = ticket(state, command.ticket);
      // 词条更正只改标签，已入台实况不重办
      return [{ type: 'TermCorrected', id: command.id, ticket: t.id, corrections: { ...command.corrections }, at }];
    }

    default:
      throw new DomainError('UNKNOWN_COMMAND', `未知命令 ${kind}`);
  }
}
