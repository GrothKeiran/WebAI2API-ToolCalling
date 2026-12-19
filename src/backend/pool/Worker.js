/**
 * @fileoverview Worker 类
 * @description 封装单个浏览器实例，提供模型匹配和任务执行能力
 */

import fs from 'fs';
import { logger } from '../../utils/logger.js';
import { initBrowserBase, createCursor } from '../engine/launcher.js';
import {
    resetPageInteractionState,
    waitForInFlightPageOperations,
    isPageInteractionPoisoned,
    markPageInteractionPoisoned,
    runWithTimeout
} from '../engine/utils.js';
import { registry } from '../registry.js';
import { tryGotoWithCheck } from '../utils/page.js';
import {
    createClientAbortError,
    createClientAbortResult,
    isClientAbortError,
    isClientAbortResult
} from '../../utils/abort.js';

/**
 * Worker 类 - 封装单个浏览器实例
 */
export class Worker {
    /**
     * @param {object} globalConfig - 全局配置
     * @param {object} workerConfig - Worker 配置
     */
    constructor(globalConfig, workerConfig) {
        this.name = workerConfig.name;
        this.type = workerConfig.type;
        this.instanceName = workerConfig.instanceName || null;
        this.userDataDir = workerConfig.userDataDir;
        this.proxyConfig = workerConfig.resolvedProxy;
        this.globalConfig = globalConfig;
        this.workerConfig = workerConfig;
        // 每个 Worker 拥有独立模型目录作用域，避免不同账号权限的模型列表互相污染
        this.modelScopeKey = `worker:${this.name}`;

        // Merge 模式专属
        this.mergeTypes = workerConfig.mergeTypes || [];
        this.mergeMonitor = workerConfig.mergeMonitor || null;

        // 运行时状态
        this.browser = null;
        this.page = null;
        this.busyCount = 0;
        this.initialized = false;

        // 单页面独占执行锁与当前拥有者 operation token（防止并发任务操作同一页面或等待任务取消误伤当前拥有者）
        this._activePageOwner = null;
        this._pageLockWaiters = [];
        this._suppressPageCloseRecovery = false;

        // 浏览器所有权（用于共享浏览器场景的协调重启）
        this._isBrowserOwner = false;  // 是否是浏览器的所有者（负责重启）
        this._browserOwner = null;     // 如果是共享者，指向所有者 Worker
        this._sharedWorkers = [];      // 如果是所有者，保存共享该浏览器的 Worker 列表
    }

    /**
     * 初始化浏览器实例
     * @param {object} [sharedBrowser] - 可选，共享的浏览器实例
     */
    async init(sharedBrowser = null) {
        if (this.initialized) return;

        // 确保用户数据目录存在
        if (!fs.existsSync(this.userDataDir)) {
            fs.mkdirSync(this.userDataDir, { recursive: true });
        }

        // 获取目标 URL
        let targetUrl = 'about:blank';
        if (this.type === 'merge') {
            const firstType = this.mergeTypes[0];
            targetUrl = registry.getTargetUrl(firstType, this.globalConfig, this.workerConfig) || 'about:blank';
        } else {
            targetUrl = registry.getTargetUrl(this.type, this.globalConfig, this.workerConfig) || 'about:blank';
        }

        // 登录模式下不注册导航处理器，避免自动登录干预用户操作
        const isLoginMode = process.argv.some(arg => arg.startsWith('-login'));
        let navigationHandler = null;

        if (!isLoginMode) {
            // 收集导航处理器
            const handlers = [];
            const typesToHandle = this.type === 'merge' ? this.mergeTypes : [this.type];
            for (const type of typesToHandle) {
                const typeHandlers = registry.getNavigationHandlers(type);
                handlers.push(...typeHandlers);
            }

            navigationHandler = handlers.length > 0
                ? async (page) => {
                    for (const handler of handlers) {
                        try {
                            await handler(page);
                        } catch (e) {
                            logger.debug('工作池', `导航处理器执行失败: ${e.message}`);
                        }
                    }
                }
                : null;
        }

        logger.info('工作池', `[${this.name}] 正在初始化浏览器...`);
        if (this.proxyConfig) {
            logger.info('工作池', `[${this.name}] 使用代理: ${this.proxyConfig.type}://${this.proxyConfig.host}:${this.proxyConfig.port}`);
        } else {
            logger.info('工作池', `[${this.name}] 直连模式（无代理）`);
        }

        if (sharedBrowser) {
            await this._initWithSharedBrowser(sharedBrowser, targetUrl, navigationHandler);
            this._isBrowserOwner = false;
        } else {
            await this._initNewBrowser(targetUrl, navigationHandler);
            this._isBrowserOwner = true;
        }

        this.initialized = true;

        // 非登录模式下自动同步支持动态目录的适配器模型列表（失败不影响 Worker 启动）
        if (!isLoginMode) {
            await this.syncModels({ force: true }).catch(() => { });
        }
    }

    /**
     * 统一初始化页面运行时状态（认证锁、并发互斥锁、拟人鼠标配置/cursor、交互状态复位与适配器被动监听器）
     * 确保新建、共享、重建及崩溃恢复等全部生命周期路径完全一致，且绝不重复注册监听器。
     * @private
     * @param {import('playwright-core').Page} page
     */
    _setupPageRuntime(page) {
        if (!page) return;
        page.authState = { isHandlingAuth: false };
        if (this._browserMutex !== undefined) {
            page._browserMutex = this._browserMutex;
        }
        const humanizeCursorMode = this.globalConfig?.browser?.humanizeCursor;
        page._humanizeCursorMode = humanizeCursorMode;
        if (humanizeCursorMode === true) {
            page.cursor = createCursor(page);
        }
        resetPageInteractionState(page);

        const typesToAttach = this.type === 'merge' ? this.mergeTypes : [this.type];
        for (const adapterType of typesToAttach) {
            const attachListener = registry.getPageListener(adapterType);
            if (typeof attachListener === 'function') {
                try {
                    attachListener(page);
                } catch (e) {
                    logger.debug('工作池', `[${this.name}] 绑定 ${adapterType} 页面监听器失败: ${e.message}`);
                }
            }
        }
    }

    /**
     * 使用共享浏览器初始化
     * @private
     */
    async _initWithSharedBrowser(sharedBrowser, targetUrl, navigationHandler) {
        logger.info('工作池', `[${this.name}] 复用已有浏览器，创建新标签页...`);
        this.browser = sharedBrowser;
        this.page = await sharedBrowser.newPage();
        this._setupPageRuntime(this.page);

        // 保存参数用于重新初始化
        this._targetUrl = targetUrl;
        this._navigationHandler = navigationHandler;

        if (navigationHandler) {
            this.page.on('framenavigated', async () => {
                try { await navigationHandler(this.page); } catch (e) { /* ignore */ }
            });
        }

        await this._navigateToTarget(targetUrl);

        // 监听标签页关闭事件，自动重新创建（仅针对共享者）
        this._registerPageCloseHandler();

        logger.info('工作池', `[${this.name}] 初始化完成`);
    }

    /**
     * 注册标签页关闭事件处理器
     * @private
     */
    _registerPageCloseHandler() {
        if (!this.page || typeof this.page.on !== 'function') return;

        const registeredPage = this.page;
        registeredPage.on('close', async () => {
            if (this._suppressPageCloseRecovery || this.page !== registeredPage) {
                return;
            }
            // 如果浏览器还在运行，说明只是标签页被关闭
            if (this.browser && !this.browser.isClosed?.()) {
                logger.warn('工作池', `[${this.name}] 标签页已关闭，正在重新创建...`);
                this.initialized = false;
                this.page = null;
                try {
                    await this._recreatePage();
                } catch (e) {
                    logger.error('工作池', `[${this.name}] 重新创建标签页失败: ${e.message}`);
                }
            }
        });
    }

    /**
     * 重新创建标签页（标签页关闭恢复）
     * @private
     */
    async _recreatePage() {
        this.page = await runWithTimeout(
            () => this.browser.newPage(),
            10000,
            'CLICK_TIMEOUT(page_isolation)'
        );
        this._setupPageRuntime(this.page);

        if (this._navigationHandler) {
            this.page.on('framenavigated', async () => {
                try { await this._navigationHandler(this.page); } catch (e) { /* ignore */ }
            });
        }

        await this._navigateToTarget(this._targetUrl || 'about:blank');

        // 重新注册标签页关闭处理器
        this._registerPageCloseHandler();

        this.initialized = true;
        logger.info('工作池', `[${this.name}] 标签页已成功重新创建`);
    }

    /**
     * 启动新浏览器初始化
     * @private
     */
    async _initNewBrowser(targetUrl, navigationHandler) {
        const base = await initBrowserBase(this.globalConfig, {
            userDataDir: this.userDataDir,
            instanceName: this.instanceName,
            proxyConfig: this.proxyConfig
        });

        this.browser = base.context;
        this.page = base.page;
        this._setupPageRuntime(this.page);

        if (navigationHandler) {
            this.page.on('framenavigated', async () => {
                try { await navigationHandler(this.page); } catch (e) { /* ignore */ }
            });
        }

        // 保存 navigationHandler 用于重新初始化
        this._navigationHandler = navigationHandler;
        this._targetUrl = targetUrl;

        logger.info('工作池', `[${this.name}] 正在连接目标页面...`);
        await this._navigateToTarget(targetUrl);

        // 登录模式：注册浏览器关闭事件（不阻塞，关闭后退出进程）
        const isLoginMode = process.argv.some(arg => arg.startsWith('-login'));
        if (isLoginMode) {
            logger.info('工作池', `[${this.name}] 登录模式已就绪，请在浏览器中完成登录`);
            this.browser.on('close', () => {
                logger.info('工作池', `[${this.name}] 浏览器已关闭，登录模式结束`);
                process.exit(0);
            });
        } else {
            // 非登录模式：注册断开事件，所有者负责重启并同步到共享者
            this.browser.on('close', async () => {
                logger.warn('工作池', `[${this.name}] 浏览器已断开连接，正在自动重新初始化...`);

                // 标记自己和所有共享者为未初始化
                this.initialized = false;
                this.browser = null;
                this.page = null;
                for (const sharedWorker of this._sharedWorkers) {
                    sharedWorker.initialized = false;
                    sharedWorker.browser = null;
                    sharedWorker.page = null;
                }

                try {
                    // 重新初始化浏览器
                    await this._reinit();

                    // 为所有共享者创建新的标签页
                    for (const sharedWorker of this._sharedWorkers) {
                        try {
                            logger.info('工作池', `[${sharedWorker.name}] 正在恢复共享浏览器连接...`);
                            sharedWorker.browser = this.browser;
                            sharedWorker.page = await this.browser.newPage();
                            sharedWorker._setupPageRuntime(sharedWorker.page);
                            if (sharedWorker._navigationHandler) {
                                sharedWorker.page.on('framenavigated', async () => {
                                    try { await sharedWorker._navigationHandler(sharedWorker.page); } catch (e) { /* ignore */ }
                                });
                            }
                            await sharedWorker._navigateToTarget(sharedWorker._targetUrl || 'about:blank');
                            sharedWorker._registerPageCloseHandler();  // 重新注册标签页关闭处理器
                            sharedWorker.initialized = true;
                            logger.info('工作池', `[${sharedWorker.name}] 共享浏览器连接已恢复`);
                        } catch (e) {
                            logger.error('工作池', `[${sharedWorker.name}] 恢复共享浏览器连接失败: ${e.message}`);
                        }
                    }
                } catch (e) {
                    logger.error('工作池', `[${this.name}] 自动重新初始化失败: ${e.message}`);
                }
            });

            // 所有者也需要监听标签页关闭事件
            this._registerPageCloseHandler();
        }

        logger.info('工作池', `[${this.name}] 初始化完成`);
    }

    /**
     * 导航到目标 URL
     * @private
     */
    async _navigateToTarget(targetUrl) {
        if (this.type === 'merge') {
            let gotoSuccess = false;
            for (const type of this.mergeTypes) {
                const url = registry.getTargetUrl(type, this.globalConfig, this.workerConfig);
                if (!url) continue;
                const gotoResult = await tryGotoWithCheck(this.page, url, { timeout: 30000 });
                if (!gotoResult.error) {
                    gotoSuccess = true;
                    logger.debug('工作池', `[${this.name}] 使用 ${type} 适配器初始化成功`);
                    break;
                }
                logger.warn('工作池', `[${this.name}] ${type} 网站不可用，尝试下一个...`, { error: gotoResult.error });
            }
            if (!gotoSuccess) {
                logger.warn('工作池', `[${this.name}] 所有适配器网站当前不可用，但 Worker 仍将初始化（请求时可能会失败）`);
            }
        } else {
            const gotoResult = await tryGotoWithCheck(this.page, targetUrl, { timeout: 60000 });
            if (gotoResult.error) {
                logger.warn('工作池', `[${this.name}] 目标网站当前不可用: ${gotoResult.error}，但 Worker 仍将初始化`);
            }
        }
    }

    /**
     * 同步当前 Worker 对应适配器的动态模型目录（按 Worker 作用域隔离，避免跨账号权限污染）
     * - Worker 忙碌生成期间自动跳过，绝不导航或打断正在生成的页面；
     * - 当此前仅同步了访客/公开目录而页面随后完成登录时，自动绕过旧访客 TTL 及时刷新登录态模型。
     * @param {object} [options={}]
     * @returns {Promise<Record<string, object>>}
     */
    async syncModels(options = {}) {
        const typesToSync = this.type === 'merge' ? this.mergeTypes : [this.type];
        const results = {};

        // 正在生成期间不触发任何页面级同步操作，避免干扰进行中的对话或流式拦截
        if (this.busyCount > 0) {
            for (const adapterType of typesToSync) {
                const current = registry.getResolvedModels(adapterType, { scopeKey: this.modelScopeKey });
                results[adapterType] = {
                    ok: true,
                    updated: false,
                    skipped: true,
                    count: current.length,
                    reason: 'worker_busy'
                };
            }
            return results;
        }

        for (const adapterType of typesToSync) {
            const prevMeta = registry.getCatalogMeta(adapterType, this.modelScopeKey);
            const prevSource = prevMeta?.source || null;
            const prevModels = registry.getResolvedModels(adapterType, { scopeKey: this.modelScopeKey });
            let effectiveForce = options.force === true;

            // 若上次为访客/公开目录，且适配器提供了轻量的登录态布尔检测钩子，登录后立即绕过旧访客 TTL 刷新
            if (!effectiveForce && this.page && (!prevSource || (!prevSource.startsWith('page-auth:') && !prevSource.startsWith('page:')))) {
                const adapter = registry.getAdapter(adapterType);
                if (typeof adapter?.isPageAuthenticated === 'function') {
                    try {
                        const pageIsAuthed = await adapter.isPageAuthenticated(this.page);
                        if (pageIsAuthed === true) {
                            effectiveForce = true;
                        }
                    } catch { /* 检测失败时沿用常规 TTL */ }
                }
            }

            results[adapterType] = await registry.syncAdapterModels(
                adapterType,
                {
                    page: this.page,
                    config: this.globalConfig,
                    workerConfig: this.workerConfig,
                    previousSource: prevSource,
                    previousModels: prevModels,
                    allowReload: options.allowReload === true,
                    fetchImpl: options.fetchImpl,
                    timeoutMs: options.timeoutMs
                },
                {
                    scopeKey: this.modelScopeKey,
                    force: effectiveForce,
                    minIntervalMs: options.minIntervalMs
                }
            );
        }

        return results;
    }

    /**
     * 检查是否支持指定模型
     */
    supports(modelId) {
        const scope = { scopeKey: this.modelScopeKey };
        if (this.type === 'merge') {
            // 检查任一适配器是否支持该模型
            for (const type of this.mergeTypes) {
                if (registry.supportsModel(type, modelId, scope)) return true;
            }
            // 支持 type/model 格式
            if (modelId.includes('/')) {
                const [specifiedType, actualModel] = modelId.split('/', 2);
                if (this.mergeTypes.includes(specifiedType)) {
                    return registry.supportsModel(specifiedType, actualModel, scope);
                }
            }
            return false;
        } else {
            // 支持 type/model 格式
            if (modelId.includes('/')) {
                const [specifiedType, actualModel] = modelId.split('/', 2);
                if (specifiedType === this.type) {
                    return registry.supportsModel(this.type, actualModel, scope);
                }
                return false;
            }
            return registry.supportsModel(this.type, modelId, scope);
        }
    }

    /**
     * 确定模型对应的适配器类型（内部辅助方法）
     * @private
     */
    _getAdapterType(modelKey) {
        const scope = { scopeKey: this.modelScopeKey };
        if (this.type === 'merge') {
            if (modelKey.includes('/')) {
                const [specifiedType] = modelKey.split('/', 2);
                return this.mergeTypes.includes(specifiedType) ? specifiedType : this.mergeTypes[0];
            }
            // 找到第一个支持该模型的适配器
            for (const type of this.mergeTypes) {
                if (registry.supportsModel(type, modelKey, scope)) return type;
            }
            return this.mergeTypes[0];
        }
        return this.type;
    }

    /**
     * 生成图片
     */
    async generate(ctx, prompt, paths, modelId, meta) {
        const failoverConfig = this.globalConfig.backend?.pool?.failover || {};
        const failoverEnabled = failoverConfig.enabled !== false;

        if (this.type === 'merge' && failoverEnabled) {
            return this._generateWithFailover(ctx, prompt, paths, modelId, meta, failoverConfig);
        }

        // 验证是否支持该模型
        if (!this.supports(modelId)) {
            return { error: `Worker [${this.name}] 不支持模型: ${modelId}` };
        }

        // 确定适配器类型
        const type = this._getAdapterType(modelId);

        // 处理 type/model 格式，提取实际 modelId
        let actualModelId = modelId;
        if (modelId.includes('/')) {
            const parts = modelId.split('/', 2);
            actualModelId = parts[1];
        }

        // 传递原始 modelId 给适配器，由适配器自己解析
        return this._executeAdapter(ctx, type, actualModelId, prompt, paths, meta);
    }

    /**
     * 获取当前 Worker 单页面的独占执行权（FIFO 可取消锁）
     * - 仅允许当前页面拥有者执行浏览器操作与停止生成；
     * - 等待锁的任务若被客户端取消，立即从等待队列移除并抛出 CLIENT_ABORTED，绝不影响当前页面拥有者。
     * @private
     * @param {AbortSignal|null} [signal]
     * @returns {Promise<{ token: symbol, release: () => void }>}
     */
    async _acquirePageExecutionLock(signal = null) {
        if (signal?.aborted) {
            throw createClientAbortError();
        }

        const grant = () => {
            const token = Symbol(`worker-page-op:${this.name}`);
            this._activePageOwner = token;
            let released = false;
            const release = () => {
                if (released) return;
                released = true;
                if (this._activePageOwner === token) {
                    this._activePageOwner = null;
                }
                while (this._pageLockWaiters.length > 0) {
                    const next = this._pageLockWaiters.shift();
                    if (next.settled) continue;
                    if (next.signal?.aborted) {
                        next.cleanup();
                        next.settled = true;
                        next.reject(createClientAbortError());
                        continue;
                    }
                    next.cleanup();
                    next.settled = true;
                    next.resolve(grant());
                    return;
                }
            };
            return { token, release };
        };

        if (this._activePageOwner === null) {
            return grant();
        }

        return await new Promise((resolve, reject) => {
            const waiter = {
                signal,
                resolve,
                reject,
                settled: false,
                onAbort: null,
                cleanup() {
                    if (this.signal && this.onAbort) {
                        this.signal.removeEventListener('abort', this.onAbort);
                        this.onAbort = null;
                    }
                }
            };

            if (signal) {
                waiter.onAbort = () => {
                    if (waiter.settled) return;
                    waiter.settled = true;
                    waiter.cleanup();
                    const idx = this._pageLockWaiters.indexOf(waiter);
                    if (idx !== -1) {
                        this._pageLockWaiters.splice(idx, 1);
                    }
                    reject(createClientAbortError());
                };
                signal.addEventListener('abort', waiter.onAbort, { once: true });
            }

            this._pageLockWaiters.push(waiter);
        });
    }

    /**
     * Merge 模式下的故障转移生成
     * @private
     */
    async _generateWithFailover(ctx, prompt, paths, modelId, meta, failoverConfig = {}) {
        const signal = meta?.signal || null;
        if (signal?.aborted) {
            return createClientAbortResult();
        }

        const maxRetries = failoverConfig.maxRetries || 2;
        const candidateTypes = this._getCandidateTypes(modelId);

        if (candidateTypes.length === 0) {
            return { error: `Worker [${this.name}] 不支持模型: ${modelId}` };
        }

        const maxAttempts = maxRetries === 0 ? candidateTypes.length : Math.min(maxRetries + 1, candidateTypes.length);
        let lastError = null;
        let lastRetryable = undefined;

        for (let i = 0; i < maxAttempts; i++) {
            if (signal?.aborted) {
                return createClientAbortResult();
            }

            const { type, modelId: actualModelId } = candidateTypes[i];
            const result = await this._executeAdapter(ctx, type, actualModelId, prompt, paths, meta);

            if (signal?.aborted || isClientAbortResult(result, signal)) {
                return createClientAbortResult();
            }

            if (!result.error) {
                return result;
            }

            lastError = result.error;
            lastRetryable = result.retryable;

            // 如果明确标记为不可重试（如内容安全问题），立即返回
            if (result.retryable === false) {
                return { error: `所有支持该模型的适配器都无法使用: ${lastError}`, retryable: false };
            }

            if (i < maxAttempts - 1) {
                logger.warn('工作池', `[${this.name}] ${type} 失败，尝试下一个适配器...`, { error: lastError, ...meta });
            }
        }

        return { error: `所有支持该模型的适配器都无法使用: ${lastError}`, retryable: lastRetryable };
    }

    /**
     * 获取支持指定模型的候选适配器类型列表
     * @private
     */
    _getCandidateTypes(modelKey) {
        const candidates = [];
        const scope = { scopeKey: this.modelScopeKey };

        if (modelKey.includes('/')) {
            const [specifiedType, actualModel] = modelKey.split('/', 2);
            if (this.mergeTypes.includes(specifiedType) && registry.supportsModel(specifiedType, actualModel, scope)) {
                candidates.push({ type: specifiedType, modelId: actualModel });
            }
            return candidates;
        }

        // 收集所有支持该模型的适配器
        for (const type of this.mergeTypes) {
            if (registry.supportsModel(type, modelKey, scope)) {
                candidates.push({ type, modelId: modelKey });
            }
        }

        return candidates;
    }

    /**
     * 安全隔离当前独占页面（绝不关闭共享 Browser / Context）：
     * 1. 先等待已提交的底层操作落地；若全部落地，优先尝试真实导航至 about:blank 并校验未抛错且 URL 已切换；
     * 2. 若仍有滞留操作或 about:blank 导航失败，则仅关闭当前独占页面并在现有 Browser/Context 上新建干净标签页；
     * 3. 若关闭/重建也失败，则标记当前页面不可复用（this.page = null, this.initialized = false）并返回 false，绝不伪造 true。
     * @private
     * @param {symbol} lockToken
     * @param {{ drainTimeoutMs?: number, gotoTimeoutMs?: number }} [options={}]
     * @returns {Promise<boolean>}
     */
    async _isolateExclusivePage(lockToken, options = {}) {
        if (this._activePageOwner !== lockToken) return false;
        const drainTimeoutMs = Number.isFinite(options.drainTimeoutMs) ? options.drainTimeoutMs : 1200;
        const gotoTimeoutMs = Number.isFinite(options.gotoTimeoutMs) ? options.gotoTimeoutMs : 3000;
        const closeTimeoutMs = Number.isFinite(options.closeTimeoutMs) ? options.closeTimeoutMs : 4000;
        const newPageTimeoutMs = Number.isFinite(options.newPageTimeoutMs) ? options.newPageTimeoutMs : 10000;
        const forceRecreate = options.forceRecreate === true;
        const oldPage = this.page;
        const pagePoisoned = oldPage ? isPageInteractionPoisoned(oldPage) : false;

        const drain = (oldPage && !pagePoisoned && !forceRecreate)
            ? await waitForInFlightPageOperations(oldPage, drainTimeoutMs)
            : { drained: !oldPage || (!pagePoisoned && !forceRecreate), remaining: oldPage ? 1 : 0 };

        // Step A: 无毒化且无滞留底层操作时，优先通过 about:blank 轻量隔离并严格校验结果（绝不吞掉导航异常）
        if (!forceRecreate && !pagePoisoned && oldPage && !oldPage.isClosed?.() && drain.drained && typeof oldPage.goto === 'function') {
            try {
                await runWithTimeout(
                    () => oldPage.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: gotoTimeoutMs }),
                    gotoTimeoutMs + 500,
                    'CLICK_TIMEOUT(page_isolation)'
                );
                const currentUrl = typeof oldPage.url === 'function' ? String(oldPage.url() || '') : 'about:blank';
                if (currentUrl === 'about:blank' || currentUrl === '') {
                    resetPageInteractionState(oldPage);
                    return true;
                }
                logger.warn('工作池', `[${this.name}] 页面隔离导航后 URL 未切换至 about:blank (${currentUrl})，升级为关闭并重建独占标签页`);
            } catch (navErr) {
                logger.warn('工作池', `[${this.name}] 页面隔离导航 about:blank 失败 (${navErr.message})，升级为关闭并重建独占标签页`);
            }
        } else if (oldPage && !oldPage.isClosed?.() && (pagePoisoned || forceRecreate || !drain.drained)) {
            logger.warn('工作池', `[${this.name}] 页面存在毒化或滞留操作 (poisoned=${pagePoisoned}, forceRecreate=${forceRecreate}, remaining=${drain.remaining})，升级为关闭并重建独占标签页`);
        }

        // Step B: 先解除当前页面引用再有界关闭原独占标签页，彻底杜绝异步 close 事件竞态；并在现有 Browser/Context 上有界重建新标签页（严禁关闭共享 Browser/Context）
        if (this.page === oldPage) {
            this.page = null;
        }
        this.initialized = false;

        const closeOldPageSafely = async () => {
            if (!oldPage || oldPage.isClosed?.() || typeof oldPage.close !== 'function') return;
            this._suppressPageCloseRecovery = true;
            try {
                await runWithTimeout(
                    () => oldPage.close(),
                    closeTimeoutMs,
                    'CLICK_TIMEOUT(page_isolation)'
                ).catch((closeErr) => {
                    logger.warn('工作池', `[${this.name}] 关闭原独占标签页超时或异常（已放弃引用，绝不关闭共享 Browser）: ${closeErr.message}`);
                });
            } finally {
                this._suppressPageCloseRecovery = false;
            }
        };

        await closeOldPageSafely();

        if (this.browser && !this.browser.isClosed?.() && typeof this.browser.newPage === 'function') {
            try {
                const newPage = await runWithTimeout(
                    () => this.browser.newPage(),
                    newPageTimeoutMs,
                    'CLICK_TIMEOUT(page_isolation)'
                );
                this.page = newPage;
                this._setupPageRuntime(newPage);
                if (this._navigationHandler && typeof newPage.on === 'function') {
                    newPage.on('framenavigated', async () => {
                        try { await this._navigationHandler(newPage); } catch { /* ignore */ }
                    });
                }
                this._registerPageCloseHandler();
                this.initialized = true;
                logger.info('工作池', `[${this.name}] 已关闭原独占页面并重建干净标签页（共享 Browser/Context 与登录态未受影响）`);
                return true;
            } catch (recreateErr) {
                logger.error('工作池', `[${this.name}] 重建独占标签页失败，已禁止复用原页面: ${recreateErr.message}`);
            }
        }

        // Step C: 导航与重建均失败 -> 保持 this.page = null, this.initialized = false（禁止复用原页面且绝不关闭共享 Browser/Context），诚实返回 false
        return false;
    }

    /**
     * 执行单个适配器
     * @private
     */
    async _executeAdapter(ctx, type, modelId, prompt, paths, meta) {
        const clientSignal = meta?.signal || null;
        if (clientSignal?.aborted) {
            return createClientAbortResult();
        }

        let lock = null;
        try {
            lock = await this._acquirePageExecutionLock(clientSignal);
        } catch (err) {
            if (isClientAbortError(err, clientSignal) || clientSignal?.aborted) {
                return createClientAbortResult();
            }
            throw err;
        }

        this.busyCount++;
        const taskAbortController = new AbortController();
        let onClientAbort = null;
        let watchdogTimer = null;
        let abortCleanupTimer = null;

        try {
            if (clientSignal?.aborted) {
                return createClientAbortResult();
            }

            // 检查 Worker 是否已初始化（浏览器断开或上一次页面被隔离废弃时按需恢复）
            if (!this.initialized || !this.page || this.page.isClosed() || isPageInteractionPoisoned(this.page)) {
                if (this.page && isPageInteractionPoisoned(this.page)) {
                    logger.warn('工作池', `[${this.name}] 检测到残留毒化页面，任务启动前强制关闭并重建标签页...`, meta);
                    await this._isolateExclusivePage(lock.token, { forceRecreate: true, drainTimeoutMs: 200 });
                }
                if (!this.initialized || !this.page || this.page.isClosed()) {
                    if (this.browser && !this.browser.isClosed?.() && typeof this.browser.newPage === 'function') {
                        logger.info('工作池', `[${this.name}] 当前独占标签页不可用，正在现有浏览器上重建标签页...`, meta);
                        try {
                            await this._recreatePage();
                        } catch (e) {
                            logger.error('工作池', `[${this.name}] 重建标签页失败`, { error: e.message, ...meta });
                            return { error: `Worker 重建标签页失败: ${e.message}` };
                        }
                    } else {
                        logger.info('工作池', `[${this.name}] 浏览器已断开，正在自动重新初始化...`, meta);
                        try {
                            await this._reinit();
                        } catch (e) {
                            logger.error('工作池', `[${this.name}] 重新初始化失败`, { error: e.message, ...meta });
                            return { error: `Worker 重新初始化失败: ${e.message}` };
                        }
                    }
                }
            }

            if (clientSignal?.aborted) {
                return createClientAbortResult();
            }

            const adapter = registry.getAdapter(type);
            if (!adapter) {
                return { error: `适配器不存在: ${type}` };
            }

            logger.info('工作池', `[${this.name}] 执行任务 -> ${type}/${modelId}`, meta);

            const isolationOptions = {
                drainTimeoutMs: Number.isFinite(meta?.isolationDrainTimeoutMs) ? meta.isolationDrainTimeoutMs : 400,
                ...(Number.isFinite(meta?.isolationGotoTimeoutMs) ? { gotoTimeoutMs: meta.isolationGotoTimeoutMs } : {}),
                ...(Number.isFinite(meta?.isolationCloseTimeoutMs) ? { closeTimeoutMs: meta.isolationCloseTimeoutMs } : {}),
                ...(Number.isFinite(meta?.isolationNewPageTimeoutMs) ? { newPageTimeoutMs: meta.isolationNewPageTimeoutMs } : {})
            };

            const isolateThisPage = (opts) => this._isolateExclusivePage(lock.token, {
                ...isolationOptions,
                ...(opts || {})
            });

            const ensurePageClean = async ({ forceRecreate = false, res = null } = {}) => {
                if (!this.page) return false;
                const poisoned = isPageInteractionPoisoned(this.page);
                const drain = poisoned
                    ? { drained: false, remaining: 1 }
                    : await waitForInFlightPageOperations(this.page, forceRecreate ? 200 : 1000);
                const needsIsolation = forceRecreate || poisoned || !drain.drained || res?.pageCleanupConfirmed === false;
                if (!needsIsolation) return true;

                const isolated = await isolateThisPage({
                    forceRecreate: forceRecreate || poisoned || !drain.drained
                });
                if (!isolated) {
                    this.page = null;
                    this.initialized = false;
                    logger.warn('工作池', `[${this.name}] 页面清理/隔离未确认成功，已禁止复用该页面`, meta);
                }
                return isolated;
            };

            const subContext = {
                ...ctx,
                page: this.page,
                config: this.globalConfig,
                proxyConfig: this.proxyConfig,
                userDataDir: this.userDataDir,
                modelScopeKey: this.modelScopeKey,
                recreateIsolatedPage: isolateThisPage
            };

            // 扩展 meta，添加 adapter、model、内部联动 signal 及页面独占所有权令牌
            const enrichedMeta = {
                ...meta,
                signal: taskAbortController.signal,
                adapter: type,
                model: modelId,
                pageOperationToken: lock.token,
                isPageOwner: () => this._activePageOwner === lock.token
            };

            const configuredWaitTimeout = Number.isFinite(this.globalConfig?.backend?.pool?.waitTimeout)
                ? this.globalConfig.backend.pool.waitTimeout
                : 120000;
            const hardTaskTimeoutMs = Number.isFinite(meta?.hardTaskTimeoutMs) && meta.hardTaskTimeoutMs > 0
                ? Math.floor(meta.hardTaskTimeoutMs)
                : Math.max(configuredWaitTimeout + 90000, 180000);
            const watchdogGraceMs = Number.isFinite(meta?.watchdogGraceMs) && meta.watchdogGraceMs >= 0
                ? Math.floor(meta.watchdogGraceMs)
                : 4000;
            const abortCleanupTimeoutMs = Number.isFinite(meta?.abortCleanupTimeoutMs) && meta.abortCleanupTimeoutMs > 0
                ? Math.floor(meta.abortCleanupTimeoutMs)
                : 15000;

            let adapterSettled = false;
            let adapterOutcome = null;
            let adapterPromise = null;
            let triggerAbortCleanupTimeout = null;

            const abortCleanupRace = new Promise((resolve) => {
                triggerAbortCleanupTimeout = () => resolve({ kind: 'abort_cleanup_timeout' });
            });

            if (clientSignal) {
                onClientAbort = () => {
                    if (!taskAbortController.signal.aborted) {
                        taskAbortController.abort(clientSignal.reason || createClientAbortError());
                    }
                    // 若客户端取消后适配器停止清理本身卡死，也在有界时间内强制兜底收尾并隔离页面
                    if (!abortCleanupTimer && !adapterSettled) {
                        abortCleanupTimer = setTimeout(() => {
                            if (!adapterSettled) {
                                triggerAbortCleanupTimeout?.();
                            }
                        }, abortCleanupTimeoutMs);
                    }
                };
                if (clientSignal.aborted) {
                    onClientAbort();
                } else {
                    clientSignal.addEventListener('abort', onClientAbort, { once: true });
                }
            }

            // 启动适配器执行并与 Worker 级硬 watchdog 竞速（防止任意底层 IPC 死锁永久占用 Worker 锁）
            adapterPromise = Promise.resolve()
                .then(() => adapter.generate(subContext, prompt, paths, modelId, enrichedMeta))
                .then(
                    (value) => {
                        adapterSettled = true;
                        adapterOutcome = { ok: true, value };
                        return { kind: 'settled', ok: true, value };
                    },
                    (error) => {
                        adapterSettled = true;
                        adapterOutcome = { ok: false, error };
                        return { kind: 'settled', ok: false, error };
                    }
                );
            // 防止 watchdog 提前返回后 adapterPromise 迟到 reject 造成 unhandledRejection
            adapterPromise.catch(() => { });

            const watchdogRace = new Promise((resolve) => {
                watchdogTimer = setTimeout(() => {
                    if (!adapterSettled) {
                        resolve({ kind: 'watchdog_timeout' });
                    }
                }, hardTaskTimeoutMs);
            });

            const raceResult = await Promise.race([adapterPromise, watchdogRace, abortCleanupRace]);

            if (raceResult.kind === 'watchdog_timeout' || raceResult.kind === 'abort_cleanup_timeout') {
                const isClientAbortCase = raceResult.kind === 'abort_cleanup_timeout' || Boolean(clientSignal?.aborted);
                logger.warn(
                    '工作池',
                    `[${this.name}] ${isClientAbortCase ? '客户端取消后停止清理超时' : `任务超过 Worker 硬看门狗 (${hardTaskTimeoutMs}ms)`}，强制中止并隔离独占标签页...`,
                    meta
                );

                if (!taskAbortController.signal.aborted) {
                    taskAbortController.abort(createClientAbortError(
                        isClientAbortCase ? undefined : 'WORKER_WATCHDOG_TIMEOUT'
                    ));
                }

                // 给适配器一个短优雅退出窗口，允许其自行点击 Stop 或结束清理
                if (!adapterSettled && !isClientAbortCase && watchdogGraceMs > 0) {
                    let graceTimer = null;
                    try {
                        await Promise.race([
                            adapterPromise,
                            new Promise((resolve) => { graceTimer = setTimeout(resolve, watchdogGraceMs); })
                        ]);
                    } finally {
                        if (graceTimer) clearTimeout(graceTimer);
                    }
                }

                if (!adapterSettled && this.page) {
                    markPageInteractionPoisoned(this.page, isClientAbortCase ? 'abort_cleanup_timeout' : 'worker_watchdog_timeout');
                }

                const isolated = await ensurePageClean({
                    forceRecreate: !adapterSettled || isPageInteractionPoisoned(this.page),
                    res: adapterOutcome?.ok ? adapterOutcome.value : { pageCleanupConfirmed: false }
                });

                if (isClientAbortCase) {
                    return createClientAbortResult();
                }
                return {
                    error: `Worker 执行超时 (${hardTaskTimeoutMs}ms)，已强制隔离标签页以恢复服务`,
                    retryable: true,
                    watchdogTriggered: true,
                    pageCleanupConfirmed: isolated
                };
            }

            // 适配器已正常 settle
            if (!raceResult.ok) {
                throw raceResult.error;
            }

            const res = raceResult.value;
            if (isClientAbortResult(res, clientSignal) || clientSignal?.aborted) {
                await ensurePageClean({ res });
                return createClientAbortResult();
            }

            // 非取消路径（含适配器超时/发送失败/清理未确认/页面交互毒化）同样必须检查脏页并隔离，绝不把脏页留给下一请求
            if (
                res?.pageCleanupConfirmed === false
                || (this.page && isPageInteractionPoisoned(this.page))
                || res?.error
            ) {
                await ensurePageClean({ res });
            }

            return res;
        } catch (err) {
            if (isClientAbortError(err, clientSignal) || clientSignal?.aborted) {
                if (this.page) {
                    const poisoned = isPageInteractionPoisoned(this.page);
                    const drain = poisoned
                        ? { drained: false, remaining: 1 }
                        : await waitForInFlightPageOperations(this.page, 1000);
                    if (poisoned || !drain.drained) {
                        const isolated = await this._isolateExclusivePage(lock.token, {
                            drainTimeoutMs: 400,
                            forceRecreate: true
                        });
                        if (!isolated) {
                            this.page = null;
                            this.initialized = false;
                        }
                    }
                }
                return createClientAbortResult();
            }

            // 非取消未捕获异常同样校验并隔离脏页，避免异常留下毒化页面
            if (this.page) {
                const poisoned = isPageInteractionPoisoned(this.page);
                const drain = poisoned
                    ? { drained: false, remaining: 1 }
                    : await waitForInFlightPageOperations(this.page, 600);
                if (poisoned || !drain.drained) {
                    const isolated = await this._isolateExclusivePage(lock.token, {
                        drainTimeoutMs: 400,
                        forceRecreate: true
                    });
                    if (!isolated) {
                        this.page = null;
                        this.initialized = false;
                    }
                }
            }
            throw err;
        } finally {
            if (watchdogTimer) clearTimeout(watchdogTimer);
            if (abortCleanupTimer) clearTimeout(abortCleanupTimer);
            if (clientSignal && onClientAbort) {
                clientSignal.removeEventListener('abort', onClientAbort);
            }
            this.busyCount--;
            lock.release();
        }
    }

    /**
     * 重新初始化浏览器（崩溃恢复）
     * @private
     */
    async _reinit() {
        this.initialized = false;
        this.browser = null;
        this.page = null;

        // 使用保存的参数重新初始化
        await this._initNewBrowser(this._targetUrl || 'about:blank', this._navigationHandler || null);
        this.initialized = true;
        await this.syncModels({ force: true }).catch(() => { });
        logger.info('工作池', `[${this.name}] 浏览器已成功重新初始化`);
    }

    /**
     * 获取支持的模型列表
     */
    getModels() {
        const scope = { scopeKey: this.modelScopeKey };
        if (this.type === 'merge') {
            const allModels = [];
            const seenIds = new Set();

            for (const type of this.mergeTypes) {
                const result = registry.getModelsForAdapter(type, scope);
                if (result?.data) {
                    for (const m of result.data) {
                        if (!seenIds.has(m.id)) {
                            seenIds.add(m.id);
                            allModels.push({ ...m, owned_by: 'internal_server' });
                        }
                    }
                }
            }

            for (const type of this.mergeTypes) {
                const result = registry.getModelsForAdapter(type, scope);
                if (result?.data) {
                    for (const m of result.data) {
                        allModels.push({
                            ...m,
                            id: `${type}/${m.id}`,
                            owned_by: type
                        });
                    }
                }
            }

            return allModels;
        } else {
            const result = registry.getModelsForAdapter(this.type, scope);
            const models = result?.data || [];
            const allModels = [];

            for (const m of models) {
                allModels.push({ ...m, owned_by: 'internal_server' });
            }

            for (const m of models) {
                allModels.push({
                    ...m,
                    id: `${this.type}/${m.id}`,
                    owned_by: this.type
                });
            }

            return allModels;
        }
    }

    /**
     * 获取图片策略（宽松策略：只要有一个适配器支持 optional 就返回 optional）
     */
    getImagePolicy(modelKey) {
        const policies = new Set();
        const scope = { scopeKey: this.modelScopeKey };

        if (this.type === 'merge') {
            if (modelKey.includes('/')) {
                const [specifiedType, actualModel] = modelKey.split('/', 2);
                if (this.mergeTypes.includes(specifiedType)) {
                    return registry.getImagePolicy(specifiedType, actualModel, scope);
                }
            }
            // 收集所有支持该模型的适配器的 imagePolicy
            for (const type of this.mergeTypes) {
                if (registry.supportsModel(type, modelKey, scope)) {
                    policies.add(registry.getImagePolicy(type, modelKey, scope));
                }
            }
        } else {
            let actualModel = modelKey;
            if (typeof modelKey === 'string' && modelKey.includes('/')) {
                const [specifiedType, rest] = modelKey.split('/', 2);
                if (specifiedType === this.type) {
                    actualModel = rest;
                }
            }
            return registry.getImagePolicy(this.type, actualModel, scope);
        }

        // 宽松策略：只要有一个 optional 就返回 optional
        if (policies.has('optional')) return 'optional';
        if (policies.has('required')) return 'required';
        if (policies.has('forbidden')) return 'forbidden';
        return 'optional';
    }

    /**
     * 获取模型类型
     */
    getModelType(modelKey) {
        const scope = { scopeKey: this.modelScopeKey };
        if (this.type === 'merge') {
            if (modelKey.includes('/')) {
                const [specifiedType, actualModel] = modelKey.split('/', 2);
                if (this.mergeTypes.includes(specifiedType)) {
                    return registry.getModelType(specifiedType, actualModel, scope);
                }
            }
            for (const type of this.mergeTypes) {
                if (registry.supportsModel(type, modelKey, scope)) {
                    return registry.getModelType(type, modelKey, scope);
                }
            }
            return 'image';
        } else {
            let actualModel = modelKey;
            if (typeof modelKey === 'string' && modelKey.includes('/')) {
                const [specifiedType, rest] = modelKey.split('/', 2);
                if (specifiedType === this.type) {
                    actualModel = rest;
                }
            }
            return registry.getModelType(this.type, actualModel, scope);
        }
    }

    /**
     * 导航到监控页面（空闲时）
     */
    async navigateToMonitor() {
        if (this.type !== 'merge' || !this.mergeMonitor) return;
        if (!this.page || this.page.isClosed()) return;

        const targetUrl = registry.getTargetUrl(this.mergeMonitor, this.globalConfig, this.workerConfig);
        if (!targetUrl) return;

        const currentUrl = this.page.url();
        try {
            if (currentUrl.includes(new URL(targetUrl).hostname)) return;
        } catch (e) { return; }

        logger.info('工作池', `[${this.name}] 空闲，跳转监控: ${this.mergeMonitor}`);
        try {
            await this.page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
        } catch (e) {
            logger.warn('工作池', `[${this.name}] 监控跳转失败: ${e.message}`);
        }
    }

    /**
     * 获取 Cookies
     */
    async getCookies(domain) {
        if (!this.page) throw new Error(`Worker [${this.name}] 未初始化`);
        const context = this.page.context();
        if (domain) {
            return await context.cookies(domain.startsWith('http') ? domain : `https://${domain}`);
        }
        return await context.cookies();
    }
}
