import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const repositoryRoot = process.cwd();
const devServerPath = join(
  repositoryRoot,
  'tools',
  'strategy-dev',
  'server.ts',
);

describe('Dev Server Architecture & Boundary Guard (本地开发服务门禁)', () => {
  it('server.ts 必须存在且非空', () => {
    expect(existsSync(devServerPath)).toBe(true);
    const content = readFileSync(devServerPath, 'utf8');
    expect(content.length).toBeGreaterThan(100);
  });

  describe('1. 核心能力复用守门 (禁止自己手写功能，必须使用项目内核心底座)', () => {
    const serverSource = readFileSync(devServerPath, 'utf8');

    it('缠论几何必须使用 @app/chancore 与 ChanVisualAdapter，严禁私自手写几何算法', () => {
      // 必须引用官方库
      expect(serverSource).toMatch(/from ['"]@app\/chancore['"]/);
      expect(serverSource).toMatch(/ChanVisualAdapter\.convert/);

      // 严禁自己私自手写分型比较或包含合并循环
      expect(serverSource).not.toMatch(/function\s+mergeK/);
      expect(serverSource).not.toMatch(/function\s+detectFenxing/);
      expect(serverSource).not.toMatch(/function\s+findFenxings/);
      expect(serverSource).not.toMatch(/function\s+createBi/);
    });

    it('回测推进与买卖点检测必须复用 PortfolioEngine 与实时仿真会话引擎，严禁私自手写信号检测或伪切片循环', () => {
      // 回测必须走统一组合回测入口 (@app/portfolio-engine)，单步仿真走 StrategySimulationSession
      expect(serverSource).toMatch(/runDecisionFlowPortfolioBacktest/);
      expect(serverSource).toMatch(/StrategySimulationSession/);
      expect(serverSource).not.toMatch(/trading-legacy/);

      // 严禁私自手写买卖点检测器或背驰遍历循环
      expect(serverSource).not.toMatch(/function\s+detectBuySellPoints/);
      expect(serverSource).not.toMatch(/function\s+detectDivergence/);
    });

    it('多周期回放必须复用 LocalFixturePanelDataAdapter，严禁自写跨周期归并/可用时刻计算', () => {
      // 面板装填由 panel-loader (LocalFixturePanelDataAdapter) 与 @app/portfolio-engine 统一承担
      const panelLoaderPath = join(
        repositoryRoot,
        'tools',
        'strategy-dev',
        'panel-loader.ts',
      );
      expect(existsSync(panelLoaderPath)).toBe(true);
      const panelLoaderSource = readFileSync(panelLoaderPath, 'utf8');
      expect(panelLoaderSource).toMatch(/LocalFixturePanelDataAdapter/);
      expect(serverSource).toMatch(/loadDevPanelData/);
      expect(serverSource).not.toMatch(/mergeByAvailability/);
      expect(serverSource).not.toMatch(
        /from\s+['"][^'"]*kernel\/availability['"]/,
      );
      // 多周期 context 一律经编译边界推导，严禁硬编码 contextRequirements 字面量
      expect(serverSource).not.toMatch(/contextRequirements:\s*\{[^}]*\d/);
    });

    it('dev server 严禁直连数据库（数据只经 dev:sync 落盘文件）', () => {
      expect(serverSource).not.toMatch(/execSync|createConnection|mysql2?\//i);
      expect(serverSource).not.toMatch(/docker\s+exec/i);
    });

    it('绘图指令接口 (/v1/visual/commands) 必须回归纯几何，严禁私自拼接注入 backtest_signals', () => {
      // 严禁私自在 commands 中注入 backtest_signals 图元
      expect(serverSource).not.toMatch(/layer:\s*['"]backtest_signals['"]/);
      expect(serverSource).not.toMatch(
        /commands\.push\(\s*\{[\s\S]*?id:\s*`sig-icon-/,
      );
      expect(serverSource).not.toMatch(
        /commands\.push\(\s*\{[\s\S]*?id:\s*`sig-text-/,
      );
    });

    it('严禁引入已退役或未治理的第三方遗留计算库 (如 technicalindicators 等)', () => {
      const forbiddenLibraries = [
        'technicalindicators',
        'tulind',
        'talib',
        'pandas-js',
      ];
      for (const lib of forbiddenLibraries) {
        expect(serverSource).not.toContain(lib);
      }
    });

    it('必须使用统一 Envelope 契约输出，严禁裸数据响应', () => {
      expect(serverSource).toMatch(/function\s+wrapEnvelope/);
      expect(serverSource).toMatch(/function\s+sendJson/);
    });

    it('必须提供 SSE 实时仿真长连接端点与控制端点', () => {
      expect(serverSource).toMatch(/\/v1\/simulation\/stream/);
      expect(serverSource).toMatch(/\/v1\/simulation\/control/);
      expect(serverSource).toMatch(/'text\/event-stream'/);
    });
  });

  describe('2. AST 语法树深度检测 (检查 import 规范与函数结构)', () => {
    const serverSource = readFileSync(devServerPath, 'utf8');
    const sourceFile = ts.createSourceFile(
      'server.ts',
      serverSource,
      ts.ScriptTarget.Latest,
      true,
    );

    const importDeclarations: string[] = [];
    ts.forEachChild(sourceFile, (node) => {
      if (ts.isImportDeclaration(node)) {
        importDeclarations.push(
          node.moduleSpecifier.getText(sourceFile).replace(/['"]/g, ''),
        );
      }
    });

    it('必须从系统核心库引入必要的领域能力与仿真引擎', () => {
      const requiredModules = ['@app/chancore'];
      for (const req of requiredModules) {
        expect(importDeclarations).toContain(req);
      }
      // 检查是否引入了 visual-command 适配器
      const hasVisualCommandImport = importDeclarations.some(
        (m) => m.includes('visual-command') || m === '@app/visual-command',
      );
      expect(hasVisualCommandImport).toBe(true);

      // 检查是否引入了策略仿真与组合回测引擎
      const hasSimulationImport =
        serverSource.includes('StrategySimulationSession') &&
        serverSource.includes('runDecisionFlowPortfolioBacktest');
      expect(hasSimulationImport).toBe(true);
    });

    it('仿真套件必须包含严格的环境隔离门禁 (禁止在生产环境启动，且限制仿真 API 仅本地开发可用)', () => {
      // 必须包含 production 启动检查
      expect(serverSource).toMatch(
        /process\.env\.NODE_ENV === ['"]production['"]/,
      );
      expect(serverSource).toMatch(/checkLocalDevAccess/);
      // 必须拦截 /v1/simulation/
      expect(serverSource).toMatch(
        /pathname\.includes\(['"]\/v1\/simulation\/['"]\)/,
      );
    });
  });

  describe('3. CLI Runner 架构与边界守门 (tools/strategy-dev/runner.ts)', () => {
    const runnerPath = join(
      repositoryRoot,
      'tools',
      'strategy-dev',
      'runner.ts',
    );

    it('runner.ts 必须存在且非空', () => {
      expect(existsSync(runnerPath)).toBe(true);
      const content = readFileSync(runnerPath, 'utf8');
      expect(content.length).toBeGreaterThan(100);
    });

    it('runner.ts 必须复用 PortfolioEngine 与策略树流程，严禁私自手写全量计算与事后切片伪循环', () => {
      const runnerSource = readFileSync(runnerPath, 'utf8');
      expect(runnerSource).toMatch(/runDecisionFlowPortfolioBacktest/);
      expect(runnerSource).toMatch(/createTacticsDecisionFlow/);
      expect(runnerSource).not.toMatch(/trading-legacy/);

      // 严禁手写买卖点检测或事后切片伪循环
      expect(runnerSource).not.toMatch(/function\s+detectBuySellPoints/);
      expect(runnerSource).not.toMatch(/function\s+detectDivergence/);
      expect(runnerSource).not.toMatch(/biResult\.phaseB\.filter\(/);
    });

    it('runner.ts 严禁引入已退役或未治理的第三方遗留计算库', () => {
      const runnerSource = readFileSync(runnerPath, 'utf8');
      const forbiddenLibraries = [
        'technicalindicators',
        'tulind',
        'talib',
        'pandas-js',
      ];
      for (const lib of forbiddenLibraries) {
        expect(runnerSource).not.toContain(lib);
      }
    });
  });
});
