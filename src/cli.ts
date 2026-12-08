import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { InputError, isIssuer, LIMITS } from './model';
import { Journal } from './desk/journal';
import { receive } from './desk/import';
import { briefing, exportCycle } from './desk/release';
import { compareCycles } from './desk/delta';
import {
  getHandover,
  noticeProvenance,
  parseReclaimOptions,
  readHandoverBytes,
  reclaim,
  previewReclaim,
} from './desk/reclaim';
import { handover } from './fixtures';
import { scanArchive } from './wire/archive';

const usage = [
  '海冰交接台',
  'fixture OUT                  写入一组离线示例归档',
  'inspect FILE                 查看清单、有效记录及记录错误',
  'receive DESK FILE            接收归档并产生回执',
  'brief DESK DISTRICT [MINUTE]  查询指定或最近周期的航迹通告',
  'export DESK DISTRICT ISSUER OUT [MINUTE]  输出单一来源归档',
  'compare DESK DISTRICT FROM TO 比较交接周期及冰量变化',
  'receipts DESK                查看在线已处理的归档回执',
  'reclaim DESK [选项]          回收陈旧回执到保全档案并报告可清理范围',
  '  --dry-run                  只规划不落地',
  '  --hours N                  只回收早于 N 小时前的回执',
  '  --before ISO-时间           只回收该时刻之前的回执',
  '  --categories a,b,c         限定 bad-packet,expired,stale,protected',
  '  --numbers 1,2,3            显式回收指定交接编号',
  '  --include-protected        允许回收仍支撑在用通告的交接',
  '  --target-bytes N           规划到在线台账不超过 N 字节',
  'compact DESK [选项]          reclaim 的别名',
  'handover DESK NO             按交接编号查原始校验依据（在线/保全）',
  'provenance DESK DISTRICT [ADVISORY-KEY] [MINUTE]  查在用通告的交接出处链',
  'handover-archive DESK NO OUT 读回保全的原始交接归档字节',
].join('\n');

export function readArchive(path: string): Buffer {
  const descriptor = openSync(path, 'r');
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > LIMITS.archiveBytes) {
      throw new InputError('归档应是预算以内的普通文件');
    }
    const bytes = readFileSync(descriptor);
    if (bytes.length > LIMITS.archiveBytes) throw new InputError('归档读取后超出预算');
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function expect(args: string[], minimum: number, maximum = minimum): void {
  if (args.length < minimum || args.length > maximum || args.some(value => value.length === 0)) {
    throw new InputError('命令参数数量无效，请查看帮助');
  }
}

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token.startsWith('--')) {
      const inline = token.slice(2).split('=', 2);
      const name = inline[0];
      if (inline.length === 2) {
        flags[name] = inline[1];
      } else if (index + 1 < args.length && !args[index + 1].startsWith('--')) {
        flags[name] = args[index + 1];
        index += 1;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
}

function flagNumberList(value: string | undefined): number[] | undefined {
  if (value === undefined) return undefined;
  const numbers = value.split(',').map(part => Number(part.trim())).filter(n => Number.isInteger(n) && n > 0);
  return numbers.length ? numbers : undefined;
}

function reclaimOptionsFromFlags(flags: Record<string, string | boolean>) {
  return parseReclaimOptions({
    dryRun: flags['dry-run'] === true || flagString(flags, 'dry-run') === 'true',
    before: flagString(flags, 'before'),
    minAgeHours: flagString(flags, 'hours') ? Number(flagString(flags, 'hours')) : undefined,
    categories: flagString(flags, 'categories')?.split(',').map(part => part.trim()).filter(Boolean),
    numbers: flagNumberList(flagString(flags, 'numbers')),
    includeProtected: flags['include-protected'] === true || flagString(flags, 'include-protected') === 'true',
    targetBytes: flagString(flags, 'target-bytes') ? Number(flagString(flags, 'target-bytes')) : undefined,
  });
}

function print(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

export function run(args: string[]): number {
  const [command, ...values] = args;
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(usage + '\n');
    return 0;
  }
  switch (command) {
    case 'fixture': {
      expect(values, 1);
      mkdirSync(values[0], { recursive: true });
      const written: string[] = [];
      for (const item of handover()) {
        const path = join(values[0], item.name);
        writeFileSync(path, item.bytes, { flag: 'wx' });
        written.push(path);
      }
      print({ files: written });
      return 0;
    }
    case 'inspect': {
      expect(values, 1);
      const scan = scanArchive(readArchive(values[0]));
      print({
        manifest: scan.manifest, digest: scan.digest, footprint: scan.footprint,
        frames: scan.entries.map(({ item, frame, offset }) => ({ kind: item.value.kind, key: item.key, frame, offset })),
        checks: scan.frameChecks.map(check => ({
          frame: check.frame, key: check.key, code: check.issueCode, crcOk: check.crcOk, accepted: check.accepted,
        })),
        issues: scan.issues,
      });
      return scan.issues.some(issue => issue.terminal) ? 2 : 0;
    }
    case 'receive': {
      expect(values, 2);
      const result = receive(new Journal(values[0]), readArchive(values[1]));
      print(result);
      if (result.state === 'invalid' || result.state === 'blocked') return 2;
      if (result.state === 'space') return 3;
      return 0;
    }
    case 'brief': {
      expect(values, 2, 3);
      const result = briefing(new Journal(values[0]), values[1], values[2] === undefined ? undefined : Number(values[2]));
      print(result ?? { district: values[1], message: '没有已接收周期' });
      return result ? 0 : 3;
    }
    case 'export': {
      expect(values, 4, 5);
      const [desk, district, source, output, minute] = values;
      if (!isIssuer(source)) throw new InputError('交接来源类型无效');
      const bytes = exportCycle(new Journal(desk), district, source, minute === undefined ? undefined : Number(minute));
      writeFileSync(output, bytes, { flag: 'wx' });
      print({ path: output, bytes: bytes.length });
      return 0;
    }
    case 'compare':
      expect(values, 4);
      print(compareCycles(new Journal(values[0]), values[1], Number(values[2]), Number(values[3])));
      return 0;
    case 'receipts':
      expect(values, 1);
      print(new Journal(values[0]).view().receipts);
      return 0;
    case 'reclaim':
    case 'compact': {
      const parsed = parseArgs(values);
      expect(parsed.positional, 1);
      const journal = new Journal(parsed.positional[0]);
      const options = reclaimOptionsFromFlags(parsed.flags);
      if (options.dryRun) {
        print(previewReclaim(journal, options));
      } else {
        print(reclaim(journal, options));
      }
      return 0;
    }
    case 'handover': {
      expect(values, 2);
      const record = getHandover(new Journal(values[0]), Number(values[1]));
      print(record ?? { no: Number(values[1]), message: '没有此交接编号的回执' });
      return record ? 0 : 3;
    }
    case 'provenance': {
      expect(values, 2, 4);
      const result = noticeProvenance(
        new Journal(values[0]), values[1],
        values[2] === undefined ? undefined : Number(values[2]),
        values[3] === undefined ? undefined : Number(values[3]),
      );
      print(result ?? { district: values[1], message: '找不到在用通告或其出处链' });
      return result ? 0 : 3;
    }
    case 'handover-archive': {
      expect(values, 3);
      const [desk, noText, output] = values;
      const no = Number(noText);
      const bytes = readHandoverBytes(new Journal(desk), no);
      writeFileSync(output, bytes, { flag: 'wx' });
      const record = getHandover(new Journal(desk), no);
      print({ path: output, bytes: bytes.length, digest: record?.receipt.digest, verified: record?.verification.verified });
      return 0;
    }
    default:
      throw new InputError('命令无效，请查看帮助');
  }
}

if (require.main === module) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(message + '\n');
    process.exitCode = 2;
  }
}
