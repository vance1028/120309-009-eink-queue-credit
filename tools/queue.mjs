// 本地办理 CLI：
//   node tools/queue.mjs run <inputs.json> <scenario.json> [--journal events.jsonl]
//   node tools/queue.mjs cmd <inputs.json> '<command-json>' [--journal events.jsonl]
//   node tools/queue.mjs query <inputs.json> <journey|handover|delivery|display> <id...> [--at N] [--journal events.jsonl]
// 首次运行把资料归并事件写入 journal；之后每次启动先回放 journal，办理结果再追加，
// 实现终端重启后的本地续办。--no-journal 时仅内存计算。

import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { QueueService, buildStore, DomainError } from '../lib/index.mjs';

async function loadJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function parseArgs(argv) {
  const args = { flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      if (token === '--no-journal') args.flags.noJournal = true;
      else args.flags[token.slice(2)] = argv[i + 1];
      if (token !== '--no-journal') i += 1;
    } else {
      args.positionals = args.positionals ?? [];
      args.positionals.push(token);
    }
  }
  return args;
}

async function loadService(inputPath, flags) {
  const input = await loadJson(inputPath);
  const journal = flags.noJournal ? null : flags.journal ?? null;
  if (journal && existsSync(journal)) {
    const lines = (await readFile(journal, 'utf8')).split('\n').filter(Boolean);
    const service = new QueueService(input);
    for (const line of lines) service.store.append(JSON.parse(line));
    return { service, journal };
  }
  const service = new QueueService(input, buildStore(input));
  if (journal) await writeFile(journal, service.store.read().map((e) => JSON.stringify(e)).join('\n') + '\n');
  return { service, journal };
}

async function persist(journal, events) {
  if (journal) await appendFile(journal, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function fail(error) {
  const body = { ok: false, error: error.message, code: error instanceof DomainError ? error.code : 'INTERNAL' };
  console.log(JSON.stringify(body, null, 2));
  process.exitCode = 1;
  return body;
}

async function main() {
  const [mode, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  const [inputPath, ...rest2] = args.positionals ?? [];
  if (!mode || !inputPath) {
    fail(new Error('用法：run|cmd|query <inputs.json> ...'));
    return;
  }
  const { service, journal } = await loadService(inputPath, args.flags);

  if (mode === 'run') {
    const scenario = await loadJson(rest2[0]);
    const report = [];
    for (const step of scenario.steps ?? []) {
      const baseline = service.revision;
      try {
        const events = service.handle(step, step.expectedRevision ?? baseline);
        await persist(journal, events);
        report.push({ step: step.id ?? step.command, ok: true, revision: service.revision, events: events.map((e) => e.type) });
      } catch (error) {
        report.push({ step: step.id ?? step.command, ok: false, code: error.code ?? 'INTERNAL', error: error.message, revision: service.revision });
      }
    }
    console.log(JSON.stringify({ ok: !report.some((r) => !r.ok), report }, null, 2));
    if (report.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }

  if (mode === 'cmd') {
    const command = JSON.parse(rest2[0]);
    const baseline = service.revision;
    try {
      const events = service.handle(command, command.expectedRevision ?? baseline);
      await persist(journal, events);
      console.log(JSON.stringify({ ok: true, revision: service.revision, events }, null, 2));
    } catch (error) {
      fail(error);
    }
    return;
  }

  if (mode === 'query') {
    const [kind, ...ids] = rest2;
    const at = args.flags.at === undefined ? Number.POSITIVE_INFINITY : Number(args.flags.at);
    if (kind === 'journey') console.log(JSON.stringify(service.journey(ids[0]), null, 2));
    else if (kind === 'handover') console.log(JSON.stringify(service.handover(at), null, 2));
    else if (kind === 'delivery') console.log(JSON.stringify(service.delivery(ids[0], at), null, 2));
    else if (kind === 'display') console.log(JSON.stringify(service.physicalDisplay(ids[0], ids[1], at), null, 2));
    else fail(new Error(`未知查询 ${kind}`));
    return;
  }

  fail(new Error(`未知模式 ${mode}`));
}

main().catch(fail);
