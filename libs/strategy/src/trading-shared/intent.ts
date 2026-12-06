import type { KernelSignal } from '../kernel/kernel.types';
import { SIGNAL_KINDS } from '../strategy.constants';

/** 信号意图归一：RISK_CUT 视作出场；无 intent 时按 signalKind 推导。 */
export function resolveIntent(signal: KernelSignal): 'ENTRY' | 'EXIT' {
  const raw = signal.intent;
  if (raw === 'EXIT' || raw === 'RISK_CUT') return 'EXIT';
  if (raw === 'ENTRY') return 'ENTRY';
  return signal.signalKind === SIGNAL_KINDS.EXIT ? 'EXIT' : 'ENTRY';
}
