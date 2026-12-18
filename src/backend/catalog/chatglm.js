/**
 * @fileoverview ChatGLM 官方网页 (https://chatglm.cn/) 动态模型目录解析与同步
 * @description
 * - 零凭据落盘：不硬编码上游签名密钥，不记录任何 Cookie、Token、手机号或签名头；
 * - 优先级：
 *   1) 登录态/页内 passive `page.on('response')` 捕获 `GET /chatglm/agent-api/operation/detail?tag=available_models_v2`
 *      （以及仅提取布尔 `is_guest` 的 `GET /chatglm/user-api/user/info`）；
 *   2) 显式 `force: true` 且空闲时可通过受控页面 reload 触发真实前端签名拉取；
 *   3) 页面 DOM 模型菜单读取兜底；
 *   4) 仅在未登录且无已登录历史目录时允许使用外部 `fetchImpl` 回退；
 * - 严格按服务端 `reasoning_efforts` 派生思考变体（`low` -> 原 ID，`high` -> `<id>-thinking`，`max` -> `<id>-deep-thinking`），
 *   绝不为未声明支持的模型虚构思考模型；
 * - 登录态失败或疑似降级为访客目录时，严格保留最近一次有效登录目录，绝不覆盖。
 */

import { logger } from '../../utils/logger.js';

export const CHATGLM_ORIGIN = 'https://chatglm.cn';
export const CHATGLM_MODELS_API_PATH = '/chatglm/agent-api/operation/detail';
export const CHATGLM_USER_INFO_PATH = '/chatglm/user-api/user/info';
export const CHATGLM_MODELS_API_URL = `${CHATGLM_ORIGIN}${CHATGLM_MODELS_API_PATH}?tag=available_models_v2`;

export const CHATGLM_EFFORT_ORDER = Object.freeze(['low', 'high', 'max']);
export const CHATGLM_DEFAULT_EFFORT_LABELS = Object.freeze({
    low: '快速',
    high: '深度',
    max: '极致'
});

/**
 * 离线或首次同步失败时的静态安全兜底目录（来自 2026-12-18 实测 available_models_v2）
 */
export const CHATGLM_FALLBACK_MODELS = Object.freeze([
    Object.freeze({
        id: 'glm-5.4',
        codeName: 'glm-5.4',
        displayName: 'GLM-5.4',
        imagePolicy: 'forbidden',
        type: 'text',
        defaultEffort: 'low',
        reasoningEfforts: Object.freeze(['low', 'high', 'max']),
        effortLabels: CHATGLM_DEFAULT_EFFORT_LABELS
    }),
    Object.freeze({
        id: 'glm-5.3',
        codeName: 'glm-5.3',
        displayName: 'GLM-5.3',
        imagePolicy: 'forbidden',
        type: 'text',
        defaultEffort: 'low',
        reasoningEfforts: Object.freeze(['low', 'high', 'max']),
        effortLabels: CHATGLM_DEFAULT_EFFORT_LABELS
    }),
    Object.freeze({
        id: 'glm-5.3-flash',
        codeName: 'glm-5.3-flash',
        displayName: 'GLM-5.3-Flash',
        imagePolicy: 'forbidden',
        type: 'text',
        defaultEffort: 'low',
        reasoningEfforts: Object.freeze(['low', 'high', 'max']),
        effortLabels: CHATGLM_DEFAULT_EFFORT_LABELS
    })
]);

/**
 * 页面级被动捕获缓存（WeakMap 随 Page 释放，仅存脱敏模型列表与布尔登录态，严禁存 Token/Cookie/手机号）
 * @type {WeakMap<object, {
 *   attached: boolean,
 *   models: object[]|null,
 *   stats: object|null,
 *   modelsCapturedAt: number,
 *   isAuthenticated: boolean|null,
 *   authCapturedAt: number
 * }>}
 */
const pageCatalogCache = new WeakMap();

/**
 * 判断目录来源是否属于已登录账号页内来源
 * @param {string|null|undefined} source
 * @returns {boolean}
 */
export function isChatglmAuthenticatedSource(source) {
    if (typeof source !== 'string') return false;
    return source.startsWith('page-auth:') || source.startsWith('page:');
}

/**
 * 精确判断 URL 是否为 ChatGLM 可用模型目录接口
 * @param {string|URL} url
 * @returns {boolean}
 */
export function isChatglmAvailableModelsUrl(url) {
    const href = typeof url === 'string' ? url : (url?.href || '');
    if (!href) return false;
    try {
        const parsed = new URL(href);
        if (parsed.origin !== CHATGLM_ORIGIN) return false;
        if (parsed.pathname !== CHATGLM_MODELS_API_PATH) return false;
        return parsed.searchParams.get('tag') === 'available_models_v2';
    } catch {
        return false;
    }
}

/**
 * 精确判断 URL 是否为 ChatGLM 用户信息接口（仅用于判断布尔 is_guest，绝不保存用户 PII）
 * @param {string|URL} url
 * @returns {boolean}
 */
export function isChatglmUserInfoUrl(url) {
    const href = typeof url === 'string' ? url : (url?.href || '');
    if (!href) return false;
    try {
        const parsed = new URL(href);
        return parsed.origin === CHATGLM_ORIGIN && parsed.pathname === CHATGLM_USER_INFO_PATH;
    } catch {
        return false;
    }
}

/**
 * 获取或初始化页面级缓存记录
 * @param {object} page
 */
function getOrCreatePageCache(page) {
    let entry = pageCatalogCache.get(page);
    if (!entry) {
        entry = {
            attached: false,
            models: null,
            stats: null,
            modelsCapturedAt: 0,
            isAuthenticated: null,
            authCapturedAt: 0
        };
        pageCatalogCache.set(page, entry);
    }
    return entry;
}

/**
 * 从 available_models_v2 响应体提取原始模型数组
 * @param {any} payload
 * @returns {{ ok: boolean, list: any[], defaultModel?: string|null, reason?: string }}
 */
function extractRawChatglmModels(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, list: [], reason: 'invalid_payload_type' };
    }
    if (payload.status !== undefined && payload.status !== 0 && payload.status !== 200) {
        return { ok: false, list: [], reason: `api_status_${payload.status}` };
    }
    if (payload.success === false) {
        return { ok: false, list: [], reason: 'api_success_false' };
    }

    const result = payload.result && typeof payload.result === 'object' ? payload.result : null;
    if (result?.agent_model && Array.isArray(result.agent_model.models)) {
        return {
            ok: true,
            list: result.agent_model.models,
            defaultModel: result.agent_model.default?.vip
                || result.agent_model.default?.non_vip
                || result.agent_model.default?.guest
                || null
        };
    }
    if (result?.agentmore && Array.isArray(result.agentmore.models)) {
        return {
            ok: true,
            list: result.agentmore.models,
            defaultModel: result.agentmore.default?.vip
                || result.agentmore.default?.non_vip
                || result.agentmore.default?.guest
                || null
        };
    }
    if (Array.isArray(payload.models)) {
        return { ok: true, list: payload.models, defaultModel: null };
    }
    return { ok: false, list: [], reason: 'missing_models_array' };
}

/**
 * 归一化单条模型的 reasoning_efforts 声明（严格仅接受服务端显式声明的合法级别，绝不凭空虚构）
 * @param {any} rawEfforts
 * @returns {{ efforts: string[], effortLabels: Record<string, string> }}
 */
function normalizeReasoningEfforts(rawEfforts) {
    const validSet = new Set(CHATGLM_EFFORT_ORDER);
    const seen = new Set();
    const efforts = [];
    const effortLabels = { ...CHATGLM_DEFAULT_EFFORT_LABELS };

    if (!Array.isArray(rawEfforts)) {
        return { efforts, effortLabels };
    }

    for (const item of rawEfforts) {
        const rawEffort = typeof item === 'string'
            ? item
            : (typeof item?.effort === 'string' ? item.effort : '');
        const effort = rawEffort.trim().toLowerCase();
        if (!validSet.has(effort) || seen.has(effort)) continue;
        seen.add(effort);
        efforts.push(effort);
        if (item && typeof item.display_name === 'string' && item.display_name.trim()) {
            effortLabels[effort] = item.display_name.trim();
        }
    }

    // 稳定按 low -> high -> max 排序
    efforts.sort((a, b) => CHATGLM_EFFORT_ORDER.indexOf(a) - CHATGLM_EFFORT_ORDER.indexOf(b));
    return { efforts, effortLabels };
}

/**
 * 解析并规范化 ChatGLM `available_models_v2` 响应体
 * - 过滤失效/空 ID 项并去重（保留服务端稳定顺序）
 * - 严格按 `reasoning_efforts` 保留思考级别元数据，不虚构未声明的思考能力
 * - 当有效模型为空时返回 ok: false，防止覆盖最近一次有效目录
 * @param {any} payload
 * @returns {{
 *   ok: boolean,
 *   models: object[],
 *   reason?: string,
 *   stats: {
 *     total: number,
 *     active: number,
 *     filteredInvalid: number,
 *     filteredDisabled: number,
 *     deduplicated: number
 *   }
 * }}
 */
export function parseChatglmModelsPayload(payload) {
    const stats = {
        total: 0,
        active: 0,
        filteredInvalid: 0,
        filteredDisabled: 0,
        deduplicated: 0
    };

    const extracted = extractRawChatglmModels(payload);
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
        if (entry.disabled === true || entry.is_active === false || entry.available === false) {
            stats.filteredDisabled += 1;
            continue;
        }

        const rawId = typeof entry.selected_model === 'string'
            ? entry.selected_model.trim()
            : (typeof entry.id === 'string' ? entry.id.trim() : '');
        if (!rawId) {
            stats.filteredInvalid += 1;
            continue;
        }
        if (seen.has(rawId)) {
            stats.deduplicated += 1;
            continue;
        }
        seen.add(rawId);

        const displayName = (typeof entry.display_name === 'string' && entry.display_name.trim())
            ? entry.display_name.trim()
            : ((typeof entry.name === 'string' && entry.name.trim()) ? entry.name.trim() : rawId);

        const { efforts, effortLabels } = normalizeReasoningEfforts(entry.reasoning_efforts);
        const defaultEffort = efforts.includes('low')
            ? 'low'
            : (efforts[0] || 'low');

        models.push({
            id: rawId,
            codeName: rawId,
            displayName,
            imagePolicy: 'forbidden',
            type: 'text',
            defaultEffort,
            reasoningEfforts: efforts,
            effortLabels,
            supportsThinking: efforts.includes('high') || efforts.includes('max'),
            isDefault: Boolean(extracted.defaultModel && extracted.defaultModel === rawId)
        });
    }

    stats.active = models.length;
    if (models.length === 0) {
        return { ok: false, models: [], reason: 'empty_active_models', stats };
    }

    return { ok: true, models, stats };
}

/**
 * 将基础 ChatGLM 模型目录按服务端声明的 `reasoning_efforts` 展开为适配器模型列表
 * - `low`（或未声明思考档位时基础默认）-> `<id>`（如 `glm-5.4`）
 * - `high` -> `<id>-thinking`（仅当 `reasoningEfforts` 明确包含 `high` 时派生）
 * - `max` -> `<id>-deep-thinking`（仅当 `reasoningEfforts` 明确包含 `max` 时派生）
 * @param {object[]} baseModels
 * @returns {object[]}
 */
export function expandChatglmAdapterModels(baseModels) {
    if (!Array.isArray(baseModels)) return [];
    const expanded = [];
    const seen = new Set();

    for (const base of baseModels) {
        if (!base || typeof base.id !== 'string' || !base.id.trim()) continue;
        const baseId = base.id.trim();
        const codeName = (typeof base.codeName === 'string' && base.codeName.trim()) ? base.codeName.trim() : baseId;
        const displayName = (typeof base.displayName === 'string' && base.displayName.trim()) ? base.displayName.trim() : baseId;
        const efforts = Array.isArray(base.reasoningEfforts)
            ? base.reasoningEfforts.filter(e => CHATGLM_EFFORT_ORDER.includes(e))
            : [];
        const labels = {
            ...CHATGLM_DEFAULT_EFFORT_LABELS,
            ...(base.effortLabels && typeof base.effortLabels === 'object' ? base.effortLabels : {})
        };

        // 1. 基础模型（优先 low；若服务端未声明 low 但声明了其他档位，则回退为首个声明档位，确保请求合法）
        const baseEffort = efforts.length === 0
            ? 'low'
            : (efforts.includes('low') ? 'low' : efforts[0]);

        if (!seen.has(baseId)) {
            seen.add(baseId);
            expanded.push({
                ...base,
                id: baseId,
                codeName,
                displayName,
                imagePolicy: 'forbidden',
                type: 'text',
                reasoningEffort: baseEffort,
                effortLabel: labels[baseEffort] || CHATGLM_DEFAULT_EFFORT_LABELS[baseEffort] || '快速',
                thinking: baseEffort !== 'low',
                search: false
            });
        }

        // 2. 仅当声明支持 high 时派生 -thinking
        if (efforts.includes('high')) {
            const thinkingId = `${baseId}-thinking`;
            if (!seen.has(thinkingId)) {
                seen.add(thinkingId);
                expanded.push({
                    ...base,
                    id: thinkingId,
                    codeName,
                    displayName,
                    imagePolicy: 'forbidden',
                    type: 'text',
                    reasoningEffort: 'high',
                    effortLabel: labels.high || '深度',
                    thinking: true,
                    search: false
                });
            }
        }

        // 3. 仅当声明支持 max 时派生 -deep-thinking
        if (efforts.includes('max')) {
            const deepId = `${baseId}-deep-thinking`;
            if (!seen.has(deepId)) {
                seen.add(deepId);
                expanded.push({
                    ...base,
                    id: deepId,
                    codeName,
                    displayName,
                    imagePolicy: 'forbidden',
                    type: 'text',
                    reasoningEffort: 'max',
                    effortLabel: labels.max || '极致',
                    thinking: true,
                    search: false
                });
            }
        }
    }

    return expanded;
}

/**
 * 为指定 Page 注册幂等的被动响应监听器（绝不重复注册，绝不记录敏感凭据或 PII）
 * - 捕获 `available_models_v2` 响应，解析后仅缓存脱敏模型目录；
 * - 捕获 `user/info` 响应，仅记录布尔 `isAuthenticated = (result.is_guest === false)`。
 * @param {import('playwright-core').Page} page
 * @returns {boolean} 是否本次新注册了监听器
 */
export function attachChatglmPageListener(page) {
    if (!page || typeof page !== 'object' || typeof page.on !== 'function') {
        return false;
    }
    const cache = getOrCreatePageCache(page);
    if (cache.attached) {
        return false;
    }
    cache.attached = true;

    const onResponse = async (response) => {
        try {
            const url = typeof response?.url === 'function' ? response.url() : '';
            if (!url) return;
            const status = typeof response?.status === 'function' ? response.status() : 0;
            if (status !== 200) return;

            if (isChatglmAvailableModelsUrl(url)) {
                const payload = typeof response.json === 'function'
                    ? await response.json()
                    : (typeof response.text === 'function' ? JSON.parse(await response.text()) : null);
                const parsed = parseChatglmModelsPayload(payload);
                if (parsed.ok) {
                    cache.models = parsed.models;
                    cache.stats = parsed.stats;
                    cache.modelsCapturedAt = Date.now();
                }
                return;
            }

            if (isChatglmUserInfoUrl(url)) {
                const payload = typeof response.json === 'function'
                    ? await response.json()
                    : (typeof response.text === 'function' ? JSON.parse(await response.text()) : null);
                const isGuest = payload?.result?.is_guest;
                if (typeof isGuest === 'boolean') {
                    cache.isAuthenticated = !isGuest;
                    cache.authCapturedAt = Date.now();
                }
            }
        } catch {
            // 忽略非 JSON 或已关闭页面的瞬时解析错误
        }
    };

    page.on('response', onResponse);
    return true;
}

/**
 * 手动写入某页面的脱敏捕获快照（供受控测试或直接响应处理调用）
 * @param {object} page
 * @param {object} data
 */
export function recordChatglmPageCapture(page, data = {}) {
    if (!page || typeof page !== 'object') return;
    const cache = getOrCreatePageCache(page);
    if (data.modelsPayload !== undefined) {
        const parsed = parseChatglmModelsPayload(data.modelsPayload);
        if (parsed.ok) {
            cache.models = parsed.models;
            cache.stats = parsed.stats;
            cache.modelsCapturedAt = Date.now();
        }
    }
    if (typeof data.isAuthenticated === 'boolean') {
        cache.isAuthenticated = data.isAuthenticated;
        cache.authCapturedAt = Date.now();
    }
}

/**
 * 轻量检测 ChatGLM 页面当前是否处于已登录态（仅返回布尔值，绝不导出 Cookie/Token/手机号）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<boolean>}
 */
export async function isChatglmPageAuthenticated(page) {
    if (!page || typeof page !== 'object') return false;
    if (typeof page.isClosed === 'function' && page.isClosed()) return false;

    try {
        const currentUrl = typeof page.url === 'function' ? String(page.url() || '') : '';
        if (currentUrl && !currentUrl.startsWith(CHATGLM_ORIGIN)) return false;
    } catch {
        return false;
    }

    const cache = pageCatalogCache.get(page);
    if (cache && typeof cache.isAuthenticated === 'boolean') {
        return cache.isAuthenticated;
    }

    // 未收到 user/info 响应时，仅做只读 DOM 登录特征判断（不读取 token/cookie/localStorage）
    if (typeof page.evaluate !== 'function') return false;
    try {
        const domAuthed = await page.evaluate(() => {
            if (typeof document === 'undefined') return false;
            const loginBtns = Array.from(document.querySelectorAll('button, a')).filter((el) => {
                const txt = (el.innerText || el.textContent || '').trim();
                return /^(登录|立即登录|登录\s*\/\s*注册|Sign in|Log in)$/i.test(txt);
            });
            const hasVisibleLoginBtn = loginBtns.some((el) => {
                const rect = el.getBoundingClientRect?.();
                return Boolean(rect && rect.width > 0 && rect.height > 0);
            });
            if (hasVisibleLoginBtn) return false;
            // 已登录页面侧边栏存在新对话入口且无登录按钮
            const hasNewChat = Boolean(document.querySelector('button.sidebar-nav__item[aria-label="新对话"]'));
            const hasModelTrigger = Boolean(document.querySelector('button.think-mode-button'));
            return hasNewChat && hasModelTrigger;
        });
        return domAuthed === true;
    } catch {
        return false;
    }
}

/**
 * 从当前页面 DOM 读取模型菜单选项作为次级兜底（不改写页面状态，仅提取展示名与保守 ID）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{ ok: boolean, models: object[], reason?: string }>}
 */
export async function readChatglmModelsFromDom(page) {
    if (!page || typeof page.evaluate !== 'function') {
        return { ok: false, models: [], reason: 'no_page_evaluate' };
    }
    if (typeof page.isClosed === 'function' && page.isClosed()) {
        return { ok: false, models: [], reason: 'page_closed' };
    }

    try {
        const rawItems = await page.evaluate(() => {
            if (typeof document === 'undefined') return { models: [], efforts: [] };
            const rows = Array.from(document.querySelectorAll('button.sender-think-menu__row--model'));
            const models = [];
            for (const row of rows) {
                const firstLine = (row.innerText || row.textContent || '')
                    .split(/\r?\n/)
                    .map(s => s.trim())
                    .filter(Boolean)[0] || '';
                const cleaned = firstLine.replace(/\s+(?:NEW|Beta|Preview|新|推荐)$/i, '').trim();
                if (cleaned) models.push(cleaned);
            }
            const effortRows = Array.from(document.querySelectorAll('button.sender-think-sub-menu__row'));
            const efforts = [];
            for (const row of effortRows) {
                const txt = (row.innerText || row.textContent || '').trim();
                if (/快速/.test(txt)) efforts.push('low');
                else if (/深度/.test(txt)) efforts.push('high');
                else if (/极致/.test(txt)) efforts.push('max');
            }
            return { models, efforts };
        });

        const names = Array.isArray(rawItems?.models) ? rawItems.models : [];
        if (names.length === 0) {
            return { ok: false, models: [], reason: 'dom_models_not_present' };
        }

        const detectedEfforts = Array.isArray(rawItems.efforts) && rawItems.efforts.length > 0
            ? Array.from(new Set(rawItems.efforts)).filter(e => CHATGLM_EFFORT_ORDER.includes(e))
            : [];

        const seen = new Set();
        const models = [];
        for (const displayName of names) {
            const slug = displayName
                .toLowerCase()
                .replace(/\s+/g, '-')
                .replace(/[^a-z0-9._-]/g, '');
            if (!slug || seen.has(slug)) continue;
            seen.add(slug);
            models.push({
                id: slug,
                codeName: slug,
                displayName,
                imagePolicy: 'forbidden',
                type: 'text',
                defaultEffort: detectedEfforts.includes('low') ? 'low' : (detectedEfforts[0] || 'low'),
                reasoningEfforts: detectedEfforts,
                effortLabels: { ...CHATGLM_DEFAULT_EFFORT_LABELS },
                supportsThinking: detectedEfforts.includes('high') || detectedEfforts.includes('max')
            });
        }

        if (models.length === 0) {
            return { ok: false, models: [], reason: 'dom_models_empty_after_parse' };
        }
        return { ok: true, models };
    } catch (err) {
        return { ok: false, models: [], reason: err?.message || 'dom_read_error' };
    }
}

/**
 * 判断本次结果是否属于「已登录态静默降级为访客目录」
 * @param {string} source
 * @param {object} context
 * @returns {boolean}
 */
function isSilentChatglmVisitorDowngrade(source, context) {
    if (context?.allowVisitorDowngrade === true) return false;
    if (!isChatglmAuthenticatedSource(context?.previousSource)) return false;
    return typeof source === 'string' && (source.startsWith('page-guest:') || source.startsWith('public:'));
}

/**
 * 使用外部 fetchImpl 拉取 JSON（仅用于未登录公开回退或单元测试）
 * @param {string} url
 * @param {Function} fetchImpl
 * @param {number} timeoutMs
 */
async function fetchJsonWithTimeout(url, fetchImpl, timeoutMs) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
        const res = await fetchImpl(url, {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                'User-Agent': 'Mozilla/5.0'
            },
            ...(controller ? { signal: controller.signal } : {})
        });
        if (!res || !res.ok) {
            return { ok: false, reason: `http_${res?.status || 'error'}` };
        }
        const payload = await res.json();
        return { ok: true, payload };
    } catch (err) {
        const isAbort = err?.name === 'AbortError' || /abort|timeout/i.test(String(err?.message || ''));
        return { ok: false, reason: isAbort ? 'timeout' : (err?.message || 'network_error') };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/**
 * 拉取并解析 ChatGLM 动态模型目录
 * 优先级：
 * 1) 页面被动捕获的 `available_models_v2` 响应（必要时在空闲且 force=true 时执行单次可控 reload 捕获）；
 * 2) 页面 DOM 模型菜单读取兜底；
 * 3) 仅在确认未登录且无历史登录目录时允许 `fetchImpl` 公开回退。
 * @param {object} [context={}]
 * @returns {Promise<{ ok: boolean, models: object[], source?: string, reason?: string, stats?: object }>}
 */
export async function fetchChatglmModels(context = {}) {
    const timeoutMs = Number.isInteger(context.timeoutMs) && context.timeoutMs >= 500
        ? context.timeoutMs
        : 8000;
    const meta = context.meta || {};
    const page = context.page || null;
    const hadAuthSource = isChatglmAuthenticatedSource(context.previousSource);

    let lastReason = 'catalog_unavailable';
    let pageOnOrigin = false;

    if (page && !(typeof page.isClosed === 'function' && page.isClosed())) {
        attachChatglmPageListener(page);

        let currentUrl = '';
        try {
            currentUrl = typeof page.url === 'function' ? String(page.url() || '') : '';
        } catch {
            currentUrl = '';
        }

        pageOnOrigin = currentUrl.startsWith(CHATGLM_ORIGIN);
        const cache = getOrCreatePageCache(page);

        // 若显式要求强制刷新且缓存缺失或已陈旧(>5s)，允许空闲页面执行单次 reload 由官方前端重新发签名请求
        const cacheAgeMs = cache.modelsCapturedAt > 0 ? (Date.now() - cache.modelsCapturedAt) : Infinity;
        const shouldReload = pageOnOrigin
            && context.allowReload === true
            && (!Array.isArray(cache.models) || cache.models.length === 0 || cacheAgeMs > 5000)
            && typeof page.reload === 'function'
            && typeof page.waitForResponse === 'function';

        if (shouldReload) {
            const waitResp = page.waitForResponse(
                (resp) => isChatglmAvailableModelsUrl(resp?.url?.()) && resp?.status?.() === 200,
                { timeout: Math.min(timeoutMs, 8000) }
            ).catch(() => null);

            await page.reload({ waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 10000) }).catch(() => { });
            const freshResp = await waitResp;
            if (freshResp) {
                try {
                    const freshJson = typeof freshResp.json === 'function'
                        ? await freshResp.json()
                        : (typeof freshResp.text === 'function' ? JSON.parse(await freshResp.text()) : null);
                    const freshParsed = parseChatglmModelsPayload(freshJson);
                    if (freshParsed.ok) {
                        cache.models = freshParsed.models;
                        cache.stats = freshParsed.stats;
                        cache.modelsCapturedAt = Date.now();
                    }
                } catch { /* ignore */ }
            }
        }

        // 1. 优先使用页面被动捕获的 available_models_v2 目录
        if (Array.isArray(cache.models) && cache.models.length > 0) {
            const authed = typeof cache.isAuthenticated === 'boolean'
                ? cache.isAuthenticated
                : await isChatglmPageAuthenticated(page);
            const source = authed ? 'page-auth:available_models_v2' : 'page-guest:available_models_v2';

            if (isSilentChatglmVisitorDowngrade(source, context)) {
                logger.warn('适配器', `ChatGLM 页面模型目录疑似降级为访客态 (${source})，拒绝覆盖已登录目录`, meta);
                return { ok: false, models: [], reason: 'visitor_downgrade_detected', stats: cache.stats || undefined };
            }

            logger.debug('适配器', `ChatGLM 被动捕获模型目录成功 (${source}, active=${cache.models.length})`, meta);
            return {
                ok: true,
                models: cache.models.map(m => ({ ...m, reasoningEfforts: [...m.reasoningEfforts], effortLabels: { ...m.effortLabels } })),
                source,
                stats: cache.stats || undefined
            };
        }

        // 2. 次级兜底：尝试从当前页面 DOM 读取模型菜单
        if (pageOnOrigin) {
            const domRes = await readChatglmModelsFromDom(page);
            if (domRes.ok && domRes.models.length > 0) {
                const authed = await isChatglmPageAuthenticated(page);
                const source = authed ? 'page-auth:dom' : 'page-guest:dom';
                if (isSilentChatglmVisitorDowngrade(source, context)) {
                    return { ok: false, models: [], reason: 'visitor_downgrade_detected' };
                }
                logger.debug('适配器', `ChatGLM DOM 兜底读取模型目录成功 (${source}, active=${domRes.models.length})`, meta);
                return { ok: true, models: domRes.models, source };
            }
            lastReason = domRes.reason || 'page_capture_empty';
        } else {
            lastReason = 'page_not_on_chatglm_origin';
        }
    }

    // 此前为已登录目录或页面已在 chatglm.cn 但未能捕获时，严禁降级公开接口覆盖已登录目录
    if ((hadAuthSource || pageOnOrigin) && context.allowPublicFallbackWhenPageFails !== true) {
        return {
            ok: false,
            models: [],
            reason: hadAuthSource ? 'authenticated_page_unavailable' : lastReason
        };
    }

    // 3. 仅在未登录且显式提供了 fetchImpl 时尝试公开回退（无签名实盘接口会返回 400，从而安全保留兜底目录）
    if (typeof context.fetchImpl === 'function') {
        const httpRes = await fetchJsonWithTimeout(CHATGLM_MODELS_API_URL, context.fetchImpl, timeoutMs);
        if (!httpRes.ok) {
            return { ok: false, models: [], reason: httpRes.reason || lastReason };
        }
        const parsed = parseChatglmModelsPayload(httpRes.payload);
        if (parsed.ok) {
            return {
                ok: true,
                models: parsed.models,
                source: 'public:available_models_v2',
                stats: parsed.stats
            };
        }
        return { ok: false, models: [], reason: parsed.reason || 'invalid_public_catalog' };
    }

    return { ok: false, models: [], reason: lastReason };
}
