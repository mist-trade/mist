export const LI_PER_YUAN = 1000n;

/**
 * 整数厘货币/价格原语（1 元 = 1000 厘，保留 ETF 0.001 元精度）。
 * 与 @app/strategy 中的 `type Li = bigint` 结构完全等价；
 * 为维持 @app/pacore 纯边界（零 @app/* 依赖），在包内本地声明。
 */
export type Li = bigint;

/** 元（number）→ 整数厘（half-up 取厘）。 */
export function yuanToLi(yuan: number): Li {
  if (!Number.isFinite(yuan)) {
    throw new RangeError(`yuanToLi: non-finite price ${yuan}`);
  }
  return BigInt(Math.round(yuan * 1000));
}

/** 整数厘 → 元（number，仅用于无量纲比率如 ATR 倍数计算或边界渲染）。 */
export function liToYuan(li: Li): number {
  return Number(li) / 1000;
}

/** 整数厘绝对差值。 */
export function absDiffLi(a: Li, b: Li): Li {
  return a >= b ? a - b : b - a;
}

/** 整数厘中点（向负无穷或零截断，对正价格即 floor((a + b) / 2)）。 */
export function midpointLi(a: Li, b: Li): Li {
  return (a + b) / 2n;
}
