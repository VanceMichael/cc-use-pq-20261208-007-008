import { closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertEntry, Footprint, integerIn, isIssuer, LIMITS, validDistrict } from '../model';
import { Issue } from '../wire/archive';
import { Cycle, Decision, entryID } from './admission';
import type { HandoverRecord, ReclaimOptions, ReclaimPlan, ReclaimReport } from './reclaim';

export interface Receipt {
  /** 交接编号：每个新接收的交接单调递增，回收进保全档案后也不复用、不重排。 */
  no: number;
  /** 兼容别名，与 no 同值。 */
  handoverNo?: number;
  digest: string;
  district: string;
  cycle: number;
  state: 'committed' | 'blocked';
  decisions: Decision[];
  issues: Issue[];
  footprint: Footprint;
  receivedAt: string;
}

export interface Ledger {
  version: 1;
  sequence: number;
  /** 已分配的最大交接编号；回收不改变它，重启后据此续号。 */
  handoverSeq: number;
  cycles: Cycle[];
  receipts: Receipt[];
}

/** 在线台账（ice-desk.json）的硬预算：始终低于二十四兆字节。 */
export const ONLINE_LIMIT_BYTES = 24 * 1024 * 1024;
const LEDGER_BYTES = ONLINE_LIMIT_BYTES;
/** 在线回执条数上限；超出后必须先回收陈旧回执才能继续接收。 */
export const ONLINE_RECEIPT_LIMIT = 512;
const SNAPSHOTS = 36;
const RECEIPTS = ONLINE_RECEIPT_LIMIT;
const DIGEST = /^[a-f0-9]{64}$/u;
const MAX_SEQUENCE = Number.MAX_SAFE_INTEGER;

export type ReclaimCategory = 'bad-packet' | 'expired' | 'stale' | 'protected';
export type HandoverStatus = 'bad' | 'expired' | 'active';

/** 回收到冷档案中的一条交接保全记录：完整回执 + 分类与在用状态。 */
export interface ArchivedHandover {
  no: number;
  receipt: Receipt;
  category: ReclaimCategory;
  status: HandoverStatus;
  reason: string;
  movedAt: string;
}

/** 冷保全档案（ice-desk-cold.json）：回收回执的完整出处与跨重启去重索引。 */
export interface ColdStore {
  version: 1;
  handoverSeq: number;
  handovers: ArchivedHandover[];
  /** 归档字节指纹 -> 交接编号；回收后迟到重投仍据此判定 duplicate。 */
  digests: Record<string, number>;
}

export interface FoundHandover {
  no: number;
  receipt: Receipt;
  location: 'online' | 'archived';
  category?: ReclaimCategory;
  status?: HandoverStatus;
  reason?: string;
  archivedAt?: string;
}

function blankLedger(): Ledger {
  return { version: 1, sequence: 0, handoverSeq: 0, cycles: [], receipts: [] };
}

function blankCold(): ColdStore {
  return { version: 1, handoverSeq: 0, handovers: [], digests: {} };
}

function assertReceiptShape(receipt: unknown, seen?: Set<string>): asserts receipt is Receipt {
  const item = receipt as Partial<Receipt> | null;
  if (!item || !DIGEST.test(item.digest ?? '') || (seen?.has(item.digest as string) ?? false)
      || !validDistrict(item.district ?? '') || !integerIn(item.cycle, 1, LIMITS.maxMinute)
      || !['committed', 'blocked'].includes(item.state ?? '')
      || !Array.isArray(item.issues) || !Array.isArray(item.decisions)
      || !item.footprint || typeof item.receivedAt !== 'string') {
    throw new Error('台账接收回执无效');
  }
  if (item.no !== undefined && !integerIn(item.no, 1, MAX_SEQUENCE)) {
    throw new Error('台账交接编号无效');
  }
  seen?.add(item.digest as string);
}

function assertStored(value: unknown): asserts value is Ledger {
  const state = value as Partial<Ledger> | null;
  if (!state || state.version !== 1 || !integerIn(state.sequence, 0, MAX_SEQUENCE)
      || (state.handoverSeq !== undefined && !integerIn(state.handoverSeq, 0, MAX_SEQUENCE))
      || !Array.isArray(state.cycles) || state.cycles.length > SNAPSHOTS
      || !Array.isArray(state.receipts) || state.receipts.length > RECEIPTS) {
    throw new Error('桌面台账结构或版本无效');
  }
  const cycles = new Set<string>();
  for (const item of state.cycles) {
    const key = item?.district + '/' + item?.cycle;
    if (!item || !validDistrict(item.district) || !integerIn(item.cycle, 1, LIMITS.maxMinute)
        || !Array.isArray(item.entries) || item.entries.length > LIMITS.frames || cycles.has(key)) {
      throw new Error('台账周期记录无效');
    }
    cycles.add(key);
    const ids = new Set<string>();
    for (const record of item.entries) {
      if (!record || !isIssuer(record.issuer) || !DIGEST.test(record.digest) || record.cycle !== item.cycle) {
        throw new Error('台账来源凭据无效');
      }
      if (record.handoverNo !== undefined && !integerIn(record.handoverNo, 1, MAX_SEQUENCE)) {
        throw new Error('台账交接编号凭据无效');
      }
      assertEntry(record.entry);
      const id = entryID(record.entry);
      if (ids.has(id)) throw new Error('台账具有重复记录编号');
      ids.add(id);
    }
  }
  const receipts = new Set<string>();
  const numbers = new Set<number>();
  for (const receipt of state.receipts) {
    assertReceiptShape(receipt, receipts);
    if (receipt.no !== undefined) {
      if (numbers.has(receipt.no)) throw new Error('台账交接编号重复');
      numbers.add(receipt.no);
    }
  }
}

/** 兼容没有交接编号字段的旧基线台账：按写入顺序补号，并回填记录的交接编号。 */
function normalizeLedger(value: Ledger): Ledger {
  if (!integerIn(value.handoverSeq, 0, MAX_SEQUENCE)) value.handoverSeq = value.receipts.length;
  value.receipts.forEach((receipt, index) => {
    if (!integerIn(receipt.no, 1, MAX_SEQUENCE)) receipt.no = index + 1;
    receipt.handoverNo = receipt.no;
  });
  const noByDigest = new Map(value.receipts.map(receipt => [receipt.digest, receipt.no]));
  for (const cycle of value.cycles) {
    for (const record of cycle.entries) {
      if (!integerIn(record.handoverNo, 1, MAX_SEQUENCE)) {
        const no = noByDigest.get(record.digest);
        if (no !== undefined) record.handoverNo = no;
      }
    }
  }
  return value;
}

function readLedger(path: string): Ledger {
  let descriptor: number;
  try {
    descriptor = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return blankLedger();
    throw error;
  }
  try {
    if (fstatSync(descriptor).size > LEDGER_BYTES) {
      throw new Error('台账体积超出读取预算');
    }
    const value = JSON.parse(readFileSync(descriptor, 'utf8')) as Ledger;
    assertStored(value);
    return normalizeLedger(value);
  } finally {
    closeSync(descriptor);
  }
}

function assertCold(value: unknown): asserts value is ColdStore {
  const store = value as Partial<ColdStore> | null;
  if (!store || store.version !== 1 || !integerIn(store.handoverSeq, 0, MAX_SEQUENCE)
      || !Array.isArray(store.handovers) || !store.digests || typeof store.digests !== 'object') {
    throw new Error('交接保全档案结构或版本无效');
  }
  const numbers = new Set<number>();
  for (const item of store.handovers) {
    if (!item || !integerIn(item.no, 1, MAX_SEQUENCE) || numbers.has(item.no)
        || !['bad-packet', 'expired', 'stale', 'protected'].includes(item.category)
        || !['bad', 'expired', 'active'].includes(item.status)
        || typeof item.reason !== 'string' || typeof item.movedAt !== 'string') {
      throw new Error('交接保全记录无效');
    }
    numbers.add(item.no);
    assertReceiptShape(item.receipt);
    if (item.receipt.no !== item.no) throw new Error('保全记录交接编号不一致');
  }
  for (const [digest, no] of Object.entries(store.digests)) {
    if (!DIGEST.test(digest) || !integerIn(no, 1, MAX_SEQUENCE) || !numbers.has(no)) {
      throw new Error('交接保全指纹索引无效');
    }
  }
}

function readColdStore(path: string): ColdStore {
  let descriptor: number;
  try {
    descriptor = openSync(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return blankCold();
    throw error;
  }
  try {
    const value = JSON.parse(readFileSync(descriptor, 'utf8')) as ColdStore;
    assertCold(value);
    return value;
  } finally {
    closeSync(descriptor);
  }
}

function writeFileAtomic(path: string, body: Buffer, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    const fd = openSync(temporary, 'wx', mode);
    try {
      writeFileSync(fd, body, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    const parent = openSync(dirname(path), 'r');
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function serializeLedger(ledger: Ledger): Buffer {
  return Buffer.from(JSON.stringify(ledger) + '\n', 'utf8');
}

function commit(path: string, ledger: Ledger): void {
  const body = serializeLedger(ledger);
  if (body.byteLength > LEDGER_BYTES) {
    throw new Error('台账体积超出写入预算，请先回收陈旧回执');
  }
  writeFileAtomic(path, body, 0o600);
}

function commitCold(path: string, cold: ColdStore): void {
  writeFileAtomic(path, Buffer.from(JSON.stringify(cold) + '\n', 'utf8'), 0o600);
}

function lock(path: string): number {
  try {
    return openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error('另一接收事务正在办理，请稍后重新提交');
    }
    throw error;
  }
}

export function getCycle(ledger: Ledger, district: string, minute?: number): Cycle | undefined {
  let best: Cycle | undefined;
  for (const cycle of ledger.cycles) {
    if (cycle.district !== district || (minute !== undefined && cycle.cycle !== minute)) continue;
    if (!best || cycle.cycle > best.cycle) best = cycle;
  }
  return best;
}

export function storeCycle(ledger: Ledger, cycle: Cycle): void {
  const index = ledger.cycles.findIndex(item => item.district === cycle.district && item.cycle === cycle.cycle);
  if (index >= 0) {
    ledger.cycles[index] = cycle;
  } else {
    if (ledger.cycles.length >= SNAPSHOTS) throw new Error('台账已达到周期存储上限');
    ledger.cycles.push(cycle);
  }
}

export function addReceipt(ledger: Ledger, receipt: Receipt): void {
  if (ledger.receipts.length >= RECEIPTS) throw new Error('台账已达到回执存储上限');
  ledger.receipts.push(receipt);
}

export interface Edit<T> {
  result: T;
  changed: boolean;
}

export interface TransactionStores {
  ledger: Ledger;
  cold: ColdStore;
}

export interface TransactionEdit<T> {
  result: T;
  changed: boolean;
  coldChanged?: boolean;
  /** 回收需要先落盘冷档案索引，再改写在线台账，缩小中断窗口。 */
  coldFirst?: boolean;
}

export class Journal {
  readonly directory: string;
  readonly path: string;
  readonly coldPath: string;
  readonly blobDir: string;

  constructor(directory: string) {
    this.directory = resolve(directory);
    this.path = join(this.directory, 'ice-desk.json');
    this.coldPath = join(this.directory, 'ice-desk-cold.json');
    this.blobDir = join(this.directory, 'cold-blobs');
  }

  view(): Ledger {
    return readLedger(this.path);
  }

  viewCold(): ColdStore {
    return readColdStore(this.coldPath);
  }

  blobPath(digest: string): string {
    if (!DIGEST.test(digest)) throw new Error('归档指纹无效');
    return join(this.blobDir, digest + '.iced');
  }

  /** 按指纹内容寻址保全原始归档字节；重复写入幂等。 */
  saveBlob(digest: string, bytes: Buffer): string {
    const target = this.blobPath(digest);
    if (!existsSync(target)) writeFileAtomic(target, bytes, 0o600);
    return target;
  }

  readBlob(digest: string): Buffer | undefined {
    try {
      return readFileSync(this.blobPath(digest));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  findHandover(no: number): FoundHandover | undefined {
    const ledger = this.view();
    const online = ledger.receipts.find(receipt => receipt.no === no);
    if (online) return { no, receipt: online, location: 'online' };
    const cold = this.viewCold();
    const archived = cold.handovers.find(item => item.no === no);
    if (archived) {
      return {
        no, receipt: archived.receipt, location: 'archived',
        category: archived.category, status: archived.status, reason: archived.reason,
        archivedAt: archived.movedAt,
      };
    }
    return undefined;
  }

  findDigest(digest: string): FoundHandover | undefined {
    const ledger = this.view();
    const online = ledger.receipts.find(receipt => receipt.digest === digest);
    if (online) return { no: online.no, receipt: online, location: 'online' };
    const cold = this.viewCold();
    const no = cold.digests[digest];
    if (no === undefined) return undefined;
    const archived = cold.handovers.find(item => item.no === no);
    if (!archived) return undefined;
    return {
      no, receipt: archived.receipt, location: 'archived',
      category: archived.category, status: archived.status, reason: archived.reason,
      archivedAt: archived.movedAt,
    };
  }

  /** 回收陈旧回执（委托 retention/reclaim 引擎；延迟加载避免模块循环）。 */
  reclaim(options?: ReclaimOptions): ReclaimReport {
    return (require('./reclaim') as typeof import('./reclaim')).reclaim(this, options);
  }

  previewReclaim(options?: ReclaimOptions): ReclaimPlan {
    return (require('./reclaim') as typeof import('./reclaim')).previewReclaim(this, options);
  }

  /** 按交接编号跨在线/冷档案读取校验依据。 */
  getHandover(no: number): HandoverRecord | undefined {
    return (require('./reclaim') as typeof import('./reclaim')).getHandover(this, no);
  }

  edit<T>(operation: (ledger: Ledger) => Edit<T>): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const marker = this.path + '.lock';
    const fd = lock(marker);
    try {
      const ledger = this.view();
      const edited = operation(ledger);
      if (edited.changed) {
        if (ledger.sequence >= MAX_SEQUENCE) throw new Error('台账序号已耗尽');
        ledger.sequence += 1;
        assertStored(ledger);
        commit(this.path, ledger);
      }
      return edited.result;
    } finally {
      closeSync(fd);
      unlinkSync(marker);
    }
  }

  /** 同时持有在线台账与冷保全档案的同一把事务锁，保证接收与回收互斥。 */
  transaction<T>(operation: (stores: TransactionStores) => TransactionEdit<T>): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const marker = this.path + '.lock';
    const fd = lock(marker);
    try {
      const stores: TransactionStores = { ledger: this.view(), cold: this.viewCold() };
      const edited = operation(stores);
      if (edited.coldChanged && edited.coldFirst) {
        assertCold(stores.cold);
        commitCold(this.coldPath, stores.cold);
      }
      if (edited.changed) {
        if (stores.ledger.sequence >= MAX_SEQUENCE) throw new Error('台账序号已耗尽');
        stores.ledger.sequence += 1;
        assertStored(stores.ledger);
        commit(this.path, stores.ledger);
      }
      if (edited.coldChanged && !edited.coldFirst) {
        assertCold(stores.cold);
        commitCold(this.coldPath, stores.cold);
      }
      return edited.result;
    } finally {
      closeSync(fd);
      unlinkSync(marker);
    }
  }
}
