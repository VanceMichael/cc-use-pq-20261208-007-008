import { InputError, LIMITS, Manifest, WireError } from '../model';
import { archiveDigest, Scan, scanArchive } from '../wire/archive';
import { admit, emptyCycle } from './admission';
import {
  addReceipt,
  getCycle,
  Journal,
  ONLINE_LIMIT_BYTES,
  ONLINE_RECEIPT_LIMIT,
  Receipt,
  serializeLedger,
  storeCycle,
} from './journal';
import { applyPlanToStores, buildReclaimPlan, ReclaimCandidate, ReclaimPlan } from './reclaim';

export type ReceiveResult =
  | { state: 'invalid'; digest: string; code: string; message: string }
  | {
      state: 'space';
      digest: string;
      code: 'receipt-cap' | 'ledger-budget';
      message: string;
      limitBytes: number;
      onlineBytes: number;
      projectedBytes: number;
      plan: ReclaimPlan;
      cleanable: ReclaimCandidate[];
      /** cleanable 的别名，便于调用方按“可回收范围”命名读取。 */
      reclaimable: ReclaimCandidate[];
    }
  | { state: 'duplicate' | 'committed' | 'blocked'; receipt: Receipt; location?: 'online' | 'archived' };

export interface ReceiveOptions {
  /** 接收事务使用的参考时间（回执时间与回收分类）。 */
  now?: Date;
  /** 空间不足时在同一事务内自动落地回收规划；默认只返回可清理范围。 */
  autoReclaim?: boolean;
  /** 覆盖在线台账字节预算（测试与运维调优使用）。 */
  budgetBytes?: number;
}

function receiptFor(scan: Scan, now: Date, output: ReturnType<typeof admit>, no: number): Receipt {
  return {
    no,
    handoverNo: no,
    digest: scan.digest,
    district: scan.manifest.district,
    cycle: scan.manifest.cycle,
    state: output.blocked.some(issue => issue.terminal) ? 'blocked' : 'committed',
    decisions: output.decisions,
    issues: output.blocked,
    footprint: scan.footprint,
    receivedAt: now.toISOString(),
  };
}

function spaceOutcome(
  scan: Scan,
  code: 'receipt-cap' | 'ledger-budget',
  limitBytes: number,
  onlineBytes: number,
  projectedBytes: number,
  plan: ReclaimPlan,
): ReceiveResult {
  const message = code === 'receipt-cap'
    ? '在线回执已达 ' + ONLINE_RECEIPT_LIMIT + ' 条上限：请先按交接编号回收陈旧回执，可清理范围见 cleanable'
    : '在线台账体积将超过二十四兆字节预算：请先回收陈旧资料，可清理范围见 cleanable';
  return {
    state: 'space',
    digest: scan.digest,
    code,
    message,
    limitBytes,
    onlineBytes,
    projectedBytes,
    plan,
    cleanable: plan.candidates,
    reclaimable: plan.candidates,
  };
}

export function receive(journal: Journal, bytes: Buffer, at = new Date(), options: ReceiveOptions = {}): ReceiveResult {
  if (bytes.length > LIMITS.archiveBytes) {
    throw new InputError('收件归档超过四兆字节');
  }
  let scan: Scan;
  try {
    scan = scanArchive(bytes);
  } catch (error) {
    if (error instanceof WireError || error instanceof InputError) {
      return {
        state: 'invalid',
        digest: archiveDigest(bytes),
        code: error instanceof WireError ? error.code : 'manifest',
        message: error.message,
      };
    }
    throw error;
  }
  const referenceNow = options.now ?? at;
  const limitBytes = options.budgetBytes ?? ONLINE_LIMIT_BYTES;

  return journal.transaction<ReceiveResult>(({ ledger, cold }) => {
    // 1) 跨在线/冷档案去重：回收不得让迟到重投被当成第一次接收。
    const savedOnline = ledger.receipts.find(item => item.digest === scan.digest);
    if (savedOnline) {
      return { changed: false, result: { state: 'duplicate', receipt: savedOnline, location: 'online' } };
    }
    const archivedNo = cold.digests[scan.digest];
    if (archivedNo !== undefined) {
      const archived = cold.handovers.find(item => item.no === archivedNo)?.receipt;
      if (archived) {
        return { changed: false, result: { state: 'duplicate', receipt: archived, location: 'archived' } };
      }
    }

    const manifest: Manifest = scan.manifest;
    const current = getCycle(ledger, manifest.district, manifest.cycle) ?? emptyCycle(manifest);
    const result = admit(scan, current);
    const no = ledger.handoverSeq + 1;
    const receipt = receiptFor(scan, at, result, no);
    // 记录本周期内由本归档带入的每条凭据的交接编号，供简报与出处链回查。
    for (const entry of result.next.entries) {
      if (entry.digest === scan.digest) entry.handoverNo = no;
    }

    // 2) 先把周期合并反映到内存台账（若最终返回 space，事务不会提交，改动随之丢弃），
    //    使体积预检覆盖回执与周期展开两部分。
    const willStoreCycle = receipt.state === 'committed'
      && receipt.decisions.some(item => item.action === 'retained');
    if (willStoreCycle) storeCycle(ledger, result.next);

    const projectedLedger = { ...ledger, handoverSeq: no, receipts: [...ledger.receipts, receipt] };
    const projectedBytes = serializeLedger(projectedLedger).byteLength;
    const currentOnlineBytes = serializeLedger(ledger).byteLength;
    const countFull = ledger.receipts.length >= ONLINE_RECEIPT_LIMIT;
    const bytePressure = projectedBytes > limitBytes;

    // 3) 空间预算预检：不足时给出可解释的可清理范围，不写任何台账。
    if (countFull || bytePressure) {
      const plan = buildReclaimPlan(ledger, cold, {
        now: referenceNow,
        requiredFreedBytes: bytePressure ? projectedBytes - limitBytes + 256 : 0,
        minRemoved: countFull ? 1 : 0,
      });
      if (options.autoReclaim && plan.selected.length > 0) {
        const movedAt = referenceNow.toISOString();
        applyPlanToStores(ledger, cold, plan, movedAt);
        const afterProjection = { ...ledger, handoverSeq: no, receipts: [...ledger.receipts, receipt] };
        const afterBytes = serializeLedger(afterProjection).byteLength;
        if (ledger.receipts.length >= ONLINE_RECEIPT_LIMIT || afterBytes > limitBytes) {
          const followUp = buildReclaimPlan(ledger, cold, {
            now: referenceNow,
            requiredFreedBytes: afterBytes - limitBytes + 256,
            minRemoved: ledger.receipts.length >= ONLINE_RECEIPT_LIMIT ? 1 : 0,
          });
          return {
            changed: true, coldChanged: true, coldFirst: true,
            result: spaceOutcome(scan, countFull ? 'receipt-cap' : 'ledger-budget', limitBytes,
              serializeLedger(ledger).byteLength, afterBytes, followUp),
          };
        }
      } else {
        return {
          changed: false,
          result: spaceOutcome(scan, countFull ? 'receipt-cap' : 'ledger-budget', limitBytes,
            currentOnlineBytes, projectedBytes, plan),
        };
      }
    }

    // 4) 落盘原始字节作为校验依据原件（内容寻址、幂等），再写回执。
    //    周期已在上面合并到内存台账，提交时一并持久化。
    journal.saveBlob(scan.digest, bytes);
    addReceipt(ledger, receipt);
    ledger.handoverSeq = no;
    return { changed: true, result: { state: receipt.state, receipt, location: 'online' } };
  });
}
