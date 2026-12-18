/**
 * @fileoverview 适配器注册表
 * @description 自动扫描 adapter/ 目录，加载所有适配器的 manifest，提供统一查询接口。
 *
 * 设计目标：
 * - 新增适配器只需在 adapter/ 目录添加文件，无需修改框架代码
 * - 提供模型查询、策略查询、导航处理器聚合等统一接口
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';

// 获取当前目录
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ADAPTER_DIR = path.join(__dirname, 'adapter');

/**
 * 图片输入策略枚举
 */
export const IMAGE_POLICY = {
    OPTIONAL: 'optional',
    REQUIRED: 'required',
    FORBIDDEN: 'forbidden'
};

/**
 * 适配器注册表类
 */
class AdapterRegistry {
    constructor() {
        /** @type {Map<string, object>} */
        this.adapters = new Map();
        /** @type {object} 适配器配置（来自 config.yaml） */
        this.adapterConfig = {};
        this.loaded = false;
        /** @type {Map<string, object[]>} 适配器级动态模型目录 (adapterId -> models[]) */
        this.dynamicModels = new Map();
        /** @type {Map<string, object[]>} 按 Worker/账号作用域隔离的动态模型目录 (`${scopeKey}::${adapterId}` -> models[]) */
        this.scopedModels = new Map();
        /** @type {Map<string, { updatedAt: number, source: string, count: number }>} 刷新元数据 */
        this.catalogMeta = new Map();
        /** @type {Map<string, Promise<object>>} 并发刷新单飞锁 */
        this._inflightSyncs = new Map();
    }

    /**
     * 生成作用域目录键
     * @param {string} adapterId
     * @param {string|null} [scopeKey=null]
     * @returns {string}
     */
    _makeCatalogKey(adapterId, scopeKey = null) {
        return `${scopeKey || '__global__'}::${adapterId}`;
    }

    /**
     * 归一化并校验动态模型列表（过滤无效项、去重并保留必要元数据）
     * @param {any[]} rawModels
     * @param {string} adapterId
     * @returns {object[]}
     */
    normalizeDynamicModels(rawModels, adapterId = '') {
        if (!Array.isArray(rawModels)) return [];

        const validPolicies = new Set(Object.values(IMAGE_POLICY));
        const seen = new Set();
        const normalized = [];

        for (const raw of rawModels) {
            if (!raw || typeof raw !== 'object') continue;
            const id = typeof raw.id === 'string' ? raw.id.trim() : '';
            if (!id || seen.has(id)) continue;

            const imagePolicy = validPolicies.has(raw.imagePolicy)
                ? raw.imagePolicy
                : IMAGE_POLICY.FORBIDDEN;
            const type = raw.type === 'text' || raw.type === 'image' ? raw.type : 'text';

            seen.add(id);
            normalized.push({
                ...raw,
                id,
                codeName: typeof raw.codeName === 'string' && raw.codeName.trim() ? raw.codeName.trim() : id,
                imagePolicy,
                type
            });
        }

        if (normalized.length === 0 && rawModels.length > 0) {
            logger.warn('注册表', `适配器 ${adapterId || '(unknown)'} 动态模型归一化后为空，已拒绝覆盖现有目录`);
        }

        return normalized;
    }

    /**
     * 更新指定适配器（可选按 Worker/账号作用域隔离）的动态模型目录
     * - 成功时替换目标作用域目录，自动移除已下线/过期模型
     * - 空列表或非法数据时拒绝覆盖，保留最近一次有效目录
     * @param {string} adapterId
     * @param {object[]} rawModels
     * @param {object} [options={}]
     * @param {string|null} [options.scopeKey=null]
     * @param {string} [options.source='dynamic']
     * @returns {{ updated: boolean, count: number, reason?: string }}
     */
    setAdapterModels(adapterId, rawModels, options = {}) {
        const adapter = this.getAdapter(adapterId);
        if (!adapter) {
            return { updated: false, count: 0, reason: 'adapter_not_found' };
        }

        const normalized = this.normalizeDynamicModels(rawModels, adapterId);
        if (normalized.length === 0) {
            return { updated: false, count: 0, reason: 'empty_or_invalid_models' };
        }

        const scopeKey = options.scopeKey || null;
        const catalogKey = this._makeCatalogKey(adapterId, scopeKey);

        if (scopeKey) {
            this.scopedModels.set(catalogKey, normalized);
        } else {
            this.dynamicModels.set(adapterId, normalized);
        }

        this.catalogMeta.set(catalogKey, {
            updatedAt: Date.now(),
            source: options.source || 'dynamic',
            count: normalized.length
        });

        return { updated: true, count: normalized.length };
    }

    /**
     * 重置动态模型缓存（供测试或重新加载使用）
     * @param {string} [adapterId]
     * @param {string|null} [scopeKey=null]
     */
    resetDynamicModels(adapterId = null, scopeKey = null) {
        if (!adapterId) {
            this.dynamicModels.clear();
            this.scopedModels.clear();
            this.catalogMeta.clear();
            this._inflightSyncs.clear();
            return;
        }
        if (scopeKey) {
            const key = this._makeCatalogKey(adapterId, scopeKey);
            this.scopedModels.delete(key);
            this.catalogMeta.delete(key);
            this._inflightSyncs.delete(key);
            return;
        }
        this.dynamicModels.delete(adapterId);
        for (const key of Array.from(this.scopedModels.keys())) {
            if (key.endsWith(`::${adapterId}`)) {
                this.scopedModels.delete(key);
                this.catalogMeta.delete(key);
                this._inflightSyncs.delete(key);
            }
        }
        const globalKey = this._makeCatalogKey(adapterId, null);
        this.catalogMeta.delete(globalKey);
        this._inflightSyncs.delete(globalKey);
    }

    /**
     * 获取某适配器在指定作用域下当前生效的原始模型数组
     * 优先级：作用域动态目录 > 全局动态目录 > 静态 manifest.models
     * @param {string} adapterId
     * @param {object} [options={}]
     * @param {string|null} [options.scopeKey=null]
     * @returns {object[]}
     */
    getResolvedModels(adapterId, options = {}) {
        const adapter = this.getAdapter(adapterId);
        if (!adapter) return [];

        const scopeKey = options?.scopeKey || null;
        if (scopeKey) {
            const scoped = this.scopedModels.get(this._makeCatalogKey(adapterId, scopeKey));
            if (Array.isArray(scoped) && scoped.length > 0) {
                return scoped;
            }
        }

        const globalDynamic = this.dynamicModels.get(adapterId);
        if (Array.isArray(globalDynamic) && globalDynamic.length > 0) {
            return globalDynamic;
        }

        return Array.isArray(adapter.models) ? adapter.models : [];
    }

    /**
     * 获取适配器在管理界面展示的模型聚合视图（合并所有已刷新作用域，回退到全局动态或静态）
     * @param {string} adapterId
     * @returns {object[]}
     */
    getAdapterCatalogSummary(adapterId) {
        const adapter = this.getAdapter(adapterId);
        if (!adapter) return [];

        const suffix = `::${adapterId}`;
        const merged = [];
        const seen = new Set();

        for (const [key, list] of this.scopedModels.entries()) {
            if (!key.endsWith(suffix) || !Array.isArray(list)) continue;
            for (const m of list) {
                if (!seen.has(m.id)) {
                    seen.add(m.id);
                    merged.push(m);
                }
            }
        }

        if (merged.length > 0) return merged;
        return this.getResolvedModels(adapterId);
    }

    /**
     * 获取某适配器/作用域的目录刷新元数据
     * @param {string} adapterId
     * @param {string|null} [scopeKey=null]
     * @returns {{ updatedAt: number, source: string, count: number }|null}
     */
    getCatalogMeta(adapterId, scopeKey = null) {
        return this.catalogMeta.get(this._makeCatalogKey(adapterId, scopeKey)) || null;
    }

    /**
     * 触发适配器可选的动态模型同步（带并发单飞去重、TTL 节流与失败保留上次有效目录）
     * @param {string} adapterId
     * @param {object} [context={}] - 透传给 adapter.syncModels(context) 的上下文（如 page、config、fetchImpl）
     * @param {object} [options={}]
     * @param {string|null} [options.scopeKey=null] - Worker/账号隔离作用域键
     * @param {boolean} [options.force=false] - 是否忽略 TTL 节流强制刷新
     * @param {number} [options.minIntervalMs=60000] - 最小刷新间隔（毫秒）
     * @returns {Promise<{ ok: boolean, updated: boolean, skipped?: boolean, fallbackUsed?: boolean, count: number, reason?: string }>}
     */
    async syncAdapterModels(adapterId, context = {}, options = {}) {
        const adapter = this.getAdapter(adapterId);
        if (!adapter) {
            return { ok: false, updated: false, count: 0, reason: 'adapter_not_found' };
        }
        if (typeof adapter.syncModels !== 'function') {
            const current = this.getResolvedModels(adapterId, { scopeKey: options.scopeKey });
            return { ok: true, updated: false, skipped: true, count: current.length, reason: 'sync_not_supported' };
        }

        const scopeKey = options.scopeKey || null;
        const force = options.force === true;
        const minIntervalMs = typeof options.minIntervalMs === 'number' && options.minIntervalMs >= 0
            ? options.minIntervalMs
            : 60000;
        const catalogKey = this._makeCatalogKey(adapterId, scopeKey);

        // TTL 节流：未到间隔直接返回当前有效目录
        const meta = this.catalogMeta.get(catalogKey);
        if (!force && meta && minIntervalMs > 0 && (Date.now() - meta.updatedAt) < minIntervalMs) {
            const current = this.getResolvedModels(adapterId, { scopeKey });
            return { ok: true, updated: false, skipped: true, count: current.length, reason: 'within_ttl' };
        }

        // 并发单飞去重：同作用域同适配器共享一次刷新 Promise
        const existingInflight = this._inflightSyncs.get(catalogKey);
        if (existingInflight) {
            return await existingInflight;
        }

        const runSync = (async () => {
            try {
                const previousModels = this.getResolvedModels(adapterId, { scopeKey });
                const syncResult = await adapter.syncModels({
                    ...context,
                    scopeKey,
                    previousSource: context.previousSource ?? meta?.source ?? null,
                    previousModels: context.previousModels ?? previousModels
                });
                const rawModels = Array.isArray(syncResult)
                    ? syncResult
                    : (syncResult && syncResult.ok !== false && Array.isArray(syncResult.models) ? syncResult.models : null);

                if (!rawModels) {
                    const reason = syncResult?.reason || syncResult?.error || 'invalid_sync_result';
                    const current = this.getResolvedModels(adapterId, { scopeKey });
                    logger.warn('注册表', `适配器 ${adapterId} (${scopeKey || 'global'}) 动态同步模型失败 (${reason})，保留当前有效目录 (${current.length} 个模型)`);
                    return { ok: false, updated: false, fallbackUsed: true, count: current.length, reason };
                }

                const setRes = this.setAdapterModels(adapterId, rawModels, {
                    scopeKey,
                    source: syncResult?.source || 'dynamic'
                });
                if (!setRes.updated) {
                    const current = this.getResolvedModels(adapterId, { scopeKey });
                    logger.warn('注册表', `适配器 ${adapterId} (${scopeKey || 'global'}) 动态目录校验未通过 (${setRes.reason})，保留当前有效目录 (${current.length} 个模型)`);
                    return { ok: false, updated: false, fallbackUsed: true, count: current.length, reason: setRes.reason };
                }

                logger.info('注册表', `适配器 ${adapterId} (${scopeKey || 'global'}) 动态同步模型成功，共 ${setRes.count} 个可用模型`);
                return { ok: true, updated: true, count: setRes.count };
            } catch (err) {
                const current = this.getResolvedModels(adapterId, { scopeKey });
                logger.warn('注册表', `适配器 ${adapterId} (${scopeKey || 'global'}) 动态同步模型异常: ${err.message}，保留当前有效目录 (${current.length} 个模型)`);
                return { ok: false, updated: false, fallbackUsed: true, count: current.length, reason: err.message || 'sync_exception' };
            } finally {
                this._inflightSyncs.delete(catalogKey);
            }
        })();

        this._inflightSyncs.set(catalogKey, runSync);
        return await runSync;
    }

    /**
     * 设置适配器配置
     * @param {object} config - 适配器配置对象
     */
    setAdapterConfig(config) {
        this.adapterConfig = config || {};
    }

    /**
     * 检查模型是否启用
     * @param {string} adapterId - 适配器 ID
     * @param {string} modelId - 模型 ID
     * @returns {boolean}
     */
    isModelEnabled(adapterId, modelId) {
        const adapterCfg = this.adapterConfig[adapterId];
        if (!adapterCfg?.modelFilter) return true;

        const { mode, list } = adapterCfg.modelFilter;
        if (!list || !Array.isArray(list)) return true;

        const inList = list.includes(modelId);

        if (mode === 'whitelist') {
            // 白名单模式：只有在列表中的才启用
            return inList;
        } else {
            // 黑名单模式（默认）：在列表中的被禁用
            return !inList;
        }
    }

    /**
     * 扫描并加载所有适配器
     */
    async loadAll() {
        if (this.loaded) return;

        //logger.info('注册表', `正在扫描适配器目录: ${ADAPTER_DIR}`);
        logger.info('注册表', `正在扫描适配器目录...`);

        const files = fs.readdirSync(ADAPTER_DIR).filter(f => f.endsWith('.js'));

        for (const file of files) {
            const filePath = path.join(ADAPTER_DIR, file);
            try {
                const module = await import(`file://${filePath}`);

                if (!module.manifest) {
                    logger.warn('注册表', `跳过 ${file}: 未导出 manifest`);
                    continue;
                }

                const manifest = module.manifest;

                // 校验必需字段
                if (!this.validateManifest(manifest, file)) {
                    continue;
                }

                this.adapters.set(manifest.id, manifest);
                logger.debug('注册表', `已加载适配器: ${manifest.id} (${manifest.displayName || file})`);

            } catch (err) {
                logger.error('注册表', `加载 ${file} 失败: ${err.message}`);
            }
        }

        this.loaded = true;
        logger.info('注册表', `适配器加载完成，共 ${this.adapters.size} 个可用`);
    }

    /**
     * 校验 manifest 必需字段
     * @param {object} manifest
     * @param {string} fileName
     * @returns {boolean}
     */
    validateManifest(manifest, fileName) {
        const errors = [];

        if (!manifest.id || typeof manifest.id !== 'string') {
            errors.push('缺少 id 或类型不正确');
        }

        if (!manifest.generate || typeof manifest.generate !== 'function') {
            errors.push('缺少 generate 函数');
        }

        if (!manifest.models || !Array.isArray(manifest.models)) {
            errors.push('缺少 models 数组');
        } else {
            for (let i = 0; i < manifest.models.length; i++) {
                const m = manifest.models[i];
                if (!m.id) {
                    errors.push(`models[${i}] 缺少 id`);
                }
                if (!m.imagePolicy || !Object.values(IMAGE_POLICY).includes(m.imagePolicy)) {
                    errors.push(`models[${i}] imagePolicy 无效`);
                }
            }
        }

        if (errors.length > 0) {
            logger.error('注册表', `${fileName} manifest 校验失败: ${errors.join('; ')}`);
            return false;
        }

        return true;
    }

    /**
     * 获取适配器
     * @param {string} id - 适配器 ID
     * @returns {object|null}
     */
    getAdapter(id) {
        return this.adapters.get(id) || null;
    }

    /**
     * 获取所有已注册的适配器 ID
     * @returns {string[]}
     */
    getAdapterIds() {
        return Array.from(this.adapters.keys());
    }

    /**
     * 检查适配器是否存在
     * @param {string} id
     * @returns {boolean}
     */
    hasAdapter(id) {
        return this.adapters.has(id);
    }

    /**
     * 获取适配器的目标 URL
     * @param {string} id - 适配器 ID
     * @param {object} config - 全局配置
     * @param {object} workerConfig - Worker 配置
     * @returns {string}
     */
    getTargetUrl(id, config, workerConfig) {
        const adapter = this.getAdapter(id);
        if (!adapter) return 'about:blank';

        if (typeof adapter.getTargetUrl === 'function') {
            return adapter.getTargetUrl(config, workerConfig) || 'about:blank';
        }

        return adapter.targetUrl || 'about:blank';
    }

    /**
     * 获取适配器的导航处理器
     * @param {string} id - 适配器 ID
     * @returns {Function[]}
     */
    getNavigationHandlers(id) {
        const adapter = this.getAdapter(id);
        if (!adapter) return [];
        return adapter.navigationHandlers || [];
    }

    /**
     * 获取适配器的页面初始化监听钩子（在首次导航与页面重建前绑定一次，供被动捕获等使用）
     * @param {string} id - 适配器 ID
     * @returns {Function|null}
     */
    getPageListener(id) {
        const adapter = this.getAdapter(id);
        if (!adapter) return null;
        return typeof adapter.attachPageListeners === 'function' ? adapter.attachPageListeners : null;
    }

    /**
     * 获取适配器的输入框就绪校验函数
     * @param {string} id - 适配器 ID
     * @returns {Function|null}
     */
    getWaitInput(id) {
        const adapter = this.getAdapter(id);
        if (!adapter) return null;
        return adapter.waitInput || null;
    }

    /**
     * 获取指定适配器的模型列表 (OpenAI 格式)
     * @param {string} id - 适配器 ID
     * @param {object} [options={}] - 可选作用域 { scopeKey }
     * @returns {object}
     */
    getModelsForAdapter(id, options = {}) {
        const models = this.getResolvedModels(id, options);
        if (!models || models.length === 0) {
            return { object: 'list', data: [] };
        }

        const data = models
            .filter(m => this.isModelEnabled(id, m.id))
            .map(m => ({
                id: m.id,
                object: 'model',
                created: Math.floor(Date.now() / 1000),
                owned_by: id,
                image_policy: m.imagePolicy,
                type: m.type || 'image'
            }));

        return { object: 'list', data };
    }

    /**
     * 检查适配器是否支持指定模型
     * @param {string} adapterId - 适配器 ID
     * @param {string} modelId - 模型 ID
     * @param {object} [options={}] - 可选作用域 { scopeKey }
     * @returns {boolean}
     */
    supportsModel(adapterId, modelId, options = {}) {
        const models = this.getResolvedModels(adapterId, options);
        if (!models || models.length === 0) return false;
        // 检查模型是否存在且未被禁用
        const modelExists = models.some(m => m.id === modelId);
        return modelExists && this.isModelEnabled(adapterId, modelId);
    }

    /**
     * 解析模型 ID（保留用于向后兼容）
     * @param {string} adapterId - 适配器 ID
     * @param {string} modelKey - 模型 key
     * @param {object} [options={}] - 可选作用域 { scopeKey }
     * @returns {string|null} codeName，或 null
     * @deprecated 新架构下适配器自己解析，此方法主要用于向后兼容
     */
    resolveModelId(adapterId, modelKey, options = {}) {
        const adapter = this.getAdapter(adapterId);
        if (!adapter) return null;

        // 如果适配器还提供了 resolveModelId 函数，调用它
        if (typeof adapter.resolveModelId === 'function') {
            return adapter.resolveModelId(modelKey, options);
        }

        // 默认行为：从当前生效目录查找模型并返回 codeName
        const models = this.getResolvedModels(adapterId, options);
        const model = models.find(m => m.id === modelKey);
        if (model) {
            return model.codeName || model.id;
        }

        return null;
    }

    /**
     * 获取模型的图片策略
     * @param {string} adapterId - 适配器 ID
     * @param {string} modelKey - 模型 key
     * @param {object} [options={}] - 可选作用域 { scopeKey }
     * @returns {string}
     */
    getImagePolicy(adapterId, modelKey, options = {}) {
        const models = this.getResolvedModels(adapterId, options);
        if (!models || models.length === 0) {
            return IMAGE_POLICY.OPTIONAL;
        }

        const model = models.find(m => m.id === modelKey);
        return model?.imagePolicy || IMAGE_POLICY.OPTIONAL;
    }

    /**
     * 获取模型的类型
     * @param {string} adapterId - 适配器 ID
     * @param {string} modelKey - 模型 key
     * @param {object} [options={}] - 可选作用域 { scopeKey }
     * @returns {string} 'text' | 'image'
     */
    getModelType(adapterId, modelKey, options = {}) {
        const models = this.getResolvedModels(adapterId, options);
        if (!models || models.length === 0) {
            return 'image';
        }

        const model = models.find(m => m.id === modelKey);
        return model?.type || 'image';
    }

    /**
     * 聚合所有适配器的模型列表
     * @returns {object}
     */
    getAllModels() {
        const allModels = [];

        for (const [id] of this.adapters) {
            const models = this.getAdapterCatalogSummary(id);
            for (const m of models) {
                if (!this.isModelEnabled(id, m.id)) continue;
                allModels.push({
                    id: m.id,
                    object: 'model',
                    created: Math.floor(Date.now() / 1000),
                    owned_by: id,
                    image_policy: m.imagePolicy,
                    type: m.type || 'image'
                });
            }
        }

        return { object: 'list', data: allModels };
    }
}

// 导出单例
const registry = new AdapterRegistry();

export { AdapterRegistry, registry };
