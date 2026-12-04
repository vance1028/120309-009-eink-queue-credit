import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { QueueService, DomainError, RevisionConflict } from '../lib/index.mjs';

const [filename, setting = '0'] = process.argv.slice(2);
const port = Number(setting);
if (!filename || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('需要资料路径和有效端口');
const input = JSON.parse(await readFile(filename, 'utf8'));
const service = new QueueService(input);

function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw new Error('报文过长');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/observations' && request.method === 'GET') {
    const stream = url.searchParams.get('stream');
    const cursor = url.searchParams.get('cursor') ?? '0';
    const size = url.searchParams.get('size') ?? '50';
    const events = stream && Object.hasOwn(input, stream) && input[stream];
    const start = Number(cursor);
    const limit = Number(size);
    if (!Array.isArray(events) || !/^\d+$/.test(cursor) || !/^\d+$/.test(size) ||
        !Number.isSafeInteger(start) || start > events.length || limit < 1 || limit > 100) {
      reply(response, 400, { error: '来件流或游标范围错误' });
      return;
    }
    const records = events.slice(start, start + limit);
    const next = start + records.length;
    reply(response, 200, { records, next, complete: next === events.length });
    return;
  }
  if (url.pathname === '/receipt' && request.method === 'POST') {
    try {
      const wire = await readBody(request);
      if (!wire || Array.isArray(wire) || typeof wire !== 'object' ||
          typeof wire.id !== 'string' || !wire.id || !Object.hasOwn(wire, 'payload')) {
        throw new Error('缺少 id 或 payload');
      }
      console.log(JSON.stringify({ received: wire }));
      reply(response, 202, { id: wire.id, kind: 'received' });
    } catch (error) {
      reply(response, 400, { error: error.message });
    }
    return;
  }
  // 办理：POST /commands {command, expectedRevision, ...}
  if (url.pathname === '/commands' && request.method === 'POST') {
    try {
      const body = await readBody(request);
      const events = service.handle(body, body.expectedRevision);
      reply(response, 200, { ok: true, revision: service.revision, events });
    } catch (error) {
      const status = error instanceof RevisionConflict ? 409 : error instanceof DomainError ? 422 : 400;
      reply(response, status, { ok: false, code: error.code ?? 'INTERNAL', error: error.message });
    }
    return;
  }
  // 查询：/journey/:ticket、/handover?at=、/delivery/:ticket?at=、/display/:panel/:face?at=
  if (request.method === 'GET') {
    const parts = url.pathname.split('/').filter(Boolean);
    const at = url.searchParams.has('at') ? Number(url.searchParams.get('at')) : Number.POSITIVE_INFINITY;
    if (parts[0] === 'journey' && parts[1]) {
      const body = service.journey(parts[1]);
      reply(response, body ? 200 : 404, body ?? { error: '票不存在' });
      return;
    }
    if (parts[0] === 'handover') {
      reply(response, 200, service.handover(at));
      return;
    }
    if (parts[0] === 'delivery' && parts[1]) {
      try {
        reply(response, 200, service.delivery(parts[1], at));
      } catch (error) {
        reply(response, 404, { error: error.message });
      }
      return;
    }
    if (parts[0] === 'display' && parts[1] && parts[2]) {
      reply(response, 200, service.physicalDisplay(parts[1], parts[2], at));
      return;
    }
  }
  reply(response, 404, { error: '无此地址' });
});
server.listen(port, '127.0.0.1', () => console.log(JSON.stringify({ port: server.address().port })));
