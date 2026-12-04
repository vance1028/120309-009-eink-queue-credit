// 把现场合成资料归并为统一的领域事件流。
// 资料里的每条记录都是一处现场事实，保留来源标识以便对照依据。
const ROSTER_EVENT = {
  promised: 'SlotPromised',
  published: 'RosterPublished',
  available: 'NextSlotHeld',
};

export function ingestFeed(input = {}) {
  const events = [];
  // 安装/移机先入流，后续 paint 才能判定 deviceRevision 是否仍然有效
  for (const mount of input.panelMounts ?? []) {
    events.push({
      type: 'PanelMounted',
      panel: mount.name,
      deviceRevision: mount.deviceRevision,
      faces: [...mount.faces],
      at: mount.fromAt,
    });
  }
  for (const grant of input.permissions ?? []) {
    events.push({
      type: 'PermissionGranted',
      desk: grant.desk,
      tickets: [...grant.tickets],
      at: grant.at,
    });
  }
  for (const row of input.roster ?? []) {
    const type = ROSTER_EVENT[row.status];
    if (!type) continue;
    const base = { type, ticket: row.ticket, station: row.station };
    if (type === 'SlotPromised' || type === 'RosterPublished') base.until = row.until;
    if (type === 'NextSlotHeld') base.slot = row.nextSlot;
    events.push(base);
  }
  for (const note of input.manual ?? []) {
    events.push({ type: 'ManualDelivered', id: note.id, ticket: note.ticket, at: note.at });
  }
  for (const panel of input.panels ?? []) {
    if (panel.kind === 'paint') {
      events.push({
        type: 'ScreenPainted',
        id: panel.id,
        panel: panel.name,
        face: panel.face,
        ticket: panel.ticket,
        deviceRevision: panel.deviceRevision,
        at: panel.at,
      });
    } else {
      events.push({
        type: 'DeviceAcknowledged',
        id: panel.id,
        panel: panel.name,
        ticket: panel.ticket,
        deviceRevision: panel.deviceRevision,
        at: panel.at,
      });
    }
  }
  for (const row of input.counter ?? []) {
    if (row.kind === 'arrived') {
      events.push({ type: 'GuestArrived', id: row.id, ticket: row.ticket, station: row.station, at: row.at });
    } else if (row.kind === 'completed') {
      events.push({ type: 'ServiceCompleted', id: row.id, ticket: row.ticket, station: row.station, at: row.at });
    }
  }
  return events;
}
