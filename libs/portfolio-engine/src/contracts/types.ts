import type { StrategyBar } from '@app/market-data';
import type {
  FactorContext,
  FactorOpinion,
  Li,
  SignalIntent,
} from '@app/strategy';
import type {
  ContextKey,
  ReadonlyTickBlackboard,
} from '../blackboard/tick-blackboard';
import type {
  EntryAnchorEnvelope,
  JsonArray,
  JsonObject,
  JsonPrimitive,
  JsonValue,
} from '../envelope/entry-anchor-envelope';
import { InvalidStrategySecurityKeyError } from '../portfolio-engine.errors';

export type {
  ContextKey,
  EntryAnchorEnvelope,
  JsonArray,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  Li,
  ReadonlyTickBlackboard,
};

/* ───────────────────────── 标识原语与复合键编解码 ───────────────────────── */

/** 策略唯一标识（离线配置取策略名，服务端模式由定义版本派生）。 */
export type StrategyId = string;

/** 归一化标准证券代码（如 `000001.SH`、`510300.SH`、`880003`）。 */
export type SecurityCode = string;

/** 组合引擎全链路唯一策略-标的复合主键。 */
export interface StrategySecurityKey {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
}

export const STRATEGY_SECURITY_KEY_SEPARATOR = '::' as const;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const VALIDATION_CACHE_LIMIT = 4096;
const VALIDATED_STRATEGY_IDS = new Set<string>();
const VALIDATED_SECURITY_CODES = new Set<string>();

function rememberValidated(cache: Set<string>, value: string): void {
  if (cache.size >= VALIDATION_CACHE_LIMIT) {
    cache.clear();
  }
  cache.add(value);
}

/**
 * 校验策略 ID 合法性（fail-closed：拒绝空串、首尾空白、控制字符、分隔符 `::` 及尾随 `:`）。
 */
export function assertValidStrategyId(
  strategyId: string,
): asserts strategyId is StrategyId {
  if (
    typeof strategyId === 'string' &&
    VALIDATED_STRATEGY_IDS.has(strategyId)
  ) {
    return;
  }
  if (
    typeof strategyId !== 'string' ||
    strategyId.length === 0 ||
    strategyId.trim() !== strategyId ||
    CONTROL_CHAR_PATTERN.test(strategyId) ||
    strategyId.includes(STRATEGY_SECURITY_KEY_SEPARATOR) ||
    strategyId.endsWith(':')
  ) {
    throw new InvalidStrategySecurityKeyError(
      `Invalid strategyId: ${JSON.stringify(strategyId)}`,
    );
  }
  rememberValidated(VALIDATED_STRATEGY_IDS, strategyId);
}

/**
 * 校验证券代码合法性（fail-closed：拒绝空串、首尾空白、控制字符、分隔符 `::` 及前导 `:`）。
 */
export function assertValidSecurityCode(
  securityCode: string,
): asserts securityCode is SecurityCode {
  if (
    typeof securityCode === 'string' &&
    VALIDATED_SECURITY_CODES.has(securityCode)
  ) {
    return;
  }
  if (
    typeof securityCode !== 'string' ||
    securityCode.length === 0 ||
    securityCode.trim() !== securityCode ||
    CONTROL_CHAR_PATTERN.test(securityCode) ||
    securityCode.includes(STRATEGY_SECURITY_KEY_SEPARATOR) ||
    securityCode.startsWith(':')
  ) {
    throw new InvalidStrategySecurityKeyError(
      `Invalid securityCode: ${JSON.stringify(securityCode)}`,
    );
  }
  rememberValidated(VALIDATED_SECURITY_CODES, securityCode);
}

/**
 * 校验 `(strategyId, securityCode)` 复合主键合法性。
 */
export function assertValidStrategySecurityKey(
  key: StrategySecurityKey,
): asserts key is StrategySecurityKey {
  if (!key || typeof key !== 'object') {
    throw new InvalidStrategySecurityKeyError(
      'StrategySecurityKey must be a non-null object',
    );
  }
  assertValidStrategyId(key.strategyId);
  assertValidSecurityCode(key.securityCode);
}

/**
 * 构造并冻结经校验的 `StrategySecurityKey`。
 */
export function createStrategySecurityKey(
  strategyId: StrategyId,
  securityCode: SecurityCode,
): StrategySecurityKey {
  assertValidStrategyId(strategyId);
  assertValidSecurityCode(securityCode);
  return Object.freeze({ strategyId, securityCode });
}

/**
 * 确定性编码 `(strategyId, securityCode)` 为复合字符串键（双射、fail-closed）。
 */
export function encodeStrategySecurityKey(key: StrategySecurityKey): string {
  assertValidStrategySecurityKey(key);
  return `${key.strategyId}${STRATEGY_SECURITY_KEY_SEPARATOR}${key.securityCode}`;
}

/**
 * 确定性解码复合字符串键回 `(strategyId, securityCode)`（fail-closed 拒绝空串与非法分隔符）。
 */
export function decodeStrategySecurityKey(
  encoded: string,
): StrategySecurityKey {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw new InvalidStrategySecurityKeyError(
      `Encoded StrategySecurityKey must be a non-empty string, got ${JSON.stringify(encoded)}`,
    );
  }
  if (CONTROL_CHAR_PATTERN.test(encoded)) {
    throw new InvalidStrategySecurityKeyError(
      `Encoded StrategySecurityKey must not contain control characters: ${JSON.stringify(encoded)}`,
    );
  }

  const firstIdx = encoded.indexOf(STRATEGY_SECURITY_KEY_SEPARATOR);
  const lastIdx = encoded.lastIndexOf(STRATEGY_SECURITY_KEY_SEPARATOR);
  if (firstIdx <= 0 || firstIdx !== lastIdx) {
    throw new InvalidStrategySecurityKeyError(
      `Encoded StrategySecurityKey must contain exactly one "${STRATEGY_SECURITY_KEY_SEPARATOR}" separator: ${JSON.stringify(encoded)}`,
    );
  }

  const strategyId = encoded.slice(0, firstIdx);
  const securityCode = encoded.slice(
    firstIdx + STRATEGY_SECURITY_KEY_SEPARATOR.length,
  );
  return createStrategySecurityKey(strategyId, securityCode);
}

/**
 * 判断两个复合主键是否指向同一 `(strategyId, securityCode)`。
 */
export function isSameStrategySecurityKey(
  left: StrategySecurityKey,
  right: StrategySecurityKey,
): boolean {
  assertValidStrategySecurityKey(left);
  assertValidStrategySecurityKey(right);
  return (
    left.strategyId === right.strategyId &&
    left.securityCode === right.securityCode
  );
}

/* ───────────────────────── 时钟与调度契约 ───────────────────────── */

export const ENGINE_TICK_KINDS = [
  'MARKET_OPEN_0930',
  'BAR_CLOSE_5M',
  'BAR_CLOSE_30M',
  'EOD_SENTINEL_1430',
  'EOD_SENTINEL_1450',
  'MARKET_CLOSE_1500',
] as const;

export type EngineTickKind = (typeof ENGINE_TICK_KINDS)[number];

/**
 * 策略独立时钟调度契约：
 * - `decisionTicks` 控制 `[1. Alpha -> 2. Lockout -> 3. Optimizer -> 5/7. Rebalancer]` 唤醒时点；
 * - `exitTicks` 控制 `[4. Risk/Exit -> 5/6. 卖单通道]` 独立唤醒时点；
 * - `exposureCapByTick` 可选控制同一策略内分时暴露封顶。
 */
export interface StrategySchedulePolicy {
  readonly strategyId: StrategyId;
  readonly decisionTicks: readonly EngineTickKind[];
  readonly exitTicks: readonly EngineTickKind[];
  readonly exposureCapByTick?: Readonly<
    Partial<Record<EngineTickKind, number>>
  >;
}

/* ───────────────────────── 面板切片与统一意图契约 ───────────────────────── */

/** 09:25 集合竞价 L1 盘口执行提示（仅供 `MARKET_OPEN_0930` 切片撮合判定，不污染 K 线滑窗）。 */
export interface AuctionExecutionHint {
  readonly assetClass: 'ETF' | 'STOCK' | 'INDEX';
  readonly auctionStatus: 'MATCHED' | 'UNMATCHED' | 'SUSPENDED';
  readonly bidVol1Lots: number;
  readonly askVol1Lots: number;
  readonly limitUpLi?: Li | null;
  readonly limitDownLi?: Li | null;
}

/**
 * 单时点横截面只读面板切片（`[0]` 冻结后向下游传递）。
 */
export interface PanelSlice {
  readonly effectiveTime: Date;
  readonly tickKind: EngineTickKind;
  readonly barsBySecurity: ReadonlyMap<SecurityCode, StrategyBar>;
  readonly tradableMask: ReadonlyMap<SecurityCode, boolean>;
  readonly blackboard: ReadonlyTickBlackboard;
  readonly featureRowRef?: unknown;
  readonly auctionExecutionHints?: ReadonlyMap<
    SecurityCode,
    AuctionExecutionHint
  >;
}

export type TargetIntentSource = 'ALPHA' | 'RISK_EXIT';
export type TargetIntentMode = 'WEIGHT' | 'EVENT';

/**
 * 统一意图模型：同时承载纯 Alpha 输出（`source: 'ALPHA'`）与独立风控出场否决（`source: 'RISK_EXIT'`）。
 */
export interface TargetIntent {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly effectiveTime: Date;
  readonly source: TargetIntentSource;
  readonly mode: TargetIntentMode;
  readonly targetWeight?: number;
  readonly scaleCurrentPosition?: number;
  readonly priorityScore?: number;
  readonly stage?: string;
  readonly reason?: string;
  readonly urgentRiskCut?: boolean;
  readonly originPluginId?: string;
  readonly entryAnchors?: EntryAnchorEnvelope;
}

/* ───────────────────────── [2] 冷却锁契约 ───────────────────────── */

export type RiskLockoutRule =
  | { readonly kind: 'SAME_DAY_ONLY'; readonly reason?: string }
  | {
      readonly kind: 'COOLDOWN_TRADING_DAYS';
      readonly tradingDays: number;
      readonly reason: string;
    }
  | { readonly kind: 'UNTIL_SIGNAL_RESETS'; readonly reason: string };

export interface RiskLockoutRegistry {
  lock(
    key: StrategySecurityKey,
    rule: RiskLockoutRule,
    effectiveTime: Date,
  ): void;
  isBuyBlocked(key: StrategySecurityKey, effectiveTime: Date): boolean;
  onTick(
    effectiveTime: Date,
    activeAlphaKeys: ReadonlySet<string>,
    isNewTradingDay: boolean,
  ): void;
}

/* ───────────────────────── [3A] 跨策略资金仲裁契约 ───────────────────────── */

export type PreemptionMode = 'FREEZE_NEW_ONLY' | 'PREEMPT_LIQUIDATE';

export const DEFAULT_PREEMPTION_MODE: PreemptionMode = 'FREEZE_NEW_ONLY';

export interface StrategyBudgetDirective {
  readonly strategyId: StrategyId;
  readonly maxBudgetRatio: number;
  readonly allowNewEntries: boolean;
  readonly forceLiquidateNonLocked: boolean;
  readonly preemptionMode?: PreemptionMode;
  readonly reason: string;
}

export interface StrategyBudgetArbiterInput {
  readonly slice: PanelSlice;
  readonly tickKind: EngineTickKind;
  readonly alphaIntentsByStrategy: ReadonlyMap<
    StrategyId,
    readonly TargetIntent[]
  >;
  readonly ledger: PortfolioLedgerSnapshot;
}

export interface StrategyBudgetArbiter {
  readonly preemptionMode: PreemptionMode;
  arbitrate(
    input: StrategyBudgetArbiterInput,
  ): ReadonlyMap<StrategyId, StrategyBudgetDirective>;
}

/* ───────────────────────── [3B] 策略内组合优化契约 ───────────────────────── */

export type SlotPreemptionPolicy = 'NO_PREEMPTION' | 'REPLACE_WEAKEST';

export const DEFAULT_SLOT_PREEMPTION_POLICY: SlotPreemptionPolicy =
  'NO_PREEMPTION';

export interface PortfolioOptimizerInput {
  readonly strategyId: StrategyId;
  readonly slice: PanelSlice;
  readonly tickKind: EngineTickKind;
  readonly alphaIntents: readonly TargetIntent[];
  readonly buyableMask: ReadonlyMap<SecurityCode, boolean>;
  readonly currentHeldCodes: ReadonlySet<SecurityCode>;
  readonly lockedMinWeights: ReadonlyMap<SecurityCode, number>;
  readonly grossExposureCap: number;
}

export interface TargetAllocation {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly mode: TargetIntentMode;
  readonly targetWeight: number;
  readonly priorityScore: number;
  readonly entryAnchors?: EntryAnchorEnvelope;
  readonly originPluginId?: string;
  readonly reason?: string;
}

export interface PortfolioOptimizer {
  optimize(input: PortfolioOptimizerInput): readonly TargetAllocation[];
}

/* ───────────────────────── [4] 独立风控出场与只读持仓视图契约 ───────────────────────── */

export type PositionLifecycleState = 'OPENED' | 'CLOSED' | 'REJECTED';

/**
 * 仅供 `[4]` 独立风控出场层消费的只读持仓视图：
 * 严格剥离 `actualAvgCostLi`、`accumulatedBuyFeesLi` 与任何现金字段，防止实盘滑点污染策略信号轨迹。
 */
export interface StrategyPositionView {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly lifecycleState: PositionLifecycleState;
  readonly logicalShares: number;
  readonly entryAnchors?: EntryAnchorEnvelope;
  readonly openedAt?: Date;
}

export interface LogicalLotState {
  readonly lotId: string;
  readonly openedAtIso: string;
  readonly remainingShares: number;
  readonly entryAnchors: EntryAnchorEnvelope;
  readonly highestCloseSinceEntryLi?: Li;
  readonly trailingStopPriceLi?: Li;
  readonly stage?: string;
  readonly meta?: Readonly<JsonObject>;
}

export interface MergedPositionExitState {
  readonly mode: 'MERGED';
  readonly highestCloseSinceEntryLi?: Li;
  readonly currentStage?: string;
  readonly unifiedStopPriceLi?: Li;
  readonly meta?: Readonly<JsonObject>;
}

export interface MultiLotPositionExitState {
  readonly mode: 'MULTI_LOT';
  readonly lots: readonly LogicalLotState[];
}

export type PositionExitState =
  | MergedPositionExitState
  | MultiLotPositionExitState;

export interface PositionExitEvaluationInput {
  readonly slice: PanelSlice;
  readonly position: StrategyPositionView;
  readonly prevState?: PositionExitState;
  readonly isT0Security?: boolean;
}

export interface PositionExitEvaluationResult {
  readonly nextState?: PositionExitState;
  readonly overrideIntent?: TargetIntent;
  readonly lockoutRule?: RiskLockoutRule;
}

export interface PositionExitPlugin {
  readonly id: string;
  evaluateExit(
    input: PositionExitEvaluationInput,
  ): PositionExitEvaluationResult;
}

export interface ExitStateStore {
  get(key: StrategySecurityKey): PositionExitState | undefined;
  set(key: StrategySecurityKey, state: PositionExitState): void;
  delete(key: StrategySecurityKey): boolean;
  scaleLotsProRata(key: StrategySecurityKey, remainingRatio: number): void;
}

/* ───────────────────────── [5/6/7] 两阶段调仓、下单与净额模式契约 ───────────────────────── */

export type OrderSizingSpec =
  | { readonly kind: 'EXACT_SHARES'; readonly shares: number }
  | {
      readonly kind: 'CASH_BUFFER_RATIO';
      readonly bufferRatio: number;
      readonly requestedQuantity: number;
    };

export type PortfolioOrderSide = 'BUY' | 'SELL';

export type PortfolioOrderType = 'MARKET' | 'LIMIT' | 'STOP';

export interface OrderRequest {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly side: PortfolioOrderSide;
  readonly sizing: OrderSizingSpec;
  readonly priorityScore: number;
  readonly urgentRiskCut?: boolean;
  readonly intentSource?: TargetIntentSource;
  readonly orderType?: PortfolioOrderType;
  readonly stopPriceLi?: Li;
  readonly limitPriceLi?: Li;
  readonly entryAnchors?: EntryAnchorEnvelope;
  readonly reason?: string;
}

export type CashShortfallPolicy = 'PRO_RATA_SCALE' | 'PRIORITY_TRUNCATE';

export type SecurityLotSizeMap = ReadonlyMap<SecurityCode, number>;

export interface PlanSellOrdersInput {
  readonly slice: PanelSlice;
  readonly finalIntents: readonly TargetIntent[];
  readonly ledger: PortfolioLedgerSnapshot;
  /** next_bar_open 日终结转次日开盘执行时设为 true，按次日 T+1 解冻后全量可卖份额核算卖单 */
  readonly assumePostDayCloseUnlocked?: boolean;
  /** 按标的覆写最小交易手数（如指数虚拟标的 000001.SH 配 lotSize=1，ETF 默认 100） */
  readonly lotSizeBySecurity?: SecurityLotSizeMap;
}

export interface PlanBuyOrdersInput {
  readonly slice: PanelSlice;
  readonly finalIntents: readonly TargetIntent[];
  readonly ledgerAfterSells: PortfolioLedgerSnapshot;
  /** next_bar_open 次根开盘撮合阶段设为 true，使买单股数估算与权益基准与 Broker 开盘扣款价同口径 */
  readonly useOpenPrice?: boolean;
  /** 按标的覆写最小交易手数（如指数虚拟标的 000001.SH 配 lotSize=1，ETF 默认 100） */
  readonly lotSizeBySecurity?: SecurityLotSizeMap;
}

export interface PortfolioRebalancer {
  readonly cashShortfallPolicy: CashShortfallPolicy;
  planSellOrders(input: PlanSellOrdersInput): readonly OrderRequest[];
  planBuyOrders(input: PlanBuyOrdersInput): readonly OrderRequest[];
}

export type NettingMode = 'DISABLED' | 'INTERNAL_NETTING';

export const DEFAULT_NETTING_MODE: NettingMode = 'DISABLED';

/* ───────────────────────── 双层账本快照契约 ───────────────────────── */

/**
 * 逻辑子账本单条持仓状态（主键 `(strategyId, securityCode)`）。
 */
export interface LogicalPositionState {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly lifecycleState: PositionLifecycleState;
  readonly shares: number;
  readonly virtualT1FrozenShares: number;
  readonly entryAnchors?: EntryAnchorEnvelope;
  readonly openedAt?: Date;
  readonly lastUpdatedAt?: Date;
  readonly lastRejectionReason?: string;
}

/**
 * 物理账户账本单标的持仓状态（主键 `securityCode`）。
 */
export interface PhysicalPositionState {
  readonly securityCode: SecurityCode;
  readonly totalShares: number;
  readonly sellableShares: number;
  readonly actualAvgCostLi: Li;
  readonly accumulatedBuyFeesLi: Li;
  readonly realizedPnlLi: Li;
  readonly lastPriceLi: Li;
}

/**
 * 双层账本不可变只读快照。
 */
export interface PortfolioLedgerSnapshot {
  readonly effectiveTime: Date;
  readonly totalPhysicalCashLi: Li;
  readonly availableCashByStrategyLi: ReadonlyMap<StrategyId, Li>;
  readonly logicalPositions: ReadonlyMap<string, LogicalPositionState>;
  readonly physicalPositions: ReadonlyMap<SecurityCode, PhysicalPositionState>;
}

/* ───────────────────────── [1] 时序插件适配契约 ───────────────────────── */

/**
 * 纯时序 Alpha 插件适配契约：
 * 严禁包含 `positionView` 参数，保障 `[1]` 纯行情层零持仓耦合。
 */
export interface TimeSeriesPluginAdapter {
  adaptSliceToFactorContext(
    slice: PanelSlice,
    securityCode: SecurityCode,
  ): FactorContext;
  mapOpinionToTargetIntent(
    strategyId: StrategyId,
    securityCode: SecurityCode,
    opinion: FactorOpinion,
    signalIntent?: SignalIntent,
  ): TargetIntent;
}
