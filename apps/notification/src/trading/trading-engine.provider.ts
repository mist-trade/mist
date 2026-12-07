import { ConfigService } from '@nestjs/config';
import {
  PortfolioLedger,
  PortfolioSignalGroupSession,
  createEntryAnchorEnvelope,
  encodeStrategySecurityKey,
} from '@app/portfolio-engine';
import {
  yuanToLi,
  type AccountSnapshot,
  type MacroRegimeSnapshot,
  type SignalGroupInput,
  type TradingDecision,
  type TradingPositionState,
} from '@app/strategy';
import { formatShanghaiDateString } from '@app/timezone';

const NOTIFICATION_STRATEGY_ID = 'notification-virtual-ledger';

export interface NotificationTradingEngineOptions {
  /** 是否启用 `SYSTEMIC_CRUNCH` 保护性清仓巡检，默认 `true`。 */
  readonly enableSystemicCrunchSurveillance?: boolean;
}

function isEnteredToday(
  position: TradingPositionState,
  tradingDay: string,
): boolean {
  return (
    position.entryTime !== undefined &&
    formatShanghaiDateString(position.entryTime) === tradingDay
  );
}

/**
 * 线上告警渠道虚拟账本裁决适配器：
 * 底层完全委托 `@app/portfolio-engine`（`PortfolioLedger` + `PortfolioSignalGroupSession`），
 * 从 `AccountSnapshot` 精确水合双层整数厘账本（保留 T+1 冻结与跨标的隔离），
 * 输出与既有交易手册 100% 等价的 `TradingDecision`。
 */
export class NotificationTradingEngine {
  private readonly enableSystemicCrunchSurveillance: boolean;

  constructor(options: NotificationTradingEngineOptions = {}) {
    this.enableSystemicCrunchSurveillance =
      options.enableSystemicCrunchSurveillance !== false;
  }

  async decide(
    group: SignalGroupInput,
    snapshot: AccountSnapshot,
    macroRegime?: MacroRegimeSnapshot,
  ): Promise<TradingDecision> {
    const securityIdByCode = new Map<string, number>([
      [group.securityCode, group.securityId],
    ]);
    const priorPosByCode = new Map<string, TradingPositionState>();
    const settledPositions: TradingPositionState[] = [];
    const frozenPositions: TradingPositionState[] = [];

    let hydrationCostLi = 0n;
    for (const pos of snapshot.positions.values()) {
      if (pos.holdingQuantity <= 0 || pos.costPriceLi <= 0n) {
        continue;
      }
      securityIdByCode.set(pos.securityCode, pos.securityId);
      priorPosByCode.set(pos.securityCode, pos);
      hydrationCostLi +=
        pos.costPriceLi * BigInt(pos.holdingQuantity) +
        (pos.accumulatedBuyFeesLi ?? 0n);
      if (isEnteredToday(pos, snapshot.tradingDay)) {
        frozenPositions.push(pos);
      } else {
        settledPositions.push(pos);
      }
    }

    const baseCashLi = snapshot.cashLi > 0n ? snapshot.cashLi : 0n;
    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: baseCashLi + hydrationCostLi,
    });

    for (const pos of settledPositions) {
      ledger.recordBuyFill({
        strategyId: NOTIFICATION_STRATEGY_ID,
        securityCode: pos.securityCode,
        shares: pos.holdingQuantity,
        priceLi: pos.costPriceLi,
        feesLi: pos.accumulatedBuyFeesLi ?? 0n,
        effectiveTime: pos.entryTime ?? group.effectiveTime,
        entryAnchors: createEntryAnchorEnvelope({
          signalAnchorPriceLi: pos.costPriceLi,
          originPluginId: NOTIFICATION_STRATEGY_ID,
        }),
      });
    }
    if (settledPositions.length > 0) {
      ledger.settleDayClose();
    }

    for (const pos of frozenPositions) {
      ledger.recordBuyFill({
        strategyId: NOTIFICATION_STRATEGY_ID,
        securityCode: pos.securityCode,
        shares: pos.holdingQuantity,
        priceLi: pos.costPriceLi,
        feesLi: pos.accumulatedBuyFeesLi ?? 0n,
        effectiveTime: pos.entryTime ?? group.effectiveTime,
        entryAnchors: createEntryAnchorEnvelope({
          signalAnchorPriceLi: pos.costPriceLi,
          originPluginId: NOTIFICATION_STRATEGY_ID,
        }),
      });
    }

    const session = new PortfolioSignalGroupSession({
      strategyId: NOTIFICATION_STRATEGY_ID,
      ledger,
      enableSystemicCrunchSurveillance: this.enableSystemicCrunchSurveillance,
    });

    const result = await session.decideGroup({
      securityCode: group.securityCode,
      effectiveTime: group.effectiveTime,
      tradingDay: group.tradingDay,
      signals: group.signals,
      ...(macroRegime !== undefined ? { macroRegime } : {}),
    });

    const hadFillOnGroupSecurity =
      result.sellFills.length > 0 || result.buyFills.length > 0;
    const positions = new Map<number, TradingPositionState>();

    for (const [code, physical] of result.ledgerSnapshot.physicalPositions) {
      if (physical.totalShares <= 0) {
        continue;
      }
      const securityId = securityIdByCode.get(code) ?? group.securityId;
      const prior = priorPosByCode.get(code);
      const isTraded = code === group.securityCode && hadFillOnGroupSecurity;
      const logical = result.ledgerSnapshot.logicalPositions.get(
        encodeStrategySecurityKey({
          strategyId: NOTIFICATION_STRATEGY_ID,
          securityCode: code,
        }),
      );
      const entryTime = isTraded ? logical?.openedAt : prior?.entryTime;
      const currentPriceLi = isTraded
        ? physical.lastPriceLi
        : (prior?.currentPriceLi ?? physical.lastPriceLi);
      const realizedPnlLi =
        (prior?.realizedPnlLi ?? 0n) + physical.realizedPnlLi;

      positions.set(securityId, {
        securityId,
        securityCode: code,
        holdingQuantity: physical.totalShares,
        costPriceLi: physical.actualAvgCostLi,
        ...(entryTime !== undefined ? { entryTime } : {}),
        currentPriceLi,
        realizedPnlLi,
        accumulatedBuyFeesLi: physical.accumulatedBuyFeesLi,
      });
    }

    return {
      instructions: result.instructions,
      rejections: result.rejections,
      accountAfter: {
        cashLi: result.ledgerSnapshot.totalPhysicalCashLi,
        positions,
        tradingDay: snapshot.tradingDay,
      },
    };
  }
}

/**
 * 交易层引擎单例装配（design 5.2）：
 * - 实时执行端无硬止损（遵循零死板止损准则）；底层基于 `@app/portfolio-engine`；
 * - SizingStrategy 默认 AllInWithBuffer(0.95)；
 * - 种子资金 env `NOTIFICATION_VIRTUAL_SEED_CAPITAL` 默认 1,000,000 元
 *   （整数厘传入账本 fold，REQ-LEDGER-05）。
 */
export const TRADING_ENGINE = Symbol('TRADING_ENGINE');
export const NOTIFICATION_VIRTUAL_SEED_CAPITAL_LI = Symbol(
  'NOTIFICATION_VIRTUAL_SEED_CAPITAL_LI',
);

export const tradingEngineProvider = {
  provide: TRADING_ENGINE,
  useFactory(): NotificationTradingEngine {
    return new NotificationTradingEngine({
      enableSystemicCrunchSurveillance: true,
    });
  },
};

export const seedCapitalProvider = {
  provide: NOTIFICATION_VIRTUAL_SEED_CAPITAL_LI,
  inject: [ConfigService],
  useFactory(config: ConfigService): bigint {
    const raw = Number(config.get<string>('NOTIFICATION_VIRTUAL_SEED_CAPITAL'));
    const yuan = Number.isFinite(raw) && raw > 0 ? raw : 1_000_000;
    return yuanToLi(yuan);
  },
};
