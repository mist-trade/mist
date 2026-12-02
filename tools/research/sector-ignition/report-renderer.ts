import type {
  Phase2EntryStudyResult,
  Phase3AblationAndValidationResult,
} from '../../../libs/strategy/src/research/sector-ignition';

const DECIMALS_TWO = 2;
const DECIMALS_FOUR = 4;
const PERCENT_MULTIPLIER = 100;
const NEWLINE = '\n';
const EMPTY_STRING = '';
const TABLE_SEP = ' | ';
const ROW_PREFIX = '| ';
const ROW_SUFFIX = ' |';
const STATUS_PASS = 'PASS';
const STATUS_FAIL = 'FAIL';
const FLAG_YES = 'YES';
const FLAG_NO = 'NO';

const REPORT_TITLE = '# Stage 1 Sector ETF Ignition Verification Report';
const SECTION_METADATA = '## 1. Execution & Boundary Disclosure';
const SECTION_PHASE2 = '## 2. Phase 2: IS-Only Entry MFE/MAE Study';
const SECTION_PHASE3 = '## 3. Phase 3: 7-Axis Exit Ablation (80% IS Only)';
const SECTION_OOS = '## 4. Dual-Dimension Blind OOS Summary';
const SECTION_GATE = '## 5. Deterministic Go/No-Go Gate & S3 Attribution';

const PHASE2_TABLE_HEADER =
  '| Variant | Rule | MA | Raw | Executable | LimitUpRej | Securities | MeanRet5d | WinRate5d | MFE/MAE5d | Tail2ATR | Score | Gate |';
const PHASE2_TABLE_ALIGN =
  '| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |';

const PHASE3_TABLE_HEADER =
  '| Axis | Variant | Trades | WinRate | SimplePF | CompRet | MaxDD | Sharpe | Sortino | Calmar | Eligible |';
const PHASE3_TABLE_ALIGN =
  '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |';

const OOS_TABLE_HEADER =
  '| Partition | Trades | WinRate | SimplePF | MeanTradeRet | CompRet | MaxDD | Sharpe | Sortino | Calmar |';
const OOS_TABLE_ALIGN =
  '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |';

const GATE_TABLE_HEADER = '| Gate | Status | Detail |';
const GATE_TABLE_ALIGN = '| :--- | :---: | :--- |';

const PARTITION_IS = 'IS (80% Tracks)';
const PARTITION_TEMPORAL_OOS = 'Temporal OOS (All Tracks)';
const PARTITION_HOLDOUT_OOS = 'Holdout OOS (20% Tracks)';
const HORIZON_FIVE_DAY = 5;

export interface SectorIgnitionReportRenderInput {
  readonly generatedAtIso: string;
  readonly phase: string;
  readonly executionMode: string;
  readonly degradations: readonly string[];
  readonly startDate: string;
  readonly inSampleEndDate: string;
  readonly oosStartDate: string;
  readonly endDate: string;
  readonly slippageRatio: number;
  readonly minAvgAmount: number;
  readonly maxPerTrack: number;
  readonly phase2?: Phase2EntryStudyResult;
  readonly phase3?: Phase3AblationAndValidationResult;
}

function fmtPct(value: number): string {
  return `${(value * PERCENT_MULTIPLIER).toFixed(DECIMALS_TWO)}%`;
}

function fmtNum(value: number, decimals: number = DECIMALS_FOUR): string {
  return value.toFixed(decimals);
}

function renderPhase2Section(phase2: Phase2EntryStudyResult): string[] {
  const lines: string[] = [
    SECTION_PHASE2,
    EMPTY_STRING,
    `- IS Window: \`${phase2.inSampleStartDate}\` ~ \`${phase2.inSampleEndDate}\``,
    `- Securities: total=${phase2.totalSecurityCount}, IS=${phase2.inSampleSecurityCount} (${phase2.inSampleTrackCount} tracks), Holdout=${phase2.holdoutSecurityCount} (${phase2.holdoutTrackCount} tracks)`,
    `- Winner: \`${phase2.selection.winner.config.variantId}\` (diagnostic=\`${phase2.selection.diagnosticCode}\`, passedGate=${phase2.selection.passedPhase2Gate ? FLAG_YES : FLAG_NO}, eligible=${phase2.selection.eligibleCount})`,
    EMPTY_STRING,
    PHASE2_TABLE_HEADER,
    PHASE2_TABLE_ALIGN,
  ];

  for (const r of phase2.variantReports) {
    const h5 = r.horizons[HORIZON_FIVE_DAY];
    const rowCells = [
      r.config.variantId,
      r.config.ruleKind,
      r.config.maKind,
      String(r.rawTriggerCount),
      String(r.executableEventCount),
      String(r.rejectedLimitUpCount),
      String(r.coveredSecurityCount),
      fmtPct(h5.meanReturn),
      fmtPct(h5.winRate),
      fmtNum(h5.mfeMaeRatio, DECIMALS_TWO),
      fmtPct(r.tailHitRate2Atr),
      fmtNum(r.selectionScore, DECIMALS_FOUR),
      r.eligibleForGate ? FLAG_YES : FLAG_NO,
    ];
    lines.push(`${ROW_PREFIX}${rowCells.join(TABLE_SEP)}${ROW_SUFFIX}`);
  }

  return lines;
}

function renderPhase3Section(
  phase3: Phase3AblationAndValidationResult,
): string[] {
  const lines: string[] = [
    EMPTY_STRING,
    SECTION_PHASE3,
    EMPTY_STRING,
    `- Locked Entry Config: \`${phase3.lockedEntryConfig.variantId}\` (${phase3.lockedEntryConfig.ruleKind}/${phase3.lockedEntryConfig.maKind})`,
    `- Winning Exit Config: \`${phase3.winningExitConfig.variantId}\``,
    EMPTY_STRING,
    PHASE3_TABLE_HEADER,
    PHASE3_TABLE_ALIGN,
  ];

  for (const v of phase3.ablationVariants) {
    const m = v.aggregateMetrics;
    const rowCells = [
      v.axisName,
      v.config.variantId,
      String(m.closedTrades),
      fmtPct(m.winRate),
      fmtNum(m.simpleProfitFactor, DECIMALS_TWO),
      fmtPct(m.compoundTotalReturn),
      fmtPct(m.compoundMaxDrawdown),
      fmtNum(m.compoundSharpe, DECIMALS_TWO),
      fmtNum(m.compoundSortino, DECIMALS_TWO),
      fmtNum(m.compoundCalmar, DECIMALS_TWO),
      v.eligibleForSelection ? FLAG_YES : FLAG_NO,
    ];
    lines.push(`${ROW_PREFIX}${rowCells.join(TABLE_SEP)}${ROW_SUFFIX}`);
  }

  lines.push(EMPTY_STRING, SECTION_OOS, EMPTY_STRING);
  lines.push(OOS_TABLE_HEADER, OOS_TABLE_ALIGN);

  const partitions = [
    { label: PARTITION_IS, metrics: phase3.inSampleAggregate },
    { label: PARTITION_TEMPORAL_OOS, metrics: phase3.temporalOosAggregate },
    { label: PARTITION_HOLDOUT_OOS, metrics: phase3.holdoutOosAggregate },
  ];
  for (const p of partitions) {
    const m = p.metrics;
    const cells = [
      p.label,
      String(m.closedTrades),
      fmtPct(m.winRate),
      fmtNum(m.simpleProfitFactor, DECIMALS_TWO),
      fmtPct(m.simpleMeanTradeReturn),
      fmtPct(m.compoundTotalReturn),
      fmtPct(m.compoundMaxDrawdown),
      fmtNum(m.compoundSharpe, DECIMALS_TWO),
      fmtNum(m.compoundSortino, DECIMALS_TWO),
      fmtNum(m.compoundCalmar, DECIMALS_TWO),
    ];
    lines.push(`${ROW_PREFIX}${cells.join(TABLE_SEP)}${ROW_SUFFIX}`);
  }

  const gate = phase3.goNoGo;
  const s3 = gate.s3Attribution;
  lines.push(
    EMPTY_STRING,
    SECTION_GATE,
    EMPTY_STRING,
    `- Final Verdict: **${gate.verdict}**`,
    `- Failed Gates: ${gate.failedGateCodes.length > 0 ? gate.failedGateCodes.join(', ') : 'NONE'}`,
    `- Overfitting Ratio (Temporal OOS / IS Sharpe): ${fmtNum(gate.overfittingRatio, DECIMALS_FOUR)}`,
    `- Positive IS Calendar Years: ${gate.positiveIsCalendarYears}/${gate.totalIsCalendarYears}`,
    `- Active Theme Breadth: ${gate.passingThemeCount}/${gate.activeThemeCount}`,
    `- G5 S3 Net Alpha Attribution: deltaSortino=${fmtNum(s3.deltaSortino, DECIMALS_FOUR)}, deltaPF=${fmtNum(s3.deltaProfitFactor, DECIMALS_FOUR)}, deltaMaxDD=${fmtPct(s3.deltaMaxDrawdown)}`,
    EMPTY_STRING,
    GATE_TABLE_HEADER,
    GATE_TABLE_ALIGN,
  );

  for (const g of gate.gates) {
    lines.push(
      `${ROW_PREFIX}${[g.code, g.passed ? STATUS_PASS : STATUS_FAIL, g.detail].join(TABLE_SEP)}${ROW_SUFFIX}`,
    );
  }

  return lines;
}

/**
 * 将 Phase 2 入场研究、Phase 3 消融与 G1–G4 Go/No-Go 裁决渲染为确定性 Markdown 报告。
 */
export function renderSectorIgnitionReport(
  input: SectorIgnitionReportRenderInput,
): string {
  const lines: string[] = [
    REPORT_TITLE,
    EMPTY_STRING,
    SECTION_METADATA,
    EMPTY_STRING,
    `- Generated At: \`${input.generatedAtIso}\``,
    `- Phase: \`${input.phase}\``,
    `- Execution Mode: \`${input.executionMode}\``,
    `- Window: IS \`${input.startDate}\` ~ \`${input.inSampleEndDate}\`, Temporal OOS \`${input.oosStartDate}\` ~ \`${input.endDate}\``,
    `- Universe & Cost: minAvgAmount=${input.minAvgAmount}, maxPerTrack=${input.maxPerTrack}, slippageRatio=${input.slippageRatio}`,
    `- Degradations:`,
    ...input.degradations.map((d) => `  - ${d}`),
    EMPTY_STRING,
  ];

  if (input.phase2) {
    lines.push(...renderPhase2Section(input.phase2));
  }
  if (input.phase3) {
    lines.push(...renderPhase3Section(input.phase3));
  }

  lines.push(EMPTY_STRING);
  return lines.join(NEWLINE);
}
