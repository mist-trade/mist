import {
  ORDER_SIDES,
  calculateExecutionFeesLi,
  type FeeConfigLi,
  type Li,
} from '@app/strategy';
import {
  DEFAULT_NETTING_MODE,
  assertValidSecurityCode,
  assertValidStrategyId,
  assertValidStrategySecurityKey,
  decodeStrategySecurityKey,
  encodeStrategySecurityKey,
  type EntryAnchorEnvelope,
  type LogicalPositionState,
  type NettingMode,
  type PhysicalPositionState,
  type PortfolioLedgerSnapshot,
  type PositionLifecycleState,
  type SecurityCode,
  type StrategyId,
  type StrategyPositionView,
  type StrategySecurityKey,
} from '../contracts/types';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';
import {
  LedgerInvariantViolationError,
  PortfolioLedgerError,
} from '../portfolio-engine.errors';
import {
  SHARED_CASH_POOL_KEY,
  type BuyFillInput,
  type BuyFillReceipt,
  type InternalNettingReceipt,
  type InternalNettingTransferInput,
  type LedgerCashPoolMode,
  type OrderRejectionInput,
  type PortfolioLedgerCheckpoint,
  type PortfolioLedgerOptions,
  type PortfolioLedgerRestoreOptions,
  type SellFillInput,
  type SellFillReceipt,
  type StrategyCashTransferInput,
} from './ledger.types';
import {
  CASH_POOL_MODE,
  JS_TYPEOF,
  LEDGER_ERROR_CODE,
  LEDGER_FIELD_NAME,
  NETTING_MODE,
  POSITION_LIFECYCLE,
} from '../contracts/domain.constants';

interface MutableLogicalPosition {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  lifecycleState: PositionLifecycleState;
  shares: number;
  virtualT1FrozenShares: number;
  entryAnchors?: EntryAnchorEnvelope;
  openedAt?: Date;
  lastUpdatedAt?: Date;
  lastRejectionReason?: string;
}

interface MutablePhysicalPosition {
  readonly securityCode: SecurityCode;
  totalShares: number;
  sellableShares: number;
  actualAvgCostLi: Li;
  accumulatedBuyFeesLi: Li;
  realizedPnlLi: Li;
  lastPriceLi: Li;
}

function assertValidDate(value: unknown, field: string): asserts value is Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new PortfolioLedgerError(
      'INVALID_TIMESTAMP',
      `${field} must be a valid Date`,
    );
  }
}

function assertPositiveSafeInteger(
  value: unknown,
  field: string,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new PortfolioLedgerError(
      'INVALID_QUANTITY',
      `${field} must be a positive safe integer, got ${String(value)}`,
    );
  }
}

function assertNonNegativeSafeInteger(
  value: unknown,
  field: string,
): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new LedgerInvariantViolationError(
      `${field} must be a non-negative safe integer, got ${String(value)}`,
    );
  }
}

function assertPositiveLi(value: unknown, field: string): asserts value is Li {
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new PortfolioLedgerError(
      'INVALID_PRICE',
      `${field} must be a positive bigint (Li), got ${typeof value === 'bigint' ? `${value}n` : String(value)}`,
    );
  }
}

function assertNonNegativeLi(
  value: unknown,
  field: string,
  code: 'INVALID_FEES' | 'INVALID_LEDGER_CONFIG' | 'LEDGER_INVARIANT_VIOLATION',
): asserts value is Li {
  if (typeof value !== 'bigint' || value < 0n) {
    if (code === LEDGER_ERROR_CODE.INVARIANT_VIOLATION) {
      throw new LedgerInvariantViolationError(
        `${field} must be a non-negative bigint (Li), got ${typeof value === 'bigint' ? `${value}n` : String(value)}`,
      );
    }
    throw new PortfolioLedgerError(
      code,
      `${field} must be a non-negative bigint (Li), got ${typeof value === 'bigint' ? `${value}n` : String(value)}`,
    );
  }
}

function cloneDate(value: Date | undefined): Date | undefined {
  return value !== undefined ? new Date(value.getTime()) : undefined;
}

function freezeLogicalPosition(
  pos: MutableLogicalPosition | LogicalPositionState,
): LogicalPositionState {
  return Object.freeze({
    strategyId: pos.strategyId,
    securityCode: pos.securityCode,
    lifecycleState: pos.lifecycleState,
    shares: pos.shares,
    virtualT1FrozenShares: pos.virtualT1FrozenShares,
    ...(pos.entryAnchors !== undefined
      ? { entryAnchors: pos.entryAnchors }
      : {}),
    ...(pos.openedAt !== undefined
      ? { openedAt: cloneDate(pos.openedAt) }
      : {}),
    ...(pos.lastUpdatedAt !== undefined
      ? { lastUpdatedAt: cloneDate(pos.lastUpdatedAt) }
      : {}),
    ...(pos.lastRejectionReason !== undefined
      ? { lastRejectionReason: pos.lastRejectionReason }
      : {}),
  });
}

function freezePhysicalPosition(
  pos: MutablePhysicalPosition | PhysicalPositionState,
): PhysicalPositionState {
  return Object.freeze({
    securityCode: pos.securityCode,
    totalShares: pos.totalShares,
    sellableShares: pos.sellableShares,
    actualAvgCostLi: pos.actualAvgCostLi,
    accumulatedBuyFeesLi: pos.accumulatedBuyFeesLi,
    realizedPnlLi: pos.realizedPnlLi,
    lastPriceLi: pos.lastPriceLi,
  });
}

function toMutableLogicalPosition(
  pos: LogicalPositionState,
): MutableLogicalPosition {
  return {
    strategyId: pos.strategyId,
    securityCode: pos.securityCode,
    lifecycleState: pos.lifecycleState,
    shares: pos.shares,
    virtualT1FrozenShares: pos.virtualT1FrozenShares,
    ...(pos.entryAnchors !== undefined
      ? { entryAnchors: createEntryAnchorEnvelope(pos.entryAnchors) }
      : {}),
    ...(pos.openedAt !== undefined
      ? { openedAt: cloneDate(pos.openedAt) }
      : {}),
    ...(pos.lastUpdatedAt !== undefined
      ? { lastUpdatedAt: cloneDate(pos.lastUpdatedAt) }
      : {}),
    ...(pos.lastRejectionReason !== undefined
      ? { lastRejectionReason: pos.lastRejectionReason }
      : {}),
  };
}

function toMutablePhysicalPosition(
  pos: PhysicalPositionState,
): MutablePhysicalPosition {
  return {
    securityCode: pos.securityCode,
    totalShares: pos.totalShares,
    sellableShares: pos.sellableShares,
    actualAvgCostLi: pos.actualAvgCostLi,
    accumulatedBuyFeesLi: pos.accumulatedBuyFeesLi,
    realizedPnlLi: pos.realizedPnlLi,
    lastPriceLi: pos.lastPriceLi,
  };
}

function validateConservationInvariants(params: {
  readonly totalPhysicalCashLi: Li;
  readonly availableCashByStrategyLi: ReadonlyMap<StrategyId, Li>;
  readonly logicalPositions: ReadonlyMap<string, LogicalPositionState>;
  readonly physicalPositions: ReadonlyMap<SecurityCode, PhysicalPositionState>;
}): void {
  const {
    totalPhysicalCashLi,
    availableCashByStrategyLi,
    logicalPositions,
    physicalPositions,
  } = params;

  assertNonNegativeLi(
    totalPhysicalCashLi,
    LEDGER_FIELD_NAME.TOTAL_PHYSICAL_CASH_LI,
    LEDGER_ERROR_CODE.INVARIANT_VIOLATION,
  );

  let sumStrategyCashLi = 0n;
  for (const [strategyId, cashLi] of availableCashByStrategyLi) {
    assertValidStrategyId(strategyId);
    assertNonNegativeLi(
      cashLi,
      `availableCashByStrategyLi[${strategyId}]`,
      LEDGER_ERROR_CODE.INVARIANT_VIOLATION,
    );
    sumStrategyCashLi += cashLi;
  }

  if (sumStrategyCashLi !== totalPhysicalCashLi) {
    throw new LedgerInvariantViolationError(
      `Cash conservation violated: sum(availableCashByStrategyLi)=${sumStrategyCashLi}n !== totalPhysicalCashLi=${totalPhysicalCashLi}n`,
    );
  }

  const logicalSharesByCode = new Map<SecurityCode, number>();
  const logicalSellableByCode = new Map<SecurityCode, number>();

  for (const [encodedKey, logical] of logicalPositions) {
    const decoded = decodeStrategySecurityKey(encodedKey);
    if (
      decoded.strategyId !== logical.strategyId ||
      decoded.securityCode !== logical.securityCode
    ) {
      throw new LedgerInvariantViolationError(
        `Logical key mismatch: mapKey=${encodedKey}, entry=(${logical.strategyId}, ${logical.securityCode})`,
      );
    }

    assertNonNegativeSafeInteger(
      logical.shares,
      `logical[${encodedKey}].shares`,
    );
    assertNonNegativeSafeInteger(
      logical.virtualT1FrozenShares,
      `logical[${encodedKey}].virtualT1FrozenShares`,
    );

    if (logical.virtualT1FrozenShares > logical.shares) {
      throw new LedgerInvariantViolationError(
        `Logical T+1 invariant violated for ${encodedKey}: virtualT1FrozenShares=${logical.virtualT1FrozenShares} > shares=${logical.shares}`,
      );
    }

    if (logical.lifecycleState === POSITION_LIFECYCLE.OPENED) {
      if (logical.shares <= 0) {
        throw new LedgerInvariantViolationError(
          `OPENED logical position ${encodedKey} must have positive shares, got ${logical.shares}`,
        );
      }
      if (logical.entryAnchors === undefined) {
        throw new LedgerInvariantViolationError(
          `OPENED logical position ${encodedKey} must have entryAnchors`,
        );
      }
    } else if (
      logical.lifecycleState === POSITION_LIFECYCLE.CLOSED ||
      logical.lifecycleState === POSITION_LIFECYCLE.REJECTED
    ) {
      if (logical.shares !== 0 || logical.virtualT1FrozenShares !== 0) {
        throw new LedgerInvariantViolationError(
          `${logical.lifecycleState} logical position ${encodedKey} must have 0 shares and 0 frozen shares`,
        );
      }
      if (logical.entryAnchors !== undefined) {
        throw new LedgerInvariantViolationError(
          `${logical.lifecycleState} logical position ${encodedKey} must not retain active entryAnchors`,
        );
      }
    } else {
      throw new LedgerInvariantViolationError(
        `Invalid logical lifecycleState for ${encodedKey}: ${String(logical.lifecycleState)}`,
      );
    }

    logicalSharesByCode.set(
      logical.securityCode,
      (logicalSharesByCode.get(logical.securityCode) ?? 0) + logical.shares,
    );
    logicalSellableByCode.set(
      logical.securityCode,
      (logicalSellableByCode.get(logical.securityCode) ?? 0) +
        (logical.shares - logical.virtualT1FrozenShares),
    );
  }

  const allCodes = new Set<SecurityCode>([
    ...logicalSharesByCode.keys(),
    ...physicalPositions.keys(),
  ]);

  for (const code of allCodes) {
    assertValidSecurityCode(code);
    const logicalSum = logicalSharesByCode.get(code) ?? 0;
    const logicalSellableSum = logicalSellableByCode.get(code) ?? 0;
    const physical = physicalPositions.get(code);

    const physicalTotal = physical?.totalShares ?? 0;
    const physicalSellable = physical?.sellableShares ?? 0;

    if (physical !== undefined) {
      if (physical.securityCode !== code) {
        throw new LedgerInvariantViolationError(
          `Physical key mismatch: mapKey=${code}, entry=${physical.securityCode}`,
        );
      }
      assertNonNegativeSafeInteger(
        physical.totalShares,
        `physical[${code}].totalShares`,
      );
      assertNonNegativeSafeInteger(
        physical.sellableShares,
        `physical[${code}].sellableShares`,
      );
      assertNonNegativeLi(
        physical.actualAvgCostLi,
        `physical[${code}].actualAvgCostLi`,
        LEDGER_ERROR_CODE.INVARIANT_VIOLATION,
      );
      assertNonNegativeLi(
        physical.accumulatedBuyFeesLi,
        `physical[${code}].accumulatedBuyFeesLi`,
        LEDGER_ERROR_CODE.INVARIANT_VIOLATION,
      );
      assertNonNegativeLi(
        physical.lastPriceLi,
        `physical[${code}].lastPriceLi`,
        LEDGER_ERROR_CODE.INVARIANT_VIOLATION,
      );
      if (typeof physical.realizedPnlLi !== JS_TYPEOF.BIGINT) {
        throw new LedgerInvariantViolationError(
          `physical[${code}].realizedPnlLi must be bigint`,
        );
      }
      if (physical.sellableShares > physical.totalShares) {
        throw new LedgerInvariantViolationError(
          `Physical T+1 invariant violated for ${code}: sellableShares=${physical.sellableShares} > totalShares=${physical.totalShares}`,
        );
      }
      if (
        physical.totalShares === 0 &&
        (physical.sellableShares !== 0 ||
          physical.actualAvgCostLi !== 0n ||
          physical.accumulatedBuyFeesLi !== 0n)
      ) {
        throw new LedgerInvariantViolationError(
          `Flat physical position ${code} must have zero sellableShares/actualAvgCostLi/accumulatedBuyFeesLi`,
        );
      }
    }

    if (logicalSum !== physicalTotal) {
      throw new LedgerInvariantViolationError(
        `Share conservation violated for ${code}: sum(logical.shares)=${logicalSum} !== physical.totalShares=${physicalTotal}`,
      );
    }

    if (logicalSellableSum > physicalSellable) {
      throw new LedgerInvariantViolationError(
        `Sellable T+1 conservation violated for ${code}: sum(logicalSellable)=${logicalSellableSum} > physical.sellableShares=${physicalSellable}`,
      );
    }
  }
}

const EMPTY_PHYSICAL_POSITIONS: ReadonlyMap<
  SecurityCode,
  PhysicalPositionState
> = new Map<SecurityCode, PhysicalPositionState>();

/**
 * 双层整数厘组合账本（`PortfolioLedger`）：
 *
 * - **Logical Sub-Ledger**：主键 `(strategyId, securityCode)`，隔离各策略逻辑股数、虚拟 T+1 冻结、
 *   入场锚点信封与策略资金配额（支持独立配额模式或共享资金池映射模式）；
 * - **Physical Account Ledger**：主键 `securityCode`，汇总物理总股数、真实物理 T+1 可卖股数、
 *   加权平均成交成本、未分摊买入规费、累计已实现盈亏与账户真实总现金；
 * - 全链路整数厘 `Li = bigint` 运算，零浮点现金误差，任意操作前后强制满足物理/逻辑双层守恒不变量，
 *   支持检查点回滚、深隔离只读快照与面向 `[4]` 的零成本/零现金只读持仓视图。
 */
export class PortfolioLedger {
  readonly cashPoolMode: LedgerCashPoolMode;
  readonly nettingMode: NettingMode;

  private readonly defaultFeeConfig?: FeeConfigLi;
  private readonly t0SecurityCodes: ReadonlySet<SecurityCode>;
  private lastEffectiveTime: Date;
  private totalPhysicalCashLi: Li;
  private readonly availableCashByStrategyLi: Map<StrategyId, Li>;
  private readonly registeredStrategies: Set<StrategyId> | null;
  private readonly logicalPositions = new Map<string, MutableLogicalPosition>();
  private readonly physicalPositions = new Map<
    SecurityCode,
    MutablePhysicalPosition
  >();

  constructor(options: PortfolioLedgerOptions) {
    if (!options || typeof options !== 'object') {
      throw new PortfolioLedgerError(
        'INVALID_LEDGER_CONFIG',
        'PortfolioLedger options must be an object',
      );
    }

    const nettingMode = options.nettingMode ?? DEFAULT_NETTING_MODE;
    if (
      nettingMode !== NETTING_MODE.DISABLED &&
      nettingMode !== NETTING_MODE.INTERNAL_NETTING
    ) {
      throw new PortfolioLedgerError(
        'INVALID_LEDGER_CONFIG',
        `Invalid nettingMode: ${String(nettingMode)}`,
      );
    }
    this.nettingMode = nettingMode;

    if (options.initialEffectiveTime !== undefined) {
      assertValidDate(
        options.initialEffectiveTime,
        LEDGER_FIELD_NAME.INITIAL_EFFECTIVE_TIME,
      );
      this.lastEffectiveTime = new Date(options.initialEffectiveTime.getTime());
    } else {
      this.lastEffectiveTime = new Date(0);
    }

    this.defaultFeeConfig = options.feeConfig
      ? Object.freeze({ ...options.feeConfig })
      : undefined;

    const t0Set = new Set<SecurityCode>();
    if (options.t0SecurityCodes !== undefined) {
      if (
        !Array.isArray(options.t0SecurityCodes) &&
        !(options.t0SecurityCodes instanceof Set)
      ) {
        throw new PortfolioLedgerError(
          'INVALID_LEDGER_CONFIG',
          't0SecurityCodes must be an array or Set of securityCode strings',
        );
      }
      for (const code of options.t0SecurityCodes) {
        assertValidSecurityCode(code);
        t0Set.add(code);
      }
    }
    this.t0SecurityCodes = t0Set;

    this.availableCashByStrategyLi = new Map<StrategyId, Li>();

    if (options.cashPoolMode === CASH_POOL_MODE.SHARED_POOL) {
      this.cashPoolMode = 'SHARED_POOL';
      assertNonNegativeLi(
        options.initialCashLi,
        LEDGER_FIELD_NAME.INITIAL_CASH_LI,
        LEDGER_ERROR_CODE.INVALID_CONFIG,
      );
      this.totalPhysicalCashLi = options.initialCashLi;
      this.availableCashByStrategyLi.set(
        SHARED_CASH_POOL_KEY,
        options.initialCashLi,
      );

      if (options.strategyIds !== undefined) {
        if (options.strategyIds.length === 0) {
          throw new PortfolioLedgerError(
            'INVALID_LEDGER_CONFIG',
            'SHARED_POOL strategyIds, when provided, must be non-empty',
          );
        }
        const registered = new Set<StrategyId>();
        for (const id of options.strategyIds) {
          assertValidStrategyId(id);
          if (id === SHARED_CASH_POOL_KEY) {
            throw new PortfolioLedgerError(
              'INVALID_LEDGER_CONFIG',
              `strategyId must not use reserved pool key ${SHARED_CASH_POOL_KEY}`,
            );
          }
          if (registered.has(id)) {
            throw new PortfolioLedgerError(
              'INVALID_LEDGER_CONFIG',
              `Duplicate strategyId in SHARED_POOL config: ${id}`,
            );
          }
          registered.add(id);
        }
        this.registeredStrategies = registered;
      } else {
        this.registeredStrategies = null;
      }
    } else {
      this.cashPoolMode = 'ISOLATED';
      const entries: [StrategyId, Li][] =
        options.initialCashByStrategyLi instanceof Map
          ? [...options.initialCashByStrategyLi.entries()]
          : Object.entries(options.initialCashByStrategyLi ?? {});

      if (entries.length === 0) {
        throw new PortfolioLedgerError(
          'INVALID_LEDGER_CONFIG',
          'initialCashByStrategyLi must contain at least one strategy allocation',
        );
      }

      let sumCashLi = 0n;
      const registered = new Set<StrategyId>();
      for (const [strategyId, cashLi] of entries) {
        assertValidStrategyId(strategyId);
        if (strategyId === SHARED_CASH_POOL_KEY) {
          throw new PortfolioLedgerError(
            'INVALID_LEDGER_CONFIG',
            `strategyId must not use reserved pool key ${SHARED_CASH_POOL_KEY}`,
          );
        }
        assertNonNegativeLi(
          cashLi,
          `initialCashByStrategyLi[${strategyId}]`,
          LEDGER_ERROR_CODE.INVALID_CONFIG,
        );
        this.availableCashByStrategyLi.set(strategyId, cashLi);
        registered.add(strategyId);
        sumCashLi += cashLi;
      }
      this.totalPhysicalCashLi = sumCashLi;
      this.registeredStrategies = registered;
    }

    this.assertInvariants();
  }

  /**
   * 校验任意外部/序列化快照是否满足双层守恒不变量（fail-closed）。
   */
  static validateSnapshotInvariants(snapshot: PortfolioLedgerSnapshot): void {
    assertValidDate(
      snapshot.effectiveTime,
      LEDGER_FIELD_NAME.SNAPSHOT_EFFECTIVE_TIME,
    );
    validateConservationInvariants({
      totalPhysicalCashLi: snapshot.totalPhysicalCashLi,
      availableCashByStrategyLi: snapshot.availableCashByStrategyLi,
      logicalPositions: snapshot.logicalPositions,
      physicalPositions: snapshot.physicalPositions,
    });
  }

  /**
   * 校验当前双层账本的全部物理与逻辑守恒不变量（违背即 fail-closed 抛错）。
   */
  assertInvariants(): void {
    validateConservationInvariants({
      totalPhysicalCashLi: this.totalPhysicalCashLi,
      availableCashByStrategyLi: this.availableCashByStrategyLi,
      logicalPositions: this.logicalPositions,
      physicalPositions: this.physicalPositions,
    });
  }

  getTotalPhysicalCashLi(): Li {
    return this.totalPhysicalCashLi;
  }

  isT0Security(securityCode: SecurityCode): boolean {
    assertValidSecurityCode(securityCode);
    return (
      this.t0SecurityCodes.size > 0 && this.t0SecurityCodes.has(securityCode)
    );
  }

  getT0SecurityCodes(): readonly SecurityCode[] {
    return Object.freeze(
      [...this.t0SecurityCodes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  }

  getAvailableCashLi(strategyId: StrategyId): Li {
    const bucketKey = this.resolveCashBucketKey(strategyId);
    const cashLi = this.availableCashByStrategyLi.get(bucketKey);
    if (cashLi === undefined) {
      throw new PortfolioLedgerError(
        'UNKNOWN_STRATEGY',
        `Strategy ${JSON.stringify(strategyId)} is not registered in PortfolioLedger`,
      );
    }
    return cashLi;
  }

  getAvailableCashByStrategyLi(): ReadonlyMap<StrategyId, Li> {
    return new Map(this.availableCashByStrategyLi);
  }

  getLogicalPosition(
    key: StrategySecurityKey,
  ): LogicalPositionState | undefined {
    const encoded = encodeStrategySecurityKey(key);
    const pos = this.logicalPositions.get(encoded);
    return pos ? freezeLogicalPosition(pos) : undefined;
  }

  getLogicalSellableShares(key: StrategySecurityKey): number {
    const encoded = encodeStrategySecurityKey(key);
    const pos = this.logicalPositions.get(encoded);
    if (!pos || pos.shares <= 0) {
      return 0;
    }
    return pos.shares - pos.virtualT1FrozenShares;
  }

  getPhysicalPosition(
    securityCode: SecurityCode,
  ): PhysicalPositionState | undefined {
    assertValidSecurityCode(securityCode);
    const pos = this.physicalPositions.get(securityCode);
    if (!pos || pos.totalShares <= 0) {
      return undefined;
    }
    return freezePhysicalPosition(pos);
  }

  getRealizedPnlLi(securityCode: SecurityCode): Li {
    assertValidSecurityCode(securityCode);
    return this.physicalPositions.get(securityCode)?.realizedPnlLi ?? 0n;
  }

  getTotalRealizedPnlLi(): Li {
    let total = 0n;
    for (const pos of this.physicalPositions.values()) {
      total += pos.realizedPnlLi;
    }
    return total;
  }

  /**
   * O(1) 判定当前账本是否存在任意活跃持仓（零快照克隆分配）。
   */
  hasOpenPositions(): boolean {
    for (const pos of this.physicalPositions.values()) {
      if (pos.totalShares > 0) {
        return true;
      }
    }
    return false;
  }

  /**
   * 批跑平仓快进路径专用轻量视图（仅在 `PortfolioEngine.batchFastMode` 且空仓时调用；
   * 存在任意活跃持仓时自动回退完整深隔离 `snapshot()`）。
   */
  getLightweightFlatSnapshot(effectiveTime?: Date): PortfolioLedgerSnapshot {
    if (effectiveTime !== undefined) {
      assertValidDate(effectiveTime, LEDGER_FIELD_NAME.EFFECTIVE_TIME);
    }
    if (this.hasOpenPositions()) {
      return this.snapshot(effectiveTime);
    }
    return {
      effectiveTime: new Date(
        (effectiveTime ?? this.lastEffectiveTime).getTime(),
      ),
      totalPhysicalCashLi: this.totalPhysicalCashLi,
      availableCashByStrategyLi: this.availableCashByStrategyLi,
      logicalPositions: this.logicalPositions,
      physicalPositions: EMPTY_PHYSICAL_POSITIONS,
    };
  }

  /**
   * 构造仅供 `[4]` 独立风控出场层消费的只读持仓视图：
   * 仅返回 `{ strategyId, securityCode, lifecycleState, logicalShares, entryAnchors, openedAt }`，
   * 严格剥离 `actualAvgCostLi`、`accumulatedBuyFeesLi`、已实现盈亏与任何现金字段。
   */
  getStrategyPositionView(key: StrategySecurityKey): StrategyPositionView {
    assertValidStrategySecurityKey(key);
    const encoded = encodeStrategySecurityKey(key);
    const pos = this.logicalPositions.get(encoded);

    if (!pos) {
      return Object.freeze({
        strategyId: key.strategyId,
        securityCode: key.securityCode,
        lifecycleState: 'CLOSED' as const,
        logicalShares: 0,
      });
    }

    const view: StrategyPositionView = {
      strategyId: pos.strategyId,
      securityCode: pos.securityCode,
      lifecycleState: pos.lifecycleState,
      logicalShares: pos.shares,
      ...(pos.entryAnchors !== undefined
        ? { entryAnchors: pos.entryAnchors }
        : {}),
      ...(pos.openedAt !== undefined
        ? { openedAt: new Date(pos.openedAt.getTime()) }
        : {}),
    };
    return Object.freeze(view);
  }

  /**
   * 物理买入过账：
   * - 增加物理与逻辑股数、冻结当日 T+1（物理 `sellableShares` 不增、逻辑 `virtualT1FrozenShares += shares`）；
   * - 按整数厘扣减成交额与规费；
   * - 固化经纯 JSON 校验冻结的 `entryAnchors`。
   */
  recordBuyFill(input: BuyFillInput): BuyFillReceipt {
    const key: StrategySecurityKey = {
      strategyId: input.strategyId,
      securityCode: input.securityCode,
    };
    assertValidStrategySecurityKey(key);
    assertPositiveSafeInteger(input.shares, LEDGER_FIELD_NAME.SHARES);
    assertPositiveLi(input.priceLi, LEDGER_FIELD_NAME.PRICE_LI);
    assertValidDate(input.effectiveTime, LEDGER_FIELD_NAME.EFFECTIVE_TIME);

    const cashBucketKey = this.resolveCashBucketKey(input.strategyId);
    const encodedKey = encodeStrategySecurityKey(key);
    const existingLogical = this.logicalPositions.get(encodedKey);
    const isFreshOpen =
      existingLogical === undefined || existingLogical.shares === 0;

    if (isFreshOpen && input.entryAnchors === undefined) {
      throw new PortfolioLedgerError(
        'MISSING_ENTRY_ANCHORS',
        `Opening buy fill for ${encodedKey} requires entryAnchors`,
      );
    }

    const validatedAnchors =
      input.entryAnchors !== undefined
        ? createEntryAnchorEnvelope(input.entryAnchors)
        : existingLogical?.entryAnchors;

    const feesLi =
      input.feesLi !== undefined
        ? (() => {
            assertNonNegativeLi(
              input.feesLi,
              LEDGER_FIELD_NAME.FEES_LI,
              LEDGER_ERROR_CODE.INVALID_FEES,
            );
            return input.feesLi;
          })()
        : calculateExecutionFeesLi(
            ORDER_SIDES.BUY,
            input.priceLi,
            input.shares,
            input.securityCode,
            input.feeConfig ?? this.defaultFeeConfig,
          ).totalFeesLi;

    const turnoverLi = input.priceLi * BigInt(input.shares);
    const totalCostLi = turnoverLi + feesLi;
    const availableCashLi = this.availableCashByStrategyLi.get(cashBucketKey)!;

    if (availableCashLi < totalCostLi) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_CASH',
        `Insufficient cash for buy fill ${encodedKey}: required=${totalCostLi}n, available=${availableCashLi}n`,
      );
    }

    return this.runAtomic(() => {
      this.availableCashByStrategyLi.set(
        cashBucketKey,
        availableCashLi - totalCostLi,
      );
      this.totalPhysicalCashLi -= totalCostLi;
      this.lastEffectiveTime = new Date(input.effectiveTime.getTime());

      let phys = this.physicalPositions.get(input.securityCode);
      if (!phys) {
        phys = {
          securityCode: input.securityCode,
          totalShares: 0,
          sellableShares: 0,
          actualAvgCostLi: 0n,
          accumulatedBuyFeesLi: 0n,
          realizedPnlLi: 0n,
          lastPriceLi: 0n,
        };
        this.physicalPositions.set(input.securityCode, phys);
      }

      if (phys.totalShares === 0) {
        phys.actualAvgCostLi = 0n;
        phys.accumulatedBuyFeesLi = 0n;
        phys.sellableShares = 0;
      }

      const isT0 =
        this.t0SecurityCodes.size > 0 &&
        this.t0SecurityCodes.has(input.securityCode);
      const prevCostTotalLi = BigInt(phys.totalShares) * phys.actualAvgCostLi;
      phys.totalShares += input.shares;
      if (isT0) {
        phys.sellableShares += input.shares;
      }
      phys.actualAvgCostLi =
        (prevCostTotalLi + turnoverLi) / BigInt(phys.totalShares);
      phys.accumulatedBuyFeesLi += feesLi;
      phys.lastPriceLi = input.priceLi;

      let logical = this.logicalPositions.get(encodedKey);
      if (!logical) {
        logical = {
          strategyId: input.strategyId,
          securityCode: input.securityCode,
          lifecycleState: POSITION_LIFECYCLE.OPENED,
          shares: 0,
          virtualT1FrozenShares: 0,
        };
        this.logicalPositions.set(encodedKey, logical);
      }

      const frozenDelta = isT0 ? 0 : input.shares;
      if (logical.shares === 0) {
        logical.lifecycleState = 'OPENED';
        logical.shares = input.shares;
        logical.virtualT1FrozenShares = frozenDelta;
        logical.openedAt = new Date(input.effectiveTime.getTime());
        logical.entryAnchors = validatedAnchors;
        logical.lastRejectionReason = undefined;
      } else {
        logical.lifecycleState = 'OPENED';
        logical.shares += input.shares;
        logical.virtualT1FrozenShares += frozenDelta;
        if (validatedAnchors !== undefined) {
          logical.entryAnchors = validatedAnchors;
        }
      }
      logical.lastUpdatedAt = new Date(input.effectiveTime.getTime());

      return Object.freeze({
        strategyId: input.strategyId,
        securityCode: input.securityCode,
        shares: input.shares,
        priceLi: input.priceLi,
        turnoverLi,
        feesLi,
        totalCostLi,
        netCashDeltaLi: -totalCostLi,
        effectiveTime: new Date(input.effectiveTime.getTime()),
      });
    });
  }

  /**
   * 物理卖出过账：
   * - 强校验 `shares <= physical.sellableShares` 且 `shares <= logical.shares - logical.virtualT1FrozenShares`；
   * - 按整数厘分摊买入规费并核算已实现盈亏，真实释放可用现金；
   * - 清仓后置 `CLOSED` 并删除活跃锚点，绝不影响同标的其它策略的逻辑持仓与锚点。
   */
  recordSellFill(input: SellFillInput): SellFillReceipt {
    const key: StrategySecurityKey = {
      strategyId: input.strategyId,
      securityCode: input.securityCode,
    };
    assertValidStrategySecurityKey(key);
    assertPositiveSafeInteger(input.shares, LEDGER_FIELD_NAME.SHARES);
    assertPositiveLi(input.priceLi, LEDGER_FIELD_NAME.PRICE_LI);
    assertValidDate(input.effectiveTime, LEDGER_FIELD_NAME.EFFECTIVE_TIME);

    const cashBucketKey = this.resolveCashBucketKey(input.strategyId);
    const encodedKey = encodeStrategySecurityKey(key);

    const logical = this.logicalPositions.get(encodedKey);
    if (
      !logical ||
      logical.lifecycleState !== POSITION_LIFECYCLE.OPENED ||
      logical.shares <= 0
    ) {
      throw new PortfolioLedgerError(
        'POSITION_NOT_FOUND',
        `No active logical position for ${encodedKey}`,
      );
    }

    if (input.shares > logical.shares) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_LOGICAL_SHARES',
        `Sell shares exceed logical holdings for ${encodedKey}: requested=${input.shares}, held=${logical.shares}`,
      );
    }

    const logicalSellable = logical.shares - logical.virtualT1FrozenShares;
    if (input.shares > logicalSellable) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_LOGICAL_SELLABLE',
        `Sell shares exceed logical T+1 sellable holdings for ${encodedKey}: requested=${input.shares}, sellable=${logicalSellable}, frozen=${logical.virtualT1FrozenShares}`,
      );
    }

    const phys = this.physicalPositions.get(input.securityCode);
    if (!phys || input.shares > phys.sellableShares) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_PHYSICAL_SELLABLE',
        `Sell shares exceed physical T+1 sellable holdings for ${input.securityCode}: requested=${input.shares}, physicalSellable=${phys?.sellableShares ?? 0}`,
      );
    }

    const feesLi =
      input.feesLi !== undefined
        ? (() => {
            assertNonNegativeLi(
              input.feesLi,
              LEDGER_FIELD_NAME.FEES_LI,
              LEDGER_ERROR_CODE.INVALID_FEES,
            );
            return input.feesLi;
          })()
        : calculateExecutionFeesLi(
            ORDER_SIDES.SELL,
            input.priceLi,
            input.shares,
            input.securityCode,
            input.feeConfig ?? this.defaultFeeConfig,
          ).totalFeesLi;

    const turnoverLi = input.priceLi * BigInt(input.shares);
    const netProceedsLi = turnoverLi - feesLi;
    const currentCashLi = this.availableCashByStrategyLi.get(cashBucketKey)!;

    if (currentCashLi + netProceedsLi < 0n) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_CASH',
        `Sell fees exceed turnover and available cash for ${encodedKey}: netProceeds=${netProceedsLi}n, availableCash=${currentCashLi}n`,
      );
    }

    return this.runAtomic(() => {
      const targetPhys = this.physicalPositions.get(input.securityCode)!;
      const targetLogical = this.logicalPositions.get(encodedKey)!;

      const costBasisLi = targetPhys.actualAvgCostLi * BigInt(input.shares);
      const allocatedBuyFeesLi =
        targetPhys.totalShares > 0
          ? (targetPhys.accumulatedBuyFeesLi * BigInt(input.shares)) /
            BigInt(targetPhys.totalShares)
          : 0n;
      const tradeRealizedPnlLi =
        netProceedsLi - costBasisLi - allocatedBuyFeesLi;

      targetPhys.realizedPnlLi += tradeRealizedPnlLi;
      targetPhys.accumulatedBuyFeesLi -= allocatedBuyFeesLi;
      if (targetPhys.accumulatedBuyFeesLi < 0n) {
        targetPhys.accumulatedBuyFeesLi = 0n;
      }
      targetPhys.totalShares -= input.shares;
      targetPhys.sellableShares -= input.shares;
      targetPhys.lastPriceLi = input.priceLi;

      if (targetPhys.totalShares === 0) {
        targetPhys.sellableShares = 0;
        targetPhys.actualAvgCostLi = 0n;
        targetPhys.accumulatedBuyFeesLi = 0n;
      }

      targetLogical.shares -= input.shares;
      targetLogical.lastUpdatedAt = new Date(input.effectiveTime.getTime());
      if (targetLogical.shares === 0) {
        targetLogical.lifecycleState = 'CLOSED';
        targetLogical.virtualT1FrozenShares = 0;
        targetLogical.entryAnchors = undefined;
        targetLogical.openedAt = undefined;
      }

      this.availableCashByStrategyLi.set(
        cashBucketKey,
        currentCashLi + netProceedsLi,
      );
      this.totalPhysicalCashLi += netProceedsLi;
      this.lastEffectiveTime = new Date(input.effectiveTime.getTime());

      return Object.freeze({
        strategyId: input.strategyId,
        securityCode: input.securityCode,
        shares: input.shares,
        priceLi: input.priceLi,
        turnoverLi,
        feesLi,
        netProceedsLi,
        allocatedBuyFeesLi,
        realizedPnlLi: tradeRealizedPnlLi,
        effectiveTime: new Date(input.effectiveTime.getTime()),
      });
    });
  }

  /**
   * 拒单状态记录（`REJECTED`）：
   * - 空仓开仓被拒时将逻辑生命周期置为 `REJECTED`（不固化任何 `entryAnchors`）；
   * - 若该策略在同标的已有活跃持仓（`shares > 0`），保留 `OPENED` 持仓与锚点，仅更新 `lastRejectionReason`。
   */
  recordOrderRejection(input: OrderRejectionInput): LogicalPositionState {
    const key: StrategySecurityKey = {
      strategyId: input.strategyId,
      securityCode: input.securityCode,
    };
    assertValidStrategySecurityKey(key);
    this.resolveCashBucketKey(input.strategyId);
    assertValidDate(input.effectiveTime, LEDGER_FIELD_NAME.EFFECTIVE_TIME);

    if (typeof input.reason !== 'string' || input.reason.trim().length === 0) {
      throw new PortfolioLedgerError(
        'INVALID_LEDGER_CONFIG',
        'Order rejection reason must be a non-empty string',
      );
    }

    const encodedKey = encodeStrategySecurityKey(key);
    return this.runAtomic(() => {
      let logical = this.logicalPositions.get(encodedKey);
      if (!logical) {
        logical = {
          strategyId: input.strategyId,
          securityCode: input.securityCode,
          lifecycleState: POSITION_LIFECYCLE.REJECTED,
          shares: 0,
          virtualT1FrozenShares: 0,
        };
        this.logicalPositions.set(encodedKey, logical);
      } else if (logical.shares === 0) {
        logical.lifecycleState = 'REJECTED';
        logical.virtualT1FrozenShares = 0;
        logical.entryAnchors = undefined;
        logical.openedAt = undefined;
      }

      logical.lastRejectionReason = input.reason.trim();
      logical.lastUpdatedAt = new Date(input.effectiveTime.getTime());
      this.lastEffectiveTime = new Date(input.effectiveTime.getTime());
      return freezeLogicalPosition(logical);
    });
  }

  /**
   * 日终统一解冻：
   * - 物理账户：`sellableShares = totalShares`；
   * - 逻辑子账本：全部 `virtualT1FrozenShares = 0`。
   */
  settleDayClose(effectiveTime?: Date): void {
    if (effectiveTime !== undefined) {
      assertValidDate(effectiveTime, LEDGER_FIELD_NAME.EFFECTIVE_TIME);
    }

    this.runAtomic(() => {
      for (const phys of this.physicalPositions.values()) {
        phys.sellableShares = phys.totalShares;
      }
      for (const logical of this.logicalPositions.values()) {
        logical.virtualT1FrozenShares = 0;
      }
      if (effectiveTime !== undefined) {
        this.lastEffectiveTime = new Date(effectiveTime.getTime());
      }
    });
  }

  /**
   * 内部净额轧差划转（仅当 `nettingMode === 'INTERNAL_NETTING'` 时启用）：
   * - 同标的同刻在卖方策略与买方策略间按 `referencePriceLi` 内部划转（零外部规费）；
   * - 卖方必须通过逻辑可卖与物理可卖双重校验；
   * - 买方逻辑子账本强制记入当日 `virtualT1FrozenShares += shares`，严禁买方当日再卖出（杜绝幽灵 T+0）；
   * - 物理总股数、物理可卖股数、物理成本、未分摊买费与账户总现金完全守恒。
   */
  recordInternalNettingTransfer(
    input: InternalNettingTransferInput,
  ): InternalNettingReceipt {
    if (this.nettingMode !== NETTING_MODE.INTERNAL_NETTING) {
      throw new PortfolioLedgerError(
        'NETTING_DISABLED',
        'Internal netting transfer is forbidden when nettingMode is DISABLED',
      );
    }

    assertValidSecurityCode(input.securityCode);
    assertValidStrategyId(input.sellerStrategyId);
    assertValidStrategyId(input.buyerStrategyId);
    if (input.sellerStrategyId === input.buyerStrategyId) {
      throw new PortfolioLedgerError(
        'NETTING_SAME_STRATEGY',
        `Cannot execute internal netting transfer within the same strategy ${JSON.stringify(input.sellerStrategyId)}`,
      );
    }

    assertPositiveSafeInteger(input.shares, LEDGER_FIELD_NAME.SHARES);
    assertPositiveLi(
      input.referencePriceLi,
      LEDGER_FIELD_NAME.REFERENCE_PRICE_LI,
    );
    assertValidDate(input.effectiveTime, LEDGER_FIELD_NAME.EFFECTIVE_TIME);

    const sellerCashBucket = this.resolveCashBucketKey(input.sellerStrategyId);
    const buyerCashBucket = this.resolveCashBucketKey(input.buyerStrategyId);

    const sellerKey = encodeStrategySecurityKey({
      strategyId: input.sellerStrategyId,
      securityCode: input.securityCode,
    });
    const buyerKey = encodeStrategySecurityKey({
      strategyId: input.buyerStrategyId,
      securityCode: input.securityCode,
    });

    const sellerLogical = this.logicalPositions.get(sellerKey);
    if (
      !sellerLogical ||
      sellerLogical.lifecycleState !== POSITION_LIFECYCLE.OPENED ||
      sellerLogical.shares <= 0
    ) {
      throw new PortfolioLedgerError(
        'POSITION_NOT_FOUND',
        `Seller has no active logical position for ${sellerKey}`,
      );
    }

    if (input.shares > sellerLogical.shares) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_LOGICAL_SHARES',
        `Internal netting shares exceed seller logical holdings for ${sellerKey}: requested=${input.shares}, held=${sellerLogical.shares}`,
      );
    }

    const sellerSellable =
      sellerLogical.shares - sellerLogical.virtualT1FrozenShares;
    if (input.shares > sellerSellable) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_LOGICAL_SELLABLE',
        `Internal netting shares exceed seller logical T+1 sellable holdings for ${sellerKey}: requested=${input.shares}, sellable=${sellerSellable}`,
      );
    }

    const phys = this.physicalPositions.get(input.securityCode);
    if (!phys || input.shares > phys.sellableShares) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_PHYSICAL_SELLABLE',
        `Internal netting shares exceed physical T+1 sellable holdings for ${input.securityCode}: requested=${input.shares}, physicalSellable=${phys?.sellableShares ?? 0}`,
      );
    }

    const existingBuyer = this.logicalPositions.get(buyerKey);
    const buyerIsFreshOpen =
      existingBuyer === undefined || existingBuyer.shares === 0;
    if (buyerIsFreshOpen && input.buyerEntryAnchors === undefined) {
      throw new PortfolioLedgerError(
        'MISSING_ENTRY_ANCHORS',
        `Opening internal netting transfer for ${buyerKey} requires buyerEntryAnchors`,
      );
    }

    const validatedBuyerAnchors =
      input.buyerEntryAnchors !== undefined
        ? createEntryAnchorEnvelope(input.buyerEntryAnchors)
        : existingBuyer?.entryAnchors;

    const notionalLi = input.referencePriceLi * BigInt(input.shares);
    if (this.cashPoolMode === CASH_POOL_MODE.ISOLATED) {
      const buyerCashLi = this.availableCashByStrategyLi.get(buyerCashBucket)!;
      if (buyerCashLi < notionalLi) {
        throw new PortfolioLedgerError(
          'INSUFFICIENT_CASH',
          `Insufficient buyer strategy cash for internal netting ${buyerKey}: required=${notionalLi}n, available=${buyerCashLi}n`,
        );
      }
    }

    return this.runAtomic(() => {
      const targetPhys = this.physicalPositions.get(input.securityCode)!;
      const targetSeller = this.logicalPositions.get(sellerKey)!;

      targetPhys.lastPriceLi = input.referencePriceLi;

      if (this.cashPoolMode === CASH_POOL_MODE.ISOLATED) {
        const buyerCashLi =
          this.availableCashByStrategyLi.get(buyerCashBucket)!;
        const sellerCashLi =
          this.availableCashByStrategyLi.get(sellerCashBucket)!;
        this.availableCashByStrategyLi.set(
          buyerCashBucket,
          buyerCashLi - notionalLi,
        );
        this.availableCashByStrategyLi.set(
          sellerCashBucket,
          sellerCashLi + notionalLi,
        );
      }

      targetSeller.shares -= input.shares;
      targetSeller.lastUpdatedAt = new Date(input.effectiveTime.getTime());
      if (targetSeller.shares === 0) {
        targetSeller.lifecycleState = 'CLOSED';
        targetSeller.virtualT1FrozenShares = 0;
        targetSeller.entryAnchors = undefined;
        targetSeller.openedAt = undefined;
      }

      let targetBuyer = this.logicalPositions.get(buyerKey);
      if (!targetBuyer) {
        targetBuyer = {
          strategyId: input.buyerStrategyId,
          securityCode: input.securityCode,
          lifecycleState: POSITION_LIFECYCLE.OPENED,
          shares: 0,
          virtualT1FrozenShares: 0,
        };
        this.logicalPositions.set(buyerKey, targetBuyer);
      }

      const isT0 =
        this.t0SecurityCodes.size > 0 &&
        this.t0SecurityCodes.has(input.securityCode);
      const buyerFrozenDelta = isT0 ? 0 : input.shares;
      if (targetBuyer.shares === 0) {
        targetBuyer.lifecycleState = 'OPENED';
        targetBuyer.shares = input.shares;
        targetBuyer.virtualT1FrozenShares = buyerFrozenDelta;
        targetBuyer.openedAt = new Date(input.effectiveTime.getTime());
        targetBuyer.entryAnchors = validatedBuyerAnchors;
        targetBuyer.lastRejectionReason = undefined;
      } else {
        targetBuyer.lifecycleState = 'OPENED';
        targetBuyer.shares += input.shares;
        targetBuyer.virtualT1FrozenShares += buyerFrozenDelta;
        if (validatedBuyerAnchors !== undefined) {
          targetBuyer.entryAnchors = validatedBuyerAnchors;
        }
      }
      targetBuyer.lastUpdatedAt = new Date(input.effectiveTime.getTime());
      this.lastEffectiveTime = new Date(input.effectiveTime.getTime());

      return Object.freeze({
        securityCode: input.securityCode,
        sellerStrategyId: input.sellerStrategyId,
        buyerStrategyId: input.buyerStrategyId,
        shares: input.shares,
        referencePriceLi: input.referencePriceLi,
        notionalLi,
        externalFeesLi: 0n,
        effectiveTime: new Date(input.effectiveTime.getTime()),
      });
    });
  }

  /**
   * 跨策略现金配额划转（仅 `ISOLATED` 模式，供 `[3A]` 仲裁调拨使用，严格保持总现金守恒）。
   */
  transferCashBetweenStrategies(input: StrategyCashTransferInput): void {
    if (this.cashPoolMode !== CASH_POOL_MODE.ISOLATED) {
      throw new PortfolioLedgerError(
        'CASH_TRANSFER_UNSUPPORTED',
        'transferCashBetweenStrategies is only supported in ISOLATED cash pool mode',
      );
    }

    assertValidStrategyId(input.fromStrategyId);
    assertValidStrategyId(input.toStrategyId);
    assertPositiveLi(input.amountLi, LEDGER_FIELD_NAME.AMOUNT_LI);
    if (input.effectiveTime !== undefined) {
      assertValidDate(input.effectiveTime, LEDGER_FIELD_NAME.EFFECTIVE_TIME);
    }

    const fromBucket = this.resolveCashBucketKey(input.fromStrategyId);
    const toBucket = this.resolveCashBucketKey(input.toStrategyId);
    if (fromBucket === toBucket) {
      return;
    }

    const fromCash = this.availableCashByStrategyLi.get(fromBucket)!;
    if (fromCash < input.amountLi) {
      throw new PortfolioLedgerError(
        'INSUFFICIENT_CASH',
        `Insufficient cash to transfer from ${input.fromStrategyId}: required=${input.amountLi}n, available=${fromCash}n`,
      );
    }

    this.runAtomic(() => {
      const currentFrom = this.availableCashByStrategyLi.get(fromBucket)!;
      const currentTo = this.availableCashByStrategyLi.get(toBucket)!;
      this.availableCashByStrategyLi.set(
        fromBucket,
        currentFrom - input.amountLi,
      );
      this.availableCashByStrategyLi.set(toBucket, currentTo + input.amountLi);
      if (input.effectiveTime !== undefined) {
        this.lastEffectiveTime = new Date(input.effectiveTime.getTime());
      }
    });
  }

  /**
   * 导出深隔离不可变账本快照（物理层仅投影活跃持仓 `totalShares > 0`，与 `account-fold.ts` 口径一致）。
   */
  snapshot(effectiveTime?: Date): PortfolioLedgerSnapshot {
    if (effectiveTime !== undefined) {
      assertValidDate(effectiveTime, LEDGER_FIELD_NAME.EFFECTIVE_TIME);
    }

    const logicalCopy = new Map<string, LogicalPositionState>();
    for (const [key, pos] of this.logicalPositions) {
      logicalCopy.set(key, freezeLogicalPosition(pos));
    }

    const physicalCopy = new Map<SecurityCode, PhysicalPositionState>();
    for (const [code, pos] of this.physicalPositions) {
      if (pos.totalShares <= 0) {
        continue;
      }
      physicalCopy.set(code, freezePhysicalPosition(pos));
    }

    return Object.freeze({
      effectiveTime: new Date(
        (effectiveTime ?? this.lastEffectiveTime).getTime(),
      ),
      totalPhysicalCashLi: this.totalPhysicalCashLi,
      availableCashByStrategyLi: new Map(this.availableCashByStrategyLi),
      logicalPositions: logicalCopy,
      physicalPositions: physicalCopy,
    });
  }

  /**
   * 创建完整深隔离检查点，支持后续精确回滚。
   */
  createCheckpoint(): PortfolioLedgerCheckpoint {
    const logicalCopy = new Map<string, LogicalPositionState>();
    for (const [key, pos] of this.logicalPositions) {
      logicalCopy.set(key, freezeLogicalPosition(pos));
    }

    const physicalCopy = new Map<SecurityCode, PhysicalPositionState>();
    for (const [code, pos] of this.physicalPositions) {
      physicalCopy.set(code, freezePhysicalPosition(pos));
    }

    return Object.freeze({
      effectiveTime: new Date(this.lastEffectiveTime.getTime()),
      cashPoolMode: this.cashPoolMode,
      nettingMode: this.nettingMode,
      totalPhysicalCashLi: this.totalPhysicalCashLi,
      availableCashByStrategyLi: new Map(this.availableCashByStrategyLi),
      registeredStrategies:
        this.registeredStrategies !== null
          ? new Set(this.registeredStrategies)
          : null,
      logicalPositions: logicalCopy,
      physicalPositions: physicalCopy,
    });
  }

  /**
   * 从检查点原子回滚账本状态（先全量校验模式与守恒不变量，违背则 fail-closed 且不污染当前状态）。
   */
  restoreCheckpoint(
    checkpoint: PortfolioLedgerCheckpoint,
    options?: PortfolioLedgerRestoreOptions,
  ): void {
    if (checkpoint.cashPoolMode !== this.cashPoolMode) {
      throw new LedgerInvariantViolationError(
        `Checkpoint cashPoolMode mismatch: expected ${this.cashPoolMode}, got ${checkpoint.cashPoolMode}`,
      );
    }
    if (checkpoint.nettingMode !== this.nettingMode) {
      throw new LedgerInvariantViolationError(
        `Checkpoint nettingMode mismatch: expected ${this.nettingMode}, got ${checkpoint.nettingMode}`,
      );
    }

    const checkpointT0Raw =
      options?.t0SecurityCodes ??
      (
        checkpoint as PortfolioLedgerCheckpoint & {
          readonly t0SecurityCodes?:
            | readonly SecurityCode[]
            | ReadonlySet<SecurityCode>;
        }
      ).t0SecurityCodes;
    if (checkpointT0Raw !== undefined) {
      const incomingT0 = new Set<SecurityCode>();
      for (const code of checkpointT0Raw) {
        assertValidSecurityCode(code);
        incomingT0.add(code);
      }
      if (incomingT0.size !== this.t0SecurityCodes.size) {
        throw new LedgerInvariantViolationError(
          `Checkpoint t0SecurityCodes mismatch: expected [${[...this.t0SecurityCodes].sort().join(',')}], got [${[...incomingT0].sort().join(',')}]`,
        );
      }
      for (const code of incomingT0) {
        if (!this.t0SecurityCodes.has(code)) {
          throw new LedgerInvariantViolationError(
            `Checkpoint t0SecurityCodes mismatch: unexpected T+0 code ${code}`,
          );
        }
      }
    }

    if (options?.validateRegisteredStrategies === true) {
      const expectedStrategies = this.registeredStrategies;
      const actualStrategies = checkpoint.registeredStrategies;
      if (expectedStrategies === null && actualStrategies !== null) {
        throw new LedgerInvariantViolationError(
          'Checkpoint registeredStrategies mismatch: expected unrestricted (null), got restricted set',
        );
      }
      if (expectedStrategies !== null && actualStrategies === null) {
        throw new LedgerInvariantViolationError(
          'Checkpoint registeredStrategies mismatch: expected restricted set, got unrestricted (null)',
        );
      }
      if (expectedStrategies !== null && actualStrategies !== null) {
        if (expectedStrategies.size !== actualStrategies.size) {
          throw new LedgerInvariantViolationError(
            `Checkpoint registeredStrategies mismatch: expected [${[...expectedStrategies].sort().join(',')}], got [${[...actualStrategies].sort().join(',')}]`,
          );
        }
        for (const id of actualStrategies) {
          if (!expectedStrategies.has(id)) {
            throw new LedgerInvariantViolationError(
              `Checkpoint registeredStrategies mismatch: unexpected strategyId ${id}`,
            );
          }
        }
      }
    }

    assertValidDate(
      checkpoint.effectiveTime,
      LEDGER_FIELD_NAME.CHECKPOINT_EFFECTIVE_TIME,
    );

    if (this.cashPoolMode === CASH_POOL_MODE.SHARED_POOL) {
      if (
        checkpoint.availableCashByStrategyLi.size !== 1 ||
        !checkpoint.availableCashByStrategyLi.has(SHARED_CASH_POOL_KEY)
      ) {
        throw new LedgerInvariantViolationError(
          `SHARED_POOL checkpoint must contain only ${SHARED_CASH_POOL_KEY} cash bucket`,
        );
      }
    } else if (
      checkpoint.availableCashByStrategyLi.size === 0 ||
      checkpoint.availableCashByStrategyLi.has(SHARED_CASH_POOL_KEY)
    ) {
      throw new LedgerInvariantViolationError(
        'ISOLATED checkpoint must have at least one strategy cash bucket and must not contain reserved pool key',
      );
    }

    validateConservationInvariants({
      totalPhysicalCashLi: checkpoint.totalPhysicalCashLi,
      availableCashByStrategyLi: checkpoint.availableCashByStrategyLi,
      logicalPositions: checkpoint.logicalPositions,
      physicalPositions: checkpoint.physicalPositions,
    });

    const nextLogical = new Map<string, MutableLogicalPosition>();
    for (const [key, pos] of checkpoint.logicalPositions) {
      nextLogical.set(key, toMutableLogicalPosition(pos));
    }

    const nextPhysical = new Map<SecurityCode, MutablePhysicalPosition>();
    for (const [code, pos] of checkpoint.physicalPositions) {
      nextPhysical.set(code, toMutablePhysicalPosition(pos));
    }

    this.lastEffectiveTime = new Date(checkpoint.effectiveTime.getTime());
    this.totalPhysicalCashLi = checkpoint.totalPhysicalCashLi;

    this.availableCashByStrategyLi.clear();
    for (const [strategyId, cashLi] of checkpoint.availableCashByStrategyLi) {
      this.availableCashByStrategyLi.set(strategyId, cashLi);
    }

    this.logicalPositions.clear();
    for (const [key, pos] of nextLogical) {
      this.logicalPositions.set(key, pos);
    }

    this.physicalPositions.clear();
    for (const [code, pos] of nextPhysical) {
      this.physicalPositions.set(code, pos);
    }

    this.assertInvariants();
  }

  /**
   * 克隆一个完全独立的 `PortfolioLedger` 实例（零共享可变状态）。
   */
  clone(): PortfolioLedger {
    const checkpoint = this.createCheckpoint();
    const t0CodesOpt =
      this.t0SecurityCodes.size > 0
        ? { t0SecurityCodes: this.t0SecurityCodes }
        : {};
    const cloned =
      this.cashPoolMode === CASH_POOL_MODE.SHARED_POOL
        ? new PortfolioLedger({
            cashPoolMode: CASH_POOL_MODE.SHARED_POOL,
            initialCashLi: checkpoint.totalPhysicalCashLi,
            strategyIds:
              checkpoint.registeredStrategies !== null
                ? [...checkpoint.registeredStrategies]
                : undefined,
            nettingMode: checkpoint.nettingMode,
            initialEffectiveTime: checkpoint.effectiveTime,
            feeConfig: this.defaultFeeConfig,
            ...t0CodesOpt,
          })
        : new PortfolioLedger({
            cashPoolMode: CASH_POOL_MODE.ISOLATED,
            initialCashByStrategyLi: checkpoint.availableCashByStrategyLi,
            nettingMode: checkpoint.nettingMode,
            initialEffectiveTime: checkpoint.effectiveTime,
            feeConfig: this.defaultFeeConfig,
            ...t0CodesOpt,
          });
    cloned.restoreCheckpoint(checkpoint);
    return cloned;
  }

  /**
   * 在事务性检查点保护下执行批量变更：任一步抛错或不变量违背即自动完整回滚。
   */
  runAtomic<T>(operation: (ledger: PortfolioLedger) => T): T {
    const checkpoint = this.createCheckpoint();
    try {
      const result = operation(this);
      this.assertInvariants();
      return result;
    } catch (error) {
      this.restoreCheckpoint(checkpoint);
      throw error;
    }
  }

  private resolveCashBucketKey(strategyId: StrategyId): StrategyId {
    assertValidStrategyId(strategyId);
    if (strategyId === SHARED_CASH_POOL_KEY) {
      throw new PortfolioLedgerError(
        'UNKNOWN_STRATEGY',
        `Reserved cash pool key ${SHARED_CASH_POOL_KEY} cannot be used as strategyId`,
      );
    }

    if (this.cashPoolMode === CASH_POOL_MODE.SHARED_POOL) {
      if (
        this.registeredStrategies !== null &&
        !this.registeredStrategies.has(strategyId)
      ) {
        throw new PortfolioLedgerError(
          'UNKNOWN_STRATEGY',
          `Strategy ${JSON.stringify(strategyId)} is not registered in SHARED_POOL PortfolioLedger`,
        );
      }
      return SHARED_CASH_POOL_KEY;
    }

    if (!this.availableCashByStrategyLi.has(strategyId)) {
      throw new PortfolioLedgerError(
        'UNKNOWN_STRATEGY',
        `Strategy ${JSON.stringify(strategyId)} is not registered in ISOLATED PortfolioLedger`,
      );
    }
    return strategyId;
  }
}
