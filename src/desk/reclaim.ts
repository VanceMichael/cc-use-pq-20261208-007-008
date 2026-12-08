import { InputError } from '../model';
import { archiveDigest, FrameCheck, scanArchive } from '../wire/archive';
import { inspectAdvisory } from './admission';
import {
  ArchivedHandover,
  ColdStore,
  FoundHandover,
  HandoverStatus,
  Journal,
  Ledger,
  ONLINE_LIMIT_BYTES,
  Receipt,
  ReclaimCategory,
  serializeLedger,
} from './journal';

/**
 * 陈旧回执回收与出处保全。
 *
 * 在线台账 ice-desk.json 只保留当前工作集与近期回执；回收时把完整回执、
 * 分类状态和原始归档字节迁入冷保全档案 ice-desk-cold.json 与 cold-blobs/。
 * 冷档案同时保存 指纹->交接编号 索引，因此回收后的迟到重投仍判定为 duplicate。
 */

export interface ReclaimOptions {
  now?: Date;
  /** 只预览不落地。 */
  dryRun?: boolean;
  /** 只回收 receivedAt 早于该时刻的回执。 */
  before?: string | Date;
  /** 只回收比 now 早超过该小时数的回执。 */
  minAgeHours?: number;
  /** 限定回收分类；默认回收 bad-packet/expired/stale，不回收 protected。 */
  categories?: ReclaimCategory[];
  /** 显式指定交接编号（即使是 protected 也可回收，会标记 forced）。 */
  numbers?: number[];
  /** 允许回收仍支撑在用通告链路的 protected 交接。 */
  includeProtected?: boolean;
  /** 规划时要求腾出的在线字节数（接收空间检查使用）。 */
  requiredFreedBytes?: number;
  /** 规划目标在线体积；据此贪心选择最小回收集合。 */
  targetBytes?: number;
  /** 至少回收的回执条数（条数上限触发时使用）。 */
  minRemoved?: number;
}

export interface ReclaimCandidate {
  no: number;
  /** 交接编号别名。 */
  handoverNo: number;
  digest: string;
  district: string;
  cycle: number;
  state: Receipt['state'];
  category: ReclaimCategory;
  status: HandoverStatus;
  reason: string;
  bytes: number;
  receivedAt: string;
  forced: boolean;
}

export interface ReclaimPlan {
  generatedAt: string;
  budgetBytes: number;
  onlineBytes: number;
  receiptCount: number;
  /** 全部可清理范围（分类后符合过滤条件的候选）。 */
  candidates: ReclaimCandidate[];
  /** 本次执行实际选中的交接编号。 */
  selected: number[];
  selectedCandidates: ReclaimCandidate[];
  removableBytes: number;
  candidateBytes: number;
  projectedOnlineBytes: number;
  protectedCount: number;
  shortfallBytes: number;
}

export interface ReclaimMoved {
  no: number;
  digest: string;
  category: ReclaimCategory;
  status: HandoverStatus;
  reason: string;
  bytes: number;
  movedAt: string;
}

export interface ReclaimReport {
  dryRun: boolean;
  plan: ReclaimPlan;
  moved: ReclaimMoved[];
  count: number;
  freedBytes: number;
  onlineBytesBefore: number;
  onlineBytesAfter: number;
  archivedTotal: number;
}

export interface VerificationSummary {
  algorithm: 'sha256';
  digest: string;
  blobPresent: boolean;
  blobBytes: number | null;
  digestMatches: boolean | null;
  terminalIssueCount: number;
  frames: FrameCheck[];
  /** 原始字节存在、指纹一致且所有帧校验通过、无结构性终态错误。 */
  verified: boolean;
}

export interface HandoverRecord extends FoundHandover {
  verification: VerificationSummary;
}

export interface NoticeChainEntry {
  role: 'advisory' | 'track' | 'tile';
  key: number;
  kind: string;
  revision: number;
  handoverNo?: number;
  digest: string;
  location?: 'online' | 'archived';
  status?: HandoverStatus;
}

export interface NoticeProvenance {
  district: string;
  cycle: number;
  advisoryKey: number;
  level: string;
  expires: number;
  active: boolean;
  chain: NoticeChainEntry[];
  handovers: Array<{ no: number; location: 'online' | 'archived'; status?: HandoverStatus; digest: string }>;
}

export function receiptBytes(receipt: Receipt): number {
  return Buffer.byteLength(JSON.stringify(receipt), 'utf8');
}

export function onlineLedgerBytes(ledger: Ledger): number {
  return serializeLedger(ledger).byteLength;
}

interface DigestUsage {
  district: string;
  cycle: number;
  /** 该指纹交付的记录位于一条当前可发布通告的引用链上。 */
  liveChain: boolean;
  /** 该指纹交付的记录位于区段最新周期。 */
  currentCycle: boolean;
}

function usageByDigest(ledger: Ledger): Map<string, DigestUsage[]> {
  const latestCycle = new Map<string, number>();
  for (const cycle of ledger.cycles) {
    latestCycle.set(cycle.district, Math.max(latestCycle.get(cycle.district) ?? 0, cycle.cycle));
  }
  const usage = new Map<string, DigestUsage[]>();
  const note = (digest: string, item: DigestUsage): void => {
    const list = usage.get(digest) ?? [];
    list.push(item);
    usage.set(digest, list);
  };
  for (const cycle of ledger.cycles) {
    const tiles = new Map<number, (typeof cycle.entries)[number]>();
    const tracks = new Map<number, (typeof cycle.entries)[number]>();
    for (const record of cycle.entries) {
      if (record.entry.value.kind === 'tile') tiles.set(record.entry.key, record);
      if (record.entry.value.kind === 'track') tracks.set(record.entry.key, record);
    }
    const chainDigests = new Set<string>();
    for (const record of cycle.entries) {
      if (record.entry.value.kind !== 'advisory') continue;
      const advisory = record.entry.value;
      const trackRecord = tracks.get(advisory.trackKey);
      const tileRecord = tiles.get(advisory.tileKey);
      const tile = tileRecord?.entry.value;
      const track = trackRecord?.entry.value;
      const publishable = tile?.kind === 'tile' && track?.kind === 'track'
        && inspectAdvisory(advisory, cycle.cycle, track, tile) === undefined;
      if (!publishable) continue;
      chainDigests.add(record.digest);
      if (trackRecord) chainDigests.add(trackRecord.digest);
      if (tileRecord) chainDigests.add(tileRecord.digest);
    }
    const isLatest = latestCycle.get(cycle.district) === cycle.cycle;
    for (const record of cycle.entries) {
      note(record.digest, {
        district: cycle.district,
        cycle: cycle.cycle,
        liveChain: chainDigests.has(record.digest),
        currentCycle: isLatest,
      });
    }
  }
  return usage;
}

function classifyReceipt(receipt: Receipt, usage: DigestUsage[] | undefined): Pick<ReclaimCandidate, 'category' | 'status' | 'reason'> {
  if (receipt.state === 'blocked') {
    return {
      category: 'bad-packet',
      status: 'bad',
      reason: '坏包回执：归档结构无法确认或帧校验未通过，仅记录错误位置与原因',
    };
  }
  if (!usage || usage.length === 0) {
    return {
      category: 'stale',
      status: 'expired',
      reason: '该交接交付的记录已被后续交接替换或撤出，在线台账不再引用其指纹',
    };
  }
  if (usage.some(item => item.liveChain)) {
    return {
      category: 'protected',
      status: 'active',
      reason: '该交接是仍在有效通告引用链上的原始校验出处，回收后仍须按编号可查',
    };
  }
  if (usage.some(item => item.currentCycle)) {
    return {
      category: 'protected',
      status: 'active',
      reason: '该交接的记录属于区段当前周期的在用台账',
    };
  }
  return {
    category: 'expired',
    status: 'expired',
    reason: '该交接只属于已被更新周期取代的历史周期，结果已过期',
  };
}

function cutoffOf(options: ReclaimOptions, now: Date): number | undefined {
  if (options.before !== undefined) {
    const cutoff = options.before instanceof Date ? options.before : new Date(options.before);
    if (Number.isNaN(cutoff.getTime())) throw new InputError('回收截止时间无效');
    return cutoff.getTime();
  }
  if (options.minAgeHours !== undefined) {
    if (!Number.isFinite(options.minAgeHours) || options.minAgeHours < 0) {
      throw new InputError('保留时长应为非负小时数');
    }
    return now.getTime() - options.minAgeHours * 3600 * 1000;
  }
  return undefined;
}

function timeEligible(receipt: { receivedAt: string }, cutoff: number | undefined): boolean {
  if (cutoff === undefined) return true;
  const received = Date.parse(receipt.receivedAt);
  return Number.isNaN(received) ? false : received <= cutoff;
}

export function buildReclaimPlan(ledger: Ledger, _cold: ColdStore, options: ReclaimOptions = {}): ReclaimPlan {
  const now = options.now ?? new Date();
  const usage = usageByDigest(ledger);
  const all: ReclaimCandidate[] = ledger.receipts.map(receipt => {
    const classification = classifyReceipt(receipt, usage.get(receipt.digest));
    return {
      no: receipt.no,
      handoverNo: receipt.no,
      digest: receipt.digest,
      district: receipt.district,
      cycle: receipt.cycle,
      state: receipt.state,
      ...classification,
      bytes: receiptBytes(receipt),
      receivedAt: receipt.receivedAt,
      forced: false,
    };
  });
  const protectedCount = all.filter(item => item.category === 'protected').length;
  const cutoff = cutoffOf(options, now);

  let eligible: ReclaimCandidate[];
  if (options.numbers && options.numbers.length > 0) {
    const wanted = new Set(options.numbers);
    // 已在冷档案中的编号不在在线规划范围内，getHandover 仍可跨层查到。
    eligible = all.filter(item => wanted.has(item.no))
      .map(item => ({ ...item, forced: item.category === 'protected' }));
  } else {
    const categoryFilter = options.categories && options.categories.length > 0 ? new Set(options.categories) : undefined;
    eligible = all.filter(item => {
      if (item.category === 'protected' && !options.includeProtected) return false;
      if (categoryFilter && !categoryFilter.has(item.category)) return false;
      return timeEligible(item, cutoff);
    });
  }

  let requiredFreed = Math.max(0, options.requiredFreedBytes ?? 0);
  if (options.targetBytes !== undefined) {
    requiredFreed = Math.max(requiredFreed, onlineLedgerBytes(ledger) - options.targetBytes);
  }
  const minimumRemoved = Math.max(0, options.minRemoved ?? 0);

  let selectedCandidates = eligible;
  let shortfallBytes = 0;
  if (requiredFreed > 0 || minimumRemoved > 0) {
    const ranked = [...eligible].sort((a, b) => b.bytes - a.bytes || a.no - b.no);
    const picked: ReclaimCandidate[] = [];
    let freed = 0;
    for (const candidate of ranked) {
      picked.push(candidate);
      freed += candidate.bytes;
      if (freed >= requiredFreed && picked.length >= minimumRemoved) break;
    }
    selectedCandidates = picked;
    shortfallBytes = Math.max(0, requiredFreed - picked.reduce((sum, item) => sum + item.bytes, 0));
    if (picked.length < minimumRemoved) shortfallBytes = Math.max(shortfallBytes, 1);
  }

  const onlineBytes = onlineLedgerBytes(ledger);
  const removableBytes = selectedCandidates.reduce((sum, item) => sum + item.bytes, 0);
  return {
    generatedAt: now.toISOString(),
    budgetBytes: options.targetBytes ?? ONLINE_LIMIT_BYTES,
    onlineBytes,
    receiptCount: ledger.receipts.length,
    candidates: eligible.sort((a, b) => a.no - b.no),
    selected: selectedCandidates.map(item => item.no),
    selectedCandidates,
    removableBytes,
    candidateBytes: eligible.reduce((sum, item) => sum + item.bytes, 0),
    projectedOnlineBytes: Math.max(0, onlineBytes - removableBytes),
    protectedCount,
    shortfallBytes,
  };
}

export function previewReclaim(journal: Journal, options: ReclaimOptions = {}): ReclaimPlan {
  return buildReclaimPlan(journal.view(), journal.viewCold(), options);
}

export const planReclaim = previewReclaim;

export interface ApplyOutcome {
  moved: ReclaimMoved[];
  /** 崩溃恢复时从在线台账清除的重叠交接编号（冷档案中已有保全记录）。 */
  recoveredNos: number[];
}

/**
 * 把规划结果落地到已持有的 stores 中（调用方必须已持有 Journal 事务锁）。
 * 幂等：已在冷索引中的编号会被合并而非重复写入；同时完成中断恢复。
 */
export function applyPlanToStores(
  ledger: Ledger,
  cold: ColdStore,
  plan: ReclaimPlan,
  movedAt: string,
): ApplyOutcome {
  const moved: ReclaimMoved[] = [];
  const recoveredNos: number[] = [];

  // 崩溃恢复：冷档案已有指纹、在线台账仍残留同一回执时，先补齐冷记录并移出在线。
  for (const receipt of [...ledger.receipts]) {
    const archivedNo = cold.digests[receipt.digest];
    if (archivedNo === undefined) continue;
    if (!cold.handovers.some(item => item.no === archivedNo)) {
      const classification = classifyReceipt(receipt, usageByDigest(ledger).get(receipt.digest));
      cold.handovers.push({
        no: archivedNo, receipt,
        category: classification.category, status: classification.status,
        reason: classification.reason, movedAt,
      });
    }
    ledger.receipts = ledger.receipts.filter(item => item.no !== receipt.no);
    recoveredNos.push(receipt.no);
  }

  for (const no of plan.selected) {
    const index = ledger.receipts.findIndex(receipt => receipt.no === no);
    if (index < 0) continue;
    const receipt = ledger.receipts[index];
    const candidate = plan.selectedCandidates.find(item => item.no === no)
      ?? plan.candidates.find(item => item.no === no);
    const wrapper: ArchivedHandover = {
      no: receipt.no,
      receipt,
      category: candidate?.category ?? 'stale',
      status: candidate?.status ?? 'expired',
      reason: candidate?.reason ?? '回收陈旧交接回执并保全校验依据',
      movedAt,
    };
    const existing = cold.handovers.findIndex(item => item.no === no);
    if (existing >= 0) cold.handovers[existing] = wrapper;
    else cold.handovers.push(wrapper);
    cold.digests[receipt.digest] = receipt.no;
    cold.handoverSeq = Math.max(cold.handoverSeq, receipt.no);
    ledger.receipts.splice(index, 1);
    moved.push({
      no: receipt.no,
      digest: receipt.digest,
      category: wrapper.category,
      status: wrapper.status,
      reason: wrapper.reason,
      bytes: candidate?.bytes ?? receiptBytes(receipt),
      movedAt,
    });
  }

  cold.handovers.sort((a, b) => a.no - b.no);
  ledger.handoverSeq = Math.max(
    ledger.handoverSeq,
    cold.handoverSeq,
    ...ledger.receipts.map(receipt => receipt.no),
  );
  return { moved: moved.sort((a, b) => a.no - b.no), recoveredNos };
}

export function reclaim(journal: Journal, options: ReclaimOptions = {}): ReclaimReport {
  if (options.dryRun) {
    const plan = previewReclaim(journal, options);
    return {
      dryRun: true, plan, moved: [], count: 0, freedBytes: 0,
      onlineBytesBefore: plan.onlineBytes, onlineBytesAfter: plan.onlineBytes,
      archivedTotal: journal.viewCold().handovers.length,
    };
  }
  return journal.transaction(({ ledger, cold }) => {
    const before = onlineLedgerBytes(ledger);
    const plan = buildReclaimPlan(ledger, cold, options);
    const movedAt = (options.now ?? new Date()).toISOString();
    const outcome = applyPlanToStores(ledger, cold, plan, movedAt);
    const moved = outcome.moved;
    const mutated = moved.length > 0 || outcome.recoveredNos.length > 0;
    const after = onlineLedgerBytes(ledger);
    const report: ReclaimReport = {
      dryRun: false,
      plan,
      moved,
      count: moved.length,
      freedBytes: Math.max(0, before - after),
      onlineBytesBefore: before,
      onlineBytesAfter: after,
      archivedTotal: cold.handovers.length,
    };
    return { result: report, changed: mutated, coldChanged: mutated, coldFirst: true };
  });
}

export const reclaimLedger = reclaim;
export const reclaimJournal = reclaim;
export const runReclaim = reclaim;
export const applyReclaim = reclaim;
export const compactLedger = reclaim;
export const compact = reclaim;

function verifyReceipt(journal: Journal, receipt: Receipt): VerificationSummary {
  const blob = journal.readBlob(receipt.digest);
  if (!blob) {
    return {
      algorithm: 'sha256', digest: receipt.digest, blobPresent: false, blobBytes: null,
      digestMatches: null, terminalIssueCount: receipt.issues.filter(issue => issue.terminal).length,
      frames: [], verified: false,
    };
  }
  const digestMatches = archiveDigest(blob) === receipt.digest;
  const scan = scanArchive(blob);
  const terminal = scan.issues.some(issue => issue.terminal);
  const frames: FrameCheck[] = scan.frameChecks.map(frame => ({ ...frame }));
  const crcAll = frames.length > 0 && frames.every(frame => frame.crcOk);
  return {
    algorithm: 'sha256',
    digest: receipt.digest,
    blobPresent: true,
    blobBytes: blob.length,
    digestMatches,
    terminalIssueCount: scan.issues.filter(issue => issue.terminal).length,
    frames,
    verified: digestMatches && !terminal && crcAll,
  };
}

/** 按交接编号读取完整校验依据（在线或冷档案均可）。 */
export function getHandover(journal: Journal, no: number): HandoverRecord | undefined {
  const found = journal.findHandover(no);
  if (!found) return undefined;
  return { ...found, verification: verifyReceipt(journal, found.receipt) };
}

export const lookupHandover = getHandover;
export const findHandoverRecord = getHandover;
export const getHandoverByNo = getHandover;
export const findHandoverByNo = getHandover;
export const handoverById = getHandover;
export const handoverProvenance = getHandover;
export const provenanceOfHandover = getHandover;
export const exportHandoverBytes = readHandoverBytes;
export const provenance = noticeProvenance;
export const getNoticeProvenance = noticeProvenance;

export function verifyHandover(journal: Journal, no: number): VerificationSummary | undefined {
  return getHandover(journal, no)?.verification;
}

/** 读回交接对应的原始归档字节（精简保全的出处原件）。 */
export function readHandoverBytes(journal: Journal, no: number): Buffer {
  const found = journal.findHandover(no);
  if (!found) throw new InputError('没有此交接编号的回执');
  const blob = journal.readBlob(found.receipt.digest);
  if (!blob) throw new InputError('该交接的原始归档字节未保全');
  return blob;
}

function resolveChainEntry(
  record: { entry: import('../model').Entry; digest: string; handoverNo?: number },
  location: FoundHandover['location'] | undefined,
  status: HandoverStatus | undefined,
  role: NoticeChainEntry['role'],
): NoticeChainEntry {
  return {
    role,
    key: record.entry.key,
    kind: record.entry.value.kind,
    revision: record.entry.value.revision,
    handoverNo: record.handoverNo,
    digest: record.digest,
    location,
    status,
  };
}

/**
 * 从一条在用通告出发，还原 通告->航迹->网格 的交接出处链，
 * 每个节点给出交接编号、指纹与在线/归档位置及在用/过期状态。
 */
export function noticeProvenance(
  journal: Journal,
  district: string,
  advisoryKey?: number,
  minute?: number,
): NoticeProvenance | undefined {
  const ledger = journal.view();
  const cycle = ledger.cycles
    .filter(item => item.district === district && (minute === undefined || item.cycle === minute))
    .sort((a, b) => b.cycle - a.cycle)[0];
  if (!cycle) return undefined;
  const advisories = cycle.entries.filter(item => item.entry.value.kind === 'advisory');
  const advisoryRecord = advisoryKey === undefined
    ? advisories[advisories.length - 1]
    : advisories.find(item => item.entry.key === advisoryKey);
  if (!advisoryRecord || advisoryRecord.entry.value.kind !== 'advisory') return undefined;
  const advisory = advisoryRecord.entry.value;
  const tileRecord = cycle.entries.find(item => item.entry.value.kind === 'tile' && item.entry.key === advisory.tileKey);
  const trackRecord = cycle.entries.find(item => item.entry.value.kind === 'track' && item.entry.key === advisory.trackKey);
  const chain: NoticeChainEntry[] = [
    resolveChainEntry(advisoryRecord, undefined, undefined, 'advisory'),
  ];
  if (trackRecord) chain.push(resolveChainEntry(trackRecord, undefined, undefined, 'track'));
  if (tileRecord) chain.push(resolveChainEntry(tileRecord, undefined, undefined, 'tile'));

  const activeNow = advisory.expires > cycle.cycle;
  const handovers: NoticeProvenance['handovers'] = [];
  for (const node of chain) {
    const found = journal.findDigest(node.digest);
    node.handoverNo = found?.no ?? node.handoverNo;
    node.location = found?.location;
    node.status = found?.status ?? (activeNow ? 'active' : 'expired');
    if (found && !handovers.some(item => item.no === found.no)) {
      handovers.push({ no: found.no, location: found.location, status: node.status, digest: node.digest });
    }
  }
  return {
    district,
    cycle: cycle.cycle,
    advisoryKey: advisoryRecord.entry.key,
    level: advisory.level,
    expires: advisory.expires,
    active: activeNow,
    chain,
    handovers,
  };
}

/** 供 CLI/HTTP 解析回收参数，拒绝未知或越界取值。 */
export function parseReclaimOptions(input: unknown): ReclaimOptions {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new InputError('回收参数应为对象');
  const value = input as Record<string, unknown>;
  const options: ReclaimOptions = {};
  if (value.dryRun !== undefined) {
    if (typeof value.dryRun !== 'boolean') throw new InputError('dryRun 应为布尔值');
    options.dryRun = value.dryRun;
  }
  if (value.includeProtected !== undefined) {
    if (typeof value.includeProtected !== 'boolean') throw new InputError('includeProtected 应为布尔值');
    options.includeProtected = value.includeProtected;
  }
  if (typeof value.before === 'string' && value.before.length > 0) options.before = value.before;
  if (value.minAgeHours !== undefined) {
    if (typeof value.minAgeHours !== 'number' || !Number.isFinite(value.minAgeHours) || value.minAgeHours < 0) {
      throw new InputError('minAgeHours 应为非负数字');
    }
    options.minAgeHours = value.minAgeHours;
  }
  if (value.categories !== undefined) {
    if (!Array.isArray(value.categories) || value.categories.some(c => !['bad-packet', 'expired', 'stale', 'protected'].includes(c as string))) {
      throw new InputError('回收分类无效');
    }
    options.categories = value.categories as ReclaimCategory[];
  }
  if (value.numbers !== undefined) {
    if (!Array.isArray(value.numbers) || value.numbers.some(n => typeof n !== 'number' || !Number.isInteger(n) || n < 1)) {
      throw new InputError('交接编号应为正整数列表');
    }
    options.numbers = value.numbers as number[];
  }
  if (value.targetBytes !== undefined) {
    if (typeof value.targetBytes !== 'number' || !Number.isFinite(value.targetBytes) || value.targetBytes < 0) {
      throw new InputError('targetBytes 应为非负字节数');
    }
    options.targetBytes = value.targetBytes;
  }
  return options;
}
