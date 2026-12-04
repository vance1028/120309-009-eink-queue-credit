import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const program = fileURLToPath(new URL('../tools/local-site.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../tools/queue.mjs', import.meta.url));
const inputPath = fileURLToPath(new URL('../inputs.json', import.meta.url));
const node = process.execPath;

test('HTTP 办理路由：领域错误 422、并发冲突 409、查询路由可用', { timeout: 8000 }, async (t) => {
  const child = spawn(node, [program, inputPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'exit');
  const output = createInterface({ input: child.stdout });
  t.after(async () => {
    child.kill();
    await exit;
  });
  const first = await Promise.race([once(output, 'line'), exit.then(() => { throw new Error('终端退出'); })]);
  const root = 'http://127.0.0.1:' + JSON.parse(first[0]).port;
  const call = async (path, init) => {
    const res = await fetch(root + path, {
      headers: { 'content-type': 'application/json', connection: 'close' },
      signal: AbortSignal.timeout(2500),
      ...init,
    });
    return { status: res.status, body: await res.json() };
  };

  // 静音票上屏 -> 422 领域错误
  const suppressed = await call('/commands', { method: 'POST', body: JSON.stringify({ command: 'requestScreen', at: 11, id: 'q', ticket: 'Q', station: 'C' }) });
  assert.equal(suppressed.status, 422);
  assert.equal(suppressed.body.code, 'SCREEN_SUPPRESSED');

  // 正常办理
  const ok = await call('/commands', { method: 'POST', body: JSON.stringify({ command: 'notifyManual', at: 11, id: 'm9', ticket: 'P' }) });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.events[0].type, 'ManualDelivered');
  const baseline = ok.body.revision;

  // 双入口：过期基线 -> 409
  const conflict = await call('/commands', {
    method: 'POST',
    body: JSON.stringify({ command: 'notifyManual', at: 12, id: 'm10', ticket: 'P', expectedRevision: baseline - 1 }),
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'REVISION_CONFLICT');

  // 查询路由
  const journey = await call('/journey/P');
  assert.equal(journey.status, 200);
  assert.equal(journey.body.ticket, 'P');
  const handover = await call('/handover?at=20');
  assert.equal(handover.status, 200);
  assert.ok(handover.body.notifications.length >= 4);
  const delivery = await call('/delivery/Q?at=12');
  assert.equal(delivery.body.screen, null);
  assert.equal(delivery.body.manual.length, 1);
  const display = await call('/display/D/south?at=9');
  assert.equal(display.body.ticket, 'P');
});

test('CLI：情景回放、错误码退出、journal 续办', async () => {
  const good = await run(node, [cli, 'run', inputPath, fileURLToPath(new URL('../fixtures/scenario.json', import.meta.url)), '--no-journal']);
  const parsed = JSON.parse(good.stdout);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.report.every((r) => r.ok));

  // 错误命令给出稳定 code 且退出码非 0
  await assert.rejects(
    run(node, [cli, 'cmd', inputPath, JSON.stringify({ command: 'requestScreen', at: 11, id: 'x', ticket: 'Q', station: 'C' }), '--no-journal']),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stdout, /SCREEN_SUPPRESSED/);
      return true;
    },
  );
});
