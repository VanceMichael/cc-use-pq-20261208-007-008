import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DISTRICT, handover, manifest, tile } from './fixtures';
import { receive } from './desk/import';
import { Journal } from './desk/journal';
import { briefing, exportCycle } from './desk/release';
import { getHandover, noticeProvenance, readHandoverBytes, reclaim } from './desk/reclaim';
import { encodeArchive, scanArchive } from './wire/archive';

const work = mkdtempSync(join(tmpdir(), 'ice-desk-'));
try {
  const desk = new Journal(work);
  const files = handover();
  for (const file of files) {
    const received = receive(desk, file.bytes);
    assert.equal(received.state, 'committed');
    console.log(file.name, received.state);
  }
  assert.equal(receive(desk, files[0].bytes).state, 'duplicate');
  const before = briefing(desk, DISTRICT);
  assert.equal(before?.routes[0]?.gate, 'watch');
  const patch = encodeArchive(manifest('station'), [tile({ revision: 2 }, 32), tile({ revision: 2 }, 45)], false);
  const first = scanArchive(patch).entries[0];
  patch[first.offset + 18] ^= 1;
  const received = receive(desk, patch);
  assert.equal(received.state, 'committed');
  assert.equal(scanArchive(patch).issues[0]?.code, 'checksum');
  assert.deepEqual(briefing(desk, DISTRICT)?.counts, { tile: 2, track: 1, advisory: 1 });
  assert.equal(scanArchive(exportCycle(desk, DISTRICT, 'station')).entries.length, 2);
  console.log('交接台完成来源核对、损坏记录隔离和离线再导出');

  // —— 多天运行后的陈旧回执回收与出处保全 ——
  const archiveRoot = mkdtempSync(join(tmpdir(), 'ice-desk-reclaim-'));
  try {
    const oldDesk = new Journal(archiveRoot);
    const oldCycle = 23_000;
    const yesterday = new Date('2026-12-07T10:00:00Z');
    const oldChain = handover(oldCycle).map(file => {
      const result = receive(oldDesk, file.bytes, yesterday);
      assert.equal(result.state, 'committed');
      return { bytes: file.bytes, no: (result as { receipt: { no: number } }).receipt.no };
    });
    for (let i = 0; i < 6; i += 1) {
      const good = encodeArchive(manifest('station', oldCycle - 1000), [tile({}, 700 + i)]);
      const cropped = good.subarray(0, good.length - 1);
      assert.equal(receive(oldDesk, cropped, yesterday).state, 'blocked');
    }
    const plan = reclaim(oldDesk);
    assert.equal(plan.count, 6); // 6 个重复坏包回执
    assert.ok(plan.moved.every(item => item.category === 'bad-packet'));
    assert.equal(oldDesk.view().receipts.length, 3);

    // 旧网格仍是昨天留存通告的出处：按编号回收保全后仍可查校验依据。
    const preserved = reclaim(oldDesk, { numbers: oldChain.map(item => item.no) });
    assert.equal(preserved.count, 3);
    for (const item of oldChain) {
      const record = getHandover(oldDesk, item.no);
      assert.equal(record?.location, 'archived');
      assert.equal(record?.status, 'active');
      assert.equal(record?.verification.digestMatches, true);
      assert.ok(readHandoverBytes(oldDesk, item.no).equals(item.bytes));
    }
    const provenance = noticeProvenance(oldDesk, DISTRICT, 33, oldCycle);
    assert.deepEqual(provenance?.handovers.map(item => item.no).sort((a, b) => a - b), [1, 2, 3]);

    // 重启后去重索引仍在：迟到重投旧调度归档不算第一次接收。
    const restarted = new Journal(archiveRoot);
    const redelivered = receive(restarted, oldChain[2].bytes, new Date('2026-12-08T18:00:00Z'));
    assert.equal(redelivered.state, 'duplicate');
    assert.equal((redelivered as { location?: string }).location, 'archived');
    const fresh = encodeArchive(manifest('station', 25_000), [tile({}, 555)]);
    assert.equal(receive(restarted, fresh).state, 'committed');
    assert.equal(new Journal(archiveRoot).view().handoverSeq, 10);
    console.log('陈旧回执已回收保全，交接编号可查、重投去重与重启续号均保持');
  } finally {
    rmSync(archiveRoot, { recursive: true, force: true });
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
