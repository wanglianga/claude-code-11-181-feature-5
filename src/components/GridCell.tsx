import { memo } from 'react';
import { SLOT_LABEL, type SlotType, type SlotView } from '../core/types';

interface GridCellProps {
  bedId: number;
  day: number;
  closed: boolean;
  todayCol: boolean;
  flash: boolean;
  selectedSlot: SlotType | null;
  observeText: string;
  observeRemote: boolean;
  observeBackfill: boolean;
  delegateText: string;
  delegateRemote: boolean;
  delegateBackfill: boolean;
  actualText: string;
  actualRemote: boolean;
  actualBackfill: boolean;
  onSelect: (bedId: number, day: number, slot: SlotType) => void;
}

const SLOT_DEFS: Array<{
  type: SlotType;
  textKey: 'observeText' | 'delegateText' | 'actualText';
  remoteKey: 'observeRemote' | 'delegateRemote' | 'actualRemote';
  backfillKey: 'observeBackfill' | 'delegateBackfill' | 'actualBackfill';
}> = [
  { type: 'observe', textKey: 'observeText', remoteKey: 'observeRemote', backfillKey: 'observeBackfill' },
  { type: 'delegate', textKey: 'delegateText', remoteKey: 'delegateRemote', backfillKey: 'delegateBackfill' },
  { type: 'actual', textKey: 'actualText', remoteKey: 'actualRemote', backfillKey: 'actualBackfill' },
];

/** 纯原始 props 驱动：浅比较即可命中，键盘移动只重渲染选中前后两个格 */
function GridCellInner(props: GridCellProps) {
  const { bedId, day, closed, todayCol, flash, selectedSlot, onSelect } = props;
  return (
    <div
      className={`cell ${closed ? 'closed' : ''} ${todayCol ? 'today-col' : ''} ${flash ? 'flash' : ''}`}
      data-testid={`cell-${bedId}-${day}`}
    >
      {SLOT_DEFS.map(({ type, textKey, remoteKey, backfillKey }) => {
        const text = props[textKey];
        const selected = selectedSlot === type;
        const classes = [
          'slot-chip',
          type,
          text ? '' : 'empty',
          selected ? 'selected' : '',
          props[remoteKey] ? 'remote' : '',
          props[backfillKey] ? 'backfill' : '',
        ]
          .filter(Boolean)
          .join(' ');
        return (
          <div
            key={type}
            className={classes}
            title={text || `空 · ${SLOT_LABEL[type]}`}
            onClick={() => onSelect(bedId, day, type)}
          >
            <span className="tag">{SLOT_LABEL[type]}</span>
            <span className="txt">{text || '空'}</span>
          </div>
        );
      })}
    </div>
  );
}

const GridCell = memo(GridCellInner);
export default GridCell;

export function slotPrimitives(view: SlotView | null | undefined, tabId: string, day: number) {
  return {
    text: view?.text ?? '',
    remote: !!view && view.source === 'overlay' && view.tabId !== tabId,
    backfill: !!view && view.noteDay != null && view.noteDay !== day,
  };
}
