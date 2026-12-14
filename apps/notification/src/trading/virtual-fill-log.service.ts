import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SecurityIdentityMap } from '@app/market-data';
import { VirtualFillEventEntity } from '@app/shared-data';
import type { VirtualFillEvent, VirtualFillLogPort } from './fill-log.port';
import { liToYuan, yuanToLi } from '@app/strategy';
import { formatShanghaiDateString } from '@app/timezone';

/**
 * 账本持久化端口的 TypeORM 实现（REQ-ADAPT-04：域核心定义、app 层实现）。
 *
 * - append：追加成交事实，unique(alert_event_id) 幂等锚点（REQ-LEDGER-03）——
 *   投递重试 / 幂等重放的重复插入按 no-op 处理（ER_DUP_ENTRY 吞掉）；
 * - loadBySecurity / loadAll：按 id 序加载成交审计记录（REQ-LEDGER-01）。
 * 实时锚点必须为正整数 alertEventId（离线合成键走内存日志，禁入 DB 端口）。
 */
@Injectable()
export class VirtualFillLogService implements VirtualFillLogPort {
  private readonly identityMap: SecurityIdentityMap;

  constructor(
    @InjectRepository(VirtualFillEventEntity)
    private readonly repo: Repository<VirtualFillEventEntity>,
    @Optional() identityMap?: SecurityIdentityMap,
  ) {
    this.identityMap = identityMap ?? new SecurityIdentityMap();
  }

  public getIdentityMap(): SecurityIdentityMap {
    return this.identityMap;
  }

  async append(event: VirtualFillEvent): Promise<void> {
    const alertEventId = Number(event.idempotencyKey);
    if (!Number.isSafeInteger(alertEventId) || alertEventId <= 0) {
      throw new Error(
        `VirtualFillLogService: 实时锚点必须为正整数 alertEventId，收到 "${event.idempotencyKey}"（离线合成键请走内存日志端口）`,
      );
    }
    const securityId =
      typeof event.securityId === 'number' &&
      Number.isSafeInteger(event.securityId) &&
      event.securityId > 0
        ? event.securityId
        : this.identityMap.requireId(event.securityCode);
    this.identityMap.register(securityId, event.securityCode);
    try {
      await this.repo.insert({
        alertEventId: String(alertEventId),
        securityId,
        securityCode: event.securityCode,
        side: event.side,
        quantity: event.quantity,
        price: liToYuan(event.priceLi).toFixed(3),
        fees: event.feesLi.toString(),
        netAmount: event.netAmountLi.toString(),
        tradingDay: event.tradingDay,
        instruction: event.instruction,
      });
    } catch (err) {
      if (isDuplicateEntryError(err)) {
        return; // 幂等重放：同锚点 fill 已存在，不二次回填（REQ-LEDGER-03）
      }
      throw err;
    }
  }

  async loadAll(): Promise<readonly VirtualFillEvent[]> {
    const rows = await this.repo.find({
      select: {
        id: true,
        alertEventId: true,
        securityId: true,
        securityCode: true,
        side: true,
        quantity: true,
        price: true,
        fees: true,
        netAmount: true,
        tradingDay: true,
      },
      order: { id: 'ASC' },
    });
    return rows.map((row) => this.mapRowToEvent(row));
  }

  async loadBySecurity(
    securityId: number,
  ): Promise<readonly VirtualFillEvent[]> {
    const rows = await this.repo.find({
      select: {
        id: true,
        alertEventId: true,
        securityId: true,
        securityCode: true,
        side: true,
        quantity: true,
        price: true,
        fees: true,
        netAmount: true,
        tradingDay: true,
      },
      where: { securityId },
      order: { id: 'ASC' },
    });
    return rows.map((row) => this.mapRowToEvent(row));
  }

  private mapRowToEvent(row: VirtualFillEventEntity): VirtualFillEvent {
    if (row.securityCode) {
      this.identityMap.register(row.securityId, row.securityCode);
    }
    return {
      idempotencyKey: row.alertEventId,
      securityId: row.securityId,
      securityCode: row.securityCode,
      side: row.side,
      quantity: row.quantity,
      priceLi: yuanToLi(Number(row.price)),
      feesLi: BigInt(row.fees),
      netAmountLi: BigInt(row.netAmount),
      tradingDay: normalizeDbTradingDay(row.tradingDay),
      instruction: undefined,
    };
  }

  async loadBySecurityCode(
    securityCode: string,
  ): Promise<readonly VirtualFillEvent[]> {
    const securityId = this.identityMap.requireId(securityCode);
    return this.loadBySecurity(securityId);
  }
}

function isDuplicateEntryError(err: unknown): boolean {
  const code = (err as { code?: string; errno?: number }) ?? {};
  return code.code === 'ER_DUP_ENTRY' || code.errno === 1062;
}

/** 防御性归一化：DB 经 transformer 返回 YYYY-MM-DD，mock/旧行可能是 Date 或 ISO 时间戳。 */
function normalizeDbTradingDay(value: string | Date): string {
  if (value instanceof Date) {
    return formatShanghaiDateString(value);
  }
  return value.includes('T')
    ? formatShanghaiDateString(new Date(value))
    : value;
}
