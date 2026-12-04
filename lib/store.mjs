// 只追加的本地事件存储。revision 为已追加事件数，配合 expectedRevision 做乐观并发：
// 两个入口同时持同一基线办理时，只有一个能提交，另一个收到 REVISION_CONFLICT 后重读。
export class RevisionConflict extends Error {
  constructor(expected, actual) {
    super(`事件存储版本冲突：期望 ${expected}，实际 ${actual}`);
    this.code = 'REVISION_CONFLICT';
    this.expected = expected;
    this.actual = actual;
  }
}

export class EventStore {
  #events = [];

  constructor(seed = []) {
    for (const event of seed) this.append(event);
  }

  get revision() {
    return this.#events.length;
  }

  read(from = 0) {
    return this.#events.slice(from);
  }

  append(event, expectedRevision) {
    if (expectedRevision !== undefined && expectedRevision !== this.#events.length) {
      throw new RevisionConflict(expectedRevision, this.#events.length);
    }
    const stored = { seq: this.#events.length + 1, ...event };
    this.#events.push(stored);
    return stored;
  }

  // 一次办理产生的多个事件要么全部落账，要么全部失败
  appendMany(events, expectedRevision) {
    const base = this.#events.length;
    if (expectedRevision !== undefined && expectedRevision !== base) {
      throw new RevisionConflict(expectedRevision, base);
    }
    const stored = [];
    for (const event of events) {
      const record = { seq: this.#events.length + 1, ...event };
      this.#events.push(record);
      stored.push(record);
    }
    return stored;
  }
}
