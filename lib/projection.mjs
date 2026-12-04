// 事件投影：把统一事件流折叠为可查询的现场状态。
// 所有判定只基于事件，不接受可变的外部覆盖。

function blankTicket(ticket) {
  return {
    id: ticket.id,
    zone: ticket.zone,
    private: ticket.private === true,
    comparableStations: [...(ticket.comparableStations ?? [])],
    party: ticket.party ? [...ticket.party] : [],
    splitAllowed: ticket.split === true,
    suppressScreen: ticket.private === true, // 静音票默认不得上公屏
    notices: [],          // 每个通知的分通道依据
    reservation: null,    // 当前有效席位安排
    holds: [],            // 原台保留的下一时段
    offers: [],           // 待接受的恢复方案
    arrival: null,
    admission: null,
    completion: null,     // 唯一一次真实消费
    noShow: null,
    reinstated: false,
    labels: {},
  };
}

function blankStation(station) {
  return {
    id: station.id,
    slots: [...(station.slots ?? [])],
    assistantCapable: station.assistant === true,
    deviceConfirmed: false,   // 台面辅助设备安装确认
    staffOnDuty: false,       // 陪同工作人员实际到位
    reservations: [],         // 该台占用（按 slot 区分，含陪同名额）
  };
}

function blankPanel() {
  return { mounts: [], paints: [], acks: [], suppressed: new Set() };
}

export function initState(input = {}) {
  return {
    tickets: Object.fromEntries((input.tickets ?? []).map((t) => [t.id, blankTicket(t)])),
    stations: Object.fromEntries((input.stations ?? []).map((s) => [s.id, blankStation(s)])),
    panels: Object.create(null),
    permissions: [],
    manual: [],
    revisions: { ticket: 0, station: 0 },
  };
}

// 状态流转的优先级：已完成最高，其次已入台，再次恢复/失约等
const FLOOR = {
  reinstated: 1,
  noShow: 2,
  offered: 3,
  published: 4,
  promised: 5,
  arrived: 6,
  admitted: 7,
  completed: 8,
};

function raise(ticket, status) {
  if (!ticket.reservation || FLOOR[status] >= FLOOR[ticket.reservation.status]) {
    if (ticket.reservation) ticket.reservation.status = status;
  }
}

export function applyEvent(state, event) {
  const t = state.tickets[event.ticket];
  const s = state.stations[event.station];
  const panel = state.panels[event.panel];
  switch (event.type) {
    case 'TicketIssued':
      if (!state.tickets[event.ticket]) {
        state.tickets[event.ticket] = blankTicket({
          id: event.ticket,
          zone: event.zone,
          private: event.private,
          comparableStations: event.comparableStations,
          party: event.party,
          split: event.split,
        });
      }
      break;
    case 'PanelMounted':
      if (!state.panels[event.panel]) state.panels[event.panel] = blankPanel();
      state.panels[event.panel].mounts.push({
        deviceRevision: event.deviceRevision,
        faces: [...event.faces],
        fromAt: event.at,
      });
      break;
    case 'DeviceVerified':
      if (s) s.deviceConfirmed = true;
      break;
    case 'StaffCheckedIn':
      if (s) s.staffOnDuty = true;
      break;
    case 'DeviceDisconnected':
      if (s) {
        s.deviceConfirmed = false;
        s.staffOnDuty = false;
      }
      break;
    case 'PermissionGranted':
      state.permissions.push({ desk: event.desk, tickets: [...event.tickets], at: event.at });
      break;
    case 'SlotPromised': {
      const slot = event.slot ?? event.until;
      if (t) {
        t.reservation = { station: event.station, slot, until: event.until, status: 'promised' };
        t.reinstated = false;
        t.notices.push({ channel: 'roster', status: 'promised', station: event.station, at: event.at ?? event.until, evidence: event.source ?? 'roster' });
      }
      if (s) s.reservations.push({ ticket: event.ticket, slot, status: 'promised' });
      break;
    }
    case 'RosterPublished':
      if (t) {
        t.reservation = { station: event.station, slot: event.until, until: event.until, status: 'published' };
        t.notices.push({ channel: 'roster', status: 'published', station: event.station, at: event.at ?? event.until, evidence: event.source ?? 'roster' });
      }      if (s) s.reservations.push({ ticket: event.ticket, slot: event.until, status: 'published' });
      break;
    case 'NextSlotHeld':
      if (t) t.holds.push({ station: event.station, slot: event.slot, status: 'held' });
      break;
    case 'ScreenRequested':
      if (t) t.notices.push({ channel: 'screen', status: 'pushed', station: event.station, at: event.at, evidence: event.id });
      break;
    case 'ScreenPainted':
      if (panel) {
        panel.paints.push({ id: event.id, face: event.face, ticket: event.ticket, deviceRevision: event.deviceRevision, at: event.at });
      }
      if (t) t.notices.push({ channel: 'screen', status: 'painted', face: event.face, at: event.at, evidence: event.id });
      break;
    case 'DeviceAcknowledged':
      if (panel) panel.acks.push({ id: event.id, ticket: event.ticket, deviceRevision: event.deviceRevision, at: event.at });
      if (t) t.notices.push({ channel: 'device-ack', status: 'acknowledged', at: event.at, evidence: event.id });
      break;
    case 'ManualDelivered':
      state.manual.push({ id: event.id, ticket: event.ticket, at: event.at, kind: event.kind ?? 'acknowledged' });
      if (t) t.notices.push({ channel: 'manual', status: 'acknowledged', at: event.at, evidence: event.id });
      break;
    case 'CounterCalled':
      if (t) t.notices.push({ channel: 'counter', status: 'called', station: event.station, at: event.at, evidence: event.id, desk: event.desk });
      break;
    case 'GuestArrived':
      if (t) {
        const expected = t.reservation?.station;
        const misdirected = expected ? expected !== event.station : false;
        t.arrival = { station: event.station, at: event.at, misdirected };
        // 到场即入台实况：但错台到场不占用体验权，只有正确台面的到场才在台占位
        if (!misdirected && !t.admission) {
          t.admission = { station: event.station, slot: t.reservation?.slot ?? event.at, at: event.at, evidence: event.id };
        }
        raise(t, 'arrived');
      }
      if (s && !t?.arrival?.misdirected) {
        const row = s.reservations.find((r) => r.ticket === event.ticket);
        if (row) row.status = 'admitted';
      }
      break;
    case 'AdmissionGranted':
      if (t) {
        t.admission = { station: event.station, slot: event.slot, at: event.at, evidence: event.id };
        t.reservation = { station: event.station, slot: event.slot, until: event.slot, status: 'admitted' };
      }
      if (s) {
        const row = s.reservations.find((r) => r.ticket === event.ticket);
        if (row) row.status = 'admitted';
        else s.reservations.push({ ticket: event.ticket, slot: event.slot, status: 'admitted' });
      }
      break;
    case 'ServiceCompleted':
      if (t) {
        t.completion = { station: event.station, at: event.at, evidence: event.id };
        raise(t, 'completed');
      }
      if (s) {
        const row = s.reservations.find((r) => r.ticket === event.ticket);
        if (row) row.status = 'completed';
      }
      break;
    case 'NoShowVerified':
      if (t) {
        t.noShow = { station: event.station, at: event.at, reason: event.reason };
        raise(t, 'noShow');
      }
      if (s) {
        const row = s.reservations.find((r) => r.ticket === event.ticket);
        if (row) row.status = 'noShow';
      }
      break;
    case 'TicketReinstated':
      if (t) {
        t.reinstated = true;
        t.noShow = null;
        t.reservation = null;
        t.holds = t.holds.map((h) => h);
      }
      if (s) s.reservations = s.reservations.filter((r) => r.ticket !== event.ticket);
      break;
    case 'SlotBooked':
      if (t) {
        t.holds.push({ station: event.station, slot: event.slot, status: 'booked' });
        t.reservation = { station: event.station, slot: event.slot, until: event.slot, status: 'booked' };
      }
      if (s) s.reservations.push({ ticket: event.ticket, slot: event.slot, status: 'booked', companion: event.needsAssistant });
      break;
    case 'RecoveryOffered':
      if (t) {
        t.offers.push({ option: event.option, station: event.station, slot: event.slot, at: event.at, status: 'offered' });
        raise(t, 'offered');
      }
      break;
    case 'RecoveryAccepted': {
      if (t) {
        const offer = t.offers.find((o) => o.option === event.option && o.status === 'offered');
        if (offer) offer.status = 'accepted';
        t.reservation = { station: event.station, slot: event.slot, until: event.slot, status: 'promised' };
      }
      if (s) s.reservations.push({ ticket: event.ticket, slot: event.slot, status: 'promised' });
      break;
    }
    case 'SplitArranged':
      if (t) {
        t.split = { stations: [...event.stations], at: event.at };
        t.notices.push({ channel: 'manual', status: 'split-accepted', at: event.at, evidence: event.id });
      }
      break;
    case 'ScreenSuppressed':
      if (panel) panel.suppressed.add(event.ticket);
      break;
    case 'TermCorrected':
      if (t) t.labels = { ...t.labels, ...event.corrections };
      break;
    case 'CallRetried':
      if (t) t.notices.push({ channel: event.channel, status: 'retried', station: event.station, at: event.at, evidence: event.id });
      break;
    default:
      break;
  }
  return state;
}

export function replay(events, input = {}) {
  const state = initState(input);
  for (const event of events) applyEvent(state, event);
  return state;
}
