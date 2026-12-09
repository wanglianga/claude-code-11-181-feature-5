import { SLOT_TYPES, slotKey, type PasteCellPlan, type SlotType } from './types';

/**
 * 解析剪贴板 TSV。
 * 普通文本格写入锚点所在 slot；带「观:/代:/实:」前缀的格可展开成多类位置。
 * rows 映射为连续畦，cols 映射为连续日期，从锚点起向右向下铺开。
 */
export function parseTsv(
  tsv: string,
  anchorBed: number,
  anchorDay: number,
  anchorSlot: SlotType,
  maxBed: number,
  maxDay: number,
): PasteCellPlan[] {
  const lines = tsv.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const plans: PasteCellPlan[] = [];
  const marker: Record<string, SlotType> = { 观: 'observe', 代: 'delegate', 实: 'actual' };

  lines.forEach((line, r) => {
    const bedId = anchorBed + r;
    if (bedId > maxBed) return;
    const cols = line.split('\t');
    cols.forEach((raw, c) => {
      const day = anchorDay + c;
      if (day > maxDay) return;
      const text = raw.trim();
      if (!text) return;
      const expanded = tryExpandMarked(text, marker);
      if (expanded) {
        for (const [slot, t] of expanded) {
          plans.push({ bedId, day, slot, text: t });
        }
      } else {
        plans.push({ bedId, day, slot: anchorSlot, text });
      }
    });
  });

  // 去重：同一位置保留最后一次出现（Excel 粘贴可能含合并重复）
  const last = new Map<string, PasteCellPlan>();
  for (const p of plans) last.set(slotKey(p.bedId, p.day, p.slot), p);
  return [...last.values()];
}

function tryExpandMarked(
  text: string,
  marker: Record<string, SlotType>,
): Array<[SlotType, string]> | null {
  // 形如「观:叶面正常 代:浇水 实:已浇水」
  if (!/[观代实][:：]/.test(text)) return null;
  const out: Array<[SlotType, string]> = [];
  const re = /([观代实])[:：]\s*([^观代实]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const slot = marker[m[1]];
    const t = m[2].trim();
    if (slot && t) out.push([slot, t]);
  }
  return out.length > 0 ? out : null;
}

/** 生成一块 rows×cols 的演示 TSV（用于一键复现粘贴场景） */
export function buildDemoTsv(rows: number, cols: number, seed: number): string {
  const words = ['巡看正常', '补水中', '除草完成', '记录物候', '支架加固', '疏芽', '堆肥覆盖'];
  const lines: string[] = [];
  for (let r = 0; r < rows; r++) {
    const cells: string[] = [];
    for (let c = 0; c < cols; c++) {
      cells.push(words[(r * 7 + c * 3 + seed) % words.length]);
    }
    lines.push(cells.join('\t'));
  }
  return lines.join('\n');
}

export { SLOT_TYPES };
