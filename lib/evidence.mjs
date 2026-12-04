// 证据规则：柜台叫号、屏幕画面、人工应答分通道留依据，彼此不能互证。
// 墨水屏掉电留旧号——物理滞留与证据效力是两件事：
//   物理显示：某一面上时间最近的一次 paint（即使已移机也还滞留着）；
//   证据效力：paint 的 deviceRevision 必须等于查询时该整机的在装版本，
//             且该面属于当前安装、朝向对应等候区。换面后旧 paint 立即失效。

export class DomainError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
  }
}

export function mountAt(state, panelName, at) {
  const panel = state.panels[panelName];
  if (!panel) return null;
  let current = null;
  for (const mount of panel.mounts) {
    if (mount.fromAt <= at) current = mount;
  }
  return current;
}

// 某一面在 at 时刻物理上滞留的号码（不判断证据效力）
export function displayedNumber(state, panelName, face, at) {
  const panel = state.panels[panelName];
  if (!panel) return null;
  const paints = panel.paints
    .filter((p) => p.face === face && p.at <= at)
    .sort((a, b) => b.at - a.at);
  return paints[0] ? { ticket: paints[0].ticket, at: paints[0].at, deviceRevision: paints[0].deviceRevision, stale: mountAt(state, panelName, at)?.deviceRevision !== paints[0].deviceRevision } : null;
}

// 该票在指定等候区、at 时刻是否有“屏幕真正显示给本区”的有效画面证据
export function validScreenEvidence(state, ticketId, zone, at) {
  for (const panelName of Object.keys(state.panels)) {
    const mount = mountAt(state, panelName, at);
    if (!mount || !mount.faces.includes(zone)) continue;
    const panel = state.panels[panelName];
    const paint = panel.paints
      .filter((p) => p.ticket === ticketId && p.face === zone && p.at <= at && p.deviceRevision === mount.deviceRevision)
      .sort((a, b) => b.at - a.at)[0];
    if (paint) return { panel: panelName, face: zone, at: paint.at, evidence: paint.id, deviceRevision: paint.deviceRevision };
  }
  return null;
}

// 整机消息签收（ack）：只证明整机收到，不证明任一等候区真的看到号
export function deviceAckEvidence(state, ticketId, at) {
  const found = [];
  for (const panelName of Object.keys(state.panels)) {
    for (const ack of state.panels[panelName].acks) {
      if (ack.ticket === ticketId && ack.at <= at) found.push({ panel: panelName, ...ack });
    }
  }
  return found;
}

// 已推送但始终没有有效上屏的通知（补到屏没有生效）
export function pushedButNotPainted(state, ticketId, at) {
  const ticket = state.tickets[ticketId];
  if (!ticket) return [];
  const pushed = ticket.notices.filter((n) => n.channel === 'screen' && n.status === 'pushed' && n.at <= at);
  return pushed.filter((notice) => {
    const zone = ticket.zone;
    return !validScreenEvidence(state, ticketId, zone, at) || validScreenEvidence(state, ticketId, zone, at).at < notice.at;
  });
}

// 该票历史上（at 之前）是否在任一安装版本里面向其等候区有效上屏过。
// 即使屏幕后来移机换面，曾经的真实送达仍然成立，不能当作无送达失约。
export function everOnScreen(state, ticketId, at) {
  const ticket = state.tickets[ticketId];
  if (!ticket) return false;
  for (const panelName of Object.keys(state.panels)) {
    const panel = state.panels[panelName];
    for (const paint of panel.paints) {
      if (paint.ticket !== ticketId || paint.at > at || paint.face !== ticket.zone) continue;
      const mount = panel.mounts
        .filter((m) => m.fromAt <= paint.at && m.faces.includes(paint.face) && m.deviceRevision === paint.deviceRevision)
        .at(-1);
      if (mount) return { panel: panelName, ...paint };
    }
  }
  return false;
}

// 汇总一张票在 at 时刻各通道的真实送达依据。
// roster（后台承诺/发布）只是内部安排，不是对持票人的真实送达，不计入 delivered。
export function deliverySummary(state, ticketId, at = Number.POSITIVE_INFINITY) {
  const ticket = state.tickets[ticketId];
  if (!ticket) throw new DomainError('UNKNOWN_TICKET', `票 ${ticketId} 不存在`);
  const manual = state.manual.filter((m) => m.ticket === ticketId && m.at <= at);
  const counter = ticket.notices.filter((n) => n.channel === 'counter' && n.at <= at);
  const screen = validScreenEvidence(state, ticketId, ticket.zone, at);
  const acks = deviceAckEvidence(state, ticketId, at);
  const unpainted = pushedButNotPainted(state, ticketId, at);
  return {
    ticket: ticketId,
    at,
    manual: manual.map((m) => ({ id: m.id, at: m.at })),
    counter: counter.map((c) => ({ id: c.evidence, at: c.at, station: c.station })),
    screen,                       // 面向本区的有效画面，或 null
    deviceAcks: acks,             // 整机签收，不能替代 screen
    pushedWithoutPaint: unpainted.map((u) => ({ id: u.evidence, at: u.at })),
    delivered: manual.length > 0 || counter.length > 0 || screen !== null,
  };
}
