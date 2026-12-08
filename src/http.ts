import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { statSync } from 'node:fs';
import { InputError, integerIn, isIssuer, LIMITS, validDistrict, WireError } from './model';
import { Journal, ONLINE_LIMIT_BYTES } from './desk/journal';
import { briefing, exportCycle } from './desk/release';
import { receive } from './desk/import';
import {
  getHandover,
  parseReclaimOptions,
  readHandoverBytes,
  reclaim,
  previewReclaim,
} from './desk/reclaim';
import { scanArchive } from './wire/archive';

export interface DeskHTTPOptions {
  directory: string;
  maxUploads?: number;
}

interface Reply {
  status: number;
  body?: unknown;
  bytes?: Buffer;
  disposition?: string;
}

class HTTPError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function parameters(url: URL, supported: ReadonlySet<string>): void {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!supported.has(key) || seen.has(key)) {
      throw new HTTPError(400, '存在重复或未知的查询参数');
    }
    seen.add(key);
  }
}

function minuteParam(url: URL, name: string): number | undefined {
  const value = url.searchParams.get(name);
  if (value === null) return undefined;
  if (!/^[1-9][0-9]{0,9}$/u.test(value) || !integerIn(Number(value), 1, LIMITS.maxMinute)) {
    throw new HTTPError(400, '无效的周期查询分钟');
  }
  return Number(value);
}

function paging(url: URL): { offset: number; limit: number } {
  const offsetText = url.searchParams.get('offset') ?? '0';
  const limitText = url.searchParams.get('limit') ?? '25';
  if (!/^[0-9]{1,6}$/u.test(offsetText) || !/^[0-9]{1,3}$/u.test(limitText)) {
    throw new HTTPError(400, '回执分页参数应为整数');
  }
  const offset = Number(offsetText);
  const limit = Number(limitText);
  if (limit < 1 || limit > 100) {
    throw new HTTPError(400, '每页回执数量应为 1 到 100');
  }
  return { offset, limit };
}

function requireMethod(req: IncomingMessage, method: 'GET' | 'POST'): void {
  if (req.method !== method) throw new HTTPError(405, '此入口不接受该请求方法');
}

function validateEncoding(req: IncomingMessage): void {
  const type = req.headers['content-type']?.split(';', 1)[0]?.trim();
  const encoding = req.headers['content-encoding'];
  if (type !== 'application/octet-stream' || (encoding && encoding !== 'identity')) {
    throw new HTTPError(415, '请发送未经 HTTP 再压缩的归档字节');
  }
  if (req.headers['content-length'] !== undefined) {
    const size = Number(req.headers['content-length']);
    if (!integerIn(size, 0, LIMITS.archiveBytes)) throw new HTTPError(413, '归档长度超过接收预算');
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  validateEncoding(req);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(part)) throw new HTTPError(400, '归档上传需要二进制字节');
    size += part.length;
    if (size > LIMITS.archiveBytes) {
      req.resume();
      throw new HTTPError(413, '归档长度超过接收预算');
    }
    parts.push(part);
  }
  if (size === 0) throw new HTTPError(400, '归档为空');
  return Buffer.concat(parts, size);
}

function receipts(url: URL, journal: Journal, defaultLocation: 'online' | 'archived' | 'all' = 'online'): Reply {
  parameters(url, new Set(['district', 'digest', 'state', 'offset', 'limit', 'no', 'handoverNo', 'location', 'category']));
  const district = url.searchParams.get('district');
  const digest = url.searchParams.get('digest');
  const state = url.searchParams.get('state');
  const noText = url.searchParams.get('no') ?? url.searchParams.get('handoverNo');
  if ((district !== null && !validDistrict(district)) || (digest !== null && !/^[0-9a-f]{64}$/u.test(digest))) {
    throw new HTTPError(400, '区段或归档指纹无效');
  }
  if (state !== null && state !== 'committed' && state !== 'blocked') {
    throw new HTTPError(400, '回执状态无效');
  }
  let handoverNo: number | undefined;
  if (noText !== null) {
    if (!/^[1-9][0-9]{0,9}$/u.test(noText)) throw new HTTPError(400, '交接编号应为正整数');
    handoverNo = Number(noText);
  }
  const { offset, limit } = paging(url);
  const snapshot = journal.view();
  const cold = journal.viewCold();
  // 默认只列在线回执；按交接编号精确回查时跨在线与冷档案，除非显式指定 location。
  const locationParam = url.searchParams.get('location');
  const location = locationParam ?? (handoverNo !== undefined ? 'all' : defaultLocation);
  if (location !== 'online' && location !== 'archived' && location !== 'all') {
    throw new HTTPError(400, '回执位置应为 online、archived 或 all');
  }

  // 指纹精确回查时跨在线/冷档案：回收后的回执仍可按指纹找到保全记录。
  if (digest !== null && location === 'online') {
    const found = journal.findDigest(digest);
    const matchesFilters = found
      && (district === null || found.receipt.district === district)
      && (state === null || found.receipt.state === state);
    if (found && matchesFilters) {
      const item = found.location === 'archived'
        ? { ...found.receipt, location: 'archived', category: found.category, status: found.status, archivedAt: found.archivedAt }
        : found.receipt;
      return {
        status: 200,
        body: { sequence: snapshot.sequence, total: 1, nextOffset: null, items: [item] },
      };
    }
  }

  type Listed = Record<string, unknown> & { no: number };
  let matching: Listed[];
  if (location === 'archived') {
    matching = cold.handovers.map(item => ({
      ...item.receipt,
      location: 'archived' as const,
      category: item.category,
      status: item.status,
      reason: item.reason,
      archivedAt: item.movedAt,
    }));
  } else if (location === 'all') {
    const online = snapshot.receipts.map(receipt => ({ ...receipt, location: 'online' as const }));
    const archived = cold.handovers.map(item => ({
      ...item.receipt,
      location: 'archived' as const,
      category: item.category,
      status: item.status,
      archivedAt: item.movedAt,
    }));
    matching = [...online, ...archived].sort((a, b) => b.no - a.no);
  } else {
    matching = snapshot.receipts.map(receipt => ({ ...receipt, location: 'online' as const })).reverse();
  }
  matching = matching.filter(receipt => (district === null || receipt.district === district)
    && (digest === null || receipt.digest === digest)
    && (state === null || receipt.state === state)
    && (handoverNo === undefined || receipt.no === handoverNo));
  if (location === 'archived') matching.sort((a, b) => b.no - a.no);
  const page = matching.slice(offset, offset + limit);
  return {
    status: 200,
    body: {
      sequence: snapshot.sequence,
      handoverSeq: snapshot.handoverSeq,
      archivedTotal: cold.handovers.length,
      total: matching.length,
      nextOffset: offset + page.length < matching.length ? offset + page.length : null,
      items: page,
    },
  };
}

function routeHandover(url: URL, journal: Journal, noText: string, archive: boolean): Reply {
  if (!/^[1-9][0-9]{0,9}$/u.test(noText)) throw new HTTPError(400, '交接编号应为正整数');
  const no = Number(noText);
  const record = getHandover(journal, no);
  if (!record) throw new HTTPError(404, '没有此交接编号的回执');
  if (archive) {
    const bytes = readHandoverBytes(journal, no);
    return {
      status: 200,
      bytes,
      disposition: 'attachment; filename="handover-' + no + '-' + record.receipt.digest.slice(0, 8) + '.iced"',
    };
  }
  return { status: 200, body: record };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(part)) throw new HTTPError(400, '回收请求需要 JSON 正文');
    size += part.length;
    if (size > 256 * 1024) throw new HTTPError(413, '回收参数过大');
    parts.push(part);
  }
  if (!parts.length) return {};
  try {
    return JSON.parse(Buffer.concat(parts, size).toString('utf8'));
  } catch {
    throw new HTTPError(400, '回收请求正文不是有效 JSON');
  }
}

function reclaimOptionsFromUrl(url: URL): ReturnType<typeof parseReclaimOptions> {
  return parseReclaimOptions({
    dryRun: url.searchParams.get('dryRun') === '1' || url.searchParams.get('dryRun') === 'true',
    before: url.searchParams.get('before') ?? undefined,
    minAgeHours: url.searchParams.get('hours') ? Number(url.searchParams.get('hours')) : undefined,
    categories: url.searchParams.get('categories')?.split(',').filter(Boolean),
    numbers: url.searchParams.get('numbers')?.split(',').filter(Boolean).map(Number),
    includeProtected: url.searchParams.get('includeProtected') === '1' || url.searchParams.get('includeProtected') === 'true',
  });
}

async function routeReclaim(req: IncomingMessage, url: URL, journal: Journal): Promise<Reply> {
  if (req.method === 'GET') {
    return { status: 200, body: previewReclaim(journal, reclaimOptionsFromUrl(url)) };
  }
  requireMethod(req, 'POST');
  const body = await readJsonBody(req);
  const options = parseReclaimOptions(body);
  if (options.dryRun) return { status: 200, body: previewReclaim(journal, options) };
  const report = reclaim(journal, options);
  return { status: 200, body: report };
}

function routeBrief(url: URL, journal: Journal, district: string): Reply {
  parameters(url, new Set(['cycle']));
  const info = briefing(journal, district, minuteParam(url, 'cycle'));
  if (!info) throw new HTTPError(404, '找不到可查询的区段周期');
  return { status: 200, body: info };
}

function routeExport(url: URL, journal: Journal, district: string): Reply {
  parameters(url, new Set(['issuer', 'cycle']));
  const issuer = url.searchParams.get('issuer');
  if (!isIssuer(issuer)) throw new HTTPError(400, '交接来源无效');
  const cycle = minuteParam(url, 'cycle');
  const bytes = exportCycle(journal, district, issuer, cycle);
  return {
    status: 200,
    bytes,
    disposition: 'attachment; filename="' + district + '-' + issuer + '.iced"',
  };
}

function views(req: IncomingMessage, url: URL, journal: Journal): Reply {
  requireMethod(req, 'GET');
  if (url.pathname === '/' || url.pathname === '/health') {
    parameters(url, new Set());
    let onlineBytes = 0;
    try {
      onlineBytes = statSync(journal.path).size;
    } catch {
      onlineBytes = 0;
    }
    const snapshot = journal.view();
    return {
      status: 200,
      body: {
        service: '海冰交接台',
        status: 'running',
        onlineBytes,
        onlineLimitBytes: ONLINE_LIMIT_BYTES,
        receipts: snapshot.receipts.length,
        handoverSeq: snapshot.handoverSeq,
        archivedHandovers: journal.viewCold().handovers.length,
      },
    };
  }
  if (url.pathname === '/receipts') return receipts(url, journal);
  if (url.pathname === '/handovers') return receipts(url, journal, 'all');
  const handover = /^\/handovers\/([1-9][0-9]{0,9})(\/archive)?$/u.exec(url.pathname);
  if (handover) return routeHandover(url, journal, handover[1], handover[2] === '/archive');
  const provenancePath = /^\/provenance\/([1-9][0-9]{0,9})$/u.exec(url.pathname);
  if (provenancePath) return routeHandover(url, journal, provenancePath[1], false);
  const receiptByNo = /^\/receipts\/([1-9][0-9]{0,9})$/u.exec(url.pathname);
  if (receiptByNo) return routeHandover(url, journal, receiptByNo[1], false);
  const path = /^\/districts\/([A-Z][A-Z0-9-]{1,23})\/(brief|archive)$/u.exec(url.pathname);
  if (path?.[2] === 'brief') return routeBrief(url, journal, path[1]);
  if (path?.[2] === 'archive') return routeExport(url, journal, path[1]);
  throw new HTTPError(404, '没有此入口');
}

async function upload(req: IncomingMessage, url: URL, journal: Journal): Promise<Reply> {
  requireMethod(req, 'POST');
  parameters(url, new Set());
  const bytes = await readBody(req);
  if (url.pathname === '/inspect') {
    const scan = scanArchive(bytes);
    return {
      status: scan.issues.some(issue => issue.terminal) ? 422 : 200,
      body: {
        manifest: scan.manifest,
        digest: scan.digest,
        issues: scan.issues,
        footprint: scan.footprint,
        entries: scan.entries.map(item => ({
          frame: item.frame, offset: item.offset, key: item.item.key, type: item.item.value.kind,
        })),
      },
    };
  }
  const outcome = receive(journal, bytes);
  if (outcome.state === 'space') {
    return { status: 507, body: outcome };
  }
  const invalid = outcome.state === 'invalid' || outcome.state === 'blocked';
  return {
    status: invalid ? 422 : outcome.state === 'duplicate' ? 200 : 201,
    body: outcome,
  };
}

function describeError(error: unknown): Reply {
  if (error instanceof HTTPError) return { status: error.status, body: { message: error.message } };
  if (error instanceof WireError || error instanceof InputError) {
    return { status: 422, body: { message: error.message } };
  }
  if (error instanceof Error && error.message.startsWith('另一接收事务')) {
    return { status: 409, body: { message: error.message } };
  }
  return { status: 500, body: { message: '交接台暂时无法完成该操作' } };
}

function send(response: ServerResponse, reply: Reply): void {
  const output = reply.bytes ?? Buffer.from(JSON.stringify(reply.body) + '\n', 'utf8');
  const headers: Record<string, string | number> = {
    'content-type': reply.bytes ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'content-length': output.byteLength,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (reply.disposition) headers['content-disposition'] = reply.disposition;
  response.writeHead(reply.status, headers);
  response.end(output);
}

export function createDeskServer(options: DeskHTTPOptions): Server {
  const maximum = options.maxUploads ?? 3;
  if (!integerIn(maximum, 1, 12)) throw new RangeError('并发上传容量应为 1 到 12');
  const journal = new Journal(options.directory);
  let uploads = 0;
  async function handle(request: IncomingMessage): Promise<Reply> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/reclaim' || url.pathname === '/compact') {
      return routeReclaim(request, url, journal);
    }
    if (url.pathname !== '/archive' && url.pathname !== '/inspect') return views(request, url, journal);
    validateEncoding(request);
    if (uploads >= maximum) {
      request.resume();
      throw new HTTPError(503, '归档接收繁忙，请稍后重试');
    }
    uploads += 1;
    try {
      return await upload(request, url, journal);
    } finally {
      uploads -= 1;
    }
  }
  const server = createServer({
    requestTimeout: 15000, keepAliveTimeout: 3500, maxHeaderSize: 8192,
  }, (request, response) => {
    void handle(request).catch(describeError).then(reply => {
      if (!response.destroyed) send(response, reply);
    });
  });
  server.headersTimeout = 10000;
  return server;
}

if (require.main === module) {
  const raw = process.env.PORT ?? '4175';
  const port = /^[0-9]+$/u.test(raw) ? Number(raw) : NaN;
  if (!integerIn(port, 0, 65535)) {
    process.stderr.write('端口无效\n');
    process.exitCode = 2;
  } else {
    const server = createDeskServer({ directory: process.env.ICE_DESK_DIRECTORY ?? './desk-data' });
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address !== 'string') {
        process.stdout.write('海冰交接台监听 127.0.0.1:' + address.port + '\n');
      }
    });
    process.on('SIGTERM', () => server.close());
    process.on('SIGINT', () => server.close());
  }
}

