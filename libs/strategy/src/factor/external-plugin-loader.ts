import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FactorPlugin } from './factor.types';
import type { FactorPluginRegistry } from './factor-plugin-registry';
import {
  PriceLevelExitPolicy,
  type PriceLevelExitPolicyOptions,
} from '../virtual-exit/price-level-exit.policy';
import { CompositeVirtualExitPolicy } from '../virtual-exit/composite-virtual-exit.policy';
import type { VirtualExitPolicyPort } from '../virtual-exit/virtual-exit.port';

export interface ExternalVirtualExitPolicyOptions
  extends PriceLevelExitPolicyOptions {
  readonly maxActiveLots?: number;
  readonly defaultLotWeight?: number;
  readonly enableDailyPromotion?: boolean;
}

export interface ExternalPortfolioContextEvaluator {
  readonly id: string;
  readonly subscribedTicks?: readonly string[];
  evaluate(blackboard: unknown, slice: unknown): Promise<void> | void;
}

export interface ExternalPortfolioContextOptions {
  readonly shanghaiParams?: Readonly<Record<string, unknown>>;
  readonly volatilityParams?: Readonly<Record<string, unknown>>;
  readonly securityCodes?: readonly string[];
}

export interface ExternalPortfolioExitPluginOptions
  extends ExternalVirtualExitPolicyOptions {
  readonly id?: string;
  readonly definitionId?: number;
  readonly versionId?: number;
  readonly evaluationPeriod?: number;
  readonly enforceT1?: boolean;
  readonly intradaySurveillancePeriods?: readonly number[];
  readonly rules?: readonly unknown[];
  readonly bindings?: readonly unknown[];
}

export interface ExternalPortfolioExitPlugin {
  readonly id: string;
  onPrewarmBar?(
    strategyId: string,
    securityCode: string,
    bar: unknown,
    period: number,
  ): void;
  evaluateExit(input: unknown): unknown;
}

export interface ExternalPortfolioAssemblyRequest {
  readonly assemblyId: string;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly primitives: Readonly<Record<string, unknown>>;
  readonly runtimeOptions?: Readonly<Record<string, unknown>>;
}

export interface ExternalPortfolioAssemblyExternalContextTarget {
  readonly securityCode: string;
  readonly period: number;
  readonly windowBudget: number;
}

export interface ExternalPortfolioAssemblyExitPrewarmBinding {
  readonly strategyId: string;
  readonly universeCodes: readonly string[];
  readonly plugin: ExternalPortfolioExitPlugin;
}

export interface ExternalPortfolioAssemblyResult {
  readonly engineOptions: Readonly<Record<string, unknown>>;
  readonly t0SecurityCodes?: readonly string[];
  readonly lotSizeBySecurity?: Readonly<Record<string, number>>;
  readonly externalContextTargets?: readonly ExternalPortfolioAssemblyExternalContextTarget[];
  readonly tradableWindowBudgets?: Readonly<Record<number, number>>;
  readonly exitPrewarmBindings?: readonly ExternalPortfolioAssemblyExitPrewarmBinding[];
}

/**
 * 纯结构化外部多层插件注册表契约（零反向依赖 `@app/portfolio-engine`）。
 */
export interface ExternalLayeredPluginRegistry {
  readonly createContextEvaluators?: (
    options?: ExternalPortfolioContextOptions,
  ) => readonly ExternalPortfolioContextEvaluator[];
  readonly createPositionExitPlugin?: (
    options?: Readonly<Record<string, unknown>>,
  ) => ExternalPortfolioExitPlugin | null | undefined;
  readonly createVirtualExitAdapter?: (
    options?: Readonly<Record<string, unknown>>,
  ) => ExternalPortfolioExitPlugin | null | undefined;
  readonly createPortfolioAssembly?: (
    request: ExternalPortfolioAssemblyRequest,
  ) => ExternalPortfolioAssemblyResult | null | undefined;
}

const CANDIDATE_INDEX_FILES: readonly string[] = Object.freeze([
  'index.ts',
  'index.js',
]);

const CANDIDATE_SUBDIRS: readonly string[] = Object.freeze(['src', 'dist']);

const CANDIDATE_PLUGIN_DIRS: readonly string[] = Object.freeze(['plugins']);

const CODE_EXTENSIONS: readonly string[] = Object.freeze(['.ts', '.js']);

const IGNORED_EXTENSIONS: readonly string[] = Object.freeze([
  '.d.ts',
  '.spec.ts',
  '.test.ts',
  '.spec.js',
  '.test.js',
  '.map',
]);

const EXCLUDED_EXPORT_KEYS: readonly string[] = Object.freeze([
  'plugins',
  'default',
  'getPlugins',
]);

const CONTEXT_EVALUATOR_FACTORY_EXPORT_NAMES: readonly string[] = Object.freeze(
  [
    'createContextBlackboardEvaluators',
    'createPrivateContextBlackboardEvaluators',
  ],
);

const POSITION_EXIT_PLUGIN_FACTORY_EXPORT_NAMES: readonly string[] =
  Object.freeze(['createPositionExitPlugin', 'createLegacyVirtualExitAdapter']);

const LAYERED_REGISTRY_FACTORY_EXPORT_NAME = 'createLayeredPluginRegistry';

const PORTFOLIO_ASSEMBLY_FACTORY_EXPORT_NAME = 'createPortfolioAssembly';

const ALPHA_ENTRY_ANCHOR_WRAPPER_EXPORT_NAME =
  'wrapAlphaPluginWithEntryAnchors';

/**
 * 校验对象是否满足外部 `[0]` 背景板求值器契约
 */
export function isExternalPortfolioContextEvaluator(
  obj: unknown,
): obj is ExternalPortfolioContextEvaluator {
  if (!obj || typeof obj !== 'object') {
    return false;
  }
  const cand = obj as Record<string, unknown>;
  if (
    typeof cand.id !== 'string' ||
    cand.id.trim().length === 0 ||
    typeof cand.evaluate !== 'function'
  ) {
    return false;
  }
  if (
    cand.subscribedTicks !== undefined &&
    (!Array.isArray(cand.subscribedTicks) ||
      !cand.subscribedTicks.every((tick) => typeof tick === 'string'))
  ) {
    return false;
  }
  return true;
}

/**
 * 校验对象是否满足外部 `[4]` 独立持仓出场插件契约（含可选 `onPrewarmBar` 钩子）
 */
export function isExternalPortfolioExitPlugin(
  obj: unknown,
): obj is ExternalPortfolioExitPlugin {
  if (!obj || typeof obj !== 'object') {
    return false;
  }
  const cand = obj as Record<string, unknown>;
  if (
    typeof cand.id !== 'string' ||
    cand.id.trim().length === 0 ||
    typeof cand.evaluateExit !== 'function'
  ) {
    return false;
  }
  if (
    cand.onPrewarmBar !== undefined &&
    typeof cand.onPrewarmBar !== 'function'
  ) {
    return false;
  }
  return true;
}

/**
 * 校验对象是否满足外部通用组合装配结果契约
 */
export function isExternalPortfolioAssemblyResult(
  obj: unknown,
): obj is ExternalPortfolioAssemblyResult {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return false;
  }
  const cand = obj as Record<string, unknown>;
  if (
    !cand.engineOptions ||
    typeof cand.engineOptions !== 'object' ||
    Array.isArray(cand.engineOptions)
  ) {
    return false;
  }
  if (
    cand.t0SecurityCodes !== undefined &&
    (!Array.isArray(cand.t0SecurityCodes) ||
      !cand.t0SecurityCodes.every((code) => typeof code === 'string'))
  ) {
    return false;
  }
  if (cand.lotSizeBySecurity !== undefined) {
    if (
      cand.lotSizeBySecurity === null ||
      typeof cand.lotSizeBySecurity !== 'object' ||
      Array.isArray(cand.lotSizeBySecurity)
    ) {
      return false;
    }
    for (const [key, val] of Object.entries(cand.lotSizeBySecurity)) {
      if (
        typeof key !== 'string' ||
        key.trim().length === 0 ||
        typeof val !== 'number' ||
        !Number.isSafeInteger(val) ||
        val <= 0
      ) {
        return false;
      }
    }
  }
  if (
    cand.externalContextTargets !== undefined &&
    !Array.isArray(cand.externalContextTargets)
  ) {
    return false;
  }
  if (
    cand.tradableWindowBudgets !== undefined &&
    (cand.tradableWindowBudgets === null ||
      typeof cand.tradableWindowBudgets !== 'object' ||
      Array.isArray(cand.tradableWindowBudgets))
  ) {
    return false;
  }
  if (
    cand.exitPrewarmBindings !== undefined &&
    !Array.isArray(cand.exitPrewarmBindings)
  ) {
    return false;
  }
  return true;
}

/**
 * 校验对象是否满足 FactorPlugin 契约
 */
export function isFactorPlugin(obj: unknown): obj is FactorPlugin {
  if (!obj || typeof obj !== 'object') {
    return false;
  }
  const cand = obj as Record<string, unknown>;
  return (
    typeof cand.id === 'string' &&
    cand.id.trim().length > 0 &&
    typeof cand.name === 'string' &&
    typeof cand.category === 'string' &&
    typeof cand.evaluate === 'function'
  );
}

/**
 * 通用外部因子插件动态加载器 (ExternalFactorPluginLoader)
 *
 * 职责：
 * 1. 运行时自动探测外部私有插件目录（如 mist-alpha-private 或环境变量指定路径）；
 * 2. 动态发现、验证并批量挂载外部 FactorPlugin 实例；
 * 3. 当外部目录不存在时（如开源公版环境、公共 CI），保持优雅零报错降级；
 * 4. 彻底解耦公仓与私仓，保障核心策略 IP 100% 物理隔离。
 */
export class ExternalFactorPluginLoader {
  private static customPaths: string[] = [];
  private static disabled = false;
  private static isLoadingPlugins = false;
  private static readonly entryFilesCache = new Map<
    string,
    readonly string[]
  >();

  /**
   * 设置是否禁用外部插件加载（主要用于单元测试与基线隔离）
   */
  public static setDisabled(disabled: boolean): void {
    this.disabled = disabled;
  }

  /**
   * 显式配置外部插件候选路径（按优先级排序，主要用于测试或多环境指定）
   */
  public static setCustomPaths(paths: string[]): void {
    this.customPaths = [...paths];
    this.entryFilesCache.clear();
  }

  /**
   * 重置配置为默认约定探测
   */
  public static resetConfiguration(): void {
    this.customPaths = [];
    this.disabled = false;
    this.isLoadingPlugins = false;
    this.entryFilesCache.clear();
  }

  /**
   * 扫描并加载所有合法的外部因子插件实例
   */
  public static loadPlugins(): readonly FactorPlugin[] {
    if (this.disabled || this.isLoadingPlugins) {
      return [];
    }

    this.isLoadingPlugins = true;
    try {
      const candidatePaths = this.getCandidatePaths();
      const discoveredPlugins = new Map<string, FactorPlugin>();

      for (const candPath of candidatePaths) {
        const entryFiles = this.resolveEntryFiles(candPath);
        for (const entryFile of entryFiles) {
          const plugins = this.tryLoadModule(entryFile);
          for (const plugin of plugins) {
            if (!discoveredPlugins.has(plugin.id)) {
              discoveredPlugins.set(plugin.id, plugin);
            }
          }
        }
      }

      return Array.from(discoveredPlugins.values());
    } finally {
      this.isLoadingPlugins = false;
    }
  }

  /**
   * 创建虚拟出场策略实例（每个内核实例一份，持有自己的通道虚拟持仓）。
   *
   * 探测到私仓实现时以私仓作为 Composite 主路（统一覆盖结构型与通用价格规则，
   * 避免通用价格求值器抢占优先级并保证 executionMode / T+1 同口径），公共域
   * `PriceLevelExitPolicy` 作为兜底并通过 onExternalExit 双向同步；
   * 开源环境未加载私仓时由公共域 `PriceLevelExitPolicy` 独立承接。
   */
  public static createVirtualExitPolicy(
    options?: ExternalVirtualExitPolicyOptions,
  ): VirtualExitPolicyPort {
    const priceLevel = new PriceLevelExitPolicy(options);
    if (this.disabled) {
      return priceLevel;
    }
    for (const candPath of this.getCandidatePaths()) {
      const entryFiles = this.resolveEntryFiles(candPath);
      for (const entryFile of entryFiles) {
        const policy = this.tryCreatePolicy(entryFile, options);
        if (policy) {
          return new CompositeVirtualExitPolicy(policy, priceLevel);
        }
      }
    }
    return priceLevel;
  }

  /**
   * 发现并加载 PortfolioEngine `[0. 背景板层]` 外部黑板求值器。
   * 依次探测标准导出工厂（`createContextBlackboardEvaluators` 等）以及
   * `createLayeredPluginRegistry().createContextEvaluators`；未发现时安全返回空数组。
   */
  public static createPortfolioContextEvaluators(
    options?: ExternalPortfolioContextOptions,
  ): readonly ExternalPortfolioContextEvaluator[] {
    if (this.disabled) {
      return [];
    }

    const directFactory = this.findFirstExportedFunction(
      CONTEXT_EVALUATOR_FACTORY_EXPORT_NAMES,
    );
    if (directFactory) {
      try {
        const evaluators = directFactory(options);
        const normalized = filterValidContextEvaluators(evaluators);
        if (normalized.length > 0) {
          return normalized;
        }
      } catch {
        // 容错降级至分层注册表探测
      }
    }

    const layeredRegistry = this.tryCreateLayeredRegistry(options);
    if (typeof layeredRegistry?.createContextEvaluators === 'function') {
      try {
        const evaluators = layeredRegistry.createContextEvaluators(options);
        return filterValidContextEvaluators(evaluators);
      } catch {
        return [];
      }
    }

    return [];
  }

  /**
   * 发现并创建 PortfolioEngine `[4. 持仓退场/风控层]` 外部适配器。
   * 依次探测标准导出工厂（`createPositionExitPlugin` 等）以及
   * `createLayeredPluginRegistry().createPositionExitPlugin / createVirtualExitAdapter`；
   * 未发现时安全返回 `null`。
   */
  public static createPortfolioExitPlugin(
    options?: ExternalPortfolioExitPluginOptions,
  ): ExternalPortfolioExitPlugin | null {
    if (this.disabled) {
      return null;
    }

    const adapterOptions = options
      ? buildExternalExitAdapterOptions(options)
      : undefined;

    const directFactory = this.findFirstExportedFunction(
      POSITION_EXIT_PLUGIN_FACTORY_EXPORT_NAMES,
    );
    if (directFactory) {
      try {
        const plugin = directFactory(adapterOptions);
        if (isExternalPortfolioExitPlugin(plugin)) {
          return plugin;
        }
      } catch {
        // 容错降级至分层注册表探测
      }
    }

    const layeredRegistry = this.tryCreateLayeredRegistry(adapterOptions);
    if (layeredRegistry) {
      const layeredFactory =
        typeof layeredRegistry.createPositionExitPlugin === 'function'
          ? layeredRegistry.createPositionExitPlugin.bind(layeredRegistry)
          : typeof layeredRegistry.createVirtualExitAdapter === 'function'
            ? layeredRegistry.createVirtualExitAdapter.bind(layeredRegistry)
            : null;
      if (layeredFactory) {
        try {
          const plugin = layeredFactory(adapterOptions);
          if (isExternalPortfolioExitPlugin(plugin)) {
            return plugin;
          }
        } catch {
          return null;
        }
      }
    }

    return null;
  }

  /**
   * `createPortfolioExitPlugin` 的可选返回语义包装：未发现时返回 `undefined`。
   */
  public static createPositionExitPlugin(
    options?: ExternalPortfolioExitPluginOptions,
  ): ExternalPortfolioExitPlugin | undefined {
    return this.createPortfolioExitPlugin(options) ?? undefined;
  }

  /**
   * 发现并创建外部通用组合装配结果（含完整 `engineOptions`、T+0 名单、外部上下文目标与预热绑定）。
   * 依次探测顶层导出 `createPortfolioAssembly` 以及 `createLayeredPluginRegistry().createPortfolioAssembly`；
   * 未发现或禁用时安全返回 `null`。
   */
  public static createPortfolioAssembly(
    request: ExternalPortfolioAssemblyRequest,
  ): ExternalPortfolioAssemblyResult | null {
    if (this.disabled) {
      return null;
    }

    const directFactory = this.findExportedFunction(
      PORTFOLIO_ASSEMBLY_FACTORY_EXPORT_NAME,
    );
    if (directFactory) {
      try {
        const result = directFactory(request);
        if (isExternalPortfolioAssemblyResult(result)) {
          return result;
        }
      } catch {
        // 容错降级至分层注册表探测
      }
    }

    const layeredRegistry = this.tryCreateLayeredRegistry(request);
    if (typeof layeredRegistry?.createPortfolioAssembly === 'function') {
      try {
        const result = layeredRegistry.createPortfolioAssembly(request);
        if (isExternalPortfolioAssemblyResult(result)) {
          return result;
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  /**
   * 使用外部 `wrapAlphaPluginWithEntryAnchors` 包装 Alpha 因子插件（未加载时原样返回）。
   */
  public static wrapAlphaPluginForPortfolio<T extends FactorPlugin>(
    plugin: T,
  ): T {
    if (this.disabled) {
      return plugin;
    }
    const wrapper = this.findExportedFunction(
      ALPHA_ENTRY_ANCHOR_WRAPPER_EXPORT_NAME,
    );
    if (!wrapper) {
      return plugin;
    }
    try {
      const wrapped = wrapper(plugin);
      return isFactorPlugin(wrapped) ? (wrapped as T) : plugin;
    } catch {
      return plugin;
    }
  }

  private static tryCreateLayeredRegistry(
    options?: unknown,
  ): ExternalLayeredPluginRegistry | null {
    const factory = this.findExportedFunction(
      LAYERED_REGISTRY_FACTORY_EXPORT_NAME,
    );
    if (!factory) {
      return null;
    }
    try {
      const registry =
        factory.length > 0 && options !== undefined
          ? factory(options)
          : factory();
      return registry && typeof registry === 'object'
        ? (registry as ExternalLayeredPluginRegistry)
        : null;
    } catch {
      return null;
    }
  }

  private static findFirstExportedFunction(
    exportNames: readonly string[],
  ): ((...args: unknown[]) => unknown) | null {
    for (const exportName of exportNames) {
      const fn = this.findExportedFunction(exportName);
      if (fn) {
        return fn;
      }
    }
    return null;
  }

  private static findExportedFunction(
    exportName: string,
  ): ((...args: unknown[]) => unknown) | null {
    for (const candPath of this.getCandidatePaths()) {
      const entryFiles = this.resolveEntryFiles(candPath);
      for (const entryFile of entryFiles) {
        const mod = this.dynamicRequireModule(entryFile);
        const fn = mod?.[exportName];
        if (typeof fn === 'function') {
          return fn as (...args: unknown[]) => unknown;
        }
      }
    }
    return null;
  }

  private static dynamicRequireModule(
    filePath: string,
  ): Record<string, unknown> | null {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dynamicRequire =
        typeof (globalThis as any).__non_webpack_require__ === 'function'
          ? (globalThis as any).__non_webpack_require__
          : eval('require');
      const mod = dynamicRequire(filePath);
      return mod && typeof mod === 'object'
        ? (mod as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private static tryCreatePolicy(
    filePath: string,
    options?: ExternalVirtualExitPolicyOptions,
  ): VirtualExitPolicyPort | null {
    try {
      const mod = this.dynamicRequireModule(filePath);
      const factory = mod?.createVirtualExitPolicy;
      if (typeof factory !== 'function') {
        return null;
      }
      const privateOptions = buildPrivatePolicyOptions(options);
      const policy =
        privateOptions === undefined
          ? factory()
          : factory.length === 1
            ? factory(privateOptions)
            : factory(undefined, privateOptions);
      if (
        !policy ||
        typeof policy.configure !== 'function' ||
        typeof policy.onSignal !== 'function' ||
        typeof policy.onBar !== 'function'
      ) {
        return null;
      }
      return policy as VirtualExitPolicyPort;
    } catch {
      return null;
    }
  }

  /**
   * 发现并向指定的插件注册表注册所有外部因子插件
   * @returns 成功注册的插件数量
   */
  public static registerExternalPlugins(
    registry: FactorPluginRegistry,
  ): number {
    const plugins = this.loadPlugins();
    let count = 0;
    for (const plugin of plugins) {
      if (!registry.has(plugin.id)) {
        registry.register(plugin);
        count++;
      }
    }
    return count;
  }

  /**
   * 获取可能包含外部插件的候选路径（按优先级排序）
   */
  private static getCandidatePaths(): string[] {
    if (this.customPaths.length > 0) {
      return this.customPaths;
    }

    const paths: string[] = [];

    // 1. 环境变量配置——显式配置独占：设置后不叠加平级约定目录。
    //    （测试环境借此禁用探测：将 MIST_PRIVATE_PLUGINS_DIR 指向不存在路径，
    //    避免 require 平级 dist 触发的重量级副作用。）
    const envDir =
      process.env.MIST_PRIVATE_PLUGINS_DIR ||
      process.env.MIST_PRIVATE_PLUGINS_PATH;
    if (envDir && envDir.trim().length > 0) {
      return [envDir.trim()];
    }

    // 2. 多仓库平级约定目录 (peer workspace: ../mist-alpha-private)
    const peerFromCwd = path.resolve(process.cwd(), '..', 'mist-alpha-private');
    paths.push(peerFromCwd);

    const peerFromDirname = path.resolve(
      __dirname,
      '../../../../..',
      'mist-alpha-private',
    );
    if (!paths.includes(peerFromDirname)) {
      paths.push(peerFromDirname);
    }

    return paths;
  }

  /**
   * 解析候选路径中的入口文件列表（按候选基路径进程级缓存）
   */
  private static resolveEntryFiles(basePath: string): string[] {
    const cached = this.entryFilesCache.get(basePath);
    if (cached !== undefined) {
      return [...cached];
    }

    const discovered = this.discoverEntryFiles(basePath);
    this.entryFilesCache.set(basePath, Object.freeze([...discovered]));
    return discovered;
  }

  private static discoverEntryFiles(basePath: string): string[] {
    if (!fs.existsSync(basePath)) {
      return [];
    }

    try {
      const stat = fs.statSync(basePath);
      if (stat.isFile()) {
        return [basePath];
      }

      if (stat.isDirectory()) {
        const results: string[] = [];
        const indexCandidates: string[] = [];

        for (const dir of CANDIDATE_SUBDIRS) {
          for (const idxFile of CANDIDATE_INDEX_FILES) {
            indexCandidates.push(path.join(basePath, dir, idxFile));
          }
        }
        for (const idxFile of CANDIDATE_INDEX_FILES) {
          indexCandidates.push(path.join(basePath, idxFile));
        }

        for (const candidate of indexCandidates) {
          if (
            fs.existsSync(candidate) &&
            fs.statSync(candidate).isFile() &&
            !results.includes(candidate)
          ) {
            results.push(candidate);
          }
        }

        // 进一步扫描 plugins/ 目录中的独立插件文件
        const pluginsDirs: string[] = [];
        for (const dir of CANDIDATE_SUBDIRS) {
          for (const pDir of CANDIDATE_PLUGIN_DIRS) {
            pluginsDirs.push(path.join(basePath, dir, pDir));
          }
        }
        for (const pDir of CANDIDATE_PLUGIN_DIRS) {
          pluginsDirs.push(path.join(basePath, pDir));
        }

        for (const pDir of pluginsDirs) {
          if (fs.existsSync(pDir) && fs.statSync(pDir).isDirectory()) {
            const files = fs.readdirSync(pDir);
            for (const f of files) {
              const isCode = CODE_EXTENSIONS.some((ext) => f.endsWith(ext));
              const isIgnored = IGNORED_EXTENSIONS.some((ext) =>
                f.endsWith(ext),
              );
              if (isCode && !isIgnored) {
                const fullP = path.join(pDir, f);
                if (fs.statSync(fullP).isFile() && !results.includes(fullP)) {
                  results.push(fullP);
                }
              }
            }
          }
        }

        return results;
      }
    } catch {
      // 容错处理，探测失败返回空
    }

    return [];
  }

  /**
   * 安全动态导入模块并提取导出的 FactorPlugin 实例
   */
  private static tryLoadModule(filePath: string): FactorPlugin[] {
    const plugins: FactorPlugin[] = [];

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dynamicRequire =
        typeof (globalThis as any).__non_webpack_require__ === 'function'
          ? (globalThis as any).__non_webpack_require__
          : eval('require');
      const mod = dynamicRequire(filePath);
      if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) {
        return [];
      }

      // 1. 检查 module.plugins (数组导出规范)
      if (Array.isArray(mod.plugins)) {
        for (const p of mod.plugins) {
          this.collectPluginCandidate(p, plugins);
        }
      }

      // 2. 检查 module.getPlugins() (工厂函数导出规范)
      if (typeof mod.getPlugins === 'function') {
        try {
          const res = mod.getPlugins();
          if (Array.isArray(res)) {
            for (const p of res) {
              this.collectPluginCandidate(p, plugins);
            }
          }
        } catch {
          // 忽略工厂执行异常
        }
      }

      // 3. 检查 default 导出
      if (mod.default) {
        if (Array.isArray(mod.default)) {
          for (const p of mod.default) {
            this.collectPluginCandidate(p, plugins);
          }
        } else {
          this.collectPluginCandidate(mod.default, plugins);
        }
      }

      // 4. 检查其他具名导出
      for (const [key, value] of Object.entries(mod)) {
        if (!EXCLUDED_EXPORT_KEYS.includes(key)) {
          this.collectPluginCandidate(value, plugins);
        }
      }
    } catch {
      // 外部模块加载失败时静默容错，不中断系统运行
    }

    return plugins;
  }

  private static collectPluginCandidate(
    cand: unknown,
    sink: FactorPlugin[],
  ): void {
    if (!cand) return;

    if (isFactorPlugin(cand)) {
      if (!sink.some((p) => p.id === cand.id)) {
        sink.push(cand);
      }
      return;
    }

    if (typeof cand === 'function') {
      const proto = (cand as { prototype?: { evaluate?: unknown } }).prototype;
      if (!proto || typeof proto.evaluate !== 'function') {
        return;
      }
      try {
        const inst = new (cand as new () => unknown)();
        if (isFactorPlugin(inst)) {
          if (!sink.some((p) => p.id === inst.id)) {
            sink.push(inst);
          }
        }
      } catch {
        // 非无参构造函数则忽略
      }
    }
  }
}

function buildPrivatePolicyOptions(
  options?: ExternalVirtualExitPolicyOptions,
): Readonly<Record<string, unknown>> | undefined {
  if (!options) return undefined;
  const out: Record<string, unknown> = {};
  if (options.executionMode !== undefined) {
    out.executionMode = options.executionMode;
  }
  if (options.surveillancePeriods !== undefined) {
    out.intradaySurveillancePeriods = options.surveillancePeriods;
  }
  if (options.maxActiveLots !== undefined) {
    out.maxActiveLots = options.maxActiveLots;
  }
  if (options.defaultLotWeight !== undefined) {
    out.defaultLotWeight = options.defaultLotWeight;
  }
  if (options.enableDailyPromotion !== undefined) {
    out.enableDailyPromotion = options.enableDailyPromotion;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function filterValidContextEvaluators(
  raw: unknown,
): readonly ExternalPortfolioContextEvaluator[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const seen = new Set<string>();
  const valid: ExternalPortfolioContextEvaluator[] = [];
  for (const item of raw) {
    if (!isExternalPortfolioContextEvaluator(item)) {
      continue;
    }
    if (!seen.has(item.id)) {
      seen.add(item.id);
      valid.push(item);
    }
  }
  return Object.freeze(valid);
}

function buildExternalExitAdapterOptions(
  options: ExternalPortfolioExitPluginOptions,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {
    ...(buildPrivatePolicyOptions(options) ?? {}),
  };
  if (options.id !== undefined) {
    out.id = options.id;
  }
  if (options.definitionId !== undefined) {
    out.definitionId = options.definitionId;
  }
  if (options.versionId !== undefined) {
    out.versionId = options.versionId;
  }
  if (options.evaluationPeriod !== undefined) {
    out.evaluationPeriod = options.evaluationPeriod;
  }
  if (options.enforceT1 !== undefined) {
    out.enforceT1 = options.enforceT1;
  }
  if (
    options.surveillancePeriods !== undefined &&
    out.intradaySurveillancePeriods === undefined
  ) {
    out.intradaySurveillancePeriods = options.surveillancePeriods;
  }
  if (options.intradaySurveillancePeriods !== undefined) {
    out.intradaySurveillancePeriods = options.intradaySurveillancePeriods;
  }
  if (options.rules !== undefined) {
    out.rules = options.rules;
  }
  if (options.bindings !== undefined) {
    out.bindings = options.bindings;
  }
  return out;
}
