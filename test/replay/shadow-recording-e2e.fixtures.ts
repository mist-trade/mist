import { formatShanghaiDateString } from '@app/timezone';
import type { RealtimeSource } from '../../apps/mist/src/realtime/realtime.types';
import type { ShadowRecordingJsonlRecord } from './shadow-recording-jsonl-reader';

export interface MinuteOhlcSpec {
  readonly securityId: number;
  readonly securityCode: string;
  readonly source: RealtimeSource;
  /** Shanghai wall-clock minute start, e.g. `2026-08-04T09:30:00.000+08:00`. */
  readonly shanghaiMinuteIso: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  /** Optional incremental share volume for this minute (defaults to 10_000 shares = 100 lots). */
  readonly volumeShares?: number;
  /** Optional reference previous day close (used in native `lastClose` / `LastClose`). */
  readonly lastClose?: number;
}

const DEFAULT_MINUTE_VOLUME_SHARES = 10_000;
const SHARES_PER_LOT = 100;
const YUAN_PER_TEN_THOUSAND = 10_000;
const TICK_OFFSETS_MS = [5_000, 20_000, 35_000, 50_000] as const;
const ONE_TICK_OFFSET_MS = 30_000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1_000;

function formatQmtStime(epochMs: number): string {
  const shifted = new Date(epochMs + SHANGHAI_OFFSET_MS);
  const yyyy = String(shifted.getUTCFullYear()).padStart(4, '0');
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mi = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  const ms = String(shifted.getUTCMilliseconds()).padStart(3, '0');
  return `${yyyy}${mm}${dd}${hh}${mi}${ss}.${ms}`;
}

function formatShanghaiIso(epochMs: number): string {
  const shifted = new Date(epochMs + SHANGHAI_OFFSET_MS);
  const yyyy = String(shifted.getUTCFullYear()).padStart(4, '0');
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mi = String(shifted.getUTCMinutes()).padStart(2, '0');
  const ss = String(shifted.getUTCSeconds()).padStart(2, '0');
  const ms = String(shifted.getUTCMilliseconds()).padStart(3, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}.${ms}+08:00`;
}

export interface DaySeriesCumulativeState {
  cumShares: number;
  cumYuan: number;
  dayOpen: number;
  dayHigh: number;
  dayLow: number;
  lastClose: number;
}

/**
 * Synthesizes `mist-datasource` `RealtimeFrameRecorder`-schema JSONL records
 * (QMT multi-symbol `native` dict lines & TDX single-symbol lines) from exact
 * 1-minute OHLC specs so that `OpenCandleAggregator` + `CandleFinalizer` seal
 * the exact target OHLC values bit-for-bit without VWAP distortion.
 */
export function synthesizeShadowRecordingRecords(
  minuteSpecs: readonly MinuteOhlcSpec[],
  cumulativeByDaySeries: Map<string, DaySeriesCumulativeState> = new Map(),
): {
  readonly qmtRecords: readonly ShadowRecordingJsonlRecord[];
  readonly tdxRecords: readonly ShadowRecordingJsonlRecord[];
  readonly allRecords: readonly ShadowRecordingJsonlRecord[];
} {
  const sorted = [...minuteSpecs].sort((a, b) => {
    const tDiff =
      Date.parse(a.shanghaiMinuteIso) - Date.parse(b.shanghaiMinuteIso);
    if (tDiff !== 0) return tDiff;
    return a.securityCode.localeCompare(b.securityCode);
  });

  // Group QMT ticks by exact timestamp so one QMT JSONL line carries a real
  // multi-symbol `{ [providerSymbol]: fields }` native map (matching production).
  const qmtBatchByTickMs = new Map<
    number,
    Record<string, Record<string, unknown>>
  >();
  const tdxRecords: ShadowRecordingJsonlRecord[] = [];

  for (const spec of sorted) {
    const minuteStartMs = Date.parse(spec.shanghaiMinuteIso);
    const tradingDay = formatShanghaiDateString(new Date(minuteStartMs));
    const seriesKey = `${spec.source}:${spec.securityCode}:${tradingDay}`;

    let state = cumulativeByDaySeries.get(seriesKey);
    if (!state) {
      state = {
        cumShares: 0,
        cumYuan: 0,
        dayOpen: spec.open,
        dayHigh: spec.high,
        dayLow: spec.low,
        lastClose: spec.lastClose ?? spec.open,
      };
      cumulativeByDaySeries.set(seriesKey, state);
    }

    const totalMinuteShares = Math.max(
      SHARES_PER_LOT,
      Math.round(
        (spec.volumeShares ?? DEFAULT_MINUTE_VOLUME_SHARES) / SHARES_PER_LOT,
      ) * SHARES_PER_LOT,
    );
    const isFlatBar =
      spec.open === spec.high &&
      spec.high === spec.low &&
      spec.low === spec.close;

    const tickPrices = isFlatBar
      ? [
          {
            offsetMs: ONE_TICK_OFFSET_MS,
            price: spec.close,
            shares: totalMinuteShares,
          },
        ]
      : [
          {
            offsetMs: TICK_OFFSETS_MS[0],
            price: spec.open,
            shares: Math.max(
              SHARES_PER_LOT,
              Math.floor(totalMinuteShares / 4 / SHARES_PER_LOT) *
                SHARES_PER_LOT,
            ),
          },
          {
            offsetMs: TICK_OFFSETS_MS[1],
            price: spec.high,
            shares: Math.max(
              SHARES_PER_LOT,
              Math.floor(totalMinuteShares / 4 / SHARES_PER_LOT) *
                SHARES_PER_LOT,
            ),
          },
          {
            offsetMs: TICK_OFFSETS_MS[2],
            price: spec.low,
            shares: Math.max(
              SHARES_PER_LOT,
              Math.floor(totalMinuteShares / 4 / SHARES_PER_LOT) *
                SHARES_PER_LOT,
            ),
          },
          {
            offsetMs: TICK_OFFSETS_MS[3],
            price: spec.close,
            shares: Math.max(
              SHARES_PER_LOT,
              totalMinuteShares -
                3 *
                  Math.max(
                    SHARES_PER_LOT,
                    Math.floor(totalMinuteShares / 4 / SHARES_PER_LOT) *
                      SHARES_PER_LOT,
                  ),
            ),
          },
        ];

    // Keep bucket VWAP == spec.close (always inside [low, high]) so sealed high/low
    // matches spec.high / spec.low exactly after VWAP bound check.
    const minuteTotalShares = tickPrices.reduce((acc, t) => acc + t.shares, 0);
    const minuteTargetYuan = Number(
      (minuteTotalShares * spec.close).toFixed(2),
    );
    let emittedSharesInMinute = 0;
    let emittedYuanInMinute = 0;

    for (let ti = 0; ti < tickPrices.length; ti += 1) {
      const tick = tickPrices[ti];
      const tickMs = minuteStartMs + tick.offsetMs;
      const isLastTick = ti === tickPrices.length - 1;
      const deltaShares = tick.shares;
      const deltaYuan = isLastTick
        ? Number((minuteTargetYuan - emittedYuanInMinute).toFixed(2))
        : Number((deltaShares * spec.close).toFixed(2));

      emittedSharesInMinute += deltaShares;
      emittedYuanInMinute = Number(
        (emittedYuanInMinute + deltaYuan).toFixed(2),
      );
      state.cumShares += deltaShares;
      state.cumYuan = Number((state.cumYuan + deltaYuan).toFixed(2));
      state.dayHigh = Math.max(state.dayHigh, tick.price);
      state.dayLow = Math.min(state.dayLow, tick.price);

      if (spec.source === 'qmt') {
        let map = qmtBatchByTickMs.get(tickMs);
        if (!map) {
          map = {};
          qmtBatchByTickMs.set(tickMs, map);
        }
        map[spec.securityCode] = {
          lastPrice: tick.price,
          open: state.dayOpen,
          high: state.dayHigh,
          low: state.dayLow,
          lastClose: state.lastClose,
          volume: Math.round(state.cumShares / SHARES_PER_LOT),
          amount: state.cumYuan,
          time: tickMs,
          stime: formatQmtStime(tickMs),
        };
      } else {
        const capturedAt = formatShanghaiIso(tickMs);
        tdxRecords.push(
          Object.freeze({
            receivedAtMs: tickMs + 15,
            source: 'tdx' as const,
            symbol: spec.securityCode,
            capturedAt,
            native: Object.freeze({
              Code: spec.securityCode,
              LastClose: state.lastClose.toFixed(2),
              Open: state.dayOpen.toFixed(2),
              Max: state.dayHigh.toFixed(2),
              Min: state.dayLow.toFixed(2),
              Now: tick.price.toFixed(2),
              Volume: String(Math.round(state.cumShares / SHARES_PER_LOT)),
              Amount: (state.cumYuan / YUAN_PER_TEN_THOUSAND).toFixed(4),
            }),
          }),
        );
      }
    }
    void emittedSharesInMinute;
  }

  const qmtRecords: ShadowRecordingJsonlRecord[] = [
    ...qmtBatchByTickMs.entries(),
  ]
    .sort((a, b) => a[0] - b[0])
    .map(([tickMs, nativeMap]) =>
      Object.freeze({
        receivedAtMs: tickMs + 10,
        source: 'qmt' as const,
        capturedAt: formatShanghaiIso(tickMs),
        native: Object.freeze(nativeMap),
      }),
    );

  const allRecords = [...qmtRecords, ...tdxRecords].sort((a, b) => {
    const tDiff = Date.parse(a.capturedAt) - Date.parse(b.capturedAt);
    if (tDiff !== 0) return tDiff;
    return a.receivedAtMs - b.receivedAtMs;
  });

  return {
    qmtRecords: Object.freeze(qmtRecords),
    tdxRecords: Object.freeze(tdxRecords),
    allRecords: Object.freeze(allRecords),
  };
}

export function serializeShadowRecordingJsonl(
  records: readonly ShadowRecordingJsonlRecord[],
): string {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/**
 * Generates the exact 5 constituent 1-minute OHLC bars for a regular 5m slot
 * ending at `slotEndHhmm` (e.g. `'09:35'` -> `09:30..09:34`, `'10:05'` ->
 * `10:00..10:04`), or 6 bars (`11:25..11:30` / `14:55..15:00`) for terminal
 * slots so `RealtimePeriodBuilder` produces a `complete` 5m bar whose OHLC
 * matches `{ open, high, low, close }` bit-for-bit!
 */
export function expandFiveMinuteBarToMinuteSpecs(params: {
  readonly securityId: number;
  readonly securityCode: string;
  readonly source: RealtimeSource;
  readonly tradingDay: string;
  /** Right-labeled 5m slot end, e.g. `'09:35'`, `'10:05'`, `'11:30'`, `'15:00'`. */
  readonly slotEndHhmm: string;
  readonly open: number;
  readonly high?: number;
  readonly low?: number;
  readonly close: number;
  readonly lastClose?: number;
}): readonly MinuteOhlcSpec[] {
  const high = params.high ?? Math.max(params.open, params.close);
  const low = params.low ?? Math.min(params.open, params.close);
  const endMs = Date.parse(
    `${params.tradingDay}T${params.slotEndHhmm}:00.000+08:00`,
  );
  const isTerminal =
    params.slotEndHhmm === '11:30' || params.slotEndHhmm === '15:00';
  const count = isTerminal ? 6 : 5;
  const startMs = endMs - 5 * 60_000;

  const isFlat = params.open === high && high === low && low === params.close;

  const out: MinuteOhlcSpec[] = [];
  for (let i = 0; i < count; i += 1) {
    const minuteMs = startMs + i * 60_000;
    const minuteIso = formatShanghaiIso(minuteMs);
    if (isFlat) {
      out.push({
        securityId: params.securityId,
        securityCode: params.securityCode,
        source: params.source,
        shanghaiMinuteIso: minuteIso,
        open: params.open,
        high: params.open,
        low: params.open,
        close: params.open,
        lastClose: params.lastClose,
      });
      continue;
    }

    const isFirst = i === 0;
    const isLast = i === count - 1;
    const mid = Number(((params.open + params.close) / 2).toFixed(2));
    const clampedMid = Math.min(high, Math.max(low, mid));
    const mOpen = isFirst ? params.open : clampedMid;
    const mClose = isLast ? params.close : clampedMid;
    const mHigh = i === 1 ? high : Math.max(mOpen, mClose);
    const mLow = i === 2 ? low : Math.min(mOpen, mClose);

    out.push({
      securityId: params.securityId,
      securityCode: params.securityCode,
      source: params.source,
      shanghaiMinuteIso: minuteIso,
      open: mOpen,
      high: mHigh,
      low: mLow,
      close: mClose,
      lastClose: params.lastClose,
    });
  }
  return out;
}
