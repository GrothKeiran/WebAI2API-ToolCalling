/**
 * @fileoverview Qwen 官方网页 (https://chat.qwen.ai/) 文本生成适配器
 * @description
 * - 动态模型目录：通过 GET /api/v2/models（优先页内同源登录态，带完整前端协商头，按 Worker 作用域隔离）自动同步，
 *   并为支持思考的基础模型自动派生 `<modelId>-thinking` 思考变体（显式 `capabilities.thinking === false` 绝不派生）；
 * - 模型选择：支持主下拉列表精确匹配，未命中时悬停/点击 `.wms-more-entry` 展开二级菜单 `.wms-popup--secondary` 并校验最终选中模型；
 * - 双重禁用内置工具：所有 Qwen 文本请求均先通过页面 `+` 菜单关闭账号级「工具」总开关（校验设置更新成功且全部 `tools_enabled` 为 `false`，幂等不重复写入），
 *   并在精确匹配且 fail-closed 的 `page.route` 拦截器中强制关闭 `feature_config.auto_search`、同步 `thinking_enabled` / `thinking_mode` / `auto_thinking` 与 `chat_type = "t2t"`（绝不改写消息正文）；
 * - 聊天协议：基于 2026-12-18 实测 POST /api/v2/chat/completions?chat_id=... SSE 流解析，
 *   支持 `thinking_summary`（`extra.summary_thought.content[]`）与 `answer` 阶段严格分离；
 * - DOM 兜底：仅在 SSE 确认正常完成且正文为空时触发，严格基于发送前基线隔离历史消息、用户消息、
 *   右侧思考面板（`.qwen-chat-thinking-and-sources`）与年龄/登录弹窗。
 */

import {
    sleep,
    humanType,
    safeClick,
    safeHover,
    getRealViewport,
    getVisibleClickRect,
    resetPageInteractionState,
    markPageInteractionPoisoned,
    runWithTimeout,
    trackInFlightPageOperation,
    waitForInFlightPageOperations
} from '../engine/utils.js';
import {
    normalizePageError,
    gotoWithCheck,
    isPageAuthLocked
} from '../utils/index.js';
import { createAbortableResponseWaiter } from '../utils/responseWaiter.js';
import {
    createClientAbortError,
    createClientAbortResult,
    isClientAbortError,
    throwIfAborted,
    waitWithSignal
} from '../../utils/abort.js';
import { TIMEOUTS } from '../../utils/constants.js';
import { logger } from '../../utils/logger.js';
import {
    QWEN_ORIGIN,
    QWEN_FALLBACK_MODELS,
    fetchQwenModels
} from '../catalog/qwen.js';
import {
    parseQwenSseBody,
    materializeQwenResponse
} from '../catalog/qwenSseParser.js';
import { registry } from '../registry.js';

const TARGET_URL = `${QWEN_ORIGIN}/`;
const KNOWN_SEARCH_FEATURE_KEYS = ['web_search', 'search_enabled', 'auto_search', 'enable_search', 'mcp_enabled'];

/**
 * 聊天输入框候选选择器（严格按优先级，严禁逗号拼接传给 page.$ 盲取首个 textarea）
 */
export const QWEN_INPUT_SELECTORS = Object.freeze([
    'textarea.message-input-textarea',
    'textarea#chat-input',
    '.message-input-editor textarea',
    '.message-input-container-area textarea'
]);

/**
 * 发送按钮候选选择器（严格按优先级，且仅接受可见未禁用实例）
 */
export const QWEN_SEND_BUTTON_SELECTORS = Object.freeze([
    'button.send-button',
    'div.chat-prompt-send-button button:not(.stop-button)',
    'button[aria-label="Send" i]',
    'button[aria-label="发送"]',
    '.message-input-container-area button[type="submit"]'
]);

/**
 * Qwen 流式生成期间「停止生成」按钮精确选择器（来自 chat.qwen.ai 线上主包 qL 组件：
 * 停止态渲染为 div.chat-prompt-send-button > button.stop-button 含 .icon-stop，与 send-button/.icon-send 完全分离）
 */
export const QWEN_STOP_BUTTON_SELECTORS = Object.freeze([
    'div.chat-prompt-send-button button.stop-button:not(.disabled):not([disabled])',
    'button.stop-button:not(.disabled):not([disabled])',
    'div.chat-prompt-send-button button:has(.icon-stop):not(.send-button):not([disabled])'
]);

/**
 * 实测 Qwen 登录态内置工具开关提交的最小必需关闭键集合（来自 /api/v2/configs/setting-config）
 */
export const QWEN_KNOWN_NATIVE_TOOL_KEYS = Object.freeze([
    'web_extractor',
    'web_search_image',
    'web_search',
    'image_gen_tool',
    'code_interpreter',
    'history_retriever',
    'image_edit_tool',
    'bio',
    'image_zoom_in_tool'
]);

/**
 * 精确判断 URL 是否属于 Qwen 官方聊天补全端点（允许任意 query 参数）
 * @param {string|URL} url
 * @returns {boolean}
 */
export function isQwenChatCompletionUrl(url) {
    const href = typeof url === 'string' ? url : (url?.href || '');
    if (!href) return false;
    try {
        const parsed = new URL(href);
        if (parsed.origin !== QWEN_ORIGIN) return false;
        return parsed.pathname === '/api/v2/chat/completions' || parsed.pathname === '/api/chat/completions';
    } catch {
        return false;
    }
}

/**
 * 精确判断 URL 是否属于 Qwen 账号设置更新接口
 * @param {string|URL} url
 * @returns {boolean}
 */
export function isQwenSettingsUpdateUrl(url) {
    const href = typeof url === 'string' ? url : (url?.href || '');
    if (!href) return false;
    try {
        const parsed = new URL(href);
        if (parsed.origin !== QWEN_ORIGIN) return false;
        return parsed.pathname === '/api/v2/users/user/settings/update' || parsed.pathname === '/api/v2/users/user/settings';
    } catch {
        return false;
    }
}

/**
 * 模型触发器候选选择器（兼容桌面端 .wms-trigger 与窄视口移动端 .mms-trigger 及中英文按钮）
 */
export const QWEN_MODEL_TRIGGER_SELECTORS = Object.freeze([
    'div.wms-trigger[role="button"]',
    'div.wms-trigger',
    'div.mms-trigger[role="button"]',
    'div.mms-trigger',
    'button[aria-label*="Select Model" i]',
    'button[aria-label*="Models" i]',
    'button[aria-label*="模型"]'
]);

const QWEN_MODEL_POPUP_SELECTORS = Object.freeze([
    '.wms-popup',
    '.wms-popup--secondary',
    '.mms-popup',
    '.mms-drawer',
    '.mms-sheet'
]);

const QWEN_DROPDOWN_POPUP_SELECTORS = Object.freeze([
    '.qwen-chat-v2-dropdown-menu-popup'
]);

const QWEN_MODE_OPEN_SELECTORS = Object.freeze([
    '.mode-select-open',
    '[aria-label="Select Mode" i]',
    '[aria-label="选择模式"]',
    'button[aria-label*="选择模式"]'
]);

const QWEN_CONTROL_CLICK_TIMEOUT_MS = 9000;
const QWEN_CONTROL_CURSOR_SPEED = 55;
const QWEN_MODEL_TRIGGER_WAIT_MS = 4500;

/**
 * 归一化模型显示文本用于精确主名称比对（避免 Max / Plus 子串误匹配）
 * - 优先提取非空主行（若首行仅为"模型"/"Select Model"/"Models"等界面前缀则取下一行）；
 * - 去除界面前缀（如"模型 "、"Select Model:"、"Models "）与尾部空格分隔角标（如 New / Beta / Preview / 免费 / ▾）；
 * - 禁止宽泛子串匹配，保留完整模型名边界（例如 Qwen3.8-Max 绝不误命中 Qwen4-Max）。
 * @param {string} raw
 * @returns {string}
 */
export function normalizeModelLabel(raw) {
    const lines = String(raw || '')
        .split(/\r?\n/)
        .map(line => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    if (lines.length === 0) return '';

    let primary = lines[0];
    if (/^(?:模型|select\s+models?|models?)\s*[:：]?$/i.test(primary) && lines.length > 1) {
        primary = lines[1];
    }

    primary = primary.replace(/^(?:模型|select\s+models?|models?)\s*[:：]?\s*/i, '');
    // 仅剥离尾部以空白分隔的界面角标/下拉符号，不破坏连字符模型名本身
    let prev = '';
    while (primary !== prev) {
        prev = primary;
        primary = primary.replace(/\s+(?:new|beta|preview|alpha|free|新|推荐|限免|免费|▾|▼|⌄|v)$/i, '').trim();
    }

    return primary.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 将基础模型目录展开为「快速（默认）」与「深度思考（-thinking）」模型项
 * - 显式 `capabilities.thinking === false` 优先级高于 `autoThinking`，绝不错误派生 `-thinking`
 * @param {object[]} baseModels
 * @returns {object[]}
 */
export function expandQwenAdapterModels(baseModels) {
    if (!Array.isArray(baseModels)) return [];
    const expanded = [];
    const seen = new Set();

    for (const base of baseModels) {
        if (!base || typeof base.id !== 'string' || !base.id.trim()) continue;
        const baseId = base.id.trim();
        const explicitThinkingDisabled = base.capabilities?.thinking === false;
        const supportsThinking = !explicitThinkingDisabled
            && Boolean(base.thinking || base.capabilities?.thinking || base.autoThinking);

        if (!seen.has(baseId)) {
            seen.add(baseId);
            expanded.push({
                ...base,
                id: baseId,
                codeName: base.codeName || baseId,
                displayName: base.displayName || baseId,
                imagePolicy: 'forbidden',
                type: 'text',
                thinking: false,
                search: false
            });
        }

        if (supportsThinking) {
            const thinkingId = `${baseId}-thinking`;
            if (!seen.has(thinkingId)) {
                seen.add(thinkingId);
                expanded.push({
                    ...base,
                    id: thinkingId,
                    codeName: base.codeName || baseId,
                    displayName: base.displayName || baseId,
                    imagePolicy: 'forbidden',
                    type: 'text',
                    thinking: true,
                    search: false
                });
            }
        }
    }

    return expanded;
}

/**
 * 纯函数：改写 Qwen /api/v2/chat/completions POST 请求体
 * - 不原地修改入参对象（深拷贝返回）；
 * - 所有 Qwen 请求默认强制禁搜（disableWebTools 默认为 true，不再依赖 meta.disableWebTools）；
 * - 按照实测协议同步 thinking_enabled / thinking_mode / auto_thinking / auto_search / chat_type / sub_chat_type / extra.meta.subChatType；
 * - 保留 output_schema 等无关协议字段，不凭空注入未确认字段；
 * - 严禁改写 messages[].content（保护用户正文与 XML Tool Calling 提示词）。
 * @param {any} payload
 * @param {object} [options={}]
 * @param {string} [options.codeName] - 目标底层模型 ID（如 qwen4-max / qwen3.7-plus）
 * @param {boolean} [options.thinking] - 是否开启思考模式
 * @param {boolean} [options.disableWebTools=true] - 强制关闭网页搜索与内置工具（默认 true）
 * @returns {{ modified: boolean, payload: any }}
 */
export function rewriteQwenRequestPayload(payload, options = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { modified: false, payload };
    }

    const { codeName, thinking, disableWebTools = true } = options;
    const cloned = structuredClone(payload);
    let modified = false;

    if (typeof codeName === 'string' && codeName.trim()) {
        const targetModel = codeName.trim();
        if (typeof cloned.model === 'string' && cloned.model !== targetModel) {
            cloned.model = targetModel;
            modified = true;
        }
    }

    if (disableWebTools) {
        if (typeof cloned.chat_type === 'string' && cloned.chat_type !== 't2t') {
            cloned.chat_type = 't2t';
            modified = true;
        }
        if (Array.isArray(cloned.mcp) && cloned.mcp.length > 0) {
            cloned.mcp = [];
            modified = true;
        }
        if (Array.isArray(cloned.tools) && cloned.tools.length > 0) {
            cloned.tools = [];
            modified = true;
        }
    }

    if (Array.isArray(cloned.messages)) {
        for (const msg of cloned.messages) {
            if (!msg || typeof msg !== 'object') continue;

            if (typeof codeName === 'string' && codeName.trim() && Array.isArray(msg.models)) {
                const targetModel = codeName.trim();
                if (msg.models.length !== 1 || msg.models[0] !== targetModel) {
                    msg.models = [targetModel];
                    modified = true;
                }
            }

            if (typeof thinking === 'boolean' && msg.feature_config && typeof msg.feature_config === 'object') {
                if (typeof msg.feature_config.thinking_enabled === 'boolean' && msg.feature_config.thinking_enabled !== thinking) {
                    msg.feature_config.thinking_enabled = thinking;
                    modified = true;
                }
                const desiredThinkingMode = thinking ? 'Thinking' : 'Fast';
                if (typeof msg.feature_config.thinking_mode === 'string' && msg.feature_config.thinking_mode !== desiredThinkingMode) {
                    msg.feature_config.thinking_mode = desiredThinkingMode;
                    modified = true;
                }
                if (typeof msg.feature_config.auto_thinking === 'boolean' && msg.feature_config.auto_thinking !== false) {
                    msg.feature_config.auto_thinking = false;
                    modified = true;
                }
            }

            if (disableWebTools) {
                if (typeof msg.chat_type === 'string' && msg.chat_type !== 't2t') {
                    msg.chat_type = 't2t';
                    modified = true;
                }
                if (typeof msg.sub_chat_type === 'string' && msg.sub_chat_type !== 't2t') {
                    msg.sub_chat_type = 't2t';
                    modified = true;
                }
                if (msg.feature_config && typeof msg.feature_config === 'object') {
                    // auto_search 为实测默认开启的关键搜索字段：只要存在 feature_config 就必须强制设为 false
                    if (msg.feature_config.auto_search !== false) {
                        msg.feature_config.auto_search = false;
                        modified = true;
                    }
                    for (const key of KNOWN_SEARCH_FEATURE_KEYS) {
                        if (key === 'auto_search') continue;
                        if (typeof msg.feature_config[key] === 'boolean' && msg.feature_config[key] !== false) {
                            msg.feature_config[key] = false;
                            modified = true;
                        }
                    }
                }
                if (msg.extra && typeof msg.extra === 'object') {
                    if (msg.extra.meta && typeof msg.extra.meta === 'object' && typeof msg.extra.meta.subChatType === 'string' && msg.extra.meta.subChatType !== 't2t') {
                        msg.extra.meta.subChatType = 't2t';
                        modified = true;
                    }
                    if (Array.isArray(msg.extra.mcp) && msg.extra.mcp.length > 0) {
                        msg.extra.mcp = [];
                        modified = true;
                    }
                }
            }
        }
    }

    return { modified, payload: modified ? cloned : payload };
}

/**
 * 校验改写后的 Qwen 聊天请求体满足强制禁搜与基本协议要求（fail-closed 守卫）
 * @param {any} payload
 * @returns {{ ok: boolean, reason?: string }}
 */
export function verifyQwenRequestSafeForSend(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, reason: 'invalid_json_object' };
    }
    if (typeof payload.chat_type === 'string' && payload.chat_type !== 't2t') {
        return { ok: false, reason: 'chat_type_not_t2t' };
    }
    if (Array.isArray(payload.mcp) && payload.mcp.length > 0) {
        return { ok: false, reason: 'mcp_not_empty' };
    }
    if (Array.isArray(payload.tools) && payload.tools.length > 0) {
        return { ok: false, reason: 'native_tools_not_empty' };
    }
    if (Array.isArray(payload.messages)) {
        for (const msg of payload.messages) {
            if (!msg || typeof msg !== 'object') continue;
            if (typeof msg.chat_type === 'string' && msg.chat_type !== 't2t') {
                return { ok: false, reason: 'message_chat_type_not_t2t' };
            }
            if (typeof msg.sub_chat_type === 'string' && msg.sub_chat_type !== 't2t') {
                return { ok: false, reason: 'message_sub_chat_type_not_t2t' };
            }
            if (msg.extra?.meta?.subChatType && msg.extra.meta.subChatType !== 't2t') {
                return { ok: false, reason: 'message_extra_subChatType_not_t2t' };
            }
            if (msg.feature_config && typeof msg.feature_config === 'object') {
                if (msg.feature_config.auto_search === true) {
                    return { ok: false, reason: 'auto_search_still_enabled' };
                }
                for (const key of KNOWN_SEARCH_FEATURE_KEYS) {
                    if (msg.feature_config[key] === true) {
                        return { ok: false, reason: `${key}_still_enabled` };
                    }
                }
            }
        }
    }
    return { ok: true };
}

/**
 * 轻量检测 Qwen 页面当前是否处于已登录态（仅返回布尔值，绝不导出任何 token/Cookie）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<boolean>}
 */
export async function isQwenPageAuthenticated(page) {
    if (!page || typeof page.evaluate !== 'function') return false;
    if (typeof page.isClosed === 'function' && page.isClosed()) return false;
    try {
        const currentUrl = typeof page.url === 'function' ? String(page.url() || '') : '';
        if (currentUrl && !currentUrl.startsWith(QWEN_ORIGIN)) return false;
        const authed = await page.evaluate(() => {
            try {
                if (typeof window === 'undefined' || !window.localStorage) return false;
                const direct = window.localStorage.getItem('token');
                if (typeof direct === 'string' && direct.trim().length > 0) return true;
                const rawState = window.localStorage.getItem('qwen_access_token_state');
                if (rawState) {
                    const parsed = JSON.parse(rawState);
                    if (typeof parsed?.token === 'string' && parsed.token.trim().length > 0) return true;
                }
            } catch { /* ignore */ }
            return false;
        });
        return authed === true;
    } catch {
        return false;
    }
}

/**
 * 动态同步 Qwen 模型列表（自动派生快速与 -thinking 变体）
 * @param {object} [context={}]
 * @returns {Promise<{ ok: boolean, models: object[], source?: string, reason?: string }>}
 */
export async function syncModels(context = {}) {
    const res = await fetchQwenModels(context);
    if (!res.ok) {
        return res;
    }
    return {
        ...res,
        models: expandQwenAdapterModels(res.models)
    };
}

/**
 * 检测页面是否存在阻塞发送的年龄验证 / 登录弹窗（绝不自动绕过或提交年龄）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<string|null>} 阻塞原因文案，无阻塞返回 null
 */
export async function detectQwenBlockingDialog(page, options = {}) {
    if (!page || typeof page.evaluate !== 'function') return null;
    const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(100, options.timeoutMs) : 2000;
    try {
        const result = await runWithTimeout(
            () => page.evaluate(() => {
                const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .age-confirmation-mobile-wheel'));
                for (const d of dialogs) {
                    const text = (d.innerText || d.textContent || '').trim();
                    if (!text) continue;
                    if (/请确认你的年龄|出生于哪一年|confirm your age|year were you born/i.test(text)) {
                        return 'AGE_VERIFICATION';
                    }
                    if (/登录以继续|请先登录|sign in to continue|log in to continue/i.test(text)) {
                        return 'LOGIN_REQUIRED';
                    }
                    if (/验证码|人机验证|captcha|verify you are human/i.test(text)) {
                        return 'CAPTCHA_REQUIRED';
                    }
                }
                return null;
            }),
            timeoutMs,
            'CLICK_TIMEOUT(blocking_dialog)'
        );

        if (result === 'AGE_VERIFICATION') {
            return 'Qwen 页面触发年龄确认弹窗，请先在虚拟显示器中完成登录或年龄确认';
        }
        if (result === 'LOGIN_REQUIRED') {
            return 'Qwen 页面需要登录，请先在虚拟显示器中完成账号登录';
        }
        if (result === 'CAPTCHA_REQUIRED') {
            return 'Qwen 页面触发人机验证，请先在虚拟显示器中手动完成验证';
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * 读取模型选项的规范化主标题（优先桌面 .wms-list__name-text 与移动 .mms-list__name-text，避免描述文本干扰精确匹配）
 * @param {import('playwright-core').Locator} opt
 * @returns {Promise<string>}
 */
async function readOptionModelTitle(opt) {
    if (typeof opt.locator === 'function') {
        for (const nameSel of ['.wms-list__name-text', '.mms-list__name-text']) {
            const nameNode = opt.locator(nameSel).first();
            if (await nameNode.count().catch(() => 0) > 0) {
                const nameText = await nameNode.innerText().catch(() => '');
                if (nameText && nameText.trim()) {
                    return normalizeModelLabel(nameText);
                }
            }
        }
    }
    const raw = await opt.innerText().catch(() => '');
    const firstLine = String(raw || '').split(/\r?\n/)[0] || '';
    return normalizeModelLabel(firstLine);
}

/**
 * 判断元素是否可见（兼容不实现 isVisible 的轻量 mock locator）
 * @param {import('playwright-core').Locator} loc
 * @returns {Promise<boolean>}
 */
async function isLocatorVisibleSafe(loc) {
    if (!loc) return false;
    if (typeof loc.isVisible === 'function') {
        return await runWithTimeout(() => loc.isVisible(), 1200, 'CLICK_TIMEOUT(locator_visible)').catch(() => false);
    }
    return true;
}

/**
 * 判断元素是否真正可见且具备有效点击盒模型（严格排除 display:none / 0x0 隐藏节点）
 * @param {import('playwright-core').Locator} loc
 * @returns {Promise<boolean>}
 */
async function isLocatorClickableVisible(loc) {
    if (!loc) return false;
    if (typeof loc.isVisible === 'function') {
        const visible = await runWithTimeout(() => loc.isVisible(), 1200, 'CLICK_TIMEOUT(locator_visible)').catch(() => false);
        if (!visible) return false;
    }
    if (typeof loc.boundingBox === 'function') {
        const box = await runWithTimeout(() => loc.boundingBox({ timeout: 1000 }), 1400, 'CLICK_TIMEOUT(locator_box)').catch(() => null);
        if (!box || !(box.width > 0 && box.height > 0)) {
            return false;
        }
    }
    return true;
}

/**
 * 枚举某 locator 对应的全部候选节点（兼容轻量 mock 的 .first() 与真实 Playwright 的 .count()/.nth()）
 * @param {import('playwright-core').Locator} group
 * @param {number} [maxItems=12]
 * @returns {Promise<Array<import('playwright-core').Locator>>}
 */
async function enumerateLocatorCandidates(group, maxItems = 12) {
    if (!group) return [];
    if (typeof group.count === 'function' && typeof group.nth === 'function') {
        const total = await runWithTimeout(() => group.count(), 1200, 'CLICK_TIMEOUT(locator_count)').catch(() => 0);
        const items = [];
        for (let i = 0; i < Math.min(total, maxItems); i++) {
            items.push(group.nth(i));
        }
        return items;
    }
    if (typeof group.first === 'function') {
        const first = group.first();
        if (first && (await runWithTimeout(() => first.count?.(), 1200, 'CLICK_TIMEOUT(locator_count)').catch(() => 0)) > 0) {
            return [first];
        }
    }
    return [];
}

/**
 * 在候选选择器列表中定位第一个真正可见且可点击的节点（严禁不经可见性过滤直接 .first()）
 * @param {import('playwright-core').Page} page
 * @param {readonly string[]} selectors
 * @returns {Promise<import('playwright-core').Locator|null>}
 */
export async function findVisibleQwenControl(page, selectors) {
    if (!page || typeof page.locator !== 'function') return null;
    for (const sel of selectors) {
        const group = page.locator(sel);
        const candidates = await enumerateLocatorCandidates(group);
        for (const cand of candidates) {
            if (await isLocatorClickableVisible(cand)) {
                return cand;
            }
        }
    }
    return null;
}

/**
 * 等待预期控件状态成立（短间隔轮询）
 * @param {() => Promise<boolean>} checkFn
 * @param {number} [timeoutMs=1200]
 * @param {number} [intervalMs=100]
 * @returns {Promise<boolean>}
 */
export async function waitForQwenControlState(checkFn, timeoutMs = 1200, intervalMs = 100, signal = null) {
    if (typeof checkFn !== 'function') return true;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
        throwIfAborted(signal);
        try {
            if (await checkFn()) return true;
        } catch (err) {
            if (isClientAbortError(err, signal)) throw err;
            // ignore transient poll errors
        }
        if (Date.now() >= deadline) return false;
        await sleep(intervalMs, intervalMs + 40, signal);
    }
}

/**
 * 检测页面上是否存在任一可见弹窗/浮层
 * @param {import('playwright-core').Page} page
 * @param {readonly string[]} selectors
 * @returns {Promise<boolean>}
 */
async function hasVisibleQwenPopup(page, selectors) {
    return Boolean(await findVisibleQwenControl(page, selectors));
}

/**
 * 测量并确保目标控件位于真实视口与最近可滚动容器（如 .qwen-chat-v2-dropdown-menu-popup-scroll）可视区内
 * @param {import('playwright-core').Page} page
 * @param {import('playwright-core').Locator} locator
 * @param {object} [options={}]
 * @returns {Promise<{ inView: boolean, scrolled: boolean, occluded?: boolean, hitTag?: string|null, hitClass?: string }>}
 */
export async function ensureQwenControlInView(page, locator, options = {}) {
    if (!locator) return { inView: false, scrolled: false };
    const timeoutMs = Number.isFinite(options.timeout) ? options.timeout : 2200;

    const inspectDomView = async () => {
        if (typeof locator.evaluate !== 'function') {
            if (typeof locator.boundingBox === 'function') {
                const box = await locator.boundingBox({ timeout: 800 }).catch(() => null);
                if (!box) return { inView: true, skipped: true };
                const vp = await getRealViewport(page);
                return { inView: Boolean(getVisibleClickRect(box, vp)), box };
            }
            return { inView: true, skipped: true };
        }
        try {
            const evalRes = await locator.evaluate((el) => {
                if (!el || typeof el.getBoundingClientRect !== 'function' || typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
                    return { inView: true, skipped: true };
                }
                const r = el.getBoundingClientRect();
                if (!(r.width > 0 && r.height > 0)) {
                    return { inView: false, reason: 'zero_box' };
                }
                let left = Math.max(0, r.left);
                let top = Math.max(0, r.top);
                let right = Math.min(window.innerWidth, r.right);
                let bottom = Math.min(window.innerHeight, r.bottom);

                let cur = el.parentElement;
                while (cur && cur !== document.body && cur !== document.documentElement) {
                    const cs = getComputedStyle(cur);
                    const clipX = /(hidden|scroll|auto|clip)/.test(cs.overflowX || cs.overflow || '');
                    const clipY = /(hidden|scroll|auto|clip)/.test(cs.overflowY || cs.overflow || '');
                    if (clipX || clipY) {
                        const cr = cur.getBoundingClientRect();
                        if (clipX) {
                            left = Math.max(left, cr.left);
                            right = Math.min(right, cr.right);
                        }
                        if (clipY) {
                            top = Math.max(top, cr.top);
                            bottom = Math.min(bottom, cr.bottom);
                        }
                    }
                    cur = cur.parentElement;
                }

                const visW = right - left;
                const visH = bottom - top;
                const fullyInside = visW >= Math.min(r.width * 0.8, 12) && visH >= Math.min(r.height * 0.8, 10);
                if (!fullyInside) {
                    return { inView: false, reason: 'clipped_or_outside' };
                }
                const cx = left + visW / 2;
                const cy = top + visH / 2;
                if (typeof document !== 'undefined' && typeof document.elementFromPoint === 'function') {
                    const hit = document.elementFromPoint(cx, cy);
                    const matched = Boolean(hit && (hit === el || el.contains(hit)));
                    return {
                        inView: true,
                        occluded: !matched,
                        hitTag: hit?.tagName || null,
                        hitClass: typeof hit?.className === 'string' ? hit.className.slice(0, 80) : ''
                    };
                }
                return { inView: true, occluded: false };
            });
            return evalRes && typeof evalRes === 'object' && 'inView' in evalRes
                ? evalRes
                : { inView: true, skipped: true };
        } catch {
            return { inView: true, skipped: true };
        }
    };

    let state = await inspectDomView();
    if (state.inView) {
        return { ...state, scrolled: false };
    }

    let scrolled = false;
    // 1. 优先滚动最近的内部滚动容器（如 .qwen-chat-v2-dropdown-menu-popup-scroll），避免仅滚动外层页面
    if (typeof locator.evaluate === 'function') {
        try {
            const didContainerScroll = await locator.evaluate((el) => {
                if (!el || typeof getComputedStyle !== 'function') return false;
                let changed = false;
                let cur = el.parentElement;
                while (cur && cur !== document.body && cur !== document.documentElement) {
                    const cs = getComputedStyle(cur);
                    if (/(auto|scroll)/.test(cs.overflowY || '') && cur.scrollHeight > cur.clientHeight + 2) {
                        const cr = cur.getBoundingClientRect();
                        const er = el.getBoundingClientRect();
                        if (er.bottom > cr.bottom - 4 || er.top < cr.top + 4) {
                            const delta = (er.top - cr.top) - Math.max(8, (cr.height - er.height) / 2);
                            cur.scrollTop += delta;
                            changed = true;
                        }
                    }
                    cur = cur.parentElement;
                }
                if (typeof el.scrollIntoView === 'function') {
                    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                    changed = true;
                }
                return changed;
            });
            if (didContainerScroll) {
                scrolled = true;
                await sleep(80, 140);
            }
        } catch {
            // ignore
        }
    }

    state = await inspectDomView();
    if (!state.inView && typeof locator.scrollIntoViewIfNeeded === 'function') {
        await locator.scrollIntoViewIfNeeded({ timeout: Math.min(timeoutMs, 1800) }).catch(() => { });
        scrolled = true;
        await sleep(80, 140);
        state = await inspectDomView();
    }

    return { ...state, scrolled };
}

/**
 * 关闭指定浮层集合并真实确认已隐藏（先 Escape，仍未关闭再点可见 trigger，严禁盲发 Escape 后不验证）
 * @param {import('playwright-core').Page} page
 * @param {readonly string[]} popupSelectors
 * @param {object} [options={}]
 * @returns {Promise<{ closed: boolean }>}
 */
async function closeQwenPopups(page, popupSelectors, options = {}) {
    const { toggleTrigger = null, extraOpenCheck = null, alwaysEscape = false, meta = {} } = options;
    const isStillOpen = async () => {
        if (await hasVisibleQwenPopup(page, popupSelectors)) return true;
        if (typeof extraOpenCheck === 'function') {
            try {
                if (await extraOpenCheck()) return true;
            } catch {
                // ignore
            }
        }
        return false;
    };

    const initiallyOpen = await isStillOpen();
    if (!initiallyOpen && !alwaysEscape) {
        return { closed: true };
    }

    await page.keyboard?.press?.('Escape').catch(() => { });
    const closedAfterEsc = await waitForQwenControlState(
        async () => !(await isStillOpen()),
        900,
        90
    );
    if (closedAfterEsc) {
        return { closed: true };
    }

    if (toggleTrigger && await isLocatorClickableVisible(toggleTrigger)) {
        logger.debug('适配器', 'Escape 后浮层仍未收起，尝试点击触发器收起浮层', meta);
        await safeClick(page, toggleTrigger, {
            bias: 'button',
            waitStable: false,
            timeout: 4500,
            cursorSpeed: QWEN_CONTROL_CURSOR_SPEED
        }).catch(() => { });
        const closedAfterToggle = await waitForQwenControlState(
            async () => !(await isStillOpen()),
            900,
            90
        );
        if (closedAfterToggle) {
            return { closed: true };
        }
    }

    await page.keyboard?.press?.('Escape').catch(() => { });
    const closedFinal = await waitForQwenControlState(
        async () => !(await isStillOpen()),
        600,
        90
    );
    return { closed: closedFinal };
}

/**
 * 关闭全部模型菜单浮层（.wms-popup / .wms-popup--secondary / .mms-popup）并验证收起
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @returns {Promise<{ closed: boolean }>}
 */
export async function closeQwenModelMenus(page, options = {}) {
    return await closeQwenPopups(page, QWEN_MODEL_POPUP_SELECTORS, options);
}

/**
 * 关闭模式/思考下拉菜单浮层（.qwen-chat-v2-dropdown-menu-popup）并验证收起
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @returns {Promise<{ closed: boolean }>}
 */
export async function closeQwenModeMenu(page, options = {}) {
    return await closeQwenPopups(page, QWEN_DROPDOWN_POPUP_SELECTORS, options);
}

/**
 * 关闭 Qwen 页面上所有可能遮挡输入框或发送按钮的残留菜单浮层
 * @param {import('playwright-core').Page} page
 * @param {object} [meta={}]
 * @returns {Promise<{ closed: boolean }>}
 */
async function closeAnyQwenOverlays(page, meta = {}) {
    const modelClosed = await closeQwenModelMenus(page, { meta });
    const modeClosed = await closeQwenModeMenu(page, { meta });
    return { closed: modelClosed.closed && modeClosed.closed };
}

/**
 * 在短轮询窗口内等待真正可见的 Qwen 模型触发器挂载完成（避免页面刚渲染出输入框时误判未找到或命中隐藏元素）
 * @param {import('playwright-core').Page} page
 * @param {number} [timeoutMs=4500]
 * @returns {Promise<import('playwright-core').Locator|null>}
 */
export async function waitForVisibleQwenModelTrigger(page, timeoutMs = QWEN_MODEL_TRIGGER_WAIT_MS, signal = null) {
    const budget = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : QWEN_MODEL_TRIGGER_WAIT_MS;
    const deadline = Date.now() + budget;

    while (true) {
        throwIfAborted(signal);
        const visibleTrigger = await findVisibleQwenControl(page, QWEN_MODEL_TRIGGER_SELECTORS);
        if (visibleTrigger) {
            return visibleTrigger;
        }
        if (Date.now() >= deadline) {
            return null;
        }
        await sleep(120, 180, signal);
    }
}

/**
 * 校验模型触发器当前显示的主模型名是否与目标模型集合精确匹配
 * @param {import('playwright-core').Locator} trigger
 * @param {Set<string>|string[]} targetNames
 * @returns {Promise<boolean>}
 */
export async function isQwenModelTriggerMatched(trigger, targetNames) {
    if (!trigger) return false;
    const targetSet = targetNames instanceof Set
        ? targetNames
        : new Set((Array.isArray(targetNames) ? targetNames : [targetNames]).map(normalizeModelLabel).filter(Boolean));
    if (targetSet.size === 0) return false;

    const rawText = await trigger.innerText?.().catch(() => '');
    const normalizedText = normalizeModelLabel(rawText);
    if (normalizedText && targetSet.has(normalizedText)) {
        return true;
    }

    // 窄视口图标/按钮回退读取 aria-label（如 "模型 Qwen4-Max" / "Models Qwen4-Max"）
    if (typeof trigger.getAttribute === 'function') {
        const ariaLabel = await trigger.getAttribute('aria-label').catch(() => '');
        const normalizedAria = normalizeModelLabel(ariaLabel);
        if (normalizedAria && targetSet.has(normalizedAria)) {
            return true;
        }
    }

    return false;
}

/**
 * Qwen 状态驱动的拟人化控件点击：
 * 1) 若传入 verify 且目标状态已满足，直接跳过避免重复点击；
 * 2) 先滚动确保控件进入真实视口与滚动容器可视区；
 * 3) 正常路径优先执行完整拟人轨迹 safeClick（带 elementFromPoint 遮挡校验），并用 verify 验收；
 * 4) 被弹窗遮挡（TARGET_OCCLUDED）时立即失败，严禁穿透弹窗强点；
 * 5) 仅在非遮挡异常且允许降级时记录 WARN 并执行受控降级（对输入框、发送按钮、账号开关严格禁用 DOM 强点）。
 * @param {import('playwright-core').Page} page
 * @param {import('playwright-core').Locator} locator
 * @param {object} [options={}]
 */
export async function clickQwenControl(page, locator, options = {}) {
    const {
        stage = '点击 Qwen 控件',
        bias = 'button',
        timeout = QWEN_CONTROL_CLICK_TIMEOUT_MS,
        cursorSpeed = QWEN_CONTROL_CURSOR_SPEED,
        verify = null,
        verifyTimeoutMs = 900,
        allowNativeFallback = true,
        allowDomFallback = true,
        allowRetryOnUnchanged = false,
        verifyHit = true,
        pathStyle = 'default',
        corridor = null,
        onClickSubmitted = null,
        signal = options.meta?.signal || null,
        meta = {}
    } = options;

    throwIfAborted(signal);

    if (!locator) {
        throw new Error(`[${stage}] 目标控件不存在`);
    }

    if (typeof verify === 'function') {
        try {
            if (await verify()) {
                return { method: 'alreadySatisfied' };
            }
        } catch {
            // ignore pre-check errors
        }
    }

    throwIfAborted(signal);
    const errors = [];
    const viewCheck = await ensureQwenControlInView(page, locator, { timeout: Math.min(timeout, 2500) });
    throwIfAborted(signal);
    if (viewCheck.occluded && verifyHit) {
        const occluder = viewCheck.hitTag
            ? `${viewCheck.hitTag}${viewCheck.hitClass ? `.${viewCheck.hitClass.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}`
            : 'overlay';
        throw new Error(`[${stage}] TARGET_OCCLUDED: 目标被遮挡 (${occluder})`);
    }

    const runHumanizedAttempt = async () => {
        await safeClick(page, locator, {
            bias,
            waitStable: false,
            timeout,
            cursorSpeed,
            verifyHit,
            pathStyle,
            corridor,
            onClickSubmitted,
            signal
        });
        throwIfAborted(signal);
        if (typeof verify !== 'function') {
            return true;
        }
        return await waitForQwenControlState(verify, verifyTimeoutMs, 90, signal);
    };

    // 1. 正常路径：拟人化鼠标移动 + 点击 + 状态验收
    let occludedError = null;
    try {
        const ok = await runHumanizedAttempt();
        if (ok) {
            return { method: 'safeClick' };
        }
        errors.push('safeClick(state_unchanged)');

        // 幂等菜单类控件允许重定位后至多再做一次拟人点击尝试
        if (allowRetryOnUnchanged) {
            throwIfAborted(signal);
            await ensureQwenControlInView(page, locator, { timeout: Math.min(timeout, 2000) });
            const retryOk = await runHumanizedAttempt();
            if (retryOk) {
                return { method: 'safeClick' };
            }
            errors.push('safeClickRetry(state_unchanged)');
        }
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        const msg = String(e?.message || 'safeClick_failed').replace(/\r?\n/g, ' ').slice(0, 140);
        // 超时或异常前若目标状态实际已达成，严禁重复点击
        if (typeof verify === 'function') {
            try {
                if (await verify()) {
                    return { method: 'safeClick' };
                }
            } catch {
                // ignore
            }
        }
        if (/TARGET_OCCLUDED/.test(msg)) {
            occludedError = msg;
        }
        errors.push(`safeClick(${msg})`);
    }

    throwIfAborted(signal);
    if (occludedError) {
        throw new Error(`[${stage}] ${occludedError}`);
    }

    // 2. 受控原生点击降级（必须记录 WARN 与阶段，绝不静默跳过拟人轨迹）
    if (allowNativeFallback && typeof locator.click === 'function') {
        throwIfAborted(signal);
        logger.warn('适配器', `[${stage}] 拟人点击未达成预期状态，执行受控原生点击降级`, { ...meta, stage });
        try {
            await locator.click({ force: true, timeout: Math.min(timeout, 4000) });
            if (typeof verify !== 'function' || await waitForQwenControlState(verify, verifyTimeoutMs, 90, signal)) {
                return { method: 'locatorClick' };
            }
            errors.push('locatorClick(state_unchanged)');
        } catch (e) {
            if (isClientAbortError(e, signal) || signal?.aborted) {
                throw createClientAbortError();
            }
            const msg = String(e?.message || 'locator_click_failed').replace(/\r?\n/g, ' ').slice(0, 120);
            if (typeof verify === 'function') {
                try {
                    if (await verify()) {
                        return { method: 'locatorClick' };
                    }
                } catch {
                    // ignore
                }
            }
            errors.push(`locatorClick(${msg})`);
        }
    }

    // 3. 受控 DOM click 兜底（仅允许非关键控件且确认可见未遮挡时启用，对输入框/发送按钮/工具开关强制禁用）
    if (allowDomFallback) {
        const visibleForDomClick = await isLocatorClickableVisible(locator);
        if (visibleForDomClick) {
            logger.warn('适配器', `[${stage}] 原生点击未完成，执行受控可见 DOM click 降级`, { ...meta, stage });
            if (typeof locator.evaluate === 'function') {
                try {
                    await locator.evaluate((el) => {
                        if (el && typeof el.click === 'function') {
                            el.click();
                        }
                    });
                    if (typeof verify !== 'function' || await waitForQwenControlState(verify, verifyTimeoutMs, 90)) {
                        return { method: 'domClick' };
                    }
                    errors.push('domClick(state_unchanged)');
                } catch (e) {
                    const msg = String(e?.message || 'dom_click_failed').replace(/\r?\n/g, ' ').slice(0, 120);
                    errors.push(`domClick(${msg})`);
                }
            } else if (typeof locator.elementHandle === 'function') {
                try {
                    const handle = await locator.elementHandle({ timeout: Math.min(timeout, 2000) });
                    if (handle && typeof handle.click === 'function') {
                        await handle.click({ force: true, timeout: Math.min(timeout, 3000) });
                        if (typeof verify !== 'function' || await waitForQwenControlState(verify, verifyTimeoutMs, 90)) {
                            return { method: 'handleClick' };
                        }
                        errors.push('handleClick(state_unchanged)');
                    }
                } catch (e) {
                    const msg = String(e?.message || 'handle_click_failed').replace(/\r?\n/g, ' ').slice(0, 120);
                    errors.push(`handleClick(${msg})`);
                }
            }
        } else {
            errors.push('element_not_visible');
        }
    }

    throw new Error(`[${stage}] 点击失败: ${errors.join(' -> ')}`);
}

/**
 * 检测选项节点是否位于悬停二级菜单（.wms-popup--secondary）内部
 * @param {import('playwright-core').Locator} opt
 * @returns {Promise<boolean>}
 */
async function isOptionInsideSecondaryPopup(opt) {
    if (!opt || typeof opt.evaluate !== 'function') return false;
    try {
        const res = await opt.evaluate((node) => ({
            inSecondary: Boolean(node && typeof node.closest === 'function' && node.closest('.wms-popup--secondary'))
        }));
        return res?.inSecondary === true;
    } catch {
        return false;
    }
}

/**
 * 在指定选项列表中按完整模型名精确查找可见匹配项
 * @param {import('playwright-core').Locator} optionsLocator
 * @param {Set<string>} normalizedTargetSet
 * @param {{ excludeSecondary?: boolean }} [options={}]
 * @returns {Promise<import('playwright-core').Locator|null>}
 */
async function findExactVisibleModelOption(optionsLocator, normalizedTargetSet, options = {}) {
    const excludeSecondary = options?.excludeSecondary === true;
    const count = await optionsLocator.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
        const opt = optionsLocator.nth(i);
        if (!(await isLocatorVisibleSafe(opt))) continue;
        if (excludeSecondary && await isOptionInsideSecondaryPopup(opt)) continue;
        const title = await readOptionModelTitle(opt);
        if (title && normalizedTargetSet.has(title)) {
            return opt;
        }
    }
    return null;
}

/**
 * 在桌面主菜单与移动底部菜单选项中按完整模型名查找可见匹配项（明确排除 .wms-popup--secondary 二级悬停菜单项）
 * @param {import('playwright-core').Page} page
 * @param {Set<string>} normalizedTargetSet
 * @returns {Promise<import('playwright-core').Locator|null>}
 */
async function findPrimaryOrMobileModelOption(page, normalizedTargetSet) {
    const desktopOptions = page.locator('div.wms-list__item[role="option"]');
    const desktopMatched = await findExactVisibleModelOption(desktopOptions, normalizedTargetSet, { excludeSecondary: true });
    if (desktopMatched) return desktopMatched;

    const mobileOptions = page.locator('div.mms-list__item[role="option"]');
    return await findExactVisibleModelOption(mobileOptions, normalizedTargetSet);
}

/**
 * 通过页面模型选择器切换目标模型
 * 流程：等待可见触发器（兼容桌面 .wms-trigger 与窄屏 .mms-trigger）-> 已匹配时清理残留弹窗并跳过
 *      -> 拟人点击打开下拉菜单并验证弹出 -> 桌面/移动主菜单精确匹配
 *      -> 未命中时拟人悬停/点击 .wms-more-entry 展开二级菜单 -> 二级菜单精确匹配并点击
 *      -> 重读可见触发器确认切换成功 -> 强制校验模型弹窗完全关闭（fail-closed，绝不遗留遮挡输入框的弹窗）
 * @param {import('playwright-core').Page} page
 * @param {object} modelConfig
 * @param {object} meta
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function selectQwenModel(page, modelConfig, meta = {}) {
    if (!modelConfig) return { ok: true };
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    const targetName = (modelConfig.displayName || modelConfig.codeName || modelConfig.id).trim();
    const targetCode = (modelConfig.codeName || modelConfig.id).trim();
    const normalizedTargetSet = new Set(
        [normalizeModelLabel(targetName), normalizeModelLabel(targetCode)].filter(Boolean)
    );
    const triggerWaitMs = Number.isFinite(meta?.modelTriggerTimeoutMs)
        ? meta.modelTriggerTimeoutMs
        : QWEN_MODEL_TRIGGER_WAIT_MS;
    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : QWEN_CONTROL_CLICK_TIMEOUT_MS;

    let trigger = null;

    const checkSelected = async () => {
        if (trigger && await isQwenModelTriggerMatched(trigger, normalizedTargetSet)) {
            return true;
        }
        const refreshed = await findVisibleQwenControl(page, QWEN_MODEL_TRIGGER_SELECTORS);
        if (refreshed && refreshed !== trigger) {
            return await isQwenModelTriggerMatched(refreshed, normalizedTargetSet);
        }
        return false;
    };

    const hasAnyVisibleModelOptions = async () => {
        if (await findVisibleQwenControl(page, ['div.wms-list__item[role="option"]', 'div.mms-list__item[role="option"]'])) {
            return true;
        }
        return await hasVisibleQwenPopup(page, QWEN_MODEL_POPUP_SELECTORS);
    };

    try {
        // 1. 短窗口轮询等待真正可见的模型触发器（跳过隐藏元素，兼容桌面/移动端中英文按钮）
        trigger = await waitForVisibleQwenModelTrigger(page, triggerWaitMs, signal);
        if (!trigger) {
            return { ok: false, error: `[定位模型选择器] 未找到可见的 Qwen 模型选择器，无法确认目标模型: ${targetName}` };
        }

        // 2. 当前模型已匹配时确保无残留模型弹窗遮挡并跳过切换
        if (await isQwenModelTriggerMatched(trigger, normalizedTargetSet)) {
            const closeRes = await closeQwenModelMenus(page, { toggleTrigger: trigger, meta });
            if (!closeRes.closed) {
                resetPageInteractionState(page);
                return { ok: false, error: '[关闭模型下拉菜单] 当前模型已匹配但残留模型弹窗未能收起，已阻止继续操作' };
            }
            resetPageInteractionState(page, { keepCursorPos: true });
            logger.debug('适配器', `Qwen 当前已选中目标模型: ${targetName}`, meta);
            return { ok: true };
        }

        // 3. 拟人点击打开模型下拉菜单并确认选项/浮层渲染完成
        await clickQwenControl(page, trigger, {
            stage: '打开模型下拉菜单',
            bias: 'button',
            timeout: clickTimeoutMs,
            allowRetryOnUnchanged: true,
            verify: hasAnyVisibleModelOptions,
            verifyTimeoutMs: 1800,
            signal,
            meta
        });

        // 4. 在桌面主菜单与移动菜单可见项中精确匹配
        throwIfAborted(signal);
        let matchedOpt = await findPrimaryOrMobileModelOption(page, normalizedTargetSet);
        let matchedFromSecondary = false;
        let secondaryCorridor = null;

        const measureSecondaryCorridor = async (entryLoc, popupLoc) => {
            if (!entryLoc || !popupLoc) return null;
            if (typeof entryLoc.boundingBox !== 'function' || typeof popupLoc.boundingBox !== 'function') return null;
            try {
                const parentRect = await entryLoc.boundingBox({ timeout: 800 }).catch(() => null);
                const popupRect = await popupLoc.boundingBox({ timeout: 800 }).catch(() => null);
                if (!parentRect || !(parentRect.width > 0 && parentRect.height > 0)) return null;
                if (!popupRect || !(popupRect.width > 0 && popupRect.height > 0)) return null;
                return { parentRect, popupRect };
            } catch {
                return null;
            }
        };

        const openSecondaryAndFindOption = async () => {
            throwIfAborted(signal);
            const moreEntry = page.locator('.wms-more-entry').first();
            if (await moreEntry.count().catch(() => 0) === 0 || !(await isLocatorVisibleSafe(moreEntry))) {
                return { option: null, fromSecondary: false, corridor: null };
            }
            const secondaryPopup = page.locator('.wms-popup--secondary').first();
            let secondaryVisible = (await secondaryPopup.count().catch(() => 0)) > 0
                && await isLocatorVisibleSafe(secondaryPopup);

            // 已展开则不重复点击；未展开时先拟人悬停，仍未展开再点击
            if (!secondaryVisible) {
                if (page?._humanizeCursorMode === true && (page?.cursor || typeof page?.mouse?.move === 'function')) {
                    await safeHover(page, moreEntry, {
                        bias: 'center',
                        timeout: Math.min(clickTimeoutMs, 3500),
                        cursorSpeed: QWEN_CONTROL_CURSOR_SPEED,
                        signal
                    }).catch((err) => {
                        if (isClientAbortError(err, signal)) throw err;
                    });
                    await sleep(220, 350, signal);
                } else if (typeof moreEntry.hover === 'function') {
                    await moreEntry.hover({ timeout: Math.min(clickTimeoutMs, 3000) }).catch(() => { });
                    await sleep(220, 350, signal);
                }

                secondaryVisible = (await secondaryPopup.count().catch(() => 0)) > 0
                    && await isLocatorVisibleSafe(secondaryPopup);

                if (!secondaryVisible) {
                    await clickQwenControl(page, moreEntry, {
                        stage: '展开更多模型',
                        bias: 'button',
                        timeout: clickTimeoutMs,
                        verify: async () => (await secondaryPopup.count().catch(() => 0)) > 0
                            && await isLocatorVisibleSafe(secondaryPopup),
                        verifyTimeoutMs: 2000,
                        signal,
                        meta
                    });
                    if (typeof secondaryPopup.waitFor === 'function') {
                        await secondaryPopup.waitFor({ state: 'visible', timeout: 2000 }).catch(() => { });
                    }
                    secondaryVisible = (await secondaryPopup.count().catch(() => 0)) > 0
                        && await isLocatorVisibleSafe(secondaryPopup);
                }
            }

            if (secondaryVisible) {
                const secondaryOptions = page.locator('.wms-popup--secondary div.wms-list__item[role="option"]');
                const secOpt = await findExactVisibleModelOption(secondaryOptions, normalizedTargetSet);
                if (secOpt) {
                    const corridor = await measureSecondaryCorridor(moreEntry, secondaryPopup);
                    return { option: secOpt, fromSecondary: true, corridor };
                }
            }

            // 兜底在当前全部可见 option 中再次精确匹配（适配无 secondary 包裹类的变更）
            const fallbackOpt = await findPrimaryOrMobileModelOption(page, normalizedTargetSet);
            return { option: fallbackOpt, fromSecondary: false, corridor: null };
        };

        // 5. 主菜单未命中时，展开「展开更多模型」(.wms-more-entry) 二级菜单
        if (!matchedOpt) {
            const secFound = await openSecondaryAndFindOption();
            matchedOpt = secFound.option;
            matchedFromSecondary = secFound.fromSecondary;
            secondaryCorridor = secFound.corridor;
        }

        if (!matchedOpt) {
            await closeQwenModelMenus(page, { toggleTrigger: trigger, meta });
            return { ok: false, error: `[查找目标模型项] Qwen 页面模型列表中未找到目标模型: ${targetName}` };
        }

        logger.info('适配器', `切换 Qwen 模型 -> ${targetName}`, meta);
        if (matchedFromSecondary) {
            // 二级悬停子菜单使用走廊拟人轨迹 + 严格命中复验；若移动途中菜单收起，收起浮层并重新悬停最多恢复一次
            let secClickErr = null;
            let secClicked = false;
            let currentOpt = matchedOpt;
            let currentCorridor = secondaryCorridor;

            for (let attempt = 0; attempt < 2 && !secClicked; attempt++) {
                throwIfAborted(signal);
                if (attempt > 0) {
                    logger.warn('适配器', `Qwen 更多模型二级菜单点击受阻 (${secClickErr?.message || 'submenu_closed'})，收起浮层并重新悬停重试一次...`, meta);
                    const freshTrig = (await findVisibleQwenControl(page, QWEN_MODEL_TRIGGER_SELECTORS)) || trigger;
                    await closeQwenModelMenus(page, { toggleTrigger: freshTrig, meta });
                    await sleep(140, 220, signal);
                    if (await checkSelected()) {
                        secClicked = true;
                        break;
                    }
                    const reopenTrigger = (await findVisibleQwenControl(page, QWEN_MODEL_TRIGGER_SELECTORS)) || trigger;
                    await clickQwenControl(page, reopenTrigger, {
                        stage: '重新打开模型选择器',
                        bias: 'button',
                        timeout: clickTimeoutMs,
                        allowRetryOnUnchanged: true,
                        verify: hasAnyVisibleModelOptions,
                        verifyTimeoutMs: 1800,
                        signal,
                        meta
                    });
                    const reFound = await openSecondaryAndFindOption();
                    if (!reFound.option) {
                        throw new Error(`[查找目标模型项] 重试展开二级菜单后未找到目标模型: ${targetName}`);
                    }
                    currentOpt = reFound.option;
                    currentCorridor = reFound.corridor;
                }

                try {
                    await clickQwenControl(page, currentOpt, {
                        stage: '点击目标模型项',
                        bias: 'button',
                        timeout: clickTimeoutMs,
                        allowNativeFallback: false,
                        allowDomFallback: false,
                        allowRetryOnUnchanged: false,
                        verifyHit: true,
                        pathStyle: 'submenu',
                        corridor: currentCorridor,
                        signal,
                        meta
                    });
                    secClicked = true;
                } catch (err) {
                    if (isClientAbortError(err, signal) || signal?.aborted) {
                        throw createClientAbortError();
                    }
                    secClickErr = err;
                    if (await checkSelected()) {
                        secClicked = true;
                    }
                }
            }

            if (!secClicked && secClickErr) {
                throw secClickErr;
            }
        } else {
            await clickQwenControl(page, matchedOpt, {
                stage: '点击目标模型项',
                bias: 'button',
                timeout: clickTimeoutMs,
                signal,
                meta
            });
        }
        // 等待 React/DOM 完成切模后的重渲染与浮层收起过渡，再重定位最新 trigger（绝不复用旧句柄）
        await sleep(220, 340, signal);

        // 6. 强制校验模型弹窗已彻底关闭，防止 1100x640 等视口下遮挡 `+` 按钮与输入框左半区
        const freshTriggerForClose = (await findVisibleQwenControl(page, QWEN_MODEL_TRIGGER_SELECTORS)) || trigger;
        const closeRes = await closeQwenModelMenus(page, { toggleTrigger: freshTriggerForClose, meta });
        if (!closeRes.closed) {
            resetPageInteractionState(page);
            return { ok: false, error: '[关闭模型下拉菜单] 切换模型后下拉弹窗未能正常收起，已阻止继续操作' };
        }

        // 7. 切模与收起弹窗后重置页面 cursor 状态与 generation，确保后续思考模式/+菜单/输入框/发送保留完整拟人轨迹
        resetPageInteractionState(page);

        // 8. 重新解析当前可见 trigger 确认切换确实生效（绝不静默退回默认模型）
        const selectedOk = await waitForQwenControlState(async () => {
            const refreshed = await findVisibleQwenControl(page, QWEN_MODEL_TRIGGER_SELECTORS);
            if (refreshed && await isQwenModelTriggerMatched(refreshed, normalizedTargetSet)) {
                return true;
            }
            return await checkSelected();
        }, 800, 120, signal);
        if (!selectedOk) {
            const refreshedForDiag = (await findVisibleQwenControl(page, QWEN_MODEL_TRIGGER_SELECTORS)) || trigger;
            const actualAfter = normalizeModelLabel(await refreshedForDiag.innerText?.().catch(() => '')) || 'unknown';
            await closeQwenModelMenus(page, { toggleTrigger: refreshedForDiag, meta });
            resetPageInteractionState(page);
            return { ok: false, error: `[确认模型切换结果] 切换 Qwen 模型后校验不匹配: 期望 ${targetName}，实际为 ${actualAfter}` };
        }

        return { ok: true };
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            resetPageInteractionState(page, { keepCursorPos: true });
            throw createClientAbortError();
        }
        await closeQwenModelMenus(page, { toggleTrigger: trigger, meta }).catch(() => { });
        resetPageInteractionState(page);
        return { ok: false, error: `切换 Qwen 模型失败: ${e.message}` };
    }
}

/**
 * 配置 Qwen 思考模式选择器（.qwen-thinking-selector：快速 Fast / 思考 Thinking）
 * - 移动端窄视口（<=767px）无此控件时安全跳过，仍由请求级拦截器精确改写 thinking_enabled / thinking_mode / auto_thinking；
 * - 选完后校验下拉菜单关闭，绝不遗留遮挡浮层。
 * @param {import('playwright-core').Page} page
 * @param {boolean} thinking
 * @param {object} meta
 */
export async function configureQwenThinkingMode(page, thinking, meta = {}) {
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    const desiredMode = thinking ? 'thinking' : 'fast';
    const labelRegex = thinking ? /思考|Thinking/i : /快速|Fast/i;
    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : QWEN_CONTROL_CLICK_TIMEOUT_MS;

    try {
        const selector = await findVisibleQwenControl(page, ['.qwen-thinking-selector']);
        if (!selector) return;

        const currentMode = ((await selector.getAttribute('data-mode').catch(() => '')) || '').trim().toLowerCase();
        if (currentMode === desiredMode) {
            logger.debug('适配器', `Qwen 思考模式已是目标状态: ${desiredMode}`, meta);
            return;
        }

        const innerTrigger = typeof selector.locator === 'function'
            ? selector.locator('.qwen-chat-v2-dropdown-menu-select').first()
            : null;
        const clickTarget = innerTrigger && (await innerTrigger.count().catch(() => 0)) > 0
            ? innerTrigger
            : selector;

        const menuItem = page.locator('[role="menuitem"].qwen-chat-v2-dropdown-menu-item').filter({ hasText: labelRegex }).first();

        await clickQwenControl(page, clickTarget, {
            stage: '打开思考模式菜单',
            bias: 'button',
            timeout: clickTimeoutMs,
            allowRetryOnUnchanged: true,
            verify: async () => (await menuItem.count().catch(() => 0)) > 0 && await isLocatorVisibleSafe(menuItem),
            verifyTimeoutMs: 1200,
            signal,
            meta
        });

        if (await menuItem.count().catch(() => 0) > 0 && await isLocatorVisibleSafe(menuItem)) {
            logger.info('适配器', `切换 Qwen 思考模式: ${currentMode || 'unknown'} -> ${desiredMode}`, meta);
            await clickQwenControl(page, menuItem, {
                stage: '选择思考模式项',
                bias: 'button',
                timeout: clickTimeoutMs,
                verify: async () => {
                    const updatedMode = ((await selector.getAttribute('data-mode').catch(() => '')) || '').trim().toLowerCase();
                    return updatedMode === desiredMode;
                },
                verifyTimeoutMs: 1000,
                signal,
                meta
            });
        }
        await closeQwenModeMenu(page, { meta });
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        logger.debug('适配器', `调整 Qwen 思考模式异常: ${e.message}`, meta);
        await closeQwenModeMenu(page, { meta }).catch(() => { });
    }
}

/**
 * 关闭输入栏已选的网页模式胶囊（如 网页搜索 / 深入研究 / 网页开发 等）
 * @param {import('playwright-core').Page} page
 * @param {object} [meta={}]
 * @returns {Promise<number>} 关闭的胶囊数
 */
export async function clearQwenSelectedModes(page, meta = {}) {
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    let closedCount = 0;
    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : QWEN_CONTROL_CLICK_TIMEOUT_MS;
    try {
        const closeBtns = page.locator('div.mode-select-current-mode span.mode-select-current-mode-close');
        const count = await closeBtns.count();
        for (let i = 0; i < count; i++) {
            throwIfAborted(signal);
            logger.info('适配器', '关闭 Qwen 输入栏已选网页模式胶囊（如网页搜索/工具）', meta);
            await clickQwenControl(page, closeBtns.first(), {
                stage: '关闭已选网页模式胶囊',
                bias: 'button',
                timeout: clickTimeoutMs,
                signal,
                meta
            });
            closedCount += 1;
            await sleep(150, 260, signal);
        }
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        logger.debug('适配器', `关闭 Qwen 模式胶囊失败: ${e.message}`, meta);
    }
    return closedCount;
}

/**
 * 读取 Qwen 账号设置中已知的全部工具键名（优先从页内 /api/v2/configs/setting-config 读取，回退 9 项实测键）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<string[]>}
 */
async function resolveExpectedQwenToolKeys(page) {
    if (!page || typeof page.evaluate !== 'function') {
        return [...QWEN_KNOWN_NATIVE_TOOL_KEYS];
    }
    try {
        const keys = await page.evaluate(async () => {
            if (typeof fetch !== 'function' || typeof window === 'undefined' || !window.location?.origin?.startsWith('https://chat.qwen.ai')) {
                return null;
            }
            const controller = typeof AbortController === 'function' ? new AbortController() : null;
            const timer = controller ? setTimeout(() => controller.abort(), 3000) : null;
            try {
                const resp = await fetch('/api/v2/configs/setting-config', {
                    method: 'GET',
                    credentials: 'include',
                    headers: { Accept: 'application/json' },
                    ...(controller ? { signal: controller.signal } : {})
                });
                if (!resp.ok) return null;
                const data = await resp.json();
                const toolsMap = data?.data?.tools_enabled;
                if (toolsMap && typeof toolsMap === 'object' && !Array.isArray(toolsMap)) {
                    const names = Object.keys(toolsMap).filter(k => typeof k === 'string' && k.trim());
                    return names.length > 0 ? names : null;
                }
            } catch { /* ignore */ } finally {
                if (timer) clearTimeout(timer);
            }
            return null;
        });
        if (Array.isArray(keys) && keys.length > 0) {
            return keys;
        }
    } catch { /* ignore */ }
    return [...QWEN_KNOWN_NATIVE_TOOL_KEYS];
}

/**
 * 校验页面提交给 `/api/v2/users/user/settings/update` 的 `tools_enabled` 是否已将所有项目关闭
 * @param {any} requestBody
 * @param {string[]} expectedKeys
 * @returns {{ ok: boolean, reason?: string }}
 */
export function verifyQwenToolsUpdatePayload(requestBody, expectedKeys = QWEN_KNOWN_NATIVE_TOOL_KEYS) {
    if (!requestBody || typeof requestBody !== 'object' || Array.isArray(requestBody)) {
        return { ok: false, reason: 'missing_settings_payload' };
    }
    const toolsEnabled = requestBody.tools_enabled;
    if (!toolsEnabled || typeof toolsEnabled !== 'object' || Array.isArray(toolsEnabled)) {
        return { ok: false, reason: 'missing_tools_enabled_object' };
    }

    const entries = Object.entries(toolsEnabled);
    if (entries.length === 0) {
        return { ok: false, reason: 'empty_tools_enabled' };
    }

    // 所有提交的项必须全部为 false
    for (const [k, v] of entries) {
        if (v !== false) {
            return { ok: false, reason: `tool_still_enabled:${k}` };
        }
    }

    // 校验预期工具键均已被显式关闭
    for (const key of expectedKeys) {
        if (toolsEnabled[key] !== false) {
            return { ok: false, reason: `expected_tool_not_disabled:${key}` };
        }
    }

    return { ok: true };
}

/**
 * 通过页面 `+` 菜单确保 Qwen 账号级「工具」总开关处于关闭状态（幂等且 fail-closed）
 * - 已关闭（aria-checked="false"）：不重复点击、不重复写入账号设置；
 * - 访客态禁用（disabled / aria-disabled="true"）：无需修改账号设置，安全放行（后续请求级强制 auto_search=false）；
 * - 登录态开启（aria-checked="true"）：点击关闭 -> 监听正常页面发出的 settings/update 响应 -> 校验全部 tools_enabled 为 false
 *   -> 重读 aria-checked === "false" -> 收起菜单；任意环节失败则阻断发送，防止模型误用内置工具。
 * @param {import('playwright-core').Page} page
 * @param {object} [meta={}]
 * @returns {Promise<{ ok: boolean, alreadyDisabled?: boolean, guestDisabled?: boolean, updated?: boolean, error?: string }>}
 */
export async function ensureQwenToolsDisabled(page, meta = {}) {
    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : QWEN_CONTROL_CLICK_TIMEOUT_MS;
    let modeBtn = null;
    let switchLocRef = null;

    const closeMenuAndVerify = async (alwaysEscape = false) => {
        return await closeQwenModeMenu(page, {
            toggleTrigger: modeBtn,
            alwaysEscape,
            extraOpenCheck: async () => {
                if (!switchLocRef) return false;
                return (await switchLocRef.count().catch(() => 0)) > 0
                    && await isLocatorClickableVisible(switchLocRef);
            },
            meta
        });
    };

    try {
        // 先清理可能遮挡 `+` 按钮的残留模型浮层
        const preOverlayClose = await closeQwenModelMenus(page, { meta });
        if (!preOverlayClose.closed) {
            return { ok: false, error: '[打开模式选择菜单] 残留模型弹窗遮挡模式按钮，无法确认内置工具已关闭' };
        }

        modeBtn = await findVisibleQwenControl(page, QWEN_MODE_OPEN_SELECTORS);

        if (!modeBtn) {
            // 仅当页面已处于登录态却缺失可见模式菜单时 fail-closed；未登录/极简测试页面允许交由请求级强拦截保护
            const authed = await isQwenPageAuthenticated(page);
            if (authed) {
                return { ok: false, error: '[打开模式选择菜单] 未找到可见的 Qwen 模式选择菜单，无法确认内置工具已关闭' };
            }
            return { ok: true, guestDisabled: true };
        }

        const switchLoc = page.locator(
            '.mode-select-tools-right button[role="switch"], [role="menuitem"].mode-select-common-item--control button[role="switch"]'
        ).first();
        switchLocRef = switchLoc;

        // 1. 拟人点击打开 `+` 模式菜单并校验菜单真实可见（存在下拉容器节点时严格要求容器可见，防止 display:none 误判已展开）
        const hasDropdownNodes = (await page.locator('.qwen-chat-v2-dropdown-menu-popup').count().catch(() => 0)) > 0;
        await clickQwenControl(page, modeBtn, {
            stage: '打开模式选择菜单',
            bias: 'button',
            timeout: clickTimeoutMs,
            allowRetryOnUnchanged: true,
            verify: async () => {
                if (await hasVisibleQwenPopup(page, QWEN_DROPDOWN_POPUP_SELECTORS)) {
                    return true;
                }
                if (hasDropdownNodes) {
                    return false;
                }
                return (await switchLoc.count().catch(() => 0)) > 0;
            },
            verifyTimeoutMs: 1400,
            meta
        });

        const switchCount = await switchLoc.count().catch(() => 0);

        if (switchCount === 0) {
            await closeMenuAndVerify(true);
            const authed = await isQwenPageAuthenticated(page);
            if (authed) {
                return { ok: false, error: '未找到 Qwen「工具」总开关，无法确认内置工具已关闭' };
            }
            return { ok: true, guestDisabled: true };
        }

        const ariaChecked = ((await switchLoc.getAttribute('aria-checked').catch(() => '')) || '').trim().toLowerCase();
        const switchAriaDisabled = ((await switchLoc.getAttribute('aria-disabled').catch(() => '')) || '').trim().toLowerCase();
        const switchDisabledAttr = await switchLoc.getAttribute('disabled').catch(() => null);
        const switchIsDisabled = switchAriaDisabled === 'true'
            || switchDisabledAttr !== null
            || (typeof switchLoc.isDisabled === 'function' ? await switchLoc.isDisabled().catch(() => false) : false);

        // 2. 幂等：已处于关闭状态，收起菜单并验证关闭，绝不重复点击或写入设置
        if (ariaChecked === 'false') {
            logger.debug('适配器', 'Qwen 内置「工具」开关已处于关闭状态（幂等跳过）', meta);
            const closedRes = await closeMenuAndVerify(true);
            if (!closedRes.closed) {
                return { ok: false, error: '[关闭模式选择菜单] Qwen 模式菜单未能正常收起，已阻止继续操作' };
            }
            return { ok: true, alreadyDisabled: true };
        }

        // 3. 访客态开关被页面置灰禁用（无账号级持久化工具设置，交由请求级 auto_search=false 强制拦截）
        if (switchIsDisabled) {
            logger.debug('适配器', 'Qwen 内置「工具」开关为访客禁用态，将由请求级强制关闭 auto_search', meta);
            const closedRes = await closeMenuAndVerify(true);
            if (!closedRes.closed) {
                return { ok: false, error: '[关闭模式选择菜单] Qwen 模式菜单未能正常收起，已阻止继续操作' };
            }
            return { ok: true, guestDisabled: true };
        }

        if (ariaChecked !== 'true') {
            await closeMenuAndVerify(true);
            return { ok: false, error: `Qwen 内置「工具」开关状态无法确认 (aria-checked=${ariaChecked || 'empty'})` };
        }

        // 4. 在 640px 等矮视口下，先将开关滚入 .qwen-chat-v2-dropdown-menu-popup-scroll 与真实视口可视区并校验未被遮挡
        const viewState = await ensureQwenControlInView(page, switchLoc, { timeout: Math.min(clickTimeoutMs, 2500) });
        if (!viewState.inView) {
            await closeMenuAndVerify();
            return { ok: false, error: '[关闭 Qwen 工具总开关] 工具开关滚入可视区后仍不可见或被裁切，已阻止继续发送' };
        }
        if (viewState.occluded) {
            await closeMenuAndVerify();
            return { ok: false, error: '[关闭 Qwen 工具总开关] 工具开关被其他元素遮挡，已阻止继续发送' };
        }

        // 5. 登录态开启 -> 注册监听后执行单次拟人点击关闭（非幂等开关严禁盲目重试与 DOM 强点）
        const expectedKeys = await resolveExpectedQwenToolKeys(page);
        let capturedUpdateBody = null;
        let updateHttpStatus = 0;
        let updateSuccessFlag = true;

        const settingsTimeoutMs = meta?.settingsTimeoutMs ?? 6000;
        const signal = meta?.signal || null;
        throwIfAborted(signal);
        const settingsWaiter = createAbortableResponseWaiter(page, {
            timeout: settingsTimeoutMs,
            signal,
            match: (resp) => {
                const req = typeof resp.request === 'function' ? resp.request() : null;
                const method = req && typeof req.method === 'function' ? req.method() : 'POST';
                return method === 'POST' && isQwenSettingsUpdateUrl(resp.url());
            },
            handle: async (resp) => {
                const req = typeof resp.request === 'function' ? resp.request() : null;
                updateHttpStatus = typeof resp.status === 'function' ? resp.status() : 0;
                try {
                    if (req && typeof req.postDataJSON === 'function') {
                        capturedUpdateBody = req.postDataJSON();
                    } else if (req && typeof req.postData === 'function') {
                        const raw = req.postData();
                        capturedUpdateBody = raw ? JSON.parse(raw) : null;
                    }
                } catch {
                    capturedUpdateBody = null;
                }
                try {
                    if (typeof resp.json === 'function') {
                        const body = await waitWithSignal(resp.json(), signal);
                        if (body && body.success === false) {
                            updateSuccessFlag = false;
                        }
                    } else if (typeof resp.text === 'function') {
                        const txt = await waitWithSignal(resp.text(), signal);
                        if (txt) {
                            const parsed = JSON.parse(txt);
                            if (parsed && parsed.success === false) {
                                updateSuccessFlag = false;
                            }
                        }
                    }
                } catch (parseErr) {
                    if (isClientAbortError(parseErr, signal)) throw parseErr;
                }
                return { done: true, value: true };
            }
        });

        logger.info('适配器', '关闭 Qwen 账号级内置「工具」总开关...', meta);
        try {
            await clickQwenControl(page, switchLoc, {
                stage: '关闭 Qwen 工具总开关',
                bias: 'center',
                timeout: clickTimeoutMs,
                allowDomFallback: false,
                allowRetryOnUnchanged: false,
                verifyHit: true,
                signal,
                meta
            });

            await settingsWaiter.promise;
        } catch (err) {
            settingsWaiter.dispose();
            if (isClientAbortError(err, signal) || signal?.aborted) {
                throw createClientAbortError();
            }
            await closeMenuAndVerify();
            return { ok: false, error: `关闭 Qwen 内置工具失败: 未收到设置更新确认 (${err?.message || 'timeout'})` };
        } finally {
            settingsWaiter.dispose();
        }

        if (updateHttpStatus < 200 || updateHttpStatus >= 300 || !updateSuccessFlag) {
            await closeMenuAndVerify();
            return { ok: false, error: `关闭 Qwen 内置工具失败: 设置更新接口返回异常 (HTTP ${updateHttpStatus})` };
        }

        const payloadCheck = verifyQwenToolsUpdatePayload(capturedUpdateBody, expectedKeys);
        if (!payloadCheck.ok) {
            await closeMenuAndVerify();
            return { ok: false, error: `关闭 Qwen 内置工具未完整生效 (${payloadCheck.reason})` };
        }

        // 6. 二次读取开关状态确认 UI 已切为 false，并校验菜单完全关闭
        const switchedOff = await waitForQwenControlState(async () => {
            const val = ((await switchLoc.getAttribute('aria-checked').catch(() => '')) || '').trim().toLowerCase();
            return val === 'false';
        }, 800, 100);
        const finalChecked = ((await switchLoc.getAttribute('aria-checked').catch(() => '')) || '').trim().toLowerCase();
        const closedRes = await closeMenuAndVerify(true);

        if (!switchedOff || finalChecked !== 'false') {
            return { ok: false, error: `关闭 Qwen 内置工具后开关状态仍未变为 false (当前: ${finalChecked || 'empty'})` };
        }
        if (!closedRes.closed) {
            return { ok: false, error: '[关闭模式选择菜单] 关闭工具开关后模式菜单未能正常收起，已阻止继续操作' };
        }

        logger.info('适配器', 'Qwen 账号级内置「工具」总开关已关闭并校验生效', meta);
        return { ok: true, updated: true };
    } catch (e) {
        if (isClientAbortError(e, meta?.signal) || meta?.signal?.aborted) {
            throw createClientAbortError();
        }
        await closeMenuAndVerify().catch(() => { });
        return { ok: false, error: `关闭 Qwen 内置工具异常: ${e.message}` };
    }
}

/**
 * 配置 Qwen 网页工具 / 联网搜索状态：
 * 仅在 Qwen 输入栏与已展开的模式菜单内精准关闭模式胶囊与账号级内置工具总开关，
 * 严禁调用整页 body 级通用 disableWebToolToggles（防止误点登录态侧边栏 Search Chats / Create 等按钮离开聊天页）。
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @param {object} [meta={}]
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function configureQwenWebTools(page, options = {}, meta = {}) {
    await clearQwenSelectedModes(page, meta);
    const toolsRes = await ensureQwenToolsDisabled(page, meta);
    if (!toolsRes.ok) {
        return toolsRes;
    }
    return { ok: true };
}

/**
 * 校验某个输入框候选是否为合法的 Qwen 主聊天输入框（严格排除隐藏、0x0、禁用、侧边栏、搜索框与弹窗内控件）
 * @param {import('playwright-core').Locator|import('playwright-core').ElementHandle} cand
 * @returns {Promise<boolean>}
 */
async function isValidQwenChatInputCandidate(cand) {
    if (!cand) return false;
    if (!(await isLocatorClickableVisible(cand))) return false;
    if (typeof cand.isDisabled === 'function') {
        if (await cand.isDisabled().catch(() => false)) return false;
    }
    if (typeof cand.getAttribute === 'function') {
        const disabledAttr = await cand.getAttribute('disabled').catch(() => null);
        const readonlyAttr = await cand.getAttribute('readonly').catch(() => null);
        if (disabledAttr !== null || readonlyAttr !== null) return false;
    }
    if (typeof cand.evaluate === 'function') {
        const metaCheck = await cand.evaluate((el) => {
            if (!el) return { valid: false };
            if (el.disabled || el.readOnly) return { valid: false };
            if (typeof getComputedStyle === 'function') {
                const cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0' || cs.pointerEvents === 'none') {
                    return { valid: false };
                }
            }
            const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
            if (rect && !(rect.width > 0 && rect.height > 0)) {
                return { valid: false };
            }
            const placeholder = (el.getAttribute?.('placeholder') || '').trim();
            const aria = (el.getAttribute?.('aria-label') || '').trim();
            const typeAttr = (el.getAttribute?.('type') || '').trim().toLowerCase();
            if (typeAttr === 'search' || /search\s*chats|搜索对话|搜索历史|search\s*history/i.test(`${placeholder} ${aria}`)) {
                return { valid: false };
            }
            let cur = el.parentElement;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const tag = (cur.tagName || '').toUpperCase();
                const cls = typeof cur.className === 'string' ? cur.className : '';
                const role = (cur.getAttribute?.('role') || '').toLowerCase();
                if (
                    tag === 'ASIDE' || tag === 'NAV' ||
                    role === 'navigation' || role === 'dialog' || role === 'search' ||
                    /(?:^|[\s_-])(sidebar|side-bar|search-modal|search-dialog|wms-popup|mms-popup|qwen-chat-v2-dropdown-menu-popup)(?:$|[\s_-])/i.test(cls)
                ) {
                    return { valid: false };
                }
                cur = cur.parentElement;
            }
            return { valid: true };
        }).catch(() => ({ valid: true }));
        if (metaCheck && metaCheck.valid === false) return false;
    }
    return true;
}

/**
 * 统一解析 Qwen 聊天主输入框（兼容认证等待，严格按优先级并排除隐藏/侧边栏/搜索框/弹窗控件）
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @returns {Promise<import('playwright-core').Locator|import('playwright-core').ElementHandle>}
 */
export async function resolveQwenMessageInput(page, options = {}) {
    const timeout = Number.isFinite(options.timeout) ? options.timeout : TIMEOUTS.INPUT_WAIT;
    const signal = options.signal || null;
    throwIfAborted(signal);
    const startTime = Date.now();

    // 保留现有认证锁等待机制，绝不将认证未完成误报为输入框不存在
    while (isPageAuthLocked(page)) {
        throwIfAborted(signal);
        if (Date.now() - startTime >= timeout) break;
        await sleep(300, 600, signal);
    }

    const elapsed = Date.now() - startTime;
    const deadline = Date.now() + Math.max(timeout - elapsed, 1500);

    while (true) {
        throwIfAborted(signal);
        if (page && typeof page.locator === 'function') {
            for (const sel of QWEN_INPUT_SELECTORS) {
                const group = page.locator(sel);
                const candidates = await enumerateLocatorCandidates(group);
                for (const cand of candidates) {
                    throwIfAborted(signal);
                    if (await isValidQwenChatInputCandidate(cand)) {
                        return cand;
                    }
                }
            }
        }

        // 兼容极简 mock 页面（仅实现 page.$('textarea.message-input-textarea') 而未实现 textarea locator），依然严格过滤候选合法性
        if (page && typeof page.$ === 'function') {
            const directHandle = await page.$('textarea.message-input-textarea').catch(() => null);
            if (directHandle && await isValidQwenChatInputCandidate(directHandle)) {
                return directHandle;
            }
        }

        if (Date.now() >= deadline) {
            const blocking = await detectQwenBlockingDialog(page);
            if (blocking) {
                throw new Error(blocking);
            }
            throw new Error('未找到可用的 Qwen 对话输入框 (textarea.message-input-textarea)');
        }
        await sleep(120, 200, signal);
    }
}

/**
 * 校验当前 document.activeElement 是否已聚焦在目标聊天输入框
 * @param {import('playwright-core').Locator|import('playwright-core').ElementHandle} target
 * @returns {Promise<boolean>}
 */
async function isInputElementFocused(target, timeoutMs = 2000) {
    if (!target || typeof target.evaluate !== 'function') return true;
    try {
        return await runWithTimeout(
            () => target.evaluate((el) => {
                if (typeof document === 'undefined') return true;
                return document.activeElement === el;
            }),
            timeoutMs,
            'CLICK_TIMEOUT(input_focus)'
        );
    } catch {
        return false;
    }
}

/**
 * 读取输入框当前值用于无泄漏完整性核验（绝不打印 prompt 原文）
 * @param {import('playwright-core').Locator|import('playwright-core').ElementHandle} target
 * @returns {Promise<{ available: boolean, value: string }>}
 */
async function readInputElementValue(target, timeoutMs = 2000) {
    if (!target) return { available: false, value: '' };
    if (typeof target.evaluate === 'function') {
        try {
            const val = await runWithTimeout(
                () => target.evaluate((el) => {
                    if (!el) return null;
                    if (typeof el.value === 'string') return el.value;
                    return typeof el.textContent === 'string' ? el.textContent : null;
                }),
                timeoutMs,
                'CLICK_TIMEOUT(input_read)'
            );
            if (typeof val === 'string') {
                return { available: true, value: val };
            }
        } catch {
            return { available: false, value: '' };
        }
    }
    return { available: false, value: '' };
}

/**
 * 归一化换行符用于比对输入框内容（允许浏览器标准 CRLF -> LF 归一化）
 * @param {string} s
 * @returns {string}
 */
function normalizePromptNewlines(s) {
    return String(s || '').replace(/\r\n?/g, '\n');
}

/**
 * 聚焦 Qwen 主聊天输入框并写入提示词（点击与输入严格复用同一目标，校验焦点与内容且绝不重复追加）
 * @param {import('playwright-core').Page} page
 * @param {string} prompt
 * @param {object} [meta={}]
 * @returns {Promise<{ ok: boolean, input?: object, error?: string }>}
 */
export async function focusQwenMessageInput(page, prompt, meta = {}) {
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : QWEN_CONTROL_CLICK_TIMEOUT_MS;
    const inputTimeoutMs = Number.isFinite(meta?.inputTimeoutMs)
        ? meta.inputTimeoutMs
        : TIMEOUTS.INPUT_WAIT;

    // 1. 先清理残留弹窗，确保没有任何菜单遮挡输入框
    const overlayRes = await closeAnyQwenOverlays(page, meta);
    throwIfAborted(signal);
    if (!overlayRes.closed) {
        return { ok: false, error: '[聚焦 Qwen 对话输入框] 页面仍有未收起浮层遮挡输入框，已阻止输入与发送' };
    }

    // 2. 解析最新可见聊天输入框
    let inputTarget;
    try {
        inputTarget = await resolveQwenMessageInput(page, { timeout: inputTimeoutMs, signal });
    } catch (e) {
        if (isClientAbortError(e, signal)) throw createClientAbortError();
        return { ok: false, error: e.message };
    }

    // 3. 拟人化点击聚焦同一目标（严格禁用 DOM 强制点击与穿透遮挡）
    try {
        await clickQwenControl(page, inputTarget, {
            stage: '聚焦 Qwen 对话输入框',
            bias: 'input',
            timeout: clickTimeoutMs,
            allowNativeFallback: false,
            allowDomFallback: false,
            allowRetryOnUnchanged: false,
            verifyHit: true,
            signal,
            meta
        });
    } catch (e) {
        if (isClientAbortError(e, signal)) throw createClientAbortError();
        return { ok: false, error: e.message };
    }

    throwIfAborted(signal);
    // 4. 校验 document.activeElement 确为目标聊天输入框（若刚点击后未获得焦点，仅尝试一次非遮挡聚焦并复核）
    let focused = await isInputElementFocused(inputTarget);
    if (!focused && typeof inputTarget.focus === 'function') {
        await runWithTimeout(() => inputTarget.focus(), 2000, 'CLICK_TIMEOUT(input_focus)', signal).catch(() => { });
        focused = await isInputElementFocused(inputTarget);
    }
    if (!focused) {
        return { ok: false, error: '[聚焦 Qwen 对话输入框] 聊天输入框未能获得焦点，已阻止输入与发送' };
    }

    // 5. 使用同一已聚焦目标执行 humanType（skipFocus: true 复用已验证焦点，不再二次 page.$ 盲查）
    await humanType(page, inputTarget, prompt, { skipFocus: true, signal });
    await sleep(180, 320, signal);

    // 6. 校验输入后输入框仍存在且内容与预期一致（绝不记录 prompt 原文，绝不盲目二次追加）
    const stillValid = await isValidQwenChatInputCandidate(inputTarget);
    if (!stillValid) {
        return { ok: false, error: '[校验 Qwen 输入内容] 输入完成后对话输入框已消失或不可用，已阻止发送' };
    }
    const readRes = await readInputElementValue(inputTarget);
    if (readRes.available) {
        const expectedNorm = normalizePromptNewlines(prompt);
        const actualNorm = normalizePromptNewlines(readRes.value);
        if (actualNorm !== expectedNorm) {
            logger.warn('适配器', `Qwen 输入框内容长度与预期不一致 (expected=${expectedNorm.length}, actual=${actualNorm.length})，已阻止发送`, meta);
            return { ok: false, error: '[校验 Qwen 输入内容] 对话输入框实际内容与预期不一致，已阻止发送' };
        }
    }

    return { ok: true, input: inputTarget };
}

/**
 * 解析可见且已启用的 Qwen 发送按钮（严格按优先级，排除禁用与隐藏按钮）
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @returns {Promise<import('playwright-core').Locator|null>}
 */
export async function resolveQwenSendButton(page, options = {}) {
    if (!page || typeof page.locator !== 'function') return null;
    const signal = options.signal || null;
    throwIfAborted(signal);
    const timeout = Number.isFinite(options.timeout) ? options.timeout : 3500;
    const deadline = Date.now() + Math.max(0, timeout);

    const isEnabledButton = async (cand) => {
        if (!(await isLocatorClickableVisible(cand))) return false;
        if (typeof cand.isDisabled === 'function') {
            if (await cand.isDisabled().catch(() => false)) return false;
        }
        if (typeof cand.getAttribute === 'function') {
            const cls = (await cand.getAttribute('class').catch(() => '')) || '';
            if (/(?:^|\s)stop-button(?:\s|$)/.test(cls)) return false;
            const ariaLabel = ((await cand.getAttribute('aria-label').catch(() => '')) || '').trim();
            if (/停止|stop/i.test(ariaLabel)) return false;
            const disabledAttr = await cand.getAttribute('disabled').catch(() => null);
            const ariaDisabled = ((await cand.getAttribute('aria-disabled').catch(() => '')) || '').trim().toLowerCase();
            if (disabledAttr !== null || ariaDisabled === 'true') return false;
        }
        if (typeof cand.evaluate === 'function') {
            const ok = await runWithTimeout(
                () => cand.evaluate((el) => {
                    if (!el) return false;
                    if (el.disabled) return false;
                    if (el.classList?.contains('stop-button') || el.classList?.contains('disabled')) return false;
                    if (el.querySelector?.('.icon-stop')) return false;
                    const ariaLabel = (el.getAttribute?.('aria-label') || '').trim();
                    if (/停止|stop/i.test(ariaLabel)) return false;
                    const aria = (el.getAttribute?.('aria-disabled') || '').toLowerCase();
                    if (aria === 'true') return false;
                    if (typeof getComputedStyle === 'function') {
                        const cs = getComputedStyle(el);
                        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') {
                            return false;
                        }
                    }
                    return true;
                }),
                1500,
                'CLICK_TIMEOUT(send_check)'
            ).catch(() => true);
            if (!ok) return false;
        }
        return true;
    };

    while (true) {
        throwIfAborted(signal);
        for (const sel of QWEN_SEND_BUTTON_SELECTORS) {
            const group = page.locator(sel);
            const candidates = await enumerateLocatorCandidates(group);
            for (const cand of candidates) {
                throwIfAborted(signal);
                if (await isEnabledButton(cand)) {
                    return cand;
                }
            }
        }
        if (Date.now() >= deadline) {
            return null;
        }
        await sleep(100, 160, signal);
    }
}

/**
 * 严格判定候选元素是否为 Qwen 流式生成中的「停止生成」按钮
 * - 必须具备 `stop-button` 类或 `.icon-stop` 图标；
 * - 必须排除 `send-button`、`.icon-send`、禁用态及发送/语音/录音标签，彻底杜绝 Stop 切回 Send 瞬间误发消息。
 */
async function isQwenStopButtonActive(cand) {
    if (!cand) return false;
    if (!(await isLocatorClickableVisible(cand))) return false;
    if (typeof cand.isDisabled === 'function' && await cand.isDisabled().catch(() => false)) {
        return false;
    }
    if (typeof cand.getAttribute === 'function') {
        const cls = (await cand.getAttribute('class').catch(() => '')) || '';
        if (/(?:^|\s)(?:send-button|disabled)(?:\s|$)/.test(cls)) return false;
        const disabledAttr = await cand.getAttribute('disabled').catch(() => null);
        const ariaDisabled = ((await cand.getAttribute('aria-disabled').catch(() => '')) || '').trim().toLowerCase();
        if (disabledAttr !== null || ariaDisabled === 'true') return false;
        const ariaLabel = ((await cand.getAttribute('aria-label').catch(() => '')) || '').trim();
        if (/^(?:发送|send|语音模式|voice(?:\s*mode)?|recording|录音)$/i.test(ariaLabel)) return false;
    }
    if (typeof cand.evaluate === 'function') {
        const valid = await runWithTimeout(
            () => cand.evaluate((el) => {
                if (!el || el.disabled) return false;
                if (el.classList?.contains('send-button') || el.classList?.contains('disabled')) return false;
                if (el.querySelector?.('.icon-send')) return false;
                const hasStopMarker = el.classList?.contains('stop-button') || Boolean(el.querySelector?.('.icon-stop'));
                if (!hasStopMarker) return false;
                const ariaLabel = (el.getAttribute?.('aria-label') || '').trim();
                if (/^(?:发送|send|语音模式|voice(?:\s*mode)?|recording|录音)$/i.test(ariaLabel)) return false;
                if (typeof getComputedStyle === 'function') {
                    const cs = getComputedStyle(el);
                    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') {
                        return false;
                    }
                }
                return true;
            }),
            1200,
            'CLICK_TIMEOUT(stop_check)'
        ).catch(() => false);
        if (!valid) return false;
    }
    return true;
}

async function findActiveQwenStopButton(page) {
    if (!page || typeof page.locator !== 'function') return null;
    for (const sel of QWEN_STOP_BUTTON_SELECTORS) {
        const group = page.locator(sel);
        const candidates = await enumerateLocatorCandidates(group, 4);
        for (const cand of candidates) {
            if (await isQwenStopButtonActive(cand)) {
                return cand;
            }
        }
    }
    return null;
}

/**
 * 客户端取消后在独立短预算内安全停止 Qwen 网页端流式生成：
 * - 仅允许当前页面拥有者且本任务确已发送请求时执行；
 * - 使用与发送按钮完全互斥的 `button.stop-button` 作用域 Locator，配合 `verifyHit: true`，
 *   即使移动鼠标途中 Stop 切回 Send，Locator 立即失效并阻断点击，严禁误点 Send；
 * - 延长停止按钮出现等待窗口（默认 1400ms）；仅在确认响应已完成（streamCompleted）且无在途操作时，
 *   未见到停止按钮才可视为已停止；否则绝不伪报 stopped=true，必须升级为独占页面安全隔离；
 * - 隔离失败时严禁吞错伪造成功，诚实返回 stopped=false, isolated=false。
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @returns {Promise<{ attempted: boolean, clicked: boolean, stopped: boolean, isolated: boolean, reason: string }>}
 */
export async function stopQwenGeneration(page, options = {}) {
    const {
        budgetMs = 2600,
        appearBudgetMs = null,
        streamCompleted = false,
        isPageOwner = () => true,
        recreateIsolatedPage = null,
        meta = {}
    } = options;

    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) {
        return { attempted: false, clicked: false, stopped: true, isolated: false, reason: 'page_closed' };
    }
    if (typeof isPageOwner === 'function' && !isPageOwner()) {
        return { attempted: false, clicked: false, stopped: false, isolated: false, reason: 'not_page_owner' };
    }

    const totalBudget = Math.max(500, budgetMs);
    const deadline = Date.now() + totalBudget;
    const effectiveAppearBudget = Number.isFinite(appearBudgetMs)
        ? Math.max(150, appearBudgetMs)
        : Math.min(1400, Math.max(700, Math.floor(totalBudget * 0.55)));

    const initialDrain = await waitForInFlightPageOperations(page, Math.min(600, Math.max(200, Math.floor(totalBudget * 0.25))));
    resetPageInteractionState(page, { keepCursorPos: true });

    let stopBtn = await findActiveQwenStopButton(page);
    const appearDeadline = Math.min(deadline, Date.now() + effectiveAppearBudget);
    while (!stopBtn && Date.now() < appearDeadline) {
        await sleep(80, 120);
        stopBtn = await findActiveQwenStopButton(page);
    }

    let clicked = false;
    let isolationReason = '';

    if (!stopBtn) {
        if (streamCompleted && initialDrain.drained) {
            return { attempted: true, clicked: false, stopped: true, isolated: false, reason: 'already_completed' };
        }
        isolationReason = 'stop_button_not_observed';
        logger.warn('适配器', 'Qwen 取消后在观察窗口内未检测到停止按钮且无法确认生成已结束，升级为独占页面安全隔离', {
            ...meta,
            streamCompleted,
            inFlightDrained: initialDrain.drained,
            appearBudgetMs: effectiveAppearBudget
        });
    } else {
        try {
            if (await isQwenStopButtonActive(stopBtn)) {
                const clickBudget = Math.max(400, Math.min(1200, deadline - Date.now()));
                const triggerPrefix = meta?.stopTrigger === 'response_wait_timeout'
                    ? '响应等待超时'
                    : (meta?.stopTrigger === 'generate_exception' ? '生成阶段异常' : '客户端已取消');
                logger.info('适配器', `${triggerPrefix}，正在点击 Qwen「停止生成」按钮...`, meta);
                await safeClick(page, stopBtn, {
                    bias: 'button',
                    waitStable: false,
                    timeout: clickBudget,
                    cursorSpeed: QWEN_CONTROL_CURSOR_SPEED,
                    verifyHit: true
                });
                clicked = true;
            }
        } catch (e) {
            logger.debug('适配器', `点击 Qwen「停止生成」按钮异常（若 Stop 已自动切回 Send 则已安全拦截未误点）: ${e.message}`, meta);
        }

        let stopped = !(await findActiveQwenStopButton(page));
        while (!stopped && Date.now() < deadline) {
            await sleep(90, 140);
            stopped = !(await findActiveQwenStopButton(page));
        }

        if (stopped) {
            await sleep(100, 140);
            const stillInactive = !(await findActiveQwenStopButton(page));
            const postDrain = await waitForInFlightPageOperations(page, 400);
            if (stillInactive && postDrain.drained) {
                resetPageInteractionState(page, { keepCursorPos: true });
                const reason = clicked ? 'stop_clicked' : 'stop_exited_before_click';
                logger.info('适配器', 'Qwen 网页端流式生成已确认停止', { ...meta, clicked, reason });
                return { attempted: true, clicked, stopped: true, isolated: false, reason };
            }
            isolationReason = stillInactive ? 'in_flight_ops_not_drained' : 'stop_button_reappeared';
            logger.warn('适配器', `Qwen 停止复核未通过 (${isolationReason})，升级为独占页面安全隔离`, meta);
        } else {
            isolationReason = 'stop_button_still_active';
            logger.warn('适配器', 'Qwen 停止按钮点击后仍处于生成态，执行独占页面安全隔离', meta);
        }
    }

    let isolated = false;
    if (typeof recreateIsolatedPage === 'function') {
        try {
            isolated = Boolean(await runWithTimeout(
                () => recreateIsolatedPage(),
                Math.max(4000, totalBudget * 2),
                'CLICK_TIMEOUT(page_isolation)'
            ));
        } catch (isoErr) {
            logger.warn('适配器', `Qwen 独占页面重建隔离抛错: ${isoErr.message}`, meta);
            isolated = false;
        }
    } else if (typeof page.goto === 'function') {
        const preIsoDrain = await waitForInFlightPageOperations(page, 500);
        if (!preIsoDrain.drained) {
            logger.warn('适配器', `Qwen 仍有 ${preIsoDrain.remaining} 个未结束底层操作，无法通过轻量导航安全隔离`, meta);
            isolated = false;
        } else {
            try {
                await runWithTimeout(
                    () => page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 2500 }),
                    3000,
                    'CLICK_TIMEOUT(page_isolation)'
                );
                const currentUrl = typeof page.url === 'function' ? String(page.url() || '') : 'about:blank';
                if (currentUrl === 'about:blank' || currentUrl === '') {
                    resetPageInteractionState(page);
                    isolated = true;
                } else {
                    logger.warn('适配器', `Qwen 隔离导航后 URL 未切换至 about:blank (${currentUrl})`, meta);
                    isolated = false;
                }
            } catch (navErr) {
                logger.warn('适配器', `Qwen 隔离导航 about:blank 失败: ${navErr.message}`, meta);
                isolated = false;
            }
        }
    }

    if (!isolated) {
        logger.warn('适配器', `Qwen 独占页面安全隔离失败 (${isolationReason})，页面清理未确认`, meta);
    }

    return {
        attempted: true,
        clicked,
        stopped: isolated,
        isolated,
        reason: isolated ? `isolated:${isolationReason || 'fallback'}` : `isolation_failed:${isolationReason || 'fallback'}`
    };
}

/**
 * 从浏览器页面采集 Qwen 回答 DOM 结构快照（严格区分正文区与右侧思考面板）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{ assistantTurns: Array<object> }>}
 */
export async function collectQwenDomSnapshot(page, options = {}) {
    if (!page || typeof page.evaluate !== 'function') {
        return { assistantTurns: [] };
    }
    const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(100, options.timeoutMs) : 2500;
    return await runWithTimeout(() => page.evaluate(() => {
        const EXCLUDED_CONTAINER_RE = /qwen-chat-thinking|thinking-and-sources|tool-status-card|search-result|web-search|citation|qwen-chat-message-user|message-input|sidebar|age-confirmation/i;

        const isExcludedNode = (el) => {
            let cur = el;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const tag = (cur.tagName || '').toUpperCase();
                const cls = typeof cur.className === 'string' ? cur.className : '';
                const role = cur.getAttribute ? (cur.getAttribute('role') || '') : '';
                const aria = cur.getAttribute ? (cur.getAttribute('aria-label') || '') : '';
                if (
                    tag === 'ASIDE' || tag === 'NAV' || tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'FORM' ||
                    role.toLowerCase() === 'dialog' || role.toLowerCase() === 'navigation' ||
                    EXCLUDED_CONTAINER_RE.test(`${cls} ${aria}`)
                ) {
                    return true;
                }
                cur = cur.parentElement;
            }
            return false;
        };

        const rawTurns = Array.from(document.querySelectorAll('.qwen-chat-message-assistant'));
        const topTurns = rawTurns.filter(n => !rawTurns.some(o => o !== n && o.contains(n)));

        const assistantTurns = topTurns
            .filter(turnEl => !isExcludedNode(turnEl))
            .map((turnEl) => {
                const respNode = turnEl.querySelector ? turnEl.querySelector('[id^="chat-response-message-"]') : null;
                const rawRespId = respNode?.id || (typeof turnEl.id === 'string' ? turnEl.id : '');
                const responseId = rawRespId.startsWith('chat-response-message-')
                    ? rawRespId.slice('chat-response-message-'.length)
                    : null;

                // 精确锁定实测回答正文容器：优先 .response-message-content.phase-answer 内的 .qwen-markdown
                let rawAnswerNodes = Array.from(
                    turnEl.querySelectorAll('.response-message-content.phase-answer .qwen-markdown')
                );
                if (rawAnswerNodes.length === 0) {
                    rawAnswerNodes = Array.from(
                        turnEl.querySelectorAll('.response-message-content.phase-answer')
                    );
                }
                const outerAnswerNodes = rawAnswerNodes.filter(n => !rawAnswerNodes.some(o => o !== n && o.contains(n)));
                const answerBlocks = outerAnswerNodes
                    .map((node) => ({
                        text: (node.innerText || node.textContent || '').trim(),
                        excluded: isExcludedNode(node)
                    }))
                    .filter(b => b.text.length > 0);

                return { responseId, answerBlocks };
            });

        return { assistantTurns };
    }), timeoutMs, 'CLICK_TIMEOUT(dom_snapshot)');
}

/**
 * 发送前采集 Qwen DOM 基线（隔离历史助手消息）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{ assistantTurnCount: number }>}
 */
export async function captureQwenDomBaseline(page) {
    try {
        const snapshot = await collectQwenDomSnapshot(page);
        return { assistantTurnCount: snapshot.assistantTurns.length };
    } catch {
        return { assistantTurnCount: 0 };
    }
}

/**
 * 纯函数：从 Qwen DOM 快照中严格提取本次请求的最新助手正文
 * - 必须出现晚于 baseline.assistantTurnCount 的新助手轮次（或精确匹配本次 responseId）；
 * - 严格排除思考面板、历史助手、用户提示词回显、搜索/工具与弹窗；
 * - 所有候选均被排除时必须返回空字符串。
 * @param {{ assistantTurns?: Array<object> }} snapshot
 * @param {object} [options={}]
 * @returns {string}
 */
export function selectQwenAnswerFromDomSnapshot(snapshot, options = {}) {
    if (!snapshot || !Array.isArray(snapshot.assistantTurns)) return '';
    const baselineCount = Number.isInteger(options.baseline?.assistantTurnCount)
        ? options.baseline.assistantTurnCount
        : 0;
    const targetResponseId = typeof options.responseId === 'string' && options.responseId.trim()
        ? options.responseId.trim()
        : null;
    const normalizedPrompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
    const normalizedThinking = typeof options.knownThinking === 'string' ? options.knownThinking.trim() : '';

    const turns = snapshot.assistantTurns;
    if (turns.length <= baselineCount) {
        return '';
    }

    const newTurns = turns.slice(baselineCount);
    let targetTurn = null;
    if (targetResponseId) {
        targetTurn = newTurns.find(t => t.responseId === targetResponseId) || null;
    }
    if (!targetTurn) {
        targetTurn = newTurns[newTurns.length - 1];
    }
    if (!targetTurn || !Array.isArray(targetTurn.answerBlocks)) return '';

    const validBlocks = targetTurn.answerBlocks.filter((b) => {
        if (!b || b.excluded || typeof b.text !== 'string') return false;
        const text = b.text.trim();
        if (!text) return false;
        if (normalizedPrompt && text === normalizedPrompt) return false;
        if (normalizedThinking && text === normalizedThinking) return false;
        return true;
    });

    if (validBlocks.length === 0) return '';
    return validBlocks[validBlocks.length - 1].text.trim();
}

/**
 * 页面 DOM 兜底提取（仅在 SSE 确认正常完成且正文为空时触发）
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @returns {Promise<string>}
 */
export async function extractQwenReplyFromDom(page, options = {}) {
    const {
        baseline = { assistantTurnCount: 0 },
        responseId = null,
        prompt = '',
        knownThinking = '',
        skipDelay = false,
        signal = options?.meta?.signal || null,
        meta = {}
    } = options;

    try {
        throwIfAborted(signal);
        if (!skipDelay) {
            await sleep(350, 600, signal);
        }
        throwIfAborted(signal);
        const snapshot = await collectQwenDomSnapshot(page);
        return selectQwenAnswerFromDomSnapshot(snapshot, { baseline, responseId, prompt, knownThinking });
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        logger.debug('适配器', `Qwen DOM 兜底提取失败: ${e.message}`, meta);
        return '';
    }
}

/**
 * 执行 Qwen 官方网页文本生成任务
 * @param {object} context - 浏览器上下文 { page, config, modelScopeKey }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 图片路径数组（当前 imagePolicy=forbidden）
 * @param {string} [modelId] - 模型 ID
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<{text?: string, reasoning?: string, error?: string, retryable?: boolean, aborted?: boolean, code?: string}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const signal = meta?.signal || null;
    if (signal?.aborted) {
        return createClientAbortResult();
    }

    // 图片输入显式拒绝，绝不静默丢弃
    if (Array.isArray(imgPaths) && imgPaths.length > 0) {
        return {
            error: 'Qwen 文本适配器暂不支持图片输入（imagePolicy=forbidden）',
            retryable: false
        };
    }

    const { page, config, modelScopeKey = null, recreateIsolatedPage = null } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;
    const isPageOwner = typeof meta?.isPageOwner === 'function' ? meta.isPageOwner : () => true;

    // 从当前 Worker 作用域解析模型配置（兼容动态同步后的新模型）
    const activeModels = registry.getResolvedModels('qwen_text', { scopeKey: modelScopeKey });
    const modelConfig = activeModels.find(m => m.id === modelId)
        || manifest.models.find(m => m.id === modelId)
        || null;
    const targetCodeName = modelConfig?.codeName || (typeof modelId === 'string' ? modelId.replace(/-thinking$/, '') : 'qwen3.7-plus');
    const thinking = modelConfig ? Boolean(modelConfig.thinking) : (typeof modelId === 'string' && modelId.endsWith('-thinking'));
    // 所有 Qwen 文本请求均强制禁用网页端内置搜索与内置工具（不依赖 meta.disableWebTools）
    const disableWebTools = true;

    let routeAbortReason = null;
    let chatRequestObserved = false;
    let sendInitiated = false;
    let streamCompleted = false;
    let responseWaiter = null;

    const onGenerateAbort = () => {
        if (isPageOwner()) {
            resetPageInteractionState(page, { keepCursorPos: true });
        }
    };
    if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onGenerateAbort, { once: true });
    }

    const routeMatcher = (url) => isQwenChatCompletionUrl(url);

    const routeHandler = async (route) => {
        const request = route.request();
        if (signal?.aborted) {
            routeAbortReason = 'client_aborted';
            await route.abort('aborted').catch(() => { });
            return;
        }
        if (request.method() !== 'POST') {
            await route.continue();
            return;
        }
        chatRequestObserved = true;
        try {
            const rawJson = request.postDataJSON();
            if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
                routeAbortReason = 'invalid_request_json';
                logger.warn('适配器', 'Qwen 聊天请求体解析失败（非 JSON 对象），已按 fail-closed 策略拦截阻止发送', meta);
                await route.abort('failed');
                return;
            }
            const rewritten = rewriteQwenRequestPayload(rawJson, {
                codeName: targetCodeName,
                thinking,
                disableWebTools
            });
            const safetyCheck = verifyQwenRequestSafeForSend(rewritten.payload);
            if (!safetyCheck.ok) {
                routeAbortReason = safetyCheck.reason || 'unsafe_payload';
                logger.warn('适配器', `Qwen 聊天请求体未能通过禁搜安全校验 (${routeAbortReason})，已拦截阻止发送`, meta);
                await route.abort('failed');
                return;
            }
            if (signal?.aborted) {
                routeAbortReason = 'client_aborted';
                await route.abort('aborted').catch(() => { });
                return;
            }
            if (rewritten.modified) {
                await route.continue({ postData: JSON.stringify(rewritten.payload) });
                return;
            }
            await route.continue();
        } catch (e) {
            // Fail-closed：已匹配的 Qwen 聊天 POST 请求若 JSON 解析或改写异常，严禁以原始 auto_search=true 放行
            routeAbortReason = 'rewrite_exception';
            logger.warn('适配器', `Qwen 聊天请求改写异常，已按 fail-closed 策略中止发送: ${e.message}`, meta);
            await route.abort('failed').catch(() => { });
        }
    };

    let routeRegistered = false;
    let finalResult = null;
    const finish = (obj) => {
        finalResult = obj;
        return obj;
    };
    const unrouteTimeoutMs = Number.isFinite(meta?.unrouteTimeoutMs) && meta.unrouteTimeoutMs > 0
        ? Math.floor(meta.unrouteTimeoutMs)
        : 3000;
    let stopOncePromise = null;
    const stopQwenGenerationOnce = async (triggerReason = 'cleanup') => {
        if (stopOncePromise) return await stopOncePromise;
        if (typeof isPageOwner === 'function' && !isPageOwner()) {
            return { attempted: false, clicked: false, stopped: false, isolated: false, reason: 'not_page_owner' };
        }
        stopOncePromise = (async () => {
            try {
                return await stopQwenGeneration(page, {
                    isPageOwner,
                    recreateIsolatedPage,
                    streamCompleted,
                    ...(Number.isFinite(meta?.stopBudgetMs) ? { budgetMs: meta.stopBudgetMs } : {}),
                    ...(Number.isFinite(meta?.stopAppearBudgetMs) ? { appearBudgetMs: meta.stopAppearBudgetMs } : {}),
                    meta: { ...meta, stopTrigger: triggerReason }
                });
            } catch (stopErr) {
                logger.warn('适配器', `Qwen 停止清理异常 (${triggerReason}): ${stopErr.message}`, meta);
                return {
                    attempted: true,
                    clicked: false,
                    stopped: false,
                    isolated: false,
                    reason: 'stop_exception',
                    error: stopErr.message
                };
            }
        })();
        return await stopOncePromise;
    };

    try {
        throwIfAborted(signal);
        logger.info('适配器', '开启 Qwen 新会话...', meta);
        await gotoWithCheck(page, TARGET_URL, { signal });

        // 1. 等待可见的聊天主输入框加载并检查登录/年龄验证弹窗
        const inputWaitTimeout = Number.isFinite(meta?.inputTimeoutMs) ? meta.inputTimeoutMs : TIMEOUTS.INPUT_WAIT;
        await resolveQwenMessageInput(page, { timeout: inputWaitTimeout, signal });
        throwIfAborted(signal);
        const preBlock = await detectQwenBlockingDialog(page);
        if (preBlock) {
            logger.warn('适配器', preBlock, meta);
            return { error: preBlock, retryable: false };
        }

        // 2. 通过 UI 选择目标模型（兼容桌面/移动与二级菜单，选完校验弹窗收起，不匹配时明确报错）
        throwIfAborted(signal);
        if (modelConfig) {
            const selectRes = await selectQwenModel(page, modelConfig, meta);
            if (!selectRes.ok) {
                logger.warn('适配器', selectRes.error, meta);
                return { error: selectRes.error, retryable: false };
            }
        }

        // 3. 配置思考模式（快速 Fast / 思考 Thinking）与强制关闭网页内置工具（幂等且 fail-closed，不扫全页侧边栏）
        throwIfAborted(signal);
        await configureQwenThinkingMode(page, thinking, meta);
        throwIfAborted(signal);
        const webToolsRes = await configureQwenWebTools(page, { disableWebTools }, meta);
        if (!webToolsRes.ok) {
            logger.warn('适配器', webToolsRes.error, meta);
            return { error: webToolsRes.error, retryable: false };
        }

        // 4. 校验无遮挡弹窗、拟人聚焦主输入框并输入提示词（复用同一目标，校验焦点与内容）
        throwIfAborted(signal);
        logger.info('适配器', '输入提示词...', meta);
        const inputRes = await focusQwenMessageInput(page, prompt, meta);
        if (!inputRes.ok) {
            logger.warn('适配器', inputRes.error, meta);
            return { error: inputRes.error, retryable: false };
        }
        const activeInput = inputRes.input;

        // 4.5 发送前采集 DOM 基线
        throwIfAborted(signal);
        const domBaseline = await captureQwenDomBaseline(page);

        // 5. 注册精确请求拦截器（finally 精准解绑，绝不调用 page.unroute('**/*')）
        throwIfAborted(signal);
        if (typeof page.route === 'function') {
            await page.route(routeMatcher, routeHandler);
            routeRegistered = true;
        }

        // 6. 先启动可取消、带 operationToken 防晚到污染的 API 响应监听
        responseWaiter = createAbortableResponseWaiter(page, {
            timeout: waitTimeout,
            signal,
            match: (response) => {
                const url = response.url();
                if (!routeMatcher(url)) return false;
                return response.request().method() === 'POST';
            },
            onMatch: () => {
                chatRequestObserved = true;
            },
            handle: async (response, { signal: waitSignal }) => {
                const status = response.status();
                if (status !== 200) {
                    return {
                        done: true,
                        value: {
                            text: '',
                            reasoning: '',
                            isComplete: false,
                            isTerminalError: true,
                            finishStatus: `HTTP_${status}`,
                            responseId: null,
                            diagnostics: {
                                isComplete: false,
                                isTerminalError: true,
                                finishStatus: `HTTP_${status}`,
                                textLength: 0,
                                reasoningLength: 0,
                                domAttempted: false,
                                domSucceeded: false,
                                domTextLength: 0
                            }
                        }
                    };
                }

                try {
                    const body = await waitWithSignal(response.text(), waitSignal);
                    const parsed = parseQwenSseBody(body);
                    if (parsed.isComplete || parsed.isTerminalError) {
                        return { done: true, value: parsed };
                    }
                    return { done: false };
                } catch (e) {
                    if (isClientAbortError(e, waitSignal)) throw e;
                    logger.debug('适配器', `读取 Qwen SSE 响应体失败: ${e.message}`, meta);
                    return { done: false };
                }
            }
        });

        // 7. 单次发送动作（至多一次：优先可见且启用的发送按钮，仅在无可用按钮、无遮挡且焦点确在输入框且未发出请求时回退 Enter；发送前再次校验取消）
        throwIfAborted(signal);
        const sendBtnWaitMs = Number.isFinite(meta?.sendButtonTimeoutMs) ? meta.sendButtonTimeoutMs : 3500;
        const sendBtn = await resolveQwenSendButton(page, { timeout: sendBtnWaitMs, signal });
        throwIfAborted(signal);
        if (sendBtn) {
            await clickQwenControl(page, sendBtn, {
                stage: '点击 Qwen 发送按钮',
                bias: 'button',
                timeout: Number.isFinite(meta?.controlClickTimeoutMs) ? meta.controlClickTimeoutMs : QWEN_CONTROL_CLICK_TIMEOUT_MS,
                allowNativeFallback: false,
                allowDomFallback: false,
                allowRetryOnUnchanged: false,
                verifyHit: true,
                onClickSubmitted: () => { sendInitiated = true; },
                signal,
                meta
            });
            sendInitiated = true;
        } else {
            const hasOverlay = (await hasVisibleQwenPopup(page, QWEN_MODEL_POPUP_SELECTORS))
                || (await hasVisibleQwenPopup(page, QWEN_DROPDOWN_POPUP_SELECTORS));
            const inputFocused = await isInputElementFocused(activeInput);
            if (hasOverlay || !inputFocused || chatRequestObserved) {
                return {
                    error: '[发送 Qwen 消息] 未找到可用的发送按钮且无法安全执行 Enter 发送，已阻止重复或误发',
                    retryable: false
                };
            }
            throwIfAborted(signal);
            sendInitiated = true;
            await runWithTimeout(
                () => trackInFlightPageOperation(page, Promise.resolve(page.keyboard.press('Enter'))),
                4000,
                'CLICK_TIMEOUT(keyboard_send)',
                signal
            );
        }

        // 7.5 发送后快速检查是否被拦截器 fail-closed 中止或弹出了年龄验证/登录弹窗
        await sleep(250, 400, signal);
        if (routeAbortReason) {
            if (routeAbortReason === 'client_aborted' || signal?.aborted) {
                throw createClientAbortError();
            }
            return finish({
                error: `Qwen 请求在强制禁搜拦截阶段已安全中止 (${routeAbortReason})`,
                retryable: false
            });
        }
        const postBlock = await detectQwenBlockingDialog(page);
        if (postBlock) {
            logger.warn('适配器', postBlock, meta);
            return finish({ error: postBlock, retryable: false });
        }

        logger.info('适配器', '等待 Qwen 生成结果...', meta);

        // 8. 等待 API 响应结束
        let parsedResult = null;
        try {
            parsedResult = await responseWaiter.promise;
            streamCompleted = Boolean(parsedResult && (parsedResult.isComplete || parsedResult.isTerminalError));
        } catch (e) {
            responseWaiter?.dispose();
            if (isClientAbortError(e, signal) || signal?.aborted) {
                throw createClientAbortError();
            }
            if (routeAbortReason) {
                return finish({
                    error: `Qwen 请求在强制禁搜拦截阶段已安全中止 (${routeAbortReason})`,
                    retryable: false
                });
            }
            const stopResult = (sendInitiated || chatRequestObserved) && !streamCompleted
                ? await stopQwenGenerationOnce('response_wait_timeout')
                : null;
            const cleanupFields = stopResult
                ? { pageCleanupConfirmed: Boolean(stopResult.stopped), stopResult }
                : {};
            const blockAfterTimeout = await detectQwenBlockingDialog(page);
            if (blockAfterTimeout) {
                return finish({ error: blockAfterTimeout, retryable: false, ...cleanupFields });
            }
            const pageError = normalizePageError(e, meta);
            if (pageError) {
                return finish({ ...pageError, ...cleanupFields });
            }
            if (stopResult) {
                return finish({
                    error: `等待 Qwen 响应失败: ${e.message}`,
                    retryable: true,
                    ...cleanupFields
                });
            }
            throw e;
        }

        throwIfAborted(signal);
        if (routeAbortReason) {
            return finish({
                error: `Qwen 请求在强制禁搜拦截阶段已安全中止 (${routeAbortReason})`,
                retryable: false
            });
        }

        const diagnostics = parsedResult?.diagnostics
            ? { ...parsedResult.diagnostics }
            : {
                isComplete: false,
                isTerminalError: false,
                finishStatus: 'NONE',
                textLength: 0,
                reasoningLength: 0,
                domAttempted: false,
                domSucceeded: false,
                domTextLength: 0
            };

        if (!parsedResult || parsedResult.isTerminalError || !parsedResult.isComplete) {
            logger.warn('适配器', `Qwen 响应未正常完成 | 诊断: ${JSON.stringify(diagnostics)}`, meta);
            return finish({ error: `回复未完成 (${diagnostics.finishStatus})` });
        }

        let textContent = parsedResult.text || '';
        const thinkingContent = parsedResult.reasoning || '';

        if (diagnostics.unknownPhaseChunks > 0) {
            logger.warn('适配器', `Qwen 存在未识别 phase 分片（已忽略不拼入正文） | 诊断: ${JSON.stringify(diagnostics)}`, meta);
        }

        // 仅在 SSE 确认正常完成且正文为空时执行基线隔离 DOM 兜底
        if (!textContent) {
            throwIfAborted(signal);
            diagnostics.domAttempted = true;
            const domText = await extractQwenReplyFromDom(page, {
                baseline: domBaseline,
                responseId: parsedResult.responseId,
                prompt,
                knownThinking: thinkingContent,
                skipDelay: meta?.skipDomFallbackDelay === true,
                signal,
                meta
            });
            throwIfAborted(signal);
            if (domText) {
                textContent = domText;
                diagnostics.domSucceeded = true;
                diagnostics.domTextLength = domText.length;
                diagnostics.textLength = domText.length;
                logger.warn('适配器', `Qwen SSE 正文为空，已通过页面 DOM 兜底提取 | 诊断: ${JSON.stringify(diagnostics)}`, meta);
            }
        }

        if (!textContent || textContent.trim() === '') {
            logger.warn('适配器', `回复内容为空 | 诊断: ${JSON.stringify(diagnostics)}`, meta);
            return finish({ error: '回复内容为空' });
        }

        logger.info('适配器', `已获取 Qwen 文本内容 (${textContent.length} 字符)`, meta);
        const result = { text: textContent.trim() };
        if (thinkingContent.trim()) {
            logger.info('适配器', `已获取 Qwen 思考过程 (${thinkingContent.trim().length} 字符)`, meta);
            result.reasoning = thinkingContent.trim();
        }
        return finish(result);
    } catch (err) {
        if (isClientAbortError(err, signal) || signal?.aborted) {
            responseWaiter?.dispose();
            let stopResult = null;
            let pageCleanupConfirmed = false;

            if (sendInitiated || chatRequestObserved) {
                stopResult = await stopQwenGenerationOnce('client_abort');
                pageCleanupConfirmed = Boolean(stopResult?.stopped);
            } else {
                const preDrain = await waitForInFlightPageOperations(page, 1000);
                if (preDrain.drained) {
                    if (isPageOwner()) {
                        resetPageInteractionState(page, { keepCursorPos: true });
                    }
                    pageCleanupConfirmed = true;
                } else {
                    logger.warn('适配器', `Qwen 发送前取消时仍有 ${preDrain.remaining} 个底层操作未落地，尝试安全隔离独占页面`, meta);
                    if (typeof recreateIsolatedPage === 'function') {
                        try {
                            pageCleanupConfirmed = Boolean(await recreateIsolatedPage());
                        } catch (isoErr) {
                            logger.warn('适配器', `Qwen 发送前取消页面隔离失败: ${isoErr.message}`, meta);
                            pageCleanupConfirmed = false;
                        }
                    } else {
                        pageCleanupConfirmed = false;
                    }
                }
            }

            if (pageCleanupConfirmed) {
                logger.info('适配器', 'Qwen 生成任务已响应客户端取消并完成清理', {
                    ...meta,
                    sendInitiated,
                    chatRequestObserved,
                    stopReason: stopResult?.reason || 'pre_send_clean',
                    clicked: stopResult?.clicked ?? false,
                    isolated: stopResult?.isolated ?? false
                });
            } else {
                logger.warn('适配器', 'Qwen 取消后未能确认停止或隔离页面，已上报工作池禁止直接复用该页面', {
                    ...meta,
                    sendInitiated,
                    chatRequestObserved,
                    stopReason: stopResult?.reason || 'pre_send_not_drained'
                });
            }

            return finish({
                ...createClientAbortResult(),
                pageCleanupConfirmed,
                ...(stopResult ? { stopResult } : {})
            });
        }

        responseWaiter?.dispose();
        const stopResult = (sendInitiated || chatRequestObserved) && !streamCompleted
            ? await stopQwenGenerationOnce('generate_exception')
            : null;
        const cleanupFields = stopResult
            ? { pageCleanupConfirmed: Boolean(stopResult.stopped), stopResult }
            : {};
        const pageError = normalizePageError(err, meta);
        if (pageError) return finish({ ...pageError, ...cleanupFields });
        logger.error('适配器', 'Qwen 生成任务失败', { ...meta, error: err.message });
        return finish({ error: `生成任务失败: ${err.message}`, ...cleanupFields });
    } finally {
        responseWaiter?.dispose();
        if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onGenerateAbort);
        }
        // 精准解绑本次注册的拦截器（有界超时保护，绝不无限卡死 Worker 锁；超时或异常则标记页面需要隔离）
        if (routeRegistered && typeof page.unroute === 'function') {
            try {
                await runWithTimeout(
                    () => page.unroute(routeMatcher, routeHandler),
                    unrouteTimeoutMs,
                    'CLICK_TIMEOUT(route_cleanup)'
                );
            } catch (unrouteErr) {
                const pageClosed = typeof page?.isClosed === 'function' && page.isClosed();
                if (!pageClosed) {
                    logger.warn('适配器', `Qwen 路由拦截器解绑超时或失败，已标记页面需要安全隔离: ${unrouteErr.message}`, meta);
                    markPageInteractionPoisoned(page, 'route_cleanup_timeout');
                    if (finalResult && typeof finalResult === 'object') {
                        finalResult.pageCleanupConfirmed = false;
                    }
                }
            }
        }
    }
}

export { parseQwenSseBody, materializeQwenResponse };

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'qwen_text',
    displayName: 'Qwen (文本生成)',
    description: '使用 Qwen 官方网页 (chat.qwen.ai) 生成文本，支持登录态动态同步模型列表（含 Qwen4-Max 与展开更多模型）、强制禁用内置联网搜索/工具、快速/深度思考模式隔离与结构化工具调用。建议在虚拟显示器中登录 Qwen 账号使用。',

    getTargetUrl() {
        return TARGET_URL;
    },

    // 静态兜底目录（仅保留访客安全兜底；运行时由 syncModels 按 Worker 作用域从登录态 /api/v2/models 动态刷新）
    models: expandQwenAdapterModels(QWEN_FALLBACK_MODELS),

    // 动态模型目录同步钩子与登录态轻量检测钩子
    syncModels,
    isPageAuthenticated: isQwenPageAuthenticated,

    navigationHandlers: [],

    generate
};
