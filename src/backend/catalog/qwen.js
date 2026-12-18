/**
 * @fileoverview Qwen 官方网页 (chat.qwen.ai) 动态模型目录解析与同步
 * @description 基于已验证的 GET /api/v2/models（及 /api/models）数据结构，
 *              过滤失效模型、去重并保留必要模型元数据，支持页内登录态拉取与公开接口回退。
 */

import { logger } from '../../utils/logger.js';

export const QWEN_ORIGIN = 'https://chat.qwen.ai';
export const QWEN_MODELS_V2_URL = `${QWEN_ORIGIN}/api/v2/models`;
export const QWEN_MODELS_LEGACY_URL = `${QWEN_ORIGIN}/api/models`;

/**
 * 离线或首次刷新失败时的静态兜底目录（来自 2026-12-18 实测 /api/v2/models）
 * 说明：在未取得真实登录后图片上传协议前，imagePolicy 固定为 forbidden。
 */
export const QWEN_FALLBACK_MODELS = Object.freeze([
    Object.freeze({
        id: 'qwen3.7-plus',
        codeName: 'qwen3.7-plus',
        displayName: 'Qwen3.7-Plus',
        imagePolicy: 'forbidden',
        type: 'text',
        thinking: true,
        search: true,
        autoThinking: true,
        autoSearch: true,
        maxContextLength: 1000000,
        capabilities: Object.freeze({
            vision: true,
            document: true,
            thinking: true,
            search: true
        })
    }),
    Object.freeze({
        id: 'qwen3.8-max',
        codeName: 'qwen3.8-max',
        displayName: 'Qwen3.8-Max',
        imagePolicy: 'forbidden',
        type: 'text',
        thinking: true,
        search: true,
        autoThinking: true,
        autoSearch: true,
        maxContextLength: null,
        capabilities: Object.freeze({
            vision: true,
            document: true,
            thinking: true,
            search: true
        })
    })
]);

/**
 * 从 Qwen /api/v2/models 或 /api/models 响应体中提取原始模型数组
 * @param {any} payload
 * @returns {{ ok: boolean, list: any[], reason?: string }}
 */
function extractRawModelArray(payload) {
    if (!payload || typeof payload !== 'object') {
        return { ok: false, list: [], reason: 'invalid_payload_type' };
    }
    if (payload.success === false) {
        return { ok: false, list: [], reason: 'api_success_false' };
    }
    // /api/v2/models 格式：{ success: true, data: { data: [...] } }
    if (Array.isArray(payload.data?.data)) {
        return { ok: true, list: payload.data.data };
    }
    // /api/models 格式：{ data: [...] }
    if (Array.isArray(payload.data)) {
        return { ok: true, list: payload.data };
    }
    return { ok: false, list: [], reason: 'missing_models_array' };
}

/**
 * 解析并规范化 Qwen 模型目录响应
 * - 过滤失效/下线模型（is_active === false）
 * - 过滤非文本模态模型（若显式声明 modality 且不含 text）
 * - 按模型 id 去重，保留必要元数据
 * - 当有效模型为空时返回 ok: false，防止覆盖最近一次有效目录
 * @param {any} payload - /api/v2/models 或 /api/models 的 JSON 对象
 * @returns {{
 *   ok: boolean,
 *   models: object[],
 *   reason?: string,
 *   stats: {
 *     total: number,
 *     active: number,
 *     filteredInactive: number,
 *     filteredNonText: number,
 *     filteredInvalid: number,
 *     deduplicated: number
 *   }
 * }}
 */
export function parseQwenModelsPayload(payload) {
    const stats = {
        total: 0,
        active: 0,
        filteredInactive: 0,
        filteredNonText: 0,
        filteredInvalid: 0,
        deduplicated: 0
    };

    const extracted = extractRawModelArray(payload);
    if (!extracted.ok) {
        return { ok: false, models: [], reason: extracted.reason, stats };
    }

    stats.total = extracted.list.length;
    const seen = new Set();
    const models = [];

    for (const entry of extracted.list) {
        if (!entry || typeof entry !== 'object') {
            stats.filteredInvalid += 1;
            continue;
        }

        const rawId = typeof entry.id === 'string'
            ? entry.id.trim()
            : (typeof entry.info?.id === 'string' ? entry.info.id.trim() : '');
        if (!rawId) {
            stats.filteredInvalid += 1;
            continue;
        }

        // 过滤失效或已下线模型
        const isActive = entry.info?.is_active !== undefined
            ? entry.info.is_active
            : entry.is_active;
        if (isActive === false) {
            stats.filteredInactive += 1;
            continue;
        }

        // 若显式声明 modality 且不包含 text，则排除（避免纯生图/纯视频模型进入文本适配器）
        const metaObj = (entry.info?.meta && typeof entry.info.meta === 'object') ? entry.info.meta : {};
        if (Array.isArray(metaObj.modality) && metaObj.modality.length > 0) {
            const hasText = metaObj.modality.some(m => String(m).toLowerCase() === 'text');
            if (!hasText) {
                stats.filteredNonText += 1;
                continue;
            }
        }

        if (seen.has(rawId)) {
            stats.deduplicated += 1;
            continue;
        }
        seen.add(rawId);

        const caps = (metaObj.capabilities && typeof metaObj.capabilities === 'object')
            ? metaObj.capabilities
            : {};
        const displayName = (typeof entry.name === 'string' && entry.name.trim())
            ? entry.name.trim()
            : ((typeof entry.info?.name === 'string' && entry.info.name.trim()) ? entry.info.name.trim() : rawId);

        models.push({
            id: rawId,
            codeName: rawId,
            displayName,
            // 未核验真实图片上传协议前固定为 forbidden，避免静默丢图
            imagePolicy: 'forbidden',
            type: 'text',
            thinking: Boolean(caps.thinking || metaObj.auto_thinking),
            search: Boolean(caps.search || metaObj.auto_search),
            autoThinking: Boolean(metaObj.auto_thinking),
            autoSearch: Boolean(metaObj.auto_search),
            maxContextLength: typeof metaObj.max_context_length === 'number' ? metaObj.max_context_length : null,
            capabilities: {
                vision: Boolean(caps.vision),
                document: Boolean(caps.document),
                thinking: Boolean(caps.thinking),
                search: Boolean(caps.search)
            }
        });
    }

    stats.active = models.length;
    if (models.length === 0) {
        return { ok: false, models: [], reason: 'empty_active_models', stats };
    }

    return { ok: true, models, stats };
}

/**
 * 使用带超时的 fetch 拉取单个 JSON 端点
 * @param {string} url
 * @param {Function} fetchImpl
 * @param {number} timeoutMs
 * @returns {Promise<{ ok: boolean, status?: number, payload?: any, reason?: string }>}
 */
async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;

    try {
        const res = await fetchImpl(url, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'User-Agent': 'Mozilla/5.0'
            },
            ...(controller ? { signal: controller.signal } : {})
        });
        if (!res || !res.ok) {
            return { ok: false, status: res?.status || 0, reason: `http_${res?.status || 'error'}` };
        }
        const payload = await res.json();
        return { ok: true, status: res.status, payload };
    } catch (err) {
        const isAbort = err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
        return { ok: false, reason: isAbort ? 'timeout' : (err?.message || 'network_error') };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * 尝试在已打开的 chat.qwen.ai 浏览器页面内以当前账号登录态拉取模型目录
 * （每个 Worker 使用各自的 Browser Context，天然实现账号权限隔离）
 * @param {import('playwright-core').Page} page
 * @param {number} timeoutMs
 * @returns {Promise<{ ok: boolean, payload?: any, source?: string, reason?: string }>}
 */
async function fetchViaAuthenticatedPage(page, timeoutMs) {
    if (!page || typeof page.evaluate !== 'function') {
        return { ok: false, reason: 'no_page' };
    }
    if (typeof page.isClosed === 'function' && page.isClosed()) {
        return { ok: false, reason: 'page_closed' };
    }

    let currentUrl = '';
    try {
        currentUrl = typeof page.url === 'function' ? String(page.url() || '') : '';
    } catch {
        return { ok: false, reason: 'page_url_unavailable' };
    }

    // 仅在页面已经位于 chat.qwen.ai 同源时执行页内同源请求，避免跨域错误
    if (!currentUrl.startsWith(QWEN_ORIGIN)) {
        return { ok: false, reason: 'page_not_on_qwen_origin' };
    }

    try {
        const pageRes = await page.evaluate(async (ms) => {
            const endpoints = ['/api/v2/models', '/api/models'];
            let lastReason = 'page_fetch_failed';

            for (const ep of endpoints) {
                const controller = typeof AbortController === 'function' ? new AbortController() : null;
                const timer = controller ? setTimeout(() => controller.abort(), ms) : null;
                try {
                    const resp = await fetch(ep, {
                        method: 'GET',
                        credentials: 'include',
                        headers: { Accept: 'application/json' },
                        ...(controller ? { signal: controller.signal } : {})
                    });
                    if (!resp.ok) {
                        lastReason = `http_${resp.status}`;
                        continue;
                    }
                    const payload = await resp.json();
                    return { ok: true, payload, source: `page:${ep}` };
                } catch (e) {
                    lastReason = e?.name === 'AbortError' ? 'timeout' : (e?.message || 'page_fetch_error');
                } finally {
                    if (timer) clearTimeout(timer);
                }
            }

            return { ok: false, reason: lastReason };
        }, timeoutMs);

        return pageRes || { ok: false, reason: 'empty_page_result' };
    } catch (err) {
        return { ok: false, reason: err?.message || 'page_evaluate_error' };
    }
}

/**
 * 拉取并解析 Qwen 最新活跃模型列表
 * 优先级：已登录页内同源 /api/v2/models -> 页内 /api/models -> 公开接口 /api/v2/models -> 公开接口 /api/models
 * @param {object} [context={}]
 * @param {import('playwright-core').Page} [context.page]
 * @param {Function} [context.fetchImpl]
 * @param {number} [context.timeoutMs=8000]
 * @param {object} [context.meta]
 * @returns {Promise<{ ok: boolean, models: object[], source?: string, reason?: string, stats?: object }>}
 */
export async function fetchQwenModels(context = {}) {
    const timeoutMs = Number.isInteger(context.timeoutMs) && context.timeoutMs >= 500
        ? context.timeoutMs
        : 8000;
    const fetchImpl = typeof context.fetchImpl === 'function'
        ? context.fetchImpl
        : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    const meta = context.meta || {};

    let lastReason = 'fetch_unavailable';

    // 1. 若存在位于 chat.qwen.ai 的活跃页面，优先使用页内登录态拉取（准确反映该账号可见模型）
    let pageAttemptedOnOrigin = false;
    if (context.page) {
        const pageFetch = await fetchViaAuthenticatedPage(context.page, timeoutMs);
        if (pageFetch.ok) {
            pageAttemptedOnOrigin = true;
            const parsed = parseQwenModelsPayload(pageFetch.payload);
            if (parsed.ok) {
                logger.debug('适配器', `Qwen 页内模型同步成功 (${pageFetch.source}, active=${parsed.stats.active})`, meta);
                return { ok: true, models: parsed.models, source: pageFetch.source, stats: parsed.stats };
            }
            lastReason = parsed.reason || 'invalid_page_catalog';
        } else if (
            pageFetch.reason &&
            pageFetch.reason !== 'page_not_on_qwen_origin' &&
            pageFetch.reason !== 'no_page' &&
            pageFetch.reason !== 'page_closed'
        ) {
            pageAttemptedOnOrigin = true;
            lastReason = pageFetch.reason;
        }
    }

    // 页内同源请求已执行但失败，或此前该作用域曾由登录态页内同步过时，
    // 严禁降级到未登录公开接口，避免用访客目录覆盖已登录账号的上次有效目录
    const hadAuthenticatedSource = typeof context.previousSource === 'string' && context.previousSource.startsWith('page:');
    if ((pageAttemptedOnOrigin || hadAuthenticatedSource) && context.allowPublicFallbackWhenPageFails !== true) {
        return { ok: false, models: [], reason: pageAttemptedOnOrigin ? lastReason : 'authenticated_page_unavailable' };
    }

    // 2. 回退到公开接口拉取（/api/v2/models -> /api/models）
    if (!fetchImpl) {
        return { ok: false, models: [], reason: lastReason };
    }

    for (const [url, source] of [
        [QWEN_MODELS_V2_URL, 'public:/api/v2/models'],
        [QWEN_MODELS_LEGACY_URL, 'public:/api/models']
    ]) {
        const httpRes = await fetchJsonWithTimeout(url, fetchImpl, timeoutMs);
        if (!httpRes.ok) {
            lastReason = httpRes.reason || lastReason;
            continue;
        }
        const parsed = parseQwenModelsPayload(httpRes.payload);
        if (parsed.ok) {
            logger.debug('适配器', `Qwen 公开模型目录同步成功 (${source}, active=${parsed.stats.active})`, meta);
            return { ok: true, models: parsed.models, source, stats: parsed.stats };
        }
        lastReason = parsed.reason || lastReason;
    }

    return { ok: false, models: [], reason: lastReason };
}
