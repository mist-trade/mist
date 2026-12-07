const TRACE_JOINER = ' → ';
const TRACE_SUFFIX_PASS = ' ✓';

/**
 * 紧凑 trace 链（2026-11-24 定稿）：每个节点 `短名 ✓`，' → ' 连接。
 * 节点短名取 trace.name，缺省回退 pluginId（剥 'plugin.' 前缀）；
 * 无 trace → 返回 null，消息回退无链格式。
 * 入参为 trace 容器（app 层传实体 decisionTrace 字段，保持域核心与持久化类型解耦）。
 */
export function renderTraceChainOf(decisionTrace: unknown): string | null {
  const trace = (decisionTrace as { trace?: unknown } | null | undefined)
    ?.trace;
  if (!Array.isArray(trace) || trace.length === 0) return null;
  const segments: string[] = [];
  for (const item of trace) {
    if (
      !item ||
      typeof item !== 'object' ||
      (item as { passed?: unknown }).passed === false
    ) {
      continue;
    }
    const rawName =
      typeof item.name === 'string' && item.name.length > 0
        ? item.name
        : typeof item.pluginId === 'string'
          ? item.pluginId.replace(/^plugin\./, '')
          : null;
    if (!rawName) continue;
    segments.push(`${rawName}${TRACE_SUFFIX_PASS}`);
  }
  return segments.length > 0 ? segments.join(TRACE_JOINER) : null;
}
