// 办理服务：事件存储 + 投影 + 命令决策的组合入口，以及交班/来客经历查询。

import { EventStore, RevisionConflict } from './store.mjs';
import { ingestFeed } from './ingest.mjs';
import { replay } from './projection.mjs';
import { decide } from './commands.mjs';
import { deliverySummary, displayedNumber, validScreenEvidence, deviceAckEvidence } from './evidence.mjs';

export function buildStore(input = {}) {
  return new EventStore(ingestFeed(input));
}

export class QueueService {
  constructor(input = {}, store) {
    this.input = input;
    this.store = store ?? buildStore(input);
  }

  get state() {
    return replay(this.store.read(), this.input);
  }

  get revision() {
    return this.store.revision;
  }

  // expectedRevision 缺省即乐观并发关闭；双入口场景应显式带基线
  handle(command, expectedRevision) {
    // 并发基线先于领域决策判定：过期基线必须得到 REVISION_CONFLICT，而非别的领域错误
    if (expectedRevision !== undefined && expectedRevision !== this.store.revision) {
      throw new RevisionConflict(expectedRevision, this.store.revision);
    }
    const events = decide(this.state, command);
    return this.store.appendMany(events, expectedRevision);
  }

  delivery(ticketId, at) {
    return deliverySummary(this.state, ticketId, at);
  }

  physicalDisplay(panel, face, at) {
    return displayedNumber(this.state, panel, face, at);
  }

  screenEvidence(ticketId, zone, at) {
    return validScreenEvidence(this.state, ticketId, zone, at);
  }

  deviceAcks(ticketId, at) {
    return deviceAckEvidence(this.state, ticketId, at);
  }

  // 来客实际经历 + 未来哪一席可办
  journey(ticketId) {
    const state = this.state;
    const t = state.tickets[ticketId];
    if (!t) return null;
    const actionable = [];
    if (!t.completion) {
      if (t.noShow || t.reinstated) actionable.push('reinstate-and-rebook');
      if (t.arrival?.misdirected) actionable.push('offer-recovery');
      if (t.admission) actionable.push('complete-service');
      else if (t.reservation) actionable.push('admit-to-reserved-seat');
      else actionable.push('book-comparable-slot');
    }
    return {
      ticket: ticketId,
      zone: t.zone,
      private: t.private,
      notices: t.notices,
      reservation: t.reservation,
      holds: t.holds,
      offers: t.offers,
      arrival: t.arrival,
      admission: t.admission,
      completion: t.completion,
      consumedOnce: Boolean(t.completion),
      noShow: t.noShow,
      reinstated: t.reinstated,
      split: t.split ?? null,
      labels: t.labels,
      actionable,
    };
  }

  // 交班视图：独立的通知结果、真正在台的人、需要陪同的名额
  handover(at = Number.POSITIVE_INFINITY) {
    const state = this.state;
    const stations = {};
    for (const [stationId, s] of Object.entries(state.stations)) {
      const inStation = [];
      const companionReservations = [];
      for (const row of s.reservations) {
        const t = state.tickets[row.ticket];
        const needs = t && t.party.length > 0 && t.party.some((m) => m === 'assistant' || m !== 'guest');
        if (row.status === 'admitted') inStation.push({ ticket: row.ticket, slot: row.slot, needsAssistant: needs });
        if (['promised', 'published', 'booked'].includes(row.status) && needs) {
          companionReservations.push({
            ticket: row.ticket,
            slot: row.slot,
            status: row.status,
            deviceConfirmed: s.deviceConfirmed,
            staffOnDuty: s.staffOnDuty,
            ready: s.deviceConfirmed && s.staffOnDuty,
          });
        }
      }
      stations[stationId] = {
        deviceConfirmed: s.deviceConfirmed,
        staffOnDuty: s.staffOnDuty,
        inStation,
        companionReservations,
      };
    }
    const notifications = [];
    for (const id of Object.keys(state.tickets)) {
      const summary = deliverySummary(state, id, at);
      notifications.push({
        ticket: id,
        delivered: summary.delivered,
        manual: summary.manual,
        counter: summary.counter,
        screen: summary.screen,
        deviceAcks: summary.deviceAcks,
        pushedWithoutPaint: summary.pushedWithoutPaint,
      });
    }
    return { at, stations, notifications };
  }
}
