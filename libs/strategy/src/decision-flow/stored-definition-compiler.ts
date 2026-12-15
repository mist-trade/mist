import type { StrategyMarketSource } from '@app/market-data';
import type { DecisionFlowNode } from './decision-flow.types';
import type { ExternalContextRequirement } from '../kernel/kernel.types';
import {
  LegacyStrategyCompiler,
  type LegacyChanBspPlanLike,
} from './legacy-strategy-compiler';
import { compileStoredStrategyRuleWithNormalized } from '../rules/strategy-rule.compiler';
import type { StrategySignalKind } from '../rules/strategy-rule.types';
import { ensureStandardPluginsRegistered } from '../factor/standard-plugins';
import {
  factorPluginRegistry,
  type FactorPluginRegistry,
} from '../factor/factor-plugin-registry';

export type StoredDefinitionSourceKind =
  | 'rule_dsl'
  | 'chan_bsp'
  | 'decision_flow';

export interface StoredDefinitionCompileInput {
  readonly kind: StoredDefinitionSourceKind;
  /** version.rule 原始 JSON */
  readonly rule: Record<string, unknown>;
  readonly signalKind?: StrategySignalKind;
  /** 可选评估主周期（透传给插件 resolveContextRequirements，缺省保持插件默认） */
  readonly evaluationPeriod?: number;
}

export interface CompiledPortfolioAssemblySpec {
  readonly assemblyId: string;
  readonly options?: Readonly<Record<string, unknown>>;
  /** 编译期强校验后的标的手数覆写映射（非法键或非正整数手数直接失败）。 */
  readonly lotSizeBySecurity?: Readonly<Record<string, number>>;
  /** 编译期强校验后的标的权威数据源映射（非法键或非法数据源直接失败）。 */
  readonly sourcesBySecurity?: Readonly<
    Record<string, readonly StrategyMarketSource[]>
  >;
  /** 可选切版账本对账起点（YYYY-MM-DD 或带时区 RFC3339 时间戳）。 */
  readonly ledgerEpoch?: string;
}

export interface CompiledStoredDefinition {
  /** 统一决策流树（运行时唯一求值形态） */
  readonly flow: DecisionFlowNode;
  readonly requiredBarCount: number;
  /** context 周期 → 最少保留根数（由插件元数据推导，可能为空对象） */
  readonly contextRequirements: Readonly<Record<number, number>>;
  /** context 周期 → 滑窗保留上限（由插件 resolveContextWindowBudgets 推导，可能为空对象） */
  readonly contextWindowBudgets?: Readonly<Record<number, number>>;
  /** 跨标的上下文依赖（由插件元数据推导，可能为空数组） */
  readonly externalContextRequirements: readonly ExternalContextRequirement[];
  /** 轻量监控周期集合（如 [5]，由规则或插件元数据汇总，可能为空数组） */
  readonly surveillancePeriods: readonly number[];
  readonly sourceKind: StoredDefinitionSourceKind;
  /** 快照：rule_dsl 为归一化规则，其余为原 rule */
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
  /** 外部通用组合装配声明（仅当 decision_flow 规则声明 portfolioAssemblyId 时存在） */
  readonly portfolioAssembly?: CompiledPortfolioAssemblySpec;
  /** 可选切版账本对账起点（仅作为启动对账过滤边界，不改变水合回放窗口）。 */
  readonly ledgerEpoch?: string;
}

export type StoredDefinitionCompileErrorCode =
  | 'RULE_DSL_COMPILE_FAILED'
  | 'CHAN_BSP_CONFIG_INVALID'
  | 'DECISION_FLOW_RULE_INVALID';

export class StoredDefinitionCompileError extends Error {
  constructor(
    public readonly code: StoredDefinitionCompileErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'StoredDefinitionCompileError';
  }
}

const CHAN_BSP_UNITS = new Set(['bi', 'duan']);
const CHAN_BSP_DIRECTIONS = new Set(['buy', 'sell', 'both']);
const DECISION_FLOW_DEFAULT_REQUIRED_BAR_COUNT = 50;
const PORTFOLIO_ASSEMBLY_ID_MAX_LENGTH = 128;
const PORTFOLIO_ASSEMBLY_MANAGED_FLOW: DecisionFlowNode = Object.freeze({
  id: 'portfolio_assembly_managed',
  type: 'TERMINAL',
  action: 'ABORT',
  reason: 'Managed by external portfolio assembly',
});
const ERROR_CODE_FLOW_INVALID: StoredDefinitionCompileErrorCode =
  'DECISION_FLOW_RULE_INVALID';
const NODE_TYPE_GUARD = 'GUARD';
const NODE_TYPE_BRANCH = 'BRANCH';
const NODE_TYPE_EXTRACTOR = 'EXTRACTOR';
const NODE_TYPE_TERMINAL = 'TERMINAL';
const RETIRED_MIN_CONFIDENCE_KEY = 'minConfidence';
const VALID_STATIC_MARKET_SOURCES: ReadonlySet<string> = new Set([
  'ef',
  'tdx',
  'qmt',
  'synthetic',
]);
const VENDOR_MARKET_SOURCE_PATTERN = /^vendor_[a-z0-9][a-z0-9_-]*$/;
const LEDGER_EPOCH_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const LEDGER_EPOCH_RFC3339_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SHANGHAI_MIDNIGHT_ISO_SUFFIX = 'T00:00:00.000+08:00';

/**
 * 存量策略定义统一编译入口（编译边界唯一收口）。
 *
 * 三种来源 kind 全部产出 decision_flow 求值计划：
 * - decision_flow：rule 即树，直接采用；
 * - rule_dsl：编译为执行计划后经 LegacyStrategyCompiler 套单 GUARD 树
 *   （插件内复用同一 DSL 求值器，字段/算子语义不变）；
 * - chan_bsp：结构化校验后经 LegacyStrategyCompiler 套 plugin.chan.bsp GUARD 树。
 *
 * `registry` 缺省时使用全局单例注册表（生产编译路径）；显式传入时
 * （dev server 本地会话，含外部私有插件）以传入注册表解析插件引用。
 * 调用方（signal registry / 回测命令服务 / dev-server 会话）禁止各自实现分派。
 */
function failFlowInvalid(message: string): never {
  throw new StoredDefinitionCompileError(ERROR_CODE_FLOW_INVALID, message);
}

function buildCompiledFlowResult(params: {
  flow: DecisionFlowNode;
  requiredBarCount: number;
  sourceKind: StoredDefinitionSourceKind;
  ruleSnapshot: Readonly<Record<string, unknown>>;
  registry: FactorPluginRegistry;
  evaluationPeriod?: number;
  explicitSurveillancePeriods?: unknown;
  ledgerEpoch?: string;
}): CompiledStoredDefinition {
  const { flow, registry, evaluationPeriod } = params;
  return {
    flow,
    requiredBarCount: params.requiredBarCount,
    contextRequirements: deriveContextRequirements(
      flow,
      registry,
      evaluationPeriod,
    ),
    contextWindowBudgets: deriveContextWindowBudgets(
      flow,
      registry,
      evaluationPeriod,
    ),
    externalContextRequirements: deriveExternalContextRequirements(
      flow,
      registry,
    ),
    surveillancePeriods: deriveSurveillancePeriods(
      flow,
      registry,
      evaluationPeriod,
      params.explicitSurveillancePeriods,
    ),
    sourceKind: params.sourceKind,
    ruleSnapshot: params.ruleSnapshot,
    ...(params.ledgerEpoch !== undefined
      ? { ledgerEpoch: params.ledgerEpoch }
      : {}),
  };
}

export function compileStoredDefinitionVersion(
  input: StoredDefinitionCompileInput,
  registry: FactorPluginRegistry = factorPluginRegistry,
): CompiledStoredDefinition {
  switch (input.kind) {
    case 'decision_flow': {
      if (
        input.rule &&
        typeof input.rule === 'object' &&
        'portfolioAssemblyId' in input.rule
      ) {
        return compilePortfolioAssemblyDecisionFlow(input.rule);
      }
      // 创建链路（strategy-definition.service）以 { rootNode, requiredBarCount } 包装存储；裸树形状兼容直存。
      const payload = input.rule as {
        rootNode?: DecisionFlowNode;
        requiredBarCount?: unknown;
        surveillancePeriods?: unknown;
      };
      const rawEpoch = input.rule.ledgerEpoch ?? input.rule.effectiveFrom;
      return buildCompiledFlowResult({
        flow: validateDecisionFlowTree(payload?.rootNode ?? payload),
        requiredBarCount:
          typeof input.rule.requiredBarCount === 'number'
            ? input.rule.requiredBarCount
            : DECISION_FLOW_DEFAULT_REQUIRED_BAR_COUNT,
        sourceKind: 'decision_flow',
        ruleSnapshot: input.rule,
        registry,
        evaluationPeriod: input.evaluationPeriod,
        explicitSurveillancePeriods: payload?.surveillancePeriods,
        ledgerEpoch:
          rawEpoch === undefined ? undefined : normalizeLedgerEpoch(rawEpoch),
      });
    }
    case 'rule_dsl': {
      try {
        const compilation = compileStoredStrategyRuleWithNormalized(
          input.rule,
          input.signalKind ?? 'entry',
        );
        return buildCompiledFlowResult({
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            compilation.plan,
            input.signalKind ?? 'entry',
          ),
          requiredBarCount: compilation.plan.requiredBarCount,
          sourceKind: 'rule_dsl',
          ruleSnapshot: compilation.normalizedRule as Readonly<
            Record<string, unknown>
          >,
          registry,
          evaluationPeriod: input.evaluationPeriod,
        });
      } catch (error) {
        throw new StoredDefinitionCompileError(
          'RULE_DSL_COMPILE_FAILED',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    case 'chan_bsp': {
      const chanPlan = validateChanBspRule(input.rule);
      return buildCompiledFlowResult({
        flow: LegacyStrategyCompiler.compileChanBspToDecisionFlow(chanPlan),
        requiredBarCount:
          chanPlan.requiredBarCount ?? DEFAULT_REQUIRED_BAR_COUNT,
        sourceKind: 'chan_bsp',
        ruleSnapshot: input.rule,
        registry,
        evaluationPeriod: input.evaluationPeriod,
      });
    }
    default: {
      failFlowInvalid(
        `unsupported strategy kind: ${String((input as { kind?: unknown }).kind)}`,
      );
    }
  }
}

const DEFAULT_REQUIRED_BAR_COUNT = 60;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidMarketSource(value: string): value is StrategyMarketSource {
  return (
    VALID_STATIC_MARKET_SOURCES.has(value) ||
    VENDOR_MARKET_SOURCE_PATTERN.test(value)
  );
}

/** 强校验并归一化 `lotSizeBySecurity`（非法键或非正整数手数直接抛 `DECISION_FLOW_RULE_INVALID`）。 */
export function normalizePortfolioLotSizeBySecurity(
  raw: unknown,
): Readonly<Record<string, number>> {
  if (!isPlainRecord(raw)) {
    failFlowInvalid(
      'decision flow portfolioAssembly options.lotSizeBySecurity must be a plain object',
    );
  }
  const normalized: Record<string, number> = {};
  for (const [rawCode, lotSize] of Object.entries(raw)) {
    const code = rawCode.trim();
    if (
      !code ||
      typeof lotSize !== 'number' ||
      !Number.isSafeInteger(lotSize) ||
      lotSize <= 0
    ) {
      failFlowInvalid(
        `decision flow portfolioAssembly options.lotSizeBySecurity[${String(rawCode)}] must be a positive safe integer`,
      );
    }
    normalized[code] = lotSize;
  }
  return Object.freeze(normalized);
}

/** 强校验并归一化 `sourcesBySecurity`（非法键、空列表或未知数据源直接抛 `DECISION_FLOW_RULE_INVALID`）。 */
export function normalizePortfolioSourcesBySecurity(
  raw: unknown,
): Readonly<Record<string, readonly StrategyMarketSource[]>> {
  if (!isPlainRecord(raw)) {
    failFlowInvalid(
      'decision flow portfolioAssembly options.sourcesBySecurity must be a plain object',
    );
  }
  const normalized: Record<string, readonly StrategyMarketSource[]> = {};
  for (const [rawCode, rawSources] of Object.entries(raw)) {
    const code = rawCode.trim();
    if (!code) {
      failFlowInvalid(
        'decision flow portfolioAssembly options.sourcesBySecurity contains an empty security code key',
      );
    }
    const rawList = Array.isArray(rawSources)
      ? rawSources
      : typeof rawSources === 'string'
        ? [rawSources]
        : null;
    if (!rawList?.length) {
      failFlowInvalid(
        `decision flow portfolioAssembly options.sourcesBySecurity[${code}] must be a non-empty source string or array`,
      );
    }
    const deduped: StrategyMarketSource[] = [];
    for (const item of rawList) {
      const trimmed = typeof item === 'string' ? item.trim() : '';
      if (!trimmed || !isValidMarketSource(trimmed)) {
        failFlowInvalid(
          `decision flow portfolioAssembly options.sourcesBySecurity[${code}] contains invalid market source: ${String(item)}`,
        );
      }
      if (!deduped.includes(trimmed)) deduped.push(trimmed);
    }
    normalized[code] = Object.freeze(deduped);
  }
  return Object.freeze(normalized);
}

/** 强校验切版账本起点（`YYYY-MM-DD` 上海自然日或带时区 RFC3339 时间戳）。 */
export function normalizeLedgerEpoch(raw: unknown): string {
  if (typeof raw !== 'string') {
    failFlowInvalid(
      `decision flow ledgerEpoch must be an ISO date (YYYY-MM-DD) or RFC3339 timestamp, got ${String(raw)}`,
    );
  }
  const trimmed = raw.trim();
  const dateMatch = LEDGER_EPOCH_DATE_PATTERN.exec(trimmed);
  if (dateMatch !== null) {
    const [year, month, day] = [
      Number(dateMatch[1]),
      Number(dateMatch[2]),
      Number(dateMatch[3]),
    ];
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (
      probe.getUTCFullYear() !== year ||
      probe.getUTCMonth() + 1 !== month ||
      probe.getUTCDate() !== day
    ) {
      failFlowInvalid(
        `decision flow ledgerEpoch is not a valid calendar date: ${trimmed}`,
      );
    }
    return trimmed;
  }
  if (
    LEDGER_EPOCH_RFC3339_PATTERN.test(trimmed) &&
    !Number.isNaN(Date.parse(trimmed))
  ) {
    return trimmed;
  }
  failFlowInvalid(
    `decision flow ledgerEpoch must be YYYY-MM-DD or RFC3339 timestamp with timezone, got ${trimmed}`,
  );
}

/** 将已校验的 `ledgerEpoch` 解析为确定性毫秒时间戳（`YYYY-MM-DD` 按上海零点 `00:00:00+08:00` 解析）。 */
export function parseLedgerEpochToMs(ledgerEpoch: string): {
  readonly epochMs: number;
  readonly isDateOnly: boolean;
} {
  const normalized = normalizeLedgerEpoch(ledgerEpoch);
  const isDateOnly = LEDGER_EPOCH_DATE_PATTERN.test(normalized);
  return {
    epochMs: Date.parse(
      isDateOnly ? `${normalized}${SHANGHAI_MIDNIGHT_ISO_SUFFIX}` : normalized,
    ),
    isDateOnly,
  };
}

function compilePortfolioAssemblyDecisionFlow(
  rule: Record<string, unknown>,
): CompiledStoredDefinition {
  const rawAssemblyId = rule.portfolioAssemblyId;
  if (
    typeof rawAssemblyId !== 'string' ||
    !rawAssemblyId ||
    rawAssemblyId.trim() !== rawAssemblyId ||
    rawAssemblyId.length > PORTFOLIO_ASSEMBLY_ID_MAX_LENGTH
  ) {
    failFlowInvalid(
      `decision flow portfolioAssemblyId must be a trimmed non-empty string with length <= ${PORTFOLIO_ASSEMBLY_ID_MAX_LENGTH}`,
    );
  }
  if (rule.options !== undefined && !isPlainRecord(rule.options)) {
    failFlowInvalid(
      'decision flow portfolioAssembly options must be a plain object',
    );
  }
  const opts = rule.options as Record<string, unknown> | undefined;
  const lotSizeBySecurity =
    opts?.lotSizeBySecurity !== undefined
      ? normalizePortfolioLotSizeBySecurity(opts.lotSizeBySecurity)
      : undefined;
  const sourcesBySecurity =
    opts?.sourcesBySecurity !== undefined
      ? normalizePortfolioSourcesBySecurity(opts.sourcesBySecurity)
      : undefined;
  const rawEpoch =
    rule.ledgerEpoch ??
    rule.effectiveFrom ??
    opts?.ledgerEpoch ??
    opts?.effectiveFrom;
  const ledgerEpoch =
    rawEpoch === undefined ? undefined : normalizeLedgerEpoch(rawEpoch);
  const rawSurv = rule.surveillancePeriods;
  const surveillancePeriods: readonly number[] =
    Array.isArray(rawSurv) &&
    rawSurv.every(
      (p): p is number =>
        typeof p === 'number' && Number.isSafeInteger(p) && p > 0,
    )
      ? Object.freeze([...new Set(rawSurv)].sort((a, b) => a - b))
      : Object.freeze([]);
  const portfolioAssembly: CompiledPortfolioAssemblySpec = Object.freeze({
    assemblyId: rawAssemblyId,
    ...(opts !== undefined ? { options: opts } : {}),
    ...(lotSizeBySecurity !== undefined ? { lotSizeBySecurity } : {}),
    ...(sourcesBySecurity !== undefined ? { sourcesBySecurity } : {}),
    ...(ledgerEpoch !== undefined ? { ledgerEpoch } : {}),
  });

  return {
    flow: PORTFOLIO_ASSEMBLY_MANAGED_FLOW,
    requiredBarCount:
      typeof rule.requiredBarCount === 'number'
        ? rule.requiredBarCount
        : DECISION_FLOW_DEFAULT_REQUIRED_BAR_COUNT,
    contextRequirements: Object.freeze({}),
    contextWindowBudgets: Object.freeze({}),
    externalContextRequirements: Object.freeze([]),
    surveillancePeriods,
    sourceKind: 'decision_flow',
    ruleSnapshot: rule,
    portfolioAssembly,
    ...(ledgerEpoch !== undefined ? { ledgerEpoch } : {}),
  };
}

function validateChanBspRule(
  rule: Record<string, unknown>,
): LegacyChanBspPlanLike {
  const failChan = (msg: string): never => {
    throw new StoredDefinitionCompileError('CHAN_BSP_CONFIG_INVALID', msg);
  };
  const { units, direction, points: rawPoints, requiredBarCount } = rule;
  if (typeof units !== 'string' || !CHAN_BSP_UNITS.has(units)) {
    failChan(
      `chan_bsp config units must be 'bi' or 'duan', got: ${String(units)}`,
    );
  }
  if (typeof direction !== 'string' || !CHAN_BSP_DIRECTIONS.has(direction)) {
    failChan(
      `chan_bsp config direction must be 'buy' | 'sell' | 'both', got: ${String(direction)}`,
    );
  }
  if (!isPlainRecord(rawPoints)) {
    return failChan('chan_bsp config points must be an object of booleans');
  }
  const points = {
    first: rawPoints.first === true,
    second: rawPoints.second === true,
    third: rawPoints.third === true,
  };
  if (!points.first && !points.second && !points.third) {
    failChan('at least one of points.first/second/third must be enabled');
  }
  return {
    units: units as 'bi' | 'duan',
    direction: direction as 'buy' | 'sell' | 'both',
    points,
    ...(typeof requiredBarCount === 'number' ? { requiredBarCount } : {}),
  };
}

/**
 * 递归校验决策流树（严格 fail-closed、零兼容忽略）：
 * - 任一节点包含已退役 `minConfidence`（非 undefined）→ 抛 `DECISION_FLOW_RULE_INVALID`；
 * - 任一节点 `type === 'CONSENSUS'` 或未知节点类型 → 抛 `DECISION_FLOW_RULE_INVALID`；
 * - 缺失必要结构（id/type/子节点）→ 抛 `DECISION_FLOW_RULE_INVALID`。
 */
const VALID_BRANCH_OPERATORS = new Set([
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
]);
const VALID_TERMINAL_ACTIONS = new Set(['BUY', 'SELL', 'ABORT', 'INHERIT']);

export function validateDecisionFlowTree(rawRoot: unknown): DecisionFlowNode {
  const activePath = new Set<object>();
  const validated = new Set<object>();
  const seenIds = new Map<string, object>();

  const visit = (rawNode: unknown, pathDesc: string): void => {
    if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) {
      failFlowInvalid(
        `decision flow node at ${pathDesc} must be a non-null object`,
      );
    }
    if (activePath.has(rawNode))
      failFlowInvalid(`decision flow contains a cycle at ${pathDesc}`);
    if (validated.has(rawNode)) return;

    const record = rawNode as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) {
      failFlowInvalid(
        `decision flow node at ${pathDesc} must have a non-empty string id`,
      );
    }
    const existingWithSameId = seenIds.get(record.id);
    if (existingWithSameId !== undefined && existingWithSameId !== rawNode) {
      failFlowInvalid(
        `decision flow contains duplicate node id "${record.id}" at ${pathDesc}`,
      );
    }
    seenIds.set(record.id, rawNode);
    if (typeof record.type !== 'string' || record.type.length === 0) {
      failFlowInvalid(
        `decision flow node [${record.id}] at ${pathDesc} must have a string type`,
      );
    }
    if (
      RETIRED_MIN_CONFIDENCE_KEY in record &&
      record[RETIRED_MIN_CONFIDENCE_KEY] !== undefined
    ) {
      failFlowInvalid(
        `decision flow node [${record.id}] contains retired field "${RETIRED_MIN_CONFIDENCE_KEY}"`,
      );
    }

    activePath.add(rawNode);

    switch (record.type) {
      case NODE_TYPE_GUARD:
        if (
          typeof record.pluginId !== 'string' ||
          record.pluginId.trim().length === 0
        ) {
          failFlowInvalid(
            `decision flow GUARD node [${record.id}] must define a non-empty string pluginId`,
          );
        }
        visit(record.onPass, `${record.id}.onPass`);
        if (record.onFail !== undefined)
          visit(record.onFail, `${record.id}.onFail`);
        break;
      case NODE_TYPE_BRANCH: {
        const condition = record.condition;
        if (
          !condition ||
          typeof condition !== 'object' ||
          Array.isArray(condition)
        ) {
          failFlowInvalid(
            `decision flow BRANCH node [${record.id}] must define condition`,
          );
        }
        const condRecord = condition as Record<string, unknown>;
        if (
          typeof condRecord.operator !== 'string' ||
          !VALID_BRANCH_OPERATORS.has(condRecord.operator)
        ) {
          failFlowInvalid(
            `decision flow BRANCH node [${record.id}] has invalid condition operator: ${String(condRecord.operator)}`,
          );
        }
        if (
          condRecord.pluginId !== undefined &&
          (typeof condRecord.pluginId !== 'string' ||
            condRecord.pluginId.trim().length === 0)
        ) {
          failFlowInvalid(
            `decision flow BRANCH node [${record.id}] condition.pluginId must be a non-empty string`,
          );
        }
        const branches = record.branches;
        if (
          !branches ||
          typeof branches !== 'object' ||
          Array.isArray(branches)
        ) {
          failFlowInvalid(
            `decision flow BRANCH node [${record.id}] must define branches`,
          );
        }
        const branchRecord = branches as Record<string, unknown>;
        visit(branchRecord.true, `${record.id}.branches.true`);
        visit(branchRecord.false, `${record.id}.branches.false`);
        break;
      }
      case NODE_TYPE_EXTRACTOR:
        if (
          typeof record.pluginId !== 'string' ||
          record.pluginId.trim().length === 0
        ) {
          failFlowInvalid(
            `decision flow EXTRACTOR node [${record.id}] must define a non-empty string pluginId`,
          );
        }
        if (
          typeof record.exportAttributeKey !== 'string' ||
          record.exportAttributeKey.trim().length === 0
        ) {
          failFlowInvalid(
            `decision flow EXTRACTOR node [${record.id}] must define a non-empty string exportAttributeKey`,
          );
        }
        visit(record.next, `${record.id}.next`);
        break;
      case NODE_TYPE_TERMINAL:
        if (
          typeof record.action !== 'string' ||
          !VALID_TERMINAL_ACTIONS.has(record.action)
        ) {
          failFlowInvalid(
            `decision flow TERMINAL node [${record.id}] has invalid action: ${String(record.action)}`,
          );
        }
        break;
      default:
        failFlowInvalid(
          `decision flow node [${record.id}] has unsupported or retired type: ${record.type}`,
        );
    }

    activePath.delete(rawNode);
    validated.add(rawNode);
  };

  visit(rawRoot, 'root');
  return rawRoot as DecisionFlowNode;
}

/**
 * 遍历决策流树收集全部插件引用（GUARD/EXTRACTOR 节点及 BRANCH 条件插件）。
 */
function collectPluginReferences(
  root: DecisionFlowNode,
): Map<string, Record<string, unknown> | undefined> {
  const references = new Map<string, Record<string, unknown> | undefined>();
  const visited = new Set<string>();
  const visit = (node: DecisionFlowNode | null | undefined): void => {
    if (!node) return;
    if (visited.has(node.id)) return;
    visited.add(node.id);
    switch (node.type) {
      case NODE_TYPE_GUARD:
        references.set(node.pluginId, node.params);
        visit(node.onPass);
        if (node.onFail) visit(node.onFail);
        return;
      case NODE_TYPE_BRANCH:
        if (
          node.condition.pluginId &&
          !references.has(node.condition.pluginId)
        ) {
          references.set(node.condition.pluginId, undefined);
        }
        visit(node.branches.true);
        visit(node.branches.false);
        return;
      case NODE_TYPE_EXTRACTOR:
        references.set(node.pluginId, node.params);
        visit(node.next);
        return;
      case NODE_TYPE_TERMINAL:
        return;
    }
  };
  visit(root);
  return references;
}

/**
 * context 需求推导（编译边界唯一实现）：
 * 遍历树内插件节点，从插件注册表取 `resolveContextRequirements(params)`，
 * 按 period 取 max 合并。插件未注册或声明非法 → 编译失败（fail-closed）。
 * 未声明 context 的插件不产生任何需求（等价现状）。
 *
 * `registry` 缺省时使用全局单例注册表（存量编译路径，自动补注册标准插件）；
 * 显式传入时（dev server 本地会话等）以传入注册表为准，不做模块级补注册。
 */
function resolveFlowPlugins(
  flow: DecisionFlowNode,
  registry: FactorPluginRegistry,
) {
  const references = collectPluginReferences(flow);
  if (references.size === 0) return [];
  if (registry === factorPluginRegistry) {
    ensureStandardPluginsRegistered();
  }
  return [...references].map(([pluginId, params]) => {
    const plugin = registry.get(pluginId);
    if (!plugin) {
      failFlowInvalid(
        `decision flow references unknown factor plugin: ${pluginId}`,
      );
    }
    return { pluginId, params, plugin };
  });
}

function mergePositivePeriodMap(
  plugins: ReturnType<typeof resolveFlowPlugins>,
  pick: (
    plugin: ReturnType<typeof resolveFlowPlugins>[number]['plugin'],
    params: Record<string, unknown> | undefined,
  ) => Readonly<Record<number, number>> | undefined,
  label: string,
): Readonly<Record<number, number>> {
  if (plugins.length === 0) return {};
  const merged: Record<number, number> = {};
  for (const { pluginId, params, plugin } of plugins) {
    const resolved = pick(plugin, params);
    if (!resolved) continue;
    for (const [rawPeriod, rawBars] of Object.entries(resolved)) {
      const period = Number(rawPeriod);
      if (
        !Number.isSafeInteger(period) ||
        period <= 0 ||
        typeof rawBars !== 'number' ||
        !Number.isSafeInteger(rawBars) ||
        rawBars <= 0
      ) {
        failFlowInvalid(
          `factor plugin ${pluginId} declared an invalid ${label}: ${rawPeriod}=${String(rawBars)}`,
        );
      }
      merged[period] = Math.max(merged[period] ?? 0, rawBars);
    }
  }
  return merged;
}

export function deriveContextRequirements(
  flow: DecisionFlowNode,
  registry: FactorPluginRegistry = factorPluginRegistry,
  evaluationPeriod?: number,
): Readonly<Record<number, number>> {
  const ctxOpt =
    evaluationPeriod !== undefined ? { evaluationPeriod } : undefined;
  return mergePositivePeriodMap(
    resolveFlowPlugins(flow, registry),
    (plugin, params) => plugin.resolveContextRequirements?.(params, ctxOpt),
    'context requirement',
  );
}

export function deriveContextWindowBudgets(
  flow: DecisionFlowNode,
  registry: FactorPluginRegistry = factorPluginRegistry,
  evaluationPeriod?: number,
): Readonly<Record<number, number>> {
  const ctxOpt =
    evaluationPeriod !== undefined ? { evaluationPeriod } : undefined;
  return mergePositivePeriodMap(
    resolveFlowPlugins(flow, registry),
    (plugin, params) => plugin.resolveContextWindowBudgets?.(params, ctxOpt),
    'context window budget',
  );
}

export function deriveExternalContextRequirements(
  flow: DecisionFlowNode,
  registry: FactorPluginRegistry = factorPluginRegistry,
): readonly ExternalContextRequirement[] {
  const plugins = resolveFlowPlugins(flow, registry);
  if (plugins.length === 0) return [];
  const merged = new Map<string, ExternalContextRequirement>();
  for (const { pluginId, params, plugin } of plugins) {
    for (const req of plugin.resolveExternalContextRequirements?.(params) ??
      []) {
      const securityCode =
        typeof req.securityCode === 'string' ? req.securityCode.trim() : '';
      if (!securityCode) {
        failFlowInvalid(
          `factor plugin ${pluginId} declared an external context requirement without securityCode`,
        );
      }
      const period = Number(req.period);
      const minBars = Number(req.minBars);
      if (
        !Number.isSafeInteger(period) ||
        period <= 0 ||
        !Number.isSafeInteger(minBars) ||
        minBars <= 0
      ) {
        failFlowInvalid(
          `factor plugin ${pluginId} declared an invalid external context requirement: ${securityCode}@${String(req.period)} x${String(req.minBars)}`,
        );
      }
      const key = `${securityCode}|${period}`;
      const existing = merged.get(key);
      if (!existing || minBars > existing.minBars)
        merged.set(key, { securityCode, period, minBars });
    }
  }
  return [...merged.values()].sort(
    (left, right) =>
      left.securityCode.localeCompare(right.securityCode) ||
      left.period - right.period,
  );
}

export function deriveSurveillancePeriods(
  flow: DecisionFlowNode,
  registry: FactorPluginRegistry = factorPluginRegistry,
  evaluationPeriod?: number,
  explicitSurveillancePeriods?: unknown,
): readonly number[] {
  const merged = new Set<number>();
  const addPeriod = (raw: unknown, label: string): void => {
    const period = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isSafeInteger(period) || period <= 0)
      failFlowInvalid(`${label}: ${String(raw)}`);
    if (evaluationPeriod === undefined || period < evaluationPeriod)
      merged.add(period);
  };
  if (explicitSurveillancePeriods !== undefined) {
    if (!Array.isArray(explicitSurveillancePeriods)) {
      failFlowInvalid(
        'decision flow surveillancePeriods must be an array of positive integers',
      );
    }
    for (const raw of explicitSurveillancePeriods)
      addPeriod(raw, 'decision flow contains invalid surveillance period');
  }
  const ctxOpt =
    evaluationPeriod !== undefined ? { evaluationPeriod } : undefined;
  for (const { pluginId, params, plugin } of resolveFlowPlugins(
    flow,
    registry,
  )) {
    for (const rawPeriod of plugin.resolveSurveillancePeriods?.(
      params,
      ctxOpt,
    ) ?? []) {
      addPeriod(
        rawPeriod,
        `factor plugin ${pluginId} declared an invalid surveillance period`,
      );
    }
  }
  return [...merged].sort((left, right) => left - right);
}
