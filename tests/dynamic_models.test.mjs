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
import { parseRequest } from '../src/server/api/openai/parse.js';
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

    // 8b. 真实注册表不应包含未核验的 qwen_text 占位适配器，且既有 19 个适配器完整加载
    await registry.loadAll();
    assert.equal(registry.hasAdapter('qwen_text'), false);
    assert.equal(registry.getAdapterIds().length, 19);
});
