import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { advisory, CYCLE, DISTRICT, handover, manifest, tile } from '../src/fixtures';
import { receive } from '../src/desk/import';
import { Journal, ONLINE_LIMIT_BYTES } from '../src/desk/journal';
import { briefing, exportCycle } from '../src/desk/release';
import { createDeskServer } from '../src/http';
import {
  getHandover,
  noticeProvenance,
  previewReclaim,
  readHandoverBytes,
  reclaim,
} from '../src/desk/reclaim';
import { encodeArchive } from '../src/wire/archive';

const OLD_CYCLE = CYCLE - 2000;
const OLD_TIME = new Date('2026-12-07T10:00:00Z');
const NEW_TIME = new Date('2026-12-08T00:00:00Z');

async function withDesk<T>(operation: (desk: Journal, root: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'retention-test-'));
  try {
    return await operation(new Journal(root), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function digestOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 构造“昨天仍被通告引用的旧周期”完整交接链（网格+航迹+通告）。 */
function ingestOldNoticeChain(desk: Journal): Array<{ name: string; bytes: Buffer; no: number }> {
  return handover(OLD_CYCLE).map((file, index) => {
    const result = receive(desk, file.bytes, OLD_TIME);
    assert.ok('receipt' in result);
    assert.equal(result.state, 'committed');
    return { name: file.name, bytes: file.bytes, no: result.receipt.no };
  });
}

function ingestCurrentChain(desk: Journal): void {
  for (const file of handover(CYCLE)) {
    const result = receive(desk, file.bytes, NEW_TIME);
    assert.equal(result.state, 'committed');
  }
}

/** 产生若干互不相同的终态坏包回执（截断的单帧归档）。 */
function ingestBadPackets(desk: Journal, count: number, startKey = 700): Array<{ bytes: Buffer; no: number }> {
  const out: Array<{ bytes: Buffer; no: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const good = encodeArchive(manifest('station', OLD_CYCLE - 1000), [tile({}, startKey + i)]);
    const cropped = good.subarray(0, good.length - 1);
    const result = receive(desk, cropped, OLD_TIME);
    assert.equal(result.state, 'blocked');
    out.push({ bytes: cropped, no: result.receipt.no });
  }
  return out;
}

test('回收规划区分坏包、过期结果与仍在用的通告出处', () => withDesk(desk => {
  const oldChain = ingestOldNoticeChain(desk); // 编号 1..3，protected/active
  ingestCurrentChain(desk);                    // 编号 4..6，当前周期 protected/active
  const bad = ingestBadPackets(desk, 4);       // 编号 7..10，bad-packet/bad
  const staleTile = encodeArchive(manifest('station', OLD_CYCLE - 5000), [tile({}, 900)]);
  const staleResult = receive(desk, staleTile, OLD_TIME);
  assert.equal(staleResult.state, 'committed');
  const staleNo = staleResult.receipt.no;      // 编号 11，expired

  const plan = previewReclaim(desk);
  const byNo = new Map(plan.candidates.map(c => [c.no, c]));
  assert.equal(plan.candidates.length, 5);
  assert.deepEqual([...byNo.keys()].sort((a, b) => a - b), [7, 8, 9, 10, 11]);
  assert.ok(bad.every(item => byNo.get(item.no)?.category === 'bad-packet'));
  assert.equal(byNo.get(staleNo)?.category, 'expired');
  assert.equal(byNo.get(staleNo)?.status, 'expired');
  assert.equal(plan.protectedCount, 6);
  // 默认规划不触碰仍在使用的两条链。
  assert.deepEqual(plan.selected.sort((a, b) => a - b), [7, 8, 9, 10, 11]);
  for (const item of oldChain) {
    const record = getHandover(desk, item.no);
    assert.equal(record?.location, 'online');
    assert.equal(record?.verification.verified, true);
    assert.equal(record?.verification.digestMatches, true);
  }
}));

test('回收后按交接编号仍能查到在用通告的原始校验依据并读回原件', () => withDesk(desk => {
  const oldChain = ingestOldNoticeChain(desk);
  ingestCurrentChain(desk);
  ingestBadPackets(desk, 3);

  // 先回收可清理的坏包。
  const first = reclaim(desk);
  assert.equal(first.count, 3);
  assert.equal(desk.view().receipts.length, 6);
  assert.equal(desk.viewCold().handovers.length, 3);

  // 旧网格链虽然早已过去，却是昨天留存通告的出处：显式回收后必须保全且可查。
  const moved = reclaim(desk, { numbers: oldChain.map(item => item.no) });
  assert.equal(moved.count, 3);
  assert.deepEqual(moved.moved.map(item => item.status).sort(), ['active', 'active', 'active']);

  for (const item of oldChain) {
    const record = getHandover(desk, item.no);
    assert.ok(record);
    assert.equal(record?.location, 'archived');
    assert.equal(record?.status, 'active');
    assert.equal(record?.category, 'protected');
    assert.equal(record?.receipt.digest, digestOf(item.bytes));
    assert.equal(record?.verification.algorithm, 'sha256');
    assert.equal(record?.verification.digestMatches, true);
    assert.equal(record?.verification.verified, true);
    assert.ok(record?.verification.frames.length >= 1);
    assert.ok(record?.verification.frames.every(frame => frame.crcOk));
    const readBack = readHandoverBytes(desk, item.no);
    assert.ok(readBack.equals(item.bytes));
  }

  // 出处链从旧周期通告还原到网格/航迹，三个编号都落在冷档案且标记 active。
  const provenance = noticeProvenance(desk, DISTRICT, advisory().key, OLD_CYCLE);
  assert.ok(provenance);
  assert.equal(provenance?.cycle, OLD_CYCLE);
  assert.equal(provenance?.active, true);
  assert.deepEqual(provenance?.chain.map(node => [node.role, node.key, node.handoverNo, node.location]), [
    ['advisory', 33, 3, 'archived'],
    ['track', 22, 2, 'archived'],
    ['tile', 11, 1, 'archived'],
  ]);
  assert.deepEqual(provenance?.handovers.map(h => h.no).sort((a, b) => a - b), [1, 2, 3]);
  assert.ok(provenance?.handovers.every(h => h.status === 'active' && h.location === 'archived'));

  // 交接下发（按来源重新导出）仍能读取在线周期；保全原件也能按编号读回。
  const exported = exportCycle(desk, DISTRICT, 'dispatch', OLD_CYCLE);
  assert.equal(encodeArchiveName(exported), 'dispatch');
}));

function encodeArchiveName(bytes: Buffer): string | undefined {
  // 轻量解析清单中的来源字节（ICED 版本后第 5 字节为来源索引，dispatch=2）。
  return ['station', 'survey', 'dispatch'][bytes[5]];
}

test('回收后迟到重投被识别为重复，不会计为第一次接收', () => withDesk(desk => {
  const oldChain = ingestOldNoticeChain(desk);
  const bad = ingestBadPackets(desk, 2);
  reclaim(desk); // 回收坏包 7、8

  const sequenceBefore = desk.view().sequence;
  const receiptsBefore = desk.view().receipts.length;
  const coldBefore = desk.viewCold().handovers.length;

  // 迟到的旧调度归档（其回执已随 protected 链仍在线？这里先重投已回收的坏包）。
  const redeliverBad = receive(desk, bad[0].bytes, NEW_TIME);
  assert.equal(redeliverBad.state, 'duplicate');
  assert.equal(redeliverBad.location, 'archived');
  assert.equal('receipt' in redeliverBad && redeliverBad.receipt.no, bad[0].no);
  assert.equal(desk.view().sequence, sequenceBefore);
  assert.equal(desk.view().receipts.length, receiptsBefore);
  assert.equal(desk.viewCold().handovers.length, coldBefore);

  // 把旧通告链也回收后，重投其原始字节同样是 archived duplicate。
  reclaim(desk, { numbers: oldChain.map(item => item.no) });
  const redeliverChain = receive(desk, oldChain[2].bytes, NEW_TIME);
  assert.equal(redeliverChain.state, 'duplicate');
  assert.equal(redeliverChain.location, 'archived');
  assert.equal('receipt' in redeliverChain && redeliverChain.receipt.no, oldChain[2].no);
  assert.equal(desk.view().receipts.length, 0);
  assert.equal(desk.viewCold().handovers.length, 5);
}));

test('中断并重新启动后新旧回执可辨认，交接编号单调续接', () => withDesk((desk, root) => {
  const oldChain = ingestOldNoticeChain(desk);
  ingestBadPackets(desk, 3);
  reclaim(desk);
  reclaim(desk, { numbers: [oldChain[0].no] });

  // 模拟进程重启：新的 Journal 实例指向同一台账目录。
  const restarted = new Journal(root);
  const view = restarted.view();
  assert.equal(view.handoverSeq, 6); // 1..6 已分配（3 旧链 + 3 坏包）
  // 坏包 4..6 与旧网格 1 已回收，在线只剩旧航迹 2 与旧通告 3。
  assert.equal(view.receipts.map(r => r.no).sort((a, b) => a - b).join(','), '2,3');
  const cold = restarted.viewCold();
  assert.equal(cold.handovers.length, 4); // 坏包 4、5、6 + 旧网格 1
  assert.equal(cold.digests[digestOf(oldChain[0].bytes)], 1);

  const archived = getHandover(restarted, 1);
  assert.equal(archived?.location, 'archived');
  assert.equal(archived?.status, 'active');
  const online = getHandover(restarted, 2);
  assert.equal(online?.location, 'online');

  // 重启后的新交接使用新编号，不复用已回收编号。
  const fresh = encodeArchive(manifest('station', CYCLE), [tile({}, 555)]);
  const result = receive(restarted, fresh, new Date('2026-12-08T19:00:00Z'));
  assert.equal(result.state, 'committed');
  assert.equal('receipt' in result && result.receipt.no, 7);
  assert.equal(new Journal(root).view().handoverSeq, 7);

  const size = readFileSync(join(root, 'ice-desk.json')).length;
  assert.ok(size < ONLINE_LIMIT_BYTES, '在线台账必须低于 24MiB，实际 ' + size);
  assert.ok(existsSync(join(root, 'ice-desk-cold.json')));
  assert.ok(existsSync(join(root, 'cold-blobs', digestOf(fresh) + '.iced')));
}));

test('接收遇容量上限时给出可解释的空间不足与可清理范围，回收后可继续', { timeout: 120000 }, () => withDesk(desk => {
  const bad = ingestBadPackets(desk, 512); // 编号 1..512，全部为坏包回执
  assert.equal(desk.view().receipts.length, 512);

  const nextArchive = encodeArchive(manifest('station', CYCLE), [tile({}, 999)]);
  const blocked = receive(desk, nextArchive, NEW_TIME);
  assert.equal(blocked.state, 'space');
  if (blocked.state !== 'space') throw new Error('应为 space 结果');
  assert.equal(blocked.code, 'receipt-cap');
  assert.match(blocked.message, /回收/);
  assert.equal(blocked.cleanable.length, 512);
  assert.equal(blocked.plan.candidates.length, 512);
  assert.ok(blocked.cleanable.every(candidate => candidate.category === 'bad-packet'));
  // 空间引导不写台账：序号与回执数不变。
  assert.equal(desk.view().sequence, 512);
  assert.equal(desk.view().receipts.length, 512);

  const report = reclaim(desk);
  assert.equal(report.count, 512);
  assert.equal(desk.view().receipts.length, 0);
  assert.equal(desk.viewCold().handovers.length, 512);

  const accepted = receive(desk, nextArchive, NEW_TIME);
  assert.equal(accepted.state, 'committed');
  assert.equal('receipt' in accepted && accepted.receipt.no, 513);

  // 已回收的坏包迟到重投仍是 duplicate，且保留原编号。
  const redeliver = receive(desk, bad[0].bytes, NEW_TIME);
  assert.equal(redeliver.state, 'duplicate');
  assert.equal(redeliver.location, 'archived');
  assert.equal('receipt' in redeliver && redeliver.receipt.no, 1);

  const size = readFileSync(desk.path).length;
  assert.ok(size < ONLINE_LIMIT_BYTES);
}));

test('字节预算紧张但没有可清理范围时返回空范围的可解释不足', () => withDesk(desk => {
  ingestCurrentChain(desk); // 三条都支撑当前在用周期，分类 protected
  const bytes = encodeArchive(manifest('station', CYCLE), [tile({ revision: 2 }, 777)]);
  const outcome = receive(desk, bytes, NEW_TIME, { budgetBytes: 2048 });
  assert.equal(outcome.state, 'space');
  if (outcome.state !== 'space') throw new Error('应为 space');
  assert.equal(outcome.code, 'ledger-budget');
  assert.equal(outcome.cleanable.length, 0);
  assert.equal(outcome.plan.protectedCount, 3);
  assert.match(outcome.message, /二十四兆字节|预算/);
  assert.equal(desk.view().receipts.length, 3);
}));

test('回收操作幂等，并能从中断的双文件写入窗口恢复重叠回执', () => withDesk(desk => {
  const bad = ingestBadPackets(desk, 3);
  reclaim(desk);
  assert.equal(reclaim(desk).count, 0);

  // 模拟“冷档案已落盘、在线台账改写前中断”：把冷档案中的回执重新塞回在线台账。
  const archivedReceipt = desk.viewCold().handovers.find(item => item.no === bad[0].no)!.receipt;
  desk.edit(ledger => {
    ledger.receipts.push(archivedReceipt);
    return { changed: true, result: undefined };
  });
  assert.equal(desk.view().receipts.some(r => r.no === bad[0].no), true);

  const recovery = reclaim(desk);
  assert.equal(recovery.count, 0); // 重叠回执由恢复路径移出，不重复迁移
  assert.equal(desk.view().receipts.some(r => r.no === bad[0].no), false);
  assert.equal(desk.viewCold().handovers.filter(h => h.no === bad[0].no).length, 1);
  assert.equal(desk.viewCold().digests[digestOf(bad[0].bytes)], bad[0].no);
}));

test('简报路由携带交接编号，可从简报跳到原始校验依据', () => withDesk(desk => {
  ingestCurrentChain(desk);
  const briefingInfo = briefing(desk, DISTRICT);
  assert.equal(briefingInfo?.routes[0].handoverNo, 2); // survey 航迹回执
  assert.equal(briefingInfo?.routes[0].advisoryHandoverNo, 3); // dispatch 通告回执
  const trackProof = getHandover(desk, briefingInfo!.routes[0].handoverNo!);
  assert.equal(trackProof?.receipt.digest, briefingInfo?.routes[0].digest);
}));

async function httpDesk<T>(directory: string, run: (url: URL) => Promise<T>): Promise<T> {
  const server = createDeskServer({ directory });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    return await run(new URL('http://127.0.0.1:' + address.port));
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

test('HTTP 提供回收规划、执行、编号查询、原件读回与跨层回执列表', () => withDesk(async (desk, root) => {
  ingestOldNoticeChain(desk);
  const bad = ingestBadPackets(desk, 2);
  await httpDesk(root, async url => {
    const health = await (await fetch(new URL('/health', url))).json();
    assert.equal(health.status, 'running');
    assert.equal(health.onlineLimitBytes, ONLINE_LIMIT_BYTES);

    const dry = await (await fetch(new URL('/reclaim?dryRun=1', url))).json();
    assert.equal(dry.candidates.length, 2);
    assert.deepEqual(dry.selected, [4, 5]);

    const applied = await fetch(new URL('/reclaim', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(applied.status, 200);
    const report = await applied.json();
    assert.equal(report.count, 2);

    const listing = await (await fetch(new URL('/receipts?location=archived&limit=100', url))).json();
    assert.equal(listing.total, 2);
    assert.deepEqual(listing.items.map((item: { no: number }) => item.no).sort((a: number, b: number) => a - b), [4, 5]);

    // 指纹回查跨在线/冷档案。
    const byDigest = await (await fetch(new URL('/receipts?digest=' + digestOf(bad[0].bytes), url))).json();
    assert.equal(byDigest.total, 1);
    assert.equal(byDigest.items[0].location, 'archived');

    // 交接编号查询同样跨层，handoverNo 别名等价。
    const byNo = await (await fetch(new URL('/receipts?no=4', url))).json();
    assert.equal(byNo.total, 1);
    assert.equal(byNo.items[0].location, 'archived');
    const byAlias = await (await fetch(new URL('/receipts?handoverNo=4', url))).json();
    assert.equal(byAlias.total, 1);
    assert.equal(byAlias.items[0].no, 4);

    const recordResponse = await fetch(new URL('/handovers/4', url));
    assert.equal(recordResponse.status, 200);
    const record = await recordResponse.json();
    assert.equal(record.location, 'archived');
    assert.equal(record.verification.verified, false); // 截断坏包校验不过，作为证据保全

    const blobResponse = await fetch(new URL('/handovers/4/archive', url));
    assert.equal(blobResponse.status, 200);
    assert.equal(blobResponse.headers.get('content-type'), 'application/octet-stream');
    const blob = Buffer.from(await blobResponse.arrayBuffer());
    assert.ok(blob.equals(bad[0].bytes));

    const missing = await fetch(new URL('/handovers/999', url));
    assert.equal(missing.status, 404);

    // 回收后的坏包迟到重投走 HTTP 仍是 200 duplicate。
    const redeliver = await fetch(new URL('/archive', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(bad[0].bytes),
    });
    assert.equal(redeliver.status, 200);
    const body = await redeliver.json();
    assert.equal(body.state, 'duplicate');
    assert.equal(body.location, 'archived');
  });
}));

test('HTTP 接收遇容量空间压力返回 507 与可清理范围', async () => {
  const root = mkdtempSync(join(tmpdir(), 'retention-http-space-'));
  try {
    const desk = new Journal(root);
    ingestBadPackets(desk, 512);
    await httpDesk(root, async url => {
      const next = encodeArchive(manifest('station', CYCLE), [tile({}, 998)]);
      const response = await fetch(new URL('/archive', url), {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(next),
      });
      assert.equal(response.status, 507);
      const body = await response.json();
      assert.equal(body.state, 'space');
      assert.equal(body.code, 'receipt-cap');
      assert.equal(body.cleanable.length, 512);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CLI 提供 reclaim、handover 与 handover-archive 命令', () => {
  const root = mkdtempSync(join(tmpdir(), 'retention-cli-'));
  try {
    const cli = join(__dirname, '..', 'src', 'cli.js');
    const fixtureDir = join(root, 'fixtures');
    execFileSync(process.execPath, [cli, 'fixture', fixtureDir], { encoding: 'utf8' });
    const desk = join(root, 'desk');
    execFileSync(process.execPath, [cli, 'receive', desk, join(fixtureDir, 'station.iced')], { encoding: 'utf8' });
    execFileSync(process.execPath, [cli, 'receive', desk, join(fixtureDir, 'survey.iced')], { encoding: 'utf8' });
    execFileSync(process.execPath, [cli, 'receive', desk, join(fixtureDir, 'dispatch.iced')], { encoding: 'utf8' });

    // 制造一个截断坏包并经 CLI 接收。
    const stationBytes = readFileSync(join(fixtureDir, 'station.iced'));
    const badPath = join(fixtureDir, 'bad.iced');
    writeFileSync(badPath, stationBytes.subarray(0, stationBytes.length - 1));
    let receiveCode = 0;
    try {
      execFileSync(process.execPath, [cli, 'receive', desk, badPath], { encoding: 'utf8' });
    } catch (error) {
      receiveCode = (error as { status?: number }).status ?? 2;
    }
    assert.equal(receiveCode, 2); // blocked 回执退出码 2

    const dry = JSON.parse(execFileSync(process.execPath, [cli, 'reclaim', desk, '--dry-run'], { encoding: 'utf8' }));
    assert.equal(dry.candidates.length, 1);
    assert.equal(dry.candidates[0].category, 'bad-packet');

    const applied = JSON.parse(execFileSync(process.execPath, [cli, 'compact', desk], { encoding: 'utf8' }));
    assert.equal(applied.count, 1);
    assert.equal(applied.moved[0].no, 4);

    const handover = JSON.parse(execFileSync(process.execPath, [cli, 'handover', desk, '4'], { encoding: 'utf8' }));
    assert.equal(handover.location, 'archived');
    assert.equal(handover.status, 'bad');

    const out = join(root, 'handover-4.iced');
    const exported = JSON.parse(execFileSync(process.execPath, [cli, 'handover-archive', desk, '4', out], { encoding: 'utf8' }));
    assert.equal(exported.bytes, (stationBytes.length - 1));
    assert.ok(readFileSync(out).equals(stationBytes.subarray(0, stationBytes.length - 1)));

    assert.throws(() => execFileSync(process.execPath, [cli, 'handover', desk, '999'], { encoding: 'utf8' }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('旧版无交接编号台账可迁移，回收索引在重启后继续去重', () => {
  const root = mkdtempSync(join(tmpdir(), 'retention-migrate-'));
  try {
    const desk = new Journal(root);
    const bytes = handover(CYCLE)[0].bytes;
    const digest = digestOf(bytes);
    const legacy = {
      version: 1,
      sequence: 1,
      cycles: [{
        district: DISTRICT, cycle: CYCLE,
        entries: [{ entry: tile(), issuer: 'station', digest, cycle: CYCLE }],
      }],
      receipts: [{
        digest, district: DISTRICT, cycle: CYCLE, state: 'committed',
        decisions: [], issues: [],
        footprint: { bytes: bytes.length, expandedBytes: 0, acceptedBytes: bytes.length, frames: 1 },
        receivedAt: NEW_TIME.toISOString(),
      }],
    };
    writeFileSync(desk.path, JSON.stringify(legacy) + '\n', 'utf8');
    const view = new Journal(root).view();
    assert.equal(view.receipts[0].no, 1);
    assert.equal(view.cycles[0].entries[0].handoverNo, 1);

    // 迁移后的台账继续接收新交接，编号从 2 开始。
    const survey = handover(CYCLE)[1].bytes;
    const result = receive(new Journal(root), survey, NEW_TIME);
    assert.equal(result.state, 'committed');
    assert.equal('receipt' in result && result.receipt.no, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP 错误响应保持既有契约：锁冲突与坏归档仍可区分', () => withDesk((desk, root) => {
  writeFileSync(desk.path + '.lock', 'working');
  return httpDesk(root, async url => {
    const collided = await fetch(new URL('/archive', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array(handover()[0].bytes),
    });
    assert.equal(collided.status, 409);
    assert.match((await collided.json()).message, /正在办理/);
  });
}));
