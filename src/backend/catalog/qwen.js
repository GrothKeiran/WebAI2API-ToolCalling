/**
 * @fileoverview Qwen 官方网页 (chat.qwen.ai) 动态模型目录解析与同步
 * @description 基于已验证的 GET /api/v2/models（及 /api/models）数据结构，
 *              过滤失效模型、去重并保留必要模型元数据，支持页内登录态拉取与公开接口回退。
 */

import { logger } from '../../utils/logger.js';

export const QWEN_ORIGIN = 'https://chat.qwen.ai';
export const QWEN_MODELS_V2_URL = `${QWEN_ORIGIN}/api/v2/models`;
export const QWEN_MODELS_LEGACY_URL = `${QWEN_ORIGIN}/api/models`;
export const QWEN_CONFIGS_URL = `${QWEN_ORIGIN}/api/v2/configs/`;
export const QWEN_FALLBACK_WEB_VERSION = '0.4.4';

/**
 * 判断目录来源是否属于已登录账号页内来源
 * @param {string|null|undefined} source
 * @returns {boolean}
 */
export function isQwenAuthenticatedSource(source) {
    if (typeof source !== 'string') return false;
    return source.startsWith('page-auth:') || source.startsWith('page:');
}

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
        deduplicated: 0,
        visitorActiveCount: 0,
        authenticatedExclusiveCount: 0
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
        const abilities = (metaObj.abilities && typeof metaObj.abilities === 'object')
            ? metaObj.abilities
            : {};
        const displayName = (typeof entry.name === 'string' && entry.name.trim())
            ? entry.name.trim()
            : ((typeof entry.info?.name === 'string' && entry.info.name.trim()) ? entry.info.name.trim() : rawId);

        const rawVisitorActive = entry.info?.is_visitor_active !== undefined
            ? entry.info.is_visitor_active
            : entry.is_visitor_active;
        const isVisitorActive = typeof rawVisitorActive === 'boolean' ? rawVisitorActive : null;
        if (isVisitorActive === true) {
            stats.visitorActiveCount += 1;
        } else if (isVisitorActive === false) {
            stats.authenticatedExclusiveCount += 1;
        }

        // 显式 capabilities.thinking === false 优先级高于 auto_thinking（如 qwen3.5-omni-plus）
        const explicitThinkingCap = typeof caps.thinking === 'boolean' ? caps.thinking : null;
        const supportsThinking = explicitThinkingCap !== null
            ? explicitThinkingCap
            : Boolean(metaObj.auto_thinking);

        models.push({
            id: rawId,
            codeName: rawId,
            displayName,
            // 未核验真实图片上传协议前固定为 forbidden，避免静默丢图
            imagePolicy: 'forbidden',
            type: 'text',
            thinking: supportsThinking,
            search: Boolean(caps.search || metaObj.auto_search),
            autoThinking: Boolean(metaObj.auto_thinking),
            autoSearch: Boolean(metaObj.auto_search),
            isVisitorActive,
            maxContextLength: typeof metaObj.max_context_length === 'number' ? metaObj.max_context_length : null,
            capabilities: {
                vision: Boolean(caps.vision),
                document: Boolean(caps.document),
                video: Boolean(caps.video),
                audio: Boolean(caps.audio),
                thinking: explicitThinkingCap !== null ? explicitThinkingCap : Boolean(metaObj.auto_thinking),
                search: Boolean(caps.search)
            },
            abilities: { ...abilities }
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
 * （每个 Worker 使用各自的 Browser Context，天然实现账号权限隔离；
 *   凭据仅在同源浏览器页内闭包中用于原生请求头协商，绝不导出到 Node 进程或日志）
 * @param {import('playwright-core').Page} page
 * @param {number} timeoutMs
 * @returns {Promise<{ ok: boolean, payload?: any, source?: string, authenticated?: boolean, clientVersion?: string, reason?: string }>}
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
        const pageRes = await page.evaluate(async ({ ms, fallbackVersion }) => {
            const fetchJson = async (ep, headers, budgetMs) => {
                const controller = typeof AbortController === 'function' ? new AbortController() : null;
                const timer = controller ? setTimeout(() => controller.abort(), budgetMs) : null;
                try {
                    const resp = await fetch(ep, {
                        method: 'GET',
                        credentials: 'include',
                        headers,
                        ...(controller ? { signal: controller.signal } : {})
                    });
                    if (!resp.ok) {
                        return { ok: false, reason: `http_${resp.status}` };
                    }
                    const payload = await resp.json();
                    return { ok: true, payload };
                } catch (e) {
                    return {
                        ok: false,
                        reason: e?.name === 'AbortError' ? 'timeout' : (e?.message || 'page_fetch_error')
                    };
                } finally {
                    if (timer) clearTimeout(timer);
                }
            };

            // 1. 通过页内 /api/v2/configs/ 动态读取前端协商版本号（不长期硬编码旧版本）
            let clientVersion = fallbackVersion;
            const cfgRes = await fetchJson('/api/v2/configs/', { Accept: 'application/json' }, Math.min(ms, 4000));
            if (cfgRes.ok) {
                const remoteVersion = cfgRes.payload?.data?.version;
                if (typeof remoteVersion === 'string' && /^\d+\.\d+\.\d+/.test(remoteVersion.trim())) {
                    clientVersion = remoteVersion.trim();
                }
            }

            // 2. 仅在浏览器页内闭包中读取同源会话令牌以匹配 Qwen 官方前端请求头，绝不向外返回令牌
            let sessionToken = '';
            try {
                if (typeof window !== 'undefined' && window.localStorage) {
                    const direct = window.localStorage.getItem('token');
                    if (typeof direct === 'string' && direct.trim()) {
                        sessionToken = direct.trim();
                    } else {
                        const rawState = window.localStorage.getItem('qwen_access_token_state');
                        if (rawState) {
                            const parsedState = JSON.parse(rawState);
                            if (typeof parsedState?.token === 'string' && parsedState.token.trim()) {
                                sessionToken = parsedState.token.trim();
                            }
                        }
                    }
                }
            } catch { /* ignore storage access errors */ }

            const authenticated = sessionToken.length > 0;
            const reqHeaders = {
                Accept: 'application/json',
                source: 'web',
                version: clientVersion
            };
            if (authenticated) {
                reqHeaders.Authorization = `Bearer ${sessionToken}`;
            }

            const endpoints = ['/api/v2/models', '/api/models'];
            let lastReason = 'page_fetch_failed';

            for (const ep of endpoints) {
                const res = await fetchJson(ep, reqHeaders, ms);
                if (!res.ok) {
                    lastReason = res.reason;
                    continue;
                }
                const sourcePrefix = authenticated ? 'page-auth' : 'page-guest';
                return {
                    ok: true,
                    payload: res.payload,
                    source: `${sourcePrefix}:${ep}`,
                    authenticated,
                    clientVersion
                };
            }

            return { ok: false, authenticated, clientVersion, reason: lastReason };
        }, { ms: timeoutMs, fallbackVersion: QWEN_FALLBACK_WEB_VERSION });

        return pageRes || { ok: false, reason: 'empty_page_result' };
    } catch (err) {
        return { ok: false, reason: err?.message || 'page_evaluate_error' };
    }
}

/**
 * 判断一次解析结果是否属于「已登录态静默降级为访客目录」
 * （例如之前存在登录专属模型，但本次 200 响应仅返回全访客模型）
 * @param {object} parsed - parseQwenModelsPayload 返回值
 * @param {object} context
 * @param {string} source
 * @returns {boolean}
 */
function isSilentVisitorDowngrade(parsed, context, source) {
    if (context?.allowVisitorDowngrade === true) return false;
    const hadAuthSource = isQwenAuthenticatedSource(context?.previousSource);
    if (!hadAuthSource) return false;

    // 此前为已登录目录，但本次明确变成页内访客目录 -> 拒绝覆盖
    if (typeof source === 'string' && source.startsWith('page-guest:')) {
        return true;
    }

    // 此前有效目录包含登录专属模型（isVisitorActive === false），
    // 若本次 200 响应里全部模型都是 isVisitorActive === true（专属模型瞬间清零），判定为服务端静默降级
    const prevModels = Array.isArray(context?.previousModels) ? context.previousModels : [];
    const prevHadExclusive = prevModels.some(m => m && m.isVisitorActive === false);
    if (prevHadExclusive && parsed.stats.authenticatedExclusiveCount === 0 && parsed.stats.visitorActiveCount === parsed.models.length) {
        return true;
    }

    return false;
}

/**
 * 拉取并解析 Qwen 最新活跃模型列表
 * 优先级：已登录页内同源 /api/v2/models -> 页内 /api/models -> 公开接口 /api/v2/models -> 公开接口 /api/models
 * @param {object} [context={}]
 * @param {import('playwright-core').Page} [context.page]
 * @param {Function} [context.fetchImpl]
 * @param {number} [context.timeoutMs=8000]
 * @param {string|null} [context.previousSource]
 * @param {object[]} [context.previousModels]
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
                const resolvedSource = pageFetch.source || 'page:/api/v2/models';
                if (isSilentVisitorDowngrade(parsed, context, resolvedSource)) {
                    logger.warn(
                        '适配器',
                        `Qwen 页内模型同步疑似降级为访客目录 (${resolvedSource}, active=${parsed.stats.active})，拒绝覆盖已登录目录`,
                        meta
                    );
                    return { ok: false, models: [], reason: 'visitor_downgrade_detected', stats: parsed.stats };
                }
                logger.debug(
                    '适配器',
                    `Qwen 页内模型同步成功 (${resolvedSource}, active=${parsed.stats.active}, exclusive=${parsed.stats.authenticatedExclusiveCount})`,
                    meta
                );
                return { ok: true, models: parsed.models, source: resolvedSource, stats: parsed.stats };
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
    const hadAuthenticatedSource = isQwenAuthenticatedSource(context.previousSource);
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
