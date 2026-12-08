import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';
import type { StrategyBar } from '@app/market-data';
import {
  compileStoredStrategyRule,
  HistoricalBarSource,
  StrategyEvaluationKernel,
} from '@app/strategy';
import { StrategySimulationSession } from './simulation/strategy-simulation.session';
import { availabilityKey } from './kernel/availability';
import { mapKernelSignalToSimulationSignal } from './simulation/kernel-signal-mapper';

/**
 * 策略求值管线同构门禁（Pipeline Homogeneity Guard — S3-D AST 强化版）
 *
 * 架构契约：实时链路（`@app/portfolio-engine` `RealtimePortfolioRuntime`）、单步推演、
 * 批量回测必须走同一策略求值内核数据流（bar 输入 → 滑窗 → 策略树 → 当期增量信号），
 * 仅输入/输出适配不同。
 * 1) AST 静态扫描：
 *    - `apps/*` 禁止 import chan-bsp detector/cursor、legacy DSL 求值器及已退役的
 *      `RealtimeKernelPool` / `RealtimeStrategyEvaluationService`；
 *    - 求值执行层禁止 legacy kind 运行时分派；
 *    - `apps/signal/src/**` 不得绕过 `@app/portfolio-engine` 自行构造旧单标评估循环
 *      （严禁 import/实例化 `StrategyEvaluationKernel`、`RealtimePeriodBuilder`、
 *      `DecisionFlowEvaluator`、`RealtimeKernelPool`、`RealtimeStrategyEvaluationService`）。
 * 2) 运行时三路 parity：同一 bar 序列分别经 HistoricalBarSource→内核、增量 push→内核
 *    （与组合运行时内置的 `DecisionFlowAlphaPlugin` 同核）、会话驱动，逐条信号必须一致。
 */

const REPO_ROOT = path.join(__dirname, '../../..');

const APP_SOURCE_ROOTS = [
  path.join(REPO_ROOT, 'apps/signal/src'),
  path.join(REPO_ROOT, 'apps/backtest/src'),
  path.join(REPO_ROOT, 'apps/mist/src'),
];

const SIGNAL_SRC_ROOT = path.join(REPO_ROOT, 'apps/signal/src');

const FORBIDDEN_IMPORT_SPECIFIER_FRAGMENTS = [
  'ChanBspDetector',
  'chan-bsp.detector',
  'ChanBspEpisodeCursor',
  'chan-bsp.episode',
  'evaluateStrategyPlan',
  'realtime-kernel-pool',
  'realtime-strategy-evaluation',
] as const;

const FORBIDDEN_APP_IMPORTED_SYMBOLS = new Set([
  'ChanBspDetector',
  'ChanBspEpisodeCursor',
  'evaluateStrategyPlan',
  'RealtimeKernelPool',
  'RealtimeStrategyEvaluationService',
]);

const FORBIDDEN_SIGNAL_BYPASS_SYMBOLS = new Set([
  'StrategyEvaluationKernel',
  'RealtimePeriodBuilder',
  'DecisionFlowEvaluator',
  'RealtimeKernelPool',
  'RealtimeStrategyEvaluationService',
  'SignalPreMarketWarmupService',
]);

const FORBIDDEN_KIND_DISPATCH =
  /(plan|execution|run)\.kind\s*===\s*'(chan_bsp|rule_dsl)'/;

/** 编译边界的 kind 快照枚举映射允许（backtest_runs.kind 落库语义），非求值分派。 */
const ALLOWLIST_FILES = new Set<string>([
  path.join(
    REPO_ROOT,
    'apps/mist/src/strategy/services/backtest-run-command.service.ts',
  ),
]);

function listTsFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.ts')) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out;
}

interface AstModuleUsage {
  readonly specifiers: readonly string[];
  readonly importedNames: readonly string[];
  readonly instantiatedNames: readonly string[];
  readonly calledPropertyNames: readonly string[];
}

function inspectTsAst(filePath: string, sourceText?: string): AstModuleUsage {
  const content = sourceText ?? fs.readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];
  const importedNames: string[] = [];
  const instantiatedNames: string[] = [];
  const calledPropertyNames: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteralLike(node.moduleSpecifier)) {
        specifiers.push(node.moduleSpecifier.text);
      }
      const clause = node.importClause;
      if (clause?.name) {
        importedNames.push(clause.name.text);
      }
      if (clause?.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const element of clause.namedBindings.elements) {
            importedNames.push(element.propertyName?.text ?? element.name.text);
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          importedNames.push(clause.namedBindings.name.text);
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      if (
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        specifiers.push(node.moduleSpecifier.text);
      }
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const element of node.exportClause.elements) {
          importedNames.push(element.propertyName?.text ?? element.name.text);
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
      importedNames.push(node.name.text);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    ) {
      specifiers.push(node.arguments[0].text);
    } else if (ts.isNewExpression(node)) {
      if (ts.isIdentifier(node.expression)) {
        instantiatedNames.push(node.expression.text);
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        instantiatedNames.push(node.expression.name.text);
      }
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      calledPropertyNames.push(node.expression.name.text);
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { specifiers, importedNames, instantiatedNames, calledPropertyNames };
}

describe('Strategy Pipeline Homogeneity Guard (三链路同构与组合单通路门禁)', () => {
  describe('1. AST 静态源码扫描', () => {
    it('apps/* 禁止 import chan-bsp detector/cursor、legacy DSL 求值器与已退役单标实时池', () => {
      const violations: string[] = [];
      for (const root of APP_SOURCE_ROOTS) {
        for (const file of listTsFiles(root)) {
          if (ALLOWLIST_FILES.has(file)) continue;
          const usage = inspectTsAst(file);
          const rel = path.relative(REPO_ROOT, file);
          for (const spec of usage.specifiers) {
            if (
              FORBIDDEN_IMPORT_SPECIFIER_FRAGMENTS.some((frag) =>
                spec.includes(frag),
              )
            ) {
              violations.push(`${rel} imports forbidden module ${spec}`);
            }
          }
          for (const name of usage.importedNames) {
            if (FORBIDDEN_APP_IMPORTED_SYMBOLS.has(name)) {
              violations.push(`${rel} imports forbidden symbol ${name}`);
            }
          }
        }
      }
      expect(violations).toEqual([]);
    });

    it('求值执行层禁止 legacy kind 运行时分派分支', () => {
      const violations: string[] = [];
      for (const root of APP_SOURCE_ROOTS) {
        for (const file of listTsFiles(root)) {
          if (ALLOWLIST_FILES.has(file)) continue;
          const source = fs.readFileSync(file, 'utf8');
          if (FORBIDDEN_KIND_DISPATCH.test(source)) {
            violations.push(path.relative(REPO_ROOT, file));
          }
        }
      }
      expect(violations).toEqual([]);
    });

    it('apps/signal/src/** 不得绕过 @app/portfolio-engine 自行构造旧单标评估循环（AST 守卫）', () => {
      const signalRuntimeFiles = listTsFiles(SIGNAL_SRC_ROOT).filter(
        (file) => !file.endsWith('.spec.ts'),
      );
      expect(signalRuntimeFiles.length).toBeGreaterThan(0);

      const violations: string[] = [];
      for (const file of signalRuntimeFiles) {
        const usage = inspectTsAst(file);
        const rel = path.relative(REPO_ROOT, file);
        for (const name of usage.importedNames) {
          if (FORBIDDEN_SIGNAL_BYPASS_SYMBOLS.has(name)) {
            violations.push(
              `${rel} imports single-symbol bypass symbol ${name}`,
            );
          }
        }
        for (const ctor of usage.instantiatedNames) {
          if (FORBIDDEN_SIGNAL_BYPASS_SYMBOLS.has(ctor)) {
            violations.push(
              `${rel} instantiates single-symbol bypass class ${ctor}`,
            );
          }
        }
      }
      expect(violations).toEqual([]);

      // 正向结构自检：确保 apps/signal 真实经由 @app/portfolio-engine 的 RealtimePortfolioRuntime 运行
      const hostFile = path.join(
        SIGNAL_SRC_ROOT,
        'realtime/portfolio/realtime-portfolio-host.service.ts',
      );
      const hostUsage = inspectTsAst(hostFile);
      expect(hostUsage.specifiers).toContain('@app/portfolio-engine');
      expect(hostUsage.importedNames).toContain('RealtimePortfolioRuntime');

      const processorFile = path.join(
        SIGNAL_SRC_ROOT,
        'realtime/candle-finalized-job.processor.ts',
      );
      const processorUsage = inspectTsAst(processorFile);
      expect(processorUsage.calledPropertyNames).toContain(
        'onMinuteCandleTrigger',
      );
      expect(processorUsage.importedNames).not.toContain(
        'RealtimePeriodBuilder',
      );

      // AST 检测器反例自检：防止扫描失效空转
      const synthetic = inspectTsAst(
        'synthetic.ts',
        `import { StrategyEvaluationKernel, RealtimePeriodBuilder } from '@app/strategy';
         const k = new StrategyEvaluationKernel({} as never);
         const p = new RealtimePeriodBuilder();`,
      );
      expect(
        synthetic.importedNames.filter((n) =>
          FORBIDDEN_SIGNAL_BYPASS_SYMBOLS.has(n),
        ),
      ).toEqual(['StrategyEvaluationKernel', 'RealtimePeriodBuilder']);
      expect(
        synthetic.instantiatedNames.filter((n) =>
          FORBIDDEN_SIGNAL_BYPASS_SYMBOLS.has(n),
        ),
      ).toEqual(['StrategyEvaluationKernel', 'RealtimePeriodBuilder']);
    });
  });

  describe('2. 三路运行时 parity（同一 bar 序列，信号逐条一致）', () => {
    const REQUIRED_BAR_COUNT = 2;
    const BAR_COUNT = 26;
    const PRE_WARM_COUNT = 10;
    const baseTime = new Date('2026-08-04T01:30:00.000Z').getTime();

    function makeBars(count: number, startOffset = 0): StrategyBar[] {
      const bars: StrategyBar[] = [];
      let price = 10;
      for (let i = 0; i < count; i += 1) {
        price += Math.sin((startOffset + i) / 4) * 0.4;
        const close = Math.round(price * 100) / 100;
        bars.push({
          securityId: 9,
          securityCode: '600000.SH',
          source: 'tdx',
          period: 1,
          timestamp: new Date(baseTime + (startOffset + i) * 60_000),
          open: close - 0.1,
          high: close + 0.3,
          low: close - 0.3,
          close,
          volume: '1000',
          amount: '10000',
          type: 'complete',
        });
      }
      return bars;
    }

    const preWarmBars = makeBars(PRE_WARM_COUNT);
    const publicBars = makeBars(BAR_COUNT - PRE_WARM_COUNT, PRE_WARM_COUNT);
    const allBars = [...preWarmBars, ...publicBars];
    const publicFrom = publicBars[0].timestamp;

    const compiledRule = compileStoredStrategyRule(
      { field: 'k.close', operator: 'gt', value: 1 },
      'entry',
    );
    const flow = {
      id: 'guard_legacy_rule',
      type: 'GUARD' as const,
      name: '存量规则门禁',
      pluginId: 'plugin.legacy.rule-dsl',
      params: { plan: compiledRule },
      requiredAction: 'BUY' as const,
      onPass: {
        id: 'term_pass',
        type: 'TERMINAL' as const,
        action: 'BUY' as const,
        signalTag: 'LEGACY_DSL',
        reason: 'matched',
      },
      onFail: {
        id: 'term_fail',
        type: 'TERMINAL' as const,
        action: 'ABORT' as const,
        reason: 'unmatched',
      },
    };
    const ruleSnapshot = Object.freeze({
      field: 'k.close',
      operator: 'gt',
      value: 1,
    });

    type ComparableSimulationSignal =
      ReturnType<typeof mapKernelSignalToSimulationSignal> extends never
        ? never
        : {
            signalTime: string;
            pivotTime: string | null;
            triggerPrice: number;
            signalType: string;
            isBuy: boolean;
          };

    function toComparable(simulation: ComparableSimulationSignal) {
      return {
        signalTime: simulation.signalTime,
        pivotTime: simulation.pivotTime,
        triggerPrice: simulation.triggerPrice,
        signalType: simulation.signalType,
        signalKind: simulation.isBuy ? 'entry' : 'exit',
      };
    }

    it('HistoricalBarSource→内核 与 增量推送→内核 与 会话驱动 三路一致', async () => {
      const kernelPlans = [
        {
          definitionId: 1,
          versionId: 1,
          flow,
          ruleSnapshot,
          period: 1,
          requiredBarCount: REQUIRED_BAR_COUNT,
          contextRequirements: {},
        },
      ];

      // Lane A：历史回放（回测）— 预热段 + 单页公开区间
      const laneA: ComparableSimulationSignal[] = [];
      const kernelA = new StrategyEvaluationKernel({
        securityCode: '600000.SH',
        publicFrom,
        plans: kernelPlans,
      });
      const source = new HistoricalBarSource(
        {
          loadReplayWindow: jest.fn().mockResolvedValue({ bars: preWarmBars }),
          readReplayPage: jest.fn().mockResolvedValue({
            bars: publicBars,
            nextAfterTimestamp: null,
          }),
        },
        {
          securityId: 9,
          selection: { kind: 'provider', source: 'tdx' },
          evaluationPeriod: 1,
          contextPeriods: {},
          preWarmEndAt: publicFrom,
          publicFrom,
          endAt: allBars[allBars.length - 1].timestamp,
          requiredBars: REQUIRED_BAR_COUNT,
        },
      );
      await source.drive(kernelA, (signal) => {
        laneA.push(
          mapKernelSignalToSimulationSignal(signal, {
            securityCode: '600000.SH',
            period: 1,
          }),
        );
      });

      // Lane B：在线增量 push（与 @app/portfolio-engine DecisionFlowAlphaPlugin 同核）
      const kernelB = new StrategyEvaluationKernel({
        securityCode: '600000.SH',
        publicFrom,
        plans: kernelPlans,
      });
      const laneB: ComparableSimulationSignal[] = [];
      for (const bar of allBars) {
        const signals = await kernelB.push(bar);
        for (const signal of signals) {
          const mapped = mapKernelSignalToSimulationSignal(signal, {
            securityCode: '600000.SH',
            period: 1,
          });
          laneB.push({
            signalTime: mapped.signalTime,
            pivotTime: mapped.pivotTime,
            triggerPrice: mapped.triggerPrice,
            signalType: mapped.signalType,
            isBuy: mapped.isBuy,
          });
        }
      }

      // Lane C：本地会话（单步推演）— 内核 + 帧缓存壳
      const session = new StrategySimulationSession(allBars, {
        securityCode: '600000.SH',
        period: 1,
        startDate: publicFrom,
        flow,
        windowBudget: REQUIRED_BAR_COUNT,
      });
      const laneC: ComparableSimulationSignal[] = [];
      while (session.currentCursor < session.totalBars - 1) {
        const frame = await session.stepNext();
        if (!frame) break;
        for (const signal of frame.latestSignals ?? []) {
          laneC.push(signal);
        }
      }

      // 三路必须逐条一致
      expect(laneA.length).toBeGreaterThan(0);
      expect(laneB).toHaveLength(laneA.length);
      expect(laneC).toHaveLength(laneA.length);
      const comparableA = laneA.map(toComparable);
      const comparableB = laneB.map(toComparable);
      const comparableC = laneC.map(toComparable);
      expect(comparableB).toEqual(comparableA);
      expect(comparableC).toEqual(comparableA);
    });

    describe('3. 多周期三路 parity（30m 求值 + 5m context，orderKey 归并序）', () => {
      const EVAL_REQUIRED = 2;
      const CONTEXT_REQUIRED = 4;
      const BAR30_COUNT = 8;
      const PRE_WARM_30 = 1;
      const base = Date.UTC(2026, 8, 4, 1, 30); // 09:30 上海
      const publicFrom = new Date(base);

      function make30(count: number, startSlot: number): StrategyBar[] {
        return Array.from({ length: count }, (_, i) => {
          const close =
            Math.round((10 + Math.sin((startSlot + i) / 3) * 0.4) * 100) / 100;
          return {
            securityId: 9,
            securityCode: '600000.SH',
            source: 'tdx' as const,
            period: 30,
            timestamp: new Date(base + (startSlot + i) * 30 * 60_000),
            open: close - 0.1,
            high: close + 0.3,
            low: close - 0.3,
            close,
            volume: '1000',
            amount: '10000',
            type: 'complete' as const,
          };
        });
      }

      function make5(count: number, startSlot: number): StrategyBar[] {
        return Array.from({ length: count }, (_, i) => {
          const close =
            Math.round((10 + Math.sin((startSlot + i) / 3) * 0.4) * 100) / 100;
          return {
            securityId: 9,
            securityCode: '600000.SH',
            source: 'tdx' as const,
            period: 5,
            timestamp: new Date(base + (startSlot + i) * 5 * 60_000),
            open: close - 0.1,
            high: close + 0.3,
            low: close - 0.3,
            close,
            volume: '1000',
            amount: '10000',
            type: 'complete' as const,
          };
        });
      }

      const bars5Pre = make5(3, -3);
      const bars5Public = make5(43, 0);
      const bars30Pre = make30(PRE_WARM_30, -1);
      const bars30Public = make30(BAR30_COUNT - PRE_WARM_30, 0);
      const merged = [
        ...bars5Pre,
        ...bars30Pre,
        ...bars5Public,
        ...bars30Public,
      ].sort((left, right) => {
        const leftKey = availabilityKey(left).getTime();
        const rightKey = availabilityKey(right).getTime();
        return leftKey - rightKey || left.period - right.period;
      });

      const multiPeriodFlow = {
        id: 'guard_legacy_rule',
        type: 'GUARD' as const,
        name: '存量规则门禁',
        pluginId: 'plugin.legacy.rule-dsl',
        params: {
          plan: compileStoredStrategyRule(
            { field: 'k.close', operator: 'gt', value: 1 },
            'entry',
          ),
        },
        requiredAction: 'BUY' as const,
        onPass: {
          id: 'term_pass',
          type: 'TERMINAL' as const,
          action: 'BUY' as const,
          signalTag: 'LEGACY_DSL',
          reason: 'matched',
        },
      };
      const multiRuleSnapshot = Object.freeze({
        field: 'k.close',
        operator: 'gt',
        value: 1,
      });
      const kernelPlan = [
        {
          definitionId: 1,
          versionId: 1,
          flow: multiPeriodFlow,
          ruleSnapshot: multiRuleSnapshot,
          period: 30,
          requiredBarCount: EVAL_REQUIRED,
          contextRequirements: { 5: CONTEXT_REQUIRED },
        },
      ];

      function toComparableList(
        signals: readonly {
          signalTime: string;
          pivotTime: string | null;
          triggerPrice: number;
          signalType: string;
          isBuy: boolean;
        }[],
      ) {
        return signals.map((signal) => ({
          signalTime: signal.signalTime,
          pivotTime: signal.pivotTime,
          triggerPrice: signal.triggerPrice,
          signalType: signal.signalType,
          signalKind: signal.isBuy ? 'entry' : 'exit',
        }));
      }

      it('HistoricalBarSource 与 增量推送内核 与 会话驱动 三路一致（多周期）', async () => {
        // Lane A：历史回放（多序列归并）
        const laneA: {
          signalTime: string;
          pivotTime: string | null;
          triggerPrice: number;
          signalType: string;
          isBuy: boolean;
        }[] = [];
        const kernelA = new StrategyEvaluationKernel({
          securityCode: '600000.SH',
          publicFrom,
          plans: kernelPlan,
        });
        const source = new HistoricalBarSource(
          {
            loadReplayWindow: jest
              .fn()
              .mockImplementation(
                (criteria: { period: number; endAt: Date }) => ({
                  bars: merged.filter(
                    (bar) =>
                      bar.period === criteria.period &&
                      bar.timestamp < criteria.endAt,
                  ),
                }),
              ),
            readReplayPage: jest
              .fn()
              .mockImplementation(
                (criteria: { period: number; startAt: Date; endAt: Date }) => ({
                  bars: merged.filter(
                    (bar) =>
                      bar.period === criteria.period &&
                      bar.timestamp >= criteria.startAt &&
                      bar.timestamp <= criteria.endAt,
                  ),
                  nextAfterTimestamp: null,
                }),
              ),
          },
          {
            securityId: 9,
            selection: { kind: 'provider', source: 'tdx' },
            evaluationPeriod: 30,
            contextPeriods: { 5: CONTEXT_REQUIRED },
            preWarmEndAt: publicFrom,
            publicFrom,
            endAt: merged[merged.length - 1].timestamp,
            requiredBars: EVAL_REQUIRED,
          },
        );
        await source.drive(kernelA, (signal) => {
          laneA.push(
            mapKernelSignalToSimulationSignal(signal, {
              securityCode: '600000.SH',
              period: 30,
            }),
          );
        });

        // Lane B：在线增量 push（合并流逐根推进统一内核）
        const kernelB = new StrategyEvaluationKernel({
          securityCode: '600000.SH',
          publicFrom,
          plans: kernelPlan,
        });
        const laneB: {
          signalTime: string;
          pivotTime: string | null;
          triggerPrice: number;
          signalType: string;
          isBuy: boolean;
        }[] = [];
        for (const bar of merged) {
          const signals = await kernelB.push(bar);
          for (const signal of signals) {
            laneB.push(
              mapKernelSignalToSimulationSignal(signal, {
                securityCode: '600000.SH',
                period: 30,
              }),
            );
          }
        }

        // Lane C：本地会话（合并流 + 求值周期配置）
        const session = new StrategySimulationSession(merged, {
          securityCode: '600000.SH',
          period: 30,
          startDate: publicFrom,
          flow: multiPeriodFlow,
          windowBudget: EVAL_REQUIRED,
          contextRequirements: { 5: CONTEXT_REQUIRED },
        });
        const laneC: {
          signalTime: string;
          pivotTime: string | null;
          triggerPrice: number;
          signalType: string;
          isBuy: boolean;
        }[] = [];
        while (session.currentCursor < session.totalBars - 1) {
          const frame = await session.stepNext();
          if (!frame) break;
          for (const signal of frame.latestSignals ?? []) {
            laneC.push(signal);
          }
        }

        expect(laneA.length).toBeGreaterThan(0);
        expect(laneB).toHaveLength(laneA.length);
        expect(laneC).toHaveLength(laneA.length);
        expect(toComparableList(laneB)).toEqual(toComparableList(laneA));
        expect(toComparableList(laneC)).toEqual(toComparableList(laneA));
      });
    });
  });
});
