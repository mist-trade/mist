import {
  assertValidSecurityCode,
  assertValidStrategyId,
  type PanelSlice,
  type StrategyId,
  type TargetIntent,
} from '../contracts/types';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';
import { InvalidPluginAdapterInputError } from '../portfolio-engine.errors';

/**
 * 截面与混合漏斗插件的只读评估输入：
 * 直接消费整张冻结 `PanelSlice`，严禁注入 `StrategyPositionView` 或账本现金。
 */
export interface CrossSectionalEvaluationInput {
  readonly strategyId: StrategyId;
  readonly slice: PanelSlice;
  readonly params?: Readonly<Record<string, unknown>>;
}

/**
 * `[1]` 截面与混合漏斗标准评估接口：
 * 供纯截面轮动策略及板块+宏观混合漏斗策略直接消费整张 `PanelSlice`，输出 `TargetIntent[]`。
 */
export interface CrossSectionalPlugin {
  readonly id: string;
  readonly name?: string;
  readonly version?: string;
  readonly description?: string;
  readonly prewarmSlice?: (slice: PanelSlice) => void | Promise<void>;
  evaluate(
    input: CrossSectionalEvaluationInput,
  ): readonly TargetIntent[] | Promise<readonly TargetIntent[]>;
}

/**
 * 校验并规范化截面插件输出的 `TargetIntent[]`（确保归属策略、合法代码、时间戳一致性及只读冻结）。
 */
export function validateCrossSectionalIntents(
  strategyId: StrategyId,
  slice: PanelSlice,
  intents: readonly TargetIntent[],
): readonly TargetIntent[] {
  assertValidStrategyId(strategyId);
  if (!Array.isArray(intents)) {
    throw new InvalidPluginAdapterInputError(
      'CrossSectionalPlugin.evaluate must return an array of TargetIntent',
    );
  }

  const expectedTimeMs = slice.effectiveTime.getTime();
  return Object.freeze(
    intents.map((intent, index) => {
      if (!intent || typeof intent !== 'object') {
        throw new InvalidPluginAdapterInputError(
          `TargetIntent[${index}] must be a non-null object`,
        );
      }
      if (intent.strategyId !== strategyId) {
        throw new InvalidPluginAdapterInputError(
          `TargetIntent[${index}] strategyId mismatch: expected ${strategyId}, got ${intent.strategyId}`,
        );
      }
      assertValidSecurityCode(intent.securityCode);
      if (
        !(intent.effectiveTime instanceof Date) ||
        intent.effectiveTime.getTime() !== expectedTimeMs
      ) {
        throw new InvalidPluginAdapterInputError(
          `TargetIntent[${index}] effectiveTime must match PanelSlice.effectiveTime`,
        );
      }
      if (intent.source !== 'ALPHA') {
        throw new InvalidPluginAdapterInputError(
          `CrossSectionalPlugin[${index}] must only emit source='ALPHA' intents, got ${String(intent.source)}`,
        );
      }

      const validatedAnchors =
        intent.entryAnchors !== undefined
          ? createEntryAnchorEnvelope(intent.entryAnchors)
          : undefined;

      return Object.freeze({
        ...intent,
        effectiveTime: new Date(expectedTimeMs),
        ...(validatedAnchors !== undefined
          ? { entryAnchors: validatedAnchors }
          : {}),
      });
    }),
  );
}
