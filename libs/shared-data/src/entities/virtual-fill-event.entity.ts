import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  type ValueTransformer,
} from 'typeorm';

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 组合归属默认值（migration 043）；存量 virtual_fill_events 行回填该值。 */
export const DEFAULT_VIRTUAL_FILL_PORTFOLIO_ID = 'default' as const;

/**
 * Date -> 上海交易日 YYYY-MM-DD。
 * 用 UTC getter 拼装而非 toISOString().slice(0, 10)：后者会读出 UTC 自然日，
 * 对 16:00Z（北京次日 00:00）会少一天，且被全仓时区边界门禁禁止。
 */
function toShanghaiYmd(value: Date): string {
  const shifted = new Date(value.getTime() + SHANGHAI_OFFSET_MS);
  const year = shifted.getUTCFullYear().toString().padStart(4, '0');
  const month = (shifted.getUTCMonth() + 1).toString().padStart(2, '0');
  const day = shifted.getUTCDate().toString().padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 兼容 MySQL DATE 读出的 Date、ISO 时间戳字符串与已是 YYYY-MM-DD 的字符串。 */
export function normalizeVirtualFillTradingDay(value: string | Date): string {
  if (value instanceof Date) {
    return toShanghaiYmd(value);
  }
  return value.includes('T') ? toShanghaiYmd(new Date(value)) : value;
}

export const virtualFillTradingDayTransformer: ValueTransformer = {
  from(value: unknown): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string' || value instanceof Date) {
      return normalizeVirtualFillTradingDay(value);
    }
    return value;
  },
  to(value: unknown): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string' || value instanceof Date) {
      return normalizeVirtualFillTradingDay(value);
    }
    return value;
  },
};

/**
 * 交易层事件溯源虚拟账本（REQ-LEDGER-01/03，migration 037）。
 *
 * 追加日志即单一事实源：账户快照 = fold(事件)。金额列 BIGINT 厘
 * （1 元 = 1000 厘，REQ-ENGINE-07）；price DECIMAL(10,3) 为元（A 股 ≤3 位
 * 小数精确）。unique(alert_event_id) 幂等锚点：同一告警事件至多一条 fill。
 * 域内幂等键为字符串（实时 = alertEventId 字符串化）；本表仅承载实时路径。
 */
@Entity({ name: 'virtual_fill_events' })
@Index('uq_virtual_fill_events_alert_event_id', ['alertEventId'], {
  unique: true,
})
@Index('idx_virtual_fill_events_security_day', ['securityId', 'tradingDay'])
@Index('idx_virtual_fill_events_portfolio_day', [
  'portfolioId',
  'tradingDay',
  'id',
])
export class VirtualFillEventEntity {
  @PrimaryGeneratedColumn({ type: 'bigint' })
  id!: string;

  @Column({ name: 'alert_event_id', type: 'bigint' })
  alertEventId!: string;

  /** 组合归属（migration 043）；存量行回填 'default'。 */
  @Column({
    name: 'portfolio_id',
    type: 'varchar',
    length: 64,
    default: DEFAULT_VIRTUAL_FILL_PORTFOLIO_ID,
  })
  portfolioId!: string;

  /** 产出该成交的策略归属（migration 043）；存量行回填 ''。 */
  @Column({ name: 'strategy_id', type: 'varchar', length: 128, default: '' })
  strategyId!: string;

  @Column({ name: 'security_id', type: 'int' })
  securityId!: number;

  @Column({ name: 'security_code', type: 'varchar', length: 32 })
  securityCode!: string;

  @Column({ type: 'enum', enum: ['BUY', 'SELL'] })
  side!: 'BUY' | 'SELL';

  @Column({ type: 'int' })
  quantity!: number;

  /** 成交价（元，DECIMAL(10,3)） */
  @Column({ type: 'decimal', precision: 10, scale: 3 })
  price!: string;

  /** 规费合计（整数厘） */
  @Column({ type: 'bigint' })
  fees!: string;

  /** 带符号净额（买入为负、卖出为正，整数厘） */
  @Column({ name: 'net_amount', type: 'bigint' })
  netAmount!: string;

  /** 交易日至（YYYY-MM-DD，T+1 判定与巡检依据） */
  @Column({
    name: 'trading_day',
    type: 'date',
    transformer: virtualFillTradingDayTransformer,
  })
  tradingDay!: string;

  /** 产出该成交的指令审计快照（可选；json 列以 unknown 承载，读侧自行收窄） */
  @Column({ type: 'json', nullable: true })
  instruction?: unknown;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
