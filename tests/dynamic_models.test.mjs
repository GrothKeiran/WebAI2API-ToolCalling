import test from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../src/backend/registry.js';
import { Worker } from '../src/backend/pool/Worker.js';
import { PoolManager } from '../src/backend/pool/PoolManager.js';
import {
    parseQwenModelsPayload,
    fetchQwenModels,
    QWEN_FALLBACK_MODELS
} from '../src/backend/catalog/qwen.js';
import { createOpenAIRouter } from '../src/server/api/openai/routes.js';
import { createGlobalRouter } from '../src/server/api/index.js';
import { parseRequest } from '../src/server/api/openai/parse.js';
import { expandQwenAdapterModels, isQwenPageAuthenticated } from '../src/backend/adapter/qwen_text.js';
import { logger } from '../src/utils/logger.js';

const TEST_ADAPTER_ID = 'test_qwen_catalog';

function makeQwenV2Response(entries, extra = {}) {
    return {
        success: true,
        request_id: 'req-test-1',
        data: { data: entries },
        ...extra
    };
}

function makeQwenEntry(id, {
    name = id,
    isActive = true,
    isVisitorActive = undefined,
    modality = ['text'],
    thinking = true,
    search = true,
    autoThinking = true,
    autoSearch = true,
    maxContextLength = 1000000
} = {}) {
    return {
        id,
        name,
        object: 'model',
        owned_by: 'qwen',
        info: {
            id,
            name,
            is_active: isActive,
            ...(isVisitorActive !== undefined ? { is_visitor_active: isVisitorActive } : {}),
            meta: {
                capabilities: {
                    vision: modality.includes('image'),
                    document: true,
                    thinking,
                    search
                },
                auto_thinking: autoThinking,
                auto_search: autoSearch,
                max_context_length: maxContextLength,
                modality
            }
        }
    };
}

function createMockWorkerConfig(name, type = TEST_ADAPTER_ID, mergeTypes = []) {
    return {
        name,
        type,
        instanceName: `inst_${name}`,
        userDataDir: `/tmp/test_${name}`,
        resolvedProxy: null,
        mergeTypes
    };
}

function createBaseConfig(workers) {
    return {
        backend: {
            pool: {
                strategy: 'least_busy',
                failover: { enabled: true, maxRetries: 1 },
                workers
            },
            adapter: {}
        }
    };
}

/**
 * 在内存中注册受测动态目录适配器，测试结束后自动卸载，不污染真实适配器目录
 */
async function withTestDynamicAdapter(fn, adapterOverrides = {}) {
    await registry.loadAll();
    const adapterId = adapterOverrides.id || TEST_ADAPTER_ID;
    const mockManifest = {
        id: adapterId,
        displayName: 'Test Qwen Catalog',
        description: 'Test dynamic catalog adapter backed by src/backend/catalog/qwen.js',
        getTargetUrl: () => 'https://chat.qwen.ai/',
        models: QWEN_FALLBACK_MODELS.map(m => ({ ...m, capabilities: { ...m.capabilities } })),
        syncModels: (ctx) => fetchQwenModels(ctx),
        navigationHandlers: [],
        generate: async () => ({ text: 'ok' }),
        ...adapterOverrides
    };
    registry.adapters.set(adapterId, mockManifest);
    registry.resetDynamicModels(adapterId);
    try {
        await fn(mockManifest);
    } finally {
        registry.resetDynamicModels(adapterId);
        registry.setAdapterConfig({});
        registry.adapters.delete(adapterId);
    }
}

test('1. parseQwenModelsPayload：过滤失效模型、非文本模态、去重并保留必要元数据', () => {
    const payload = makeQwenV2Response([
        makeQwenEntry('qwen3.7-plus', { name: 'Qwen3.7-Plus', modality: ['text', 'image'], maxContextLength: 1000000 }),
        makeQwenEntry('qwen3.7-plus', { name: 'Qwen3.7-Plus-Dup' }),
        makeQwenEntry('qwen-retired', { name: 'Qwen Retired', isActive: false }),
        makeQwenEntry('qwen-image-only', { name: 'Qwen Image Only', modality: ['image'] }),
        { id: '', name: 'Blank Id' },
        makeQwenEntry('qwen3.8-max', { name: 'Qwen3.8-Max', thinking: true, search: false, autoSearch: false })
    ]);

    const parsed = parseQwenModelsPayload(payload);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.models.length, 2);
    assert.deepEqual(parsed.models.map(m => m.id), ['qwen3.7-plus', 'qwen3.8-max']);

    const plus = parsed.models[0];
    assert.equal(plus.codeName, 'qwen3.7-plus');
    assert.equal(plus.displayName, 'Qwen3.7-Plus');
    assert.equal(plus.imagePolicy, 'forbidden');
    assert.equal(plus.type, 'text');
    assert.equal(plus.thinking, true);
    assert.equal(plus.search, true);
    assert.equal(plus.maxContextLength, 1000000);
    assert.equal(plus.capabilities.vision, true);

    assert.equal(parsed.stats.filteredInactive, 1);
    assert.equal(parsed.stats.filteredNonText, 1);
    assert.equal(parsed.stats.filteredInvalid, 1);
    assert.equal(parsed.stats.deduplicated, 1);

    // 兼容 /api/models 扁平结构
    const legacyParsed = parseQwenModelsPayload({
        data: [makeQwenEntry('qwen3.8-max', { name: 'Qwen3.8-Max' })]
    });
    assert.equal(legacyParsed.ok, true);
    assert.deepEqual(legacyParsed.models.map(m => m.id), ['qwen3.8-max']);
});

test('2. parseQwenModelsPayload：异常响应与全失效响应拒绝覆盖目录', () => {
    assert.equal(parseQwenModelsPayload(null).ok, false);
    assert.equal(parseQwenModelsPayload({ success: false, data: { data: [makeQwenEntry('qwen3.7-plus')] } }).ok, false);
    assert.equal(parseQwenModelsPayload({ success: true, data: {} }).ok, false);
    assert.equal(parseQwenModelsPayload(makeQwenV2Response([])).ok, false);
    assert.equal(parseQwenModelsPayload(makeQwenV2Response([
        makeQwenEntry('old-model', { isActive: false })
    ])).ok, false);
});

test('3. 动态目录新增、下线移除，与 /v1/models、supports、getModelType、getImagePolicy 及 parseRequest 完全一致', async () => {
    await withTestDynamicAdapter(async () => {
        const wCfg = createMockWorkerConfig('qwen_main');
        const cfg = createBaseConfig([wCfg]);
        const worker = new Worker(cfg, wCfg);
        const pool = new PoolManager(cfg);
        pool.workers = [worker];
        pool.initialized = true;

        // 初始使用静态兜底目录
        assert.equal(worker.supports('qwen3.7-plus'), true);
        assert.equal(worker.supports('qwen3.9-turbo'), false);
        assert.equal(pool.getModelType('qwen3.7-plus'), 'text');
        assert.equal(pool.getImagePolicy('qwen3.7-plus'), 'forbidden');

        // 第 1 次刷新：新增 qwen3.9-turbo
        const addRes = await pool.refreshModels({
            force: true,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                async json() {
                    return makeQwenV2Response([
                        makeQwenEntry('qwen3.7-plus'),
                        makeQwenEntry('qwen3.8-max'),
                        makeQwenEntry('qwen3.9-turbo', { name: 'Qwen3.9-Turbo' })
                    ]);
                }
            })
        });
        assert.equal(addRes.qwen_main[TEST_ADAPTER_ID].ok, true);
        assert.equal(addRes.qwen_main[TEST_ADAPTER_ID].updated, true);
        assert.equal(worker.supports('qwen3.9-turbo'), true);
        assert.equal(worker.supports(`${TEST_ADAPTER_ID}/qwen3.9-turbo`), true);
        assert.equal(worker.getModelType('qwen3.9-turbo'), 'text');
        assert.equal(pool.getModelType('qwen3.9-turbo'), 'text');
        assert.equal(worker.getImagePolicy('qwen3.9-turbo'), 'forbidden');
        assert.equal(pool.getImagePolicy('qwen3.9-turbo'), 'forbidden');
        assert.ok(pool.getModels().data.some(m => m.id === 'qwen3.9-turbo'));

        const parsedOk = await parseRequest(
            { model: 'qwen3.9-turbo', messages: [{ role: 'user', content: 'hi' }] },
            {
                backendName: 'pool',
                getSupportedModels: () => pool.getModels(),
                getImagePolicy: (m) => pool.getImagePolicy(m),
                getModelType: (m) => pool.getModelType(m),
                tempDir: '/tmp',
                imageLimit: 5,
                requestId: 'test-add',
                logger
            }
        );
        assert.equal(parsedOk.success, true);

        // 第 2 次刷新：qwen3.7-plus 下线（从接口消失），应立即从展示和校验中移除
        const delistRes = await pool.refreshModels({
            force: true,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                async json() {
                    return makeQwenV2Response([
                        makeQwenEntry('qwen3.8-max'),
                        makeQwenEntry('qwen3.9-turbo')
                    ]);
                }
            })
        });
        assert.equal(delistRes.qwen_main[TEST_ADAPTER_ID].ok, true);
        assert.equal(worker.supports('qwen3.7-plus'), false);
        assert.equal(worker.supports(`${TEST_ADAPTER_ID}/qwen3.7-plus`), false);
        assert.equal(pool.getModels().data.some(m => m.id === 'qwen3.7-plus'), false);
        assert.equal(pool.getModels().data.some(m => m.id === 'qwen3.9-turbo'), true);

        const parsedRejected = await parseRequest(
            { model: 'qwen3.7-plus', messages: [{ role: 'user', content: 'hi' }] },
            {
                backendName: 'pool',
                getSupportedModels: () => pool.getModels(),
                getImagePolicy: (m) => pool.getImagePolicy(m),
                getModelType: (m) => pool.getModelType(m),
                tempDir: '/tmp',
                imageLimit: 5,
                requestId: 'test-delist',
                logger
            }
        );
        assert.equal(parsedRejected.success, false);
        assert.equal(parsedRejected.error.code, 'INVALID_MODEL');
    });
});

test('4. 异常响应、网络失败、页内失败与登录后标签页关闭：严格保留最近一次有效目录，不降级覆盖', async () => {
    await withTestDynamicAdapter(async () => {
        const wCfg = createMockWorkerConfig('qwen_resilient');
        const cfg = createBaseConfig([wCfg]);
        const worker = new Worker(cfg, wCfg);

        // 先通过登录态页面加载专属动态目录
        worker.page = {
            url: () => 'https://chat.qwen.ai/c/session-1',
            isClosed: () => false,
            async evaluate() {
                return {
                    ok: true,
                    source: 'page:/api/v2/models',
                    payload: makeQwenV2Response([makeQwenEntry('qwen3.8-pro-only')])
                };
            }
        };

        const initSync = await worker.syncModels({ force: true });
        assert.equal(initSync[TEST_ADAPTER_ID].ok, true);
        assert.equal(worker.supports('qwen3.8-pro-only'), true);
        assert.equal(worker.supports('qwen3.7-plus'), false);

        // 4a. 页内 HTTP 503 失败 -> 不降级到公开访客接口，保留 qwen3.8-pro-only
        let publicFetchCalled = false;
        const publicMockFetch = async () => {
            publicFetchCalled = true;
            return {
                ok: true,
                status: 200,
                async json() { return makeQwenV2Response([makeQwenEntry('qwen3.7-plus')]); }
            };
        };
        worker.page.evaluate = async () => ({ ok: false, reason: 'http_503' });
        const rPageFail = await worker.syncModels({ force: true, fetchImpl: publicMockFetch });
        assert.equal(rPageFail[TEST_ADAPTER_ID].ok, false);
        assert.equal(rPageFail[TEST_ADAPTER_ID].fallbackUsed, true);
        assert.equal(publicFetchCalled, false, '页内失败不得降级调用未认证公开接口');
        assert.equal(worker.supports('qwen3.8-pro-only'), true);

        // 4b. 登录态标签页意外关闭/断连（page.isClosed()=true）-> 同样严禁降级用访客目录覆盖已登录目录
        worker.page = {
            url: () => 'https://chat.qwen.ai/c/session-1',
            isClosed: () => true,
            async evaluate() { throw new Error('Target closed'); }
        };
        const rPageClosed = await worker.syncModels({ force: true, fetchImpl: publicMockFetch });
        assert.equal(rPageClosed[TEST_ADAPTER_ID].ok, false);
        assert.equal(rPageClosed[TEST_ADAPTER_ID].reason, 'authenticated_page_unavailable');
        assert.equal(publicFetchCalled, false, '已登录作用域断连后不得降级到公开访客目录');
        assert.equal(worker.supports('qwen3.8-pro-only'), true);

        // 4c. 公开模式（无登录态前置）下 HTTP 500 / 畸形 JSON / 超时 / 空列表 -> 均保留上次有效目录
        const wPubCfg = createMockWorkerConfig('qwen_pub');
        const workerPub = new Worker(createBaseConfig([wPubCfg]), wPubCfg);
        await workerPub.syncModels({
            force: true,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                async json() { return makeQwenV2Response([makeQwenEntry('qwen3.8-max')]); }
            })
        });
        assert.equal(workerPub.supports('qwen3.8-max'), true);

        const r500 = await workerPub.syncModels({
            force: true,
            fetchImpl: async () => ({ ok: false, status: 500, async json() { return {}; } })
        });
        assert.equal(r500[TEST_ADAPTER_ID].ok, false);
        assert.equal(workerPub.supports('qwen3.8-max'), true);

        const rBadJson = await workerPub.syncModels({
            force: true,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                async json() { throw new SyntaxError('Unexpected token <'); }
            })
        });
        assert.equal(rBadJson[TEST_ADAPTER_ID].ok, false);
        assert.equal(workerPub.supports('qwen3.8-max'), true);

        const rTimeout = await workerPub.syncModels({
            force: true,
            fetchImpl: async () => {
                const err = new Error('aborted');
                err.name = 'AbortError';
                throw err;
            }
        });
        assert.equal(rTimeout[TEST_ADAPTER_ID].ok, false);
        assert.equal(rTimeout[TEST_ADAPTER_ID].reason, 'timeout');
        assert.equal(workerPub.supports('qwen3.8-max'), true);

        const rEmpty = await workerPub.syncModels({
            force: true,
            fetchImpl: async () => ({
                ok: true,
                status: 200,
                async json() { return makeQwenV2Response([]); }
            })
        });
        assert.equal(rEmpty[TEST_ADAPTER_ID].ok, false);
        assert.equal(workerPub.supports('qwen3.8-max'), true);
    });
});

test('5. 并发刷新单飞去重 + TTL 节流保护', async () => {
    await withTestDynamicAdapter(async () => {
        const wCfg = createMockWorkerConfig('qwen_concurrent');
        const worker = new Worker(createBaseConfig([wCfg]), wCfg);

        let fetchCalls = 0;
        const slowFetch = async () => {
            fetchCalls += 1;
            await new Promise(r => setTimeout(r, 35));
            return {
                ok: true,
                status: 200,
                async json() {
                    return makeQwenV2Response([
                        makeQwenEntry('qwen3.7-plus'),
                        makeQwenEntry('qwen3.8-max')
                    ]);
                }
            };
        };

        const results = await Promise.all(
            Array.from({ length: 6 }, () => worker.syncModels({ force: true, fetchImpl: slowFetch }))
        );
        assert.equal(fetchCalls, 1);
        for (const r of results) {
            assert.equal(r[TEST_ADAPTER_ID].ok, true);
            assert.equal(r[TEST_ADAPTER_ID].count, 2);
        }

        const throttled = await worker.syncModels({ force: false, minIntervalMs: 60000, fetchImpl: slowFetch });
        assert.equal(throttled[TEST_ADAPTER_ID].skipped, true);
        assert.equal(throttled[TEST_ADAPTER_ID].reason, 'within_ttl');
        assert.equal(fetchCalls, 1);

        const forced = await worker.syncModels({ force: true, fetchImpl: slowFetch });
        assert.equal(forced[TEST_ADAPTER_ID].updated, true);
        assert.equal(fetchCalls, 2);
    });
});

test('6. 跨账号/跨 Worker 权限隔离、策略聚合与全局目录聚合语义互不冲突', async () => {
    await withTestDynamicAdapter(async () => {
        const proCfg = createMockWorkerConfig('qwen_pro');
        const guestCfg = createMockWorkerConfig('qwen_guest');
        const cfg = createBaseConfig([proCfg, guestCfg]);

        const workerPro = new Worker(cfg, proCfg);
        const workerGuest = new Worker(cfg, guestCfg);
        const pool = new PoolManager(cfg);
        pool.workers = [workerPro, workerGuest];
        pool.initialized = true;

        // Pro 账号支持 enterprise 且假设某模型为 optional 图片策略；Guest 仅支持 qwen3.7-plus (forbidden)
        registry.setAdapterModels(TEST_ADAPTER_ID, [
            { id: 'qwen3.7-plus', codeName: 'qwen3.7-plus', imagePolicy: 'optional', type: 'text' },
            { id: 'qwen3.8-max', codeName: 'qwen3.8-max', imagePolicy: 'forbidden', type: 'text' },
            { id: 'qwen3.8-pro-enterprise', codeName: 'qwen3.8-pro-enterprise', imagePolicy: 'forbidden', type: 'text' }
        ], { scopeKey: workerPro.modelScopeKey, source: 'page:/api/v2/models' });

        registry.setAdapterModels(TEST_ADAPTER_ID, [
            { id: 'qwen3.7-plus', codeName: 'qwen3.7-plus', imagePolicy: 'forbidden', type: 'text' }
        ], { scopeKey: workerGuest.modelScopeKey, source: 'page:/api/v2/models' });

        // 1. 严格作用域隔离：Guest 不可见 Pro 专属模型，且不覆盖 Pro 的 imagePolicy
        assert.equal(workerPro.supports('qwen3.8-pro-enterprise'), true);
        assert.equal(workerGuest.supports('qwen3.8-pro-enterprise'), false);
        assert.equal(workerGuest.supports('qwen3.8-max'), false);
        assert.equal(workerPro.getImagePolicy('qwen3.7-plus'), 'optional');
        assert.equal(workerGuest.getImagePolicy('qwen3.7-plus'), 'forbidden');

        // 2. PoolManager 聚合语义：宽容图片策略取 optional，路由精准选 Pro
        assert.equal(pool.getImagePolicy('qwen3.7-plus'), 'optional');
        assert.equal(pool.getImagePolicy('qwen3.8-pro-enterprise'), 'forbidden');
        assert.equal(pool.getModelType('qwen3.8-pro-enterprise'), 'text');
        for (let i = 0; i < 5; i++) {
            assert.equal(pool.selectWorker('qwen3.8-pro-enterprise').name, 'qwen_pro');
        }

        // 3. 全局管理目录聚合（getAdapterCatalogSummary / getAllModels）合并去重，不破坏各 Worker 独立目录
        const summaryIds = registry.getAdapterCatalogSummary(TEST_ADAPTER_ID).map(m => m.id);
        assert.deepEqual(summaryIds, ['qwen3.7-plus', 'qwen3.8-max', 'qwen3.8-pro-enterprise']);
        assert.ok(registry.getAllModels().data.some(m => m.id === 'qwen3.8-pro-enterprise' && m.owned_by === TEST_ADAPTER_ID));
        assert.equal(workerGuest.supports('qwen3.8-pro-enterprise'), false);

        // 4. PoolManager.getModels() 返回去重并集
        const listedIds = pool.getModels().data.map(m => m.id);
        assert.equal(listedIds.filter(id => id === 'qwen3.7-plus').length, 1);
        assert.ok(listedIds.includes('qwen3.8-pro-enterprise'));

        // 5. modelFilter 黑名单对动态作用域目录一致生效
        registry.setAdapterConfig({
            [TEST_ADAPTER_ID]: { modelFilter: { mode: 'blacklist', list: ['qwen3.8-pro-enterprise'] } }
        });
        assert.equal(workerPro.supports('qwen3.8-pro-enterprise'), false);
        assert.equal(pool.getModels().data.some(m => m.id === 'qwen3.8-pro-enterprise'), false);
        assert.equal(registry.getAllModels().data.some(m => m.id === 'qwen3.8-pro-enterprise'), false);
    });
});

test('7. OpenAI 路由 GET /v1/models 与 ?refresh=1 联动（含刷新失败降级仍返回 200）', async () => {
    await withTestDynamicAdapter(async () => {
        const wCfg = createMockWorkerConfig('qwen_route');
        const cfg = createBaseConfig([wCfg]);
        const worker = new Worker(cfg, wCfg);
        const pool = new PoolManager(cfg);
        pool.workers = [worker];
        pool.initialized = true;

        let refreshForceSeen = null;
        let shouldFail = false;

        const handleOpenAI = createOpenAIRouter({
            backendName: 'pool',
            getModels: () => pool.getModels(),
            refreshModels: async (opts) => {
                refreshForceSeen = opts.force;
                if (shouldFail) throw new Error('upstream unavailable');
                return await pool.refreshModels({
                    ...opts,
                    fetchImpl: async () => ({
                        ok: true,
                        status: 200,
                        async json() {
                            return makeQwenV2Response([makeQwenEntry('qwen3.8-max')]);
                        }
                    })
                });
            },
            getImagePolicy: (m) => pool.getImagePolicy(m),
            getModelType: (m) => pool.getModelType(m),
            tempDir: '/tmp',
            imageLimit: 5,
            queueManager: {},
            config: {}
        });

        const invokeModels = async (urlPath) => {
            let statusCode = 0;
            let bodyStr = '';
            const mockRes = {
                writeHead(code) { statusCode = code; },
                end(chunk) { bodyStr += chunk || ''; }
            };
            await handleOpenAI(
                { method: 'GET', headers: { host: 'localhost:3000' } },
                mockRes,
                '/models',
                new URL(`http://localhost:3000${urlPath}`)
            );
            return { statusCode, body: JSON.parse(bodyStr) };
        };

        // 强制刷新后仅剩 qwen3.8-max
        const okRes = await invokeModels('/v1/models?refresh=1');
        assert.equal(okRes.statusCode, 200);
        assert.equal(refreshForceSeen, true);
        assert.ok(okRes.body.data.some(m => m.id === 'qwen3.8-max'));
        assert.equal(okRes.body.data.some(m => m.id === 'qwen3.7-plus'), false);

        // 刷新异常时降级返回最近一次有效目录，不报错 500
        shouldFail = true;
        const degradedRes = await invokeModels('/v1/models');
        assert.equal(degradedRes.statusCode, 200);
        assert.equal(refreshForceSeen, false);
        assert.ok(degradedRes.body.data.some(m => m.id === 'qwen3.8-max'));
    });
});

test('8. fetchQwenModels 回退链与真实适配器注册表无未核验占位项', async () => {
    // 8a. 公开端点 /api/v2/models 404 时自动回退 /api/models
    const calledUrls = [];
    const res = await fetchQwenModels({
        fetchImpl: async (url) => {
            calledUrls.push(url);
            if (url.includes('/api/v2/models')) {
                return { ok: false, status: 404, async json() { return {}; } };
            }
            return {
                ok: true,
                status: 200,
                async json() { return { data: [makeQwenEntry('qwen3.7-plus')] }; }
            };
        }
    });
    assert.equal(res.ok, true);
    assert.equal(res.source, 'public:/api/models');
    assert.equal(calledUrls.length, 2);
    assert.deepEqual(res.models.map(m => m.id), ['qwen3.7-plus']);

    // 8b. 精简后真实注册表应仅自动发现 qwen_text 与 chatglm_text 两个网页适配器
    await registry.loadAll();
    assert.equal(registry.hasAdapter('qwen_text'), true);
    assert.equal(registry.hasAdapter('chatglm_text'), true);
    assert.deepEqual([...registry.getAdapterIds()].sort(), ['chatglm_text', 'qwen_text']);
});

/**
 * 构造已登录 6 模型脱敏 fixture（与 2026-12-18 实测一致）
 */
function makeAuthenticatedSixModelsPayload() {
    return makeQwenV2Response([
        makeQwenEntry('qwen3.7-plus', { name: 'Qwen3.7-Plus', isVisitorActive: true, thinking: true, autoThinking: true }),
        makeQwenEntry('qwen4-max', { name: 'Qwen4-Max', isVisitorActive: false, thinking: true, autoThinking: true }),
        makeQwenEntry('qwen3.8-max', { name: 'Qwen3.8-Max', isVisitorActive: true, thinking: true, autoThinking: true }),
        makeQwenEntry('qwen3.8-omni-flash', { name: 'Qwen3.8-Omni-Flash', isVisitorActive: false, thinking: true, autoThinking: false }),
        makeQwenEntry('qwen3.7-max', { name: 'Qwen3.7-Max', isVisitorActive: true, thinking: true, autoThinking: false }),
        makeQwenEntry('qwen3.5-omni-plus', { name: 'Qwen3.5-Omni-Plus', isVisitorActive: false, thinking: false, autoThinking: true })
    ]);
}

function makeVisitorTwoModelsPayload() {
    return makeQwenV2Response([
        makeQwenEntry('qwen3.7-plus', { name: 'Qwen3.7-Plus', isVisitorActive: true, thinking: true, autoThinking: true }),
        makeQwenEntry('qwen3.8-max', { name: 'Qwen3.8-Max', isVisitorActive: true, thinking: true, autoThinking: true })
    ]);
}

/**
 * 模拟同源浏览器页面执行 page.evaluate（含隔离的 localStorage 与页内 fetch，绝不外泄 token）
 */
function createSimulatedQwenBrowserPage({
    token = '',
    remoteVersion = '0.4.4',
    onModelFetch = null
} = {}) {
    let currentToken = token;
    const seenRequests = [];

    return {
        seenRequests,
        setToken(nextToken) { currentToken = nextToken; },
        url: () => 'https://chat.qwen.ai/',
        isClosed: () => false,
        async evaluate(fn, arg) {
            const prevWindow = globalThis.window;
            const prevFetch = globalThis.fetch;
            globalThis.window = {
                location: { origin: 'https://chat.qwen.ai' },
                localStorage: {
                    getItem(key) {
                        if (key === 'token') return currentToken || null;
                        return null;
                    }
                }
            };
            globalThis.fetch = async (url, init = {}) => {
                const headers = init.headers || {};
                seenRequests.push({
                    url,
                    credentials: init.credentials,
                    hasAuth: typeof headers.Authorization === 'string' && headers.Authorization.startsWith('Bearer '),
                    source: headers.source || null,
                    version: headers.version || null
                });
                if (url === '/api/v2/configs/') {
                    return {
                        ok: true,
                        status: 200,
                        async json() { return { success: true, data: { version: remoteVersion } }; }
                    };
                }
                if (url === '/api/v2/models') {
                    if (typeof onModelFetch === 'function') {
                        return await onModelFetch(headers);
                    }
                    const fullAllowed = Boolean(
                        typeof headers.Authorization === 'string' &&
                        headers.Authorization.startsWith('Bearer ') &&
                        headers.source === 'web' &&
                        headers.version === remoteVersion
                    );
                    return {
                        ok: true,
                        status: 200,
                        async json() {
                            return fullAllowed
                                ? makeAuthenticatedSixModelsPayload()
                                : makeVisitorTwoModelsPayload();
                        }
                    };
                }
                return { ok: false, status: 404, async json() { return {}; } };
            };
            try {
                return await fn(arg);
            } finally {
                if (prevWindow === undefined) delete globalThis.window;
                else globalThis.window = prevWindow;
                if (prevFetch === undefined) delete globalThis.fetch;
                else globalThis.fetch = prevFetch;
            }
        }
    };
}

test('9. Qwen 登录态六模型页内协商同步、显式 capabilities.thinking=false 不派生、不泄漏凭据', async () => {
    const fakeSecret = 'TEST_ONLY_SYNTHETIC_SESSION_VALUE_DO_NOT_LOG';
    const simPage = createSimulatedQwenBrowserPage({ token: fakeSecret, remoteVersion: '0.4.4' });

    const capturedLogs = [];
    const origDebug = logger.debug.bind(logger);
    const origInfo = logger.info.bind(logger);
    const origWarn = logger.warn.bind(logger);
    logger.debug = (t, m) => capturedLogs.push(`${t}:${m}`);
    logger.info = (t, m) => capturedLogs.push(`${t}:${m}`);
    logger.warn = (t, m) => capturedLogs.push(`${t}:${m}`);

    try {
        const res = await fetchQwenModels({ page: simPage });
        assert.equal(res.ok, true);
        assert.equal(res.source, 'page-auth:/api/v2/models');
        assert.deepEqual(
            res.models.map(m => m.id),
            ['qwen3.7-plus', 'qwen4-max', 'qwen3.8-max', 'qwen3.8-omni-flash', 'qwen3.7-max', 'qwen3.5-omni-plus']
        );
        // 验证页内动态版本协商与三头齐备
        const modelReq = simPage.seenRequests.find(r => r.url === '/api/v2/models');
        assert.ok(modelReq);
        assert.equal(modelReq.credentials, 'include');
        assert.equal(modelReq.hasAuth, true);
        assert.equal(modelReq.source, 'web');
        assert.equal(modelReq.version, '0.4.4');

        // 显式 capabilities.thinking=false（即使 auto_thinking=true）保留为 false 且不派生 -thinking
        const omniPlus = res.models.find(m => m.id === 'qwen3.5-omni-plus');
        assert.equal(omniPlus.thinking, false);
        assert.equal(omniPlus.capabilities.thinking, false);

        const expanded = expandQwenAdapterModels(res.models);
        assert.ok(expanded.some(m => m.id === 'qwen4-max'));
        assert.ok(expanded.some(m => m.id === 'qwen4-max-thinking'));
        assert.ok(expanded.some(m => m.id === 'qwen3.5-omni-plus'));
        assert.equal(expanded.some(m => m.id === 'qwen3.5-omni-plus-thinking'), false);
        assert.equal(expanded.length, 11);

        // 严禁任何日志或返回对象泄漏凭据
        const serializedAll = JSON.stringify(res) + capturedLogs.join('\n');
        assert.equal(serializedAll.includes(fakeSecret), false);
    } finally {
        logger.debug = origDebug;
        logger.info = origInfo;
        logger.warn = origWarn;
    }

    // 访客页面（无 token）仅返回 2 个访客模型且标记为 page-guest
    const guestPage = createSimulatedQwenBrowserPage({ token: '', remoteVersion: '0.4.4' });
    const guestRes = await fetchQwenModels({ page: guestPage });
    assert.equal(guestRes.ok, true);
    assert.equal(guestRes.source, 'page-guest:/api/v2/models');
    assert.deepEqual(guestRes.models.map(m => m.id), ['qwen3.7-plus', 'qwen3.8-max']);
});

test('10. 登录后即时绕过旧访客 TTL 刷新、HTTP 200 访客静默降级防护、专属模型下线移除与忙碌 Worker 跳过刷新', async () => {
    await withTestDynamicAdapter(async () => {
        const wCfg = createMockWorkerConfig('qwen_upgrade');
        const cfg = createBaseConfig([wCfg]);
        const worker = new Worker(cfg, wCfg);

        let forceDowngrade200 = false;
        let removeOmniFlash = false;
        const simPage = createSimulatedQwenBrowserPage({
            token: '',
            remoteVersion: '0.4.4',
            onModelFetch: async (headers) => {
                const authed = typeof headers.Authorization === 'string' && headers.Authorization.startsWith('Bearer ');
                if (!authed || forceDowngrade200) {
                    return { ok: true, status: 200, async json() { return makeVisitorTwoModelsPayload(); } };
                }
                const payload = makeAuthenticatedSixModelsPayload();
                if (removeOmniFlash) {
                    payload.data.data = payload.data.data.filter(e => e.id !== 'qwen3.8-omni-flash');
                }
                return { ok: true, status: 200, async json() { return payload; } };
            }
        });
        worker.page = simPage;

        // 1. 首次启动处于访客态 -> 仅拿到 2 个访客模型
        const rGuest = await worker.syncModels({ force: true });
        assert.equal(rGuest[TEST_ADAPTER_ID].ok, true);
        assert.equal(worker.supports('qwen3.7-plus'), true);
        assert.equal(worker.supports('qwen4-max'), false);

        // 2. 用户在 VNC 完成登录（仍在 60s TTL 内）-> 自动感知登录态升级，无需等待 TTL 立即拉回 qwen4-max 等全部 6 模型
        simPage.setToken('SYNTHETIC_LOGGED_IN_TOKEN');
        const rUpgraded = await worker.syncModels({ force: false, minIntervalMs: 60000 });
        assert.equal(rUpgraded[TEST_ADAPTER_ID].ok, true);
        assert.equal(rUpgraded[TEST_ADAPTER_ID].updated, true);
        assert.equal(worker.supports('qwen4-max'), true);
        assert.equal(worker.supports('qwen3.8-omni-flash'), true);
        assert.equal(worker.supports('qwen3.5-omni-plus'), true);

        // 3. 模拟服务端 HTTP 200 静默降级返回 2 个访客模型 -> 严格拒绝覆盖，保留 qwen4-max
        forceDowngrade200 = true;
        const rDowngraded = await worker.syncModels({ force: true });
        assert.equal(rDowngraded[TEST_ADAPTER_ID].ok, false);
        assert.equal(rDowngraded[TEST_ADAPTER_ID].reason, 'visitor_downgrade_detected');
        assert.equal(worker.supports('qwen4-max'), true);
        assert.equal(worker.supports('qwen3.8-omni-flash'), true);

        // 4. 恢复正常后，若仅下线其中 1 个专属模型（仍保留其他专属模型 qwen4-max）-> 正常同步并移除下线模型
        forceDowngrade200 = false;
        removeOmniFlash = true;
        const rDelistOne = await worker.syncModels({ force: true });
        assert.equal(rDelistOne[TEST_ADAPTER_ID].ok, true);
        assert.equal(worker.supports('qwen4-max'), true);
        assert.equal(worker.supports('qwen3.8-omni-flash'), false);

        // 5. Worker 正在生成任务（busyCount > 0）时刷新直接跳过，绝不打断正在生成的页面
        const reqCountBeforeBusy = simPage.seenRequests.length;
        worker.busyCount = 1;
        const rBusy = await worker.syncModels({ force: true });
        worker.busyCount = 0;
        assert.equal(rBusy[TEST_ADAPTER_ID].skipped, true);
        assert.equal(rBusy[TEST_ADAPTER_ID].reason, 'worker_busy');
        assert.equal(simPage.seenRequests.length, reqCountBeforeBusy);
    }, {
        isPageAuthenticated: isQwenPageAuthenticated
    });
});

test('11. createGlobalRouter 透传 refreshModels 到 Admin /admin/adapters（含 ?refresh=1 与异常降级 200）', async () => {
    await withTestDynamicAdapter(async () => {
        const wCfg = createMockWorkerConfig('qwen_admin_route');
        const cfg = createBaseConfig([wCfg]);
        const worker = new Worker(cfg, wCfg);
        const pool = new PoolManager(cfg);
        pool.workers = [worker];
        pool.initialized = true;

        const simPage = createSimulatedQwenBrowserPage({ token: 'SYNTHETIC_ADMIN_TOKEN', remoteVersion: '0.4.4' });
        worker.page = simPage;

        let refreshCalls = 0;
        let lastForce = null;
        let shouldThrow = false;

        const handleGlobal = createGlobalRouter({
            authToken: '',
            backendName: 'pool',
            getModels: () => pool.getModels(),
            refreshModels: async (opts = {}) => {
                refreshCalls += 1;
                lastForce = Boolean(opts.force);
                if (shouldThrow) throw new Error('refresh boom');
                return await pool.refreshModels(opts);
            },
            getImagePolicy: (m) => pool.getImagePolicy(m),
            getModelType: (m) => pool.getModelType(m),
            tempDir: '/tmp',
            imageLimit: 5,
            queueManager: {},
            config: cfg,
            loginMode: false,
            getSafeMode: () => ({ enabled: false, reason: null })
        });

        const callAdminAdapters = async (urlPath) => {
            let statusCode = 0;
            let bodyStr = '';
            const mockRes = {
                writeHead(code) { statusCode = code; },
                end(chunk) { bodyStr += chunk || ''; }
            };
            await handleGlobal(
                { method: 'GET', url: urlPath, headers: { host: 'localhost:3000' } },
                mockRes
            );
            return { statusCode, body: JSON.parse(bodyStr) };
        };

        // 1. 普通 GET /admin/adapters 触发受 TTL 保护的刷新并返回 qwen4-max
        const res1 = await callAdminAdapters('/admin/adapters');
        assert.equal(res1.statusCode, 200);
        assert.equal(refreshCalls, 1);
        assert.equal(lastForce, false);
        const testAdapterItem = res1.body.find(a => a.id === TEST_ADAPTER_ID);
        assert.ok(testAdapterItem);
        assert.ok(testAdapterItem.models.includes('qwen4-max'));

        // 2. GET /admin/adapters?refresh=1 触发强制刷新
        const res2 = await callAdminAdapters('/admin/adapters?refresh=1');
        assert.equal(res2.statusCode, 200);
        assert.equal(refreshCalls, 2);
        assert.equal(lastForce, true);

        // 3. 刷新异常时降级仍返回 200 和最近有效目录
        shouldThrow = true;
        const res3 = await callAdminAdapters('/admin/adapters');
        assert.equal(res3.statusCode, 200);
        assert.ok(res3.body.find(a => a.id === TEST_ADAPTER_ID).models.includes('qwen4-max'));
    }, {
        isPageAuthenticated: isQwenPageAuthenticated
    });
});
