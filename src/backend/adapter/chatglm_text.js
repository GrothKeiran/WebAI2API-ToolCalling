/**
 * @fileoverview ChatGLM 官方网页 (https://chatglm.cn/) 文本生成适配器
 * @description
 * - 动态模型目录：通过 Worker 页面级被动监听捕获 `GET /chatglm/agent-api/operation/detail?tag=available_models_v2`
 *   （按 Worker 作用域隔离，零凭据/签名密钥硬编码），并严格依据服务端 `reasoning_efforts` 派生
 *   `<id>`（快速/low）、`<id>-thinking`（深度/high）、`<id>-deep-thinking`（极致/max）；
 * - 强制对话模式：每次从首页 `https://chatglm.cn/` 开始，通过 `div.mode-switch` 校验并强制处于「对话」模式，
 *   严禁进入「任务」模式；请求拦截器同时 fail-closed 拦截全部任务流端点；
 * - 强制禁用联网与内置工具：通过 `+` 菜单将「联网搜索」切换为「关闭」（确认 `button.network-status-button` 非激活态），
 *   并在 `POST /chatglm/agent-api/chat/stream` 路由拦截器强制改写并校验
 *   `meta_data.chat_mode = "main_chat"`、`meta_data.is_networking = false`、`meta_data.mcp_list = []`、
 *   `meta_data.selected_model` 与 `meta_data.reasoning_effort`（绝不修改 `messages` 正文）；
 * - 拟人化交互：统一复用 `src/backend/engine/utils.js` 的 `safeClick` / `safeHover` / `humanType`，
 *   模型切换与弹窗关闭后等待 DOM 稳定、重置页面 cursor 状态并重新解析控件句柄，确保连续多轮均有真实拟人轨迹；
 * - SSE 与 DOM 兜底隔离：通过 `chatglmSseParser.js` 严格区分 `think` 与 `text`，
 *   DOM 兜底严格排除 `.task-process` / `.process-node--think` / `.is-full-width`，仅提取最终正文气泡。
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
    CHATGLM_ORIGIN,
    CHATGLM_FALLBACK_MODELS,
    CHATGLM_EFFORT_ORDER,
    CHATGLM_DEFAULT_EFFORT_LABELS,
    expandChatglmAdapterModels,
    attachChatglmPageListener,
    isChatglmPageAuthenticated,
    fetchChatglmModels
} from '../catalog/chatglm.js';
import {
    parseChatglmSseBody,
    materializeChatglmResponse
} from '../catalog/chatglmSseParser.js';
import { registry } from '../registry.js';

const TARGET_URL = `${CHATGLM_ORIGIN}/`;

const CHATGLM_CHAT_STREAM_PATH = '/chatglm/agent-api/chat/stream';
const CHATGLM_BLOCKED_TASK_STREAM_PATHS = Object.freeze([
    '/chatglm/mainchat-api/engine/stream',
    '/chatglm/agent-api/stream',
    '/chatglm/backend-api/assistant/stream'
]);

export const CHATGLM_INPUT_SELECTORS = Object.freeze([
    'textarea.el-textarea__inner',
    '.chat-sender textarea',
    'textarea[placeholder*="聊聊天"]',
    'textarea'
]);

export const CHATGLM_SEND_BUTTON_SELECTORS = Object.freeze([
    'button.send-button[aria-label="发送"]',
    'button.send-button:not(.send-button--stop)',
    'button[aria-label="发送"]'
]);

export const CHATGLM_STOP_BUTTON_SELECTORS = Object.freeze([
    'button.send-button.send-button--stop[aria-label="停止生成"]',
    'button.send-button--stop'
]);

export const CHATGLM_MODEL_TRIGGER_SELECTORS = Object.freeze([
    'button.think-mode-button'
]);

export const CHATGLM_ADD_MENU_SELECTORS = Object.freeze([
    'button.tool-icon-button--add-menu[aria-label="添加"]',
    'button.tool-icon-button--add-menu',
    'button[aria-label="添加"]'
]);

export const CHATGLM_MODE_SWITCH_SELECTORS = Object.freeze([
    'div.mode-switch[aria-label="切换聊天模式"]',
    'div.mode-switch[data-tour="mode-switch"]',
    'div.mode-switch'
]);

const CHATGLM_THINK_POPUP_SELECTORS = Object.freeze([
    '.el-popper.chat-sender-think-popover',
    '.chat-sender-think-popover',
    '.sender-think-sub-popover'
]);

const CHATGLM_ADD_POPUP_SELECTORS = Object.freeze([
    '.el-popper.chat-sender-add-popover',
    '.chat-sender-add-popover',
    '.chat-sender-network-popover'
]);

const CHATGLM_ALL_POPUP_SELECTORS = Object.freeze([
    ...CHATGLM_THINK_POPUP_SELECTORS,
    ...CHATGLM_ADD_POPUP_SELECTORS
]);

const CHATGLM_CONTROL_CLICK_TIMEOUT_MS = 9000;
const CHATGLM_CONTROL_CURSOR_SPEED = 55;
const CHATGLM_TRIGGER_WAIT_MS = 4500;

/**
 * 精确判断 URL 是否为 ChatGLM 对话流接口 (`POST /chatglm/agent-api/chat/stream`)
 * @param {string|URL} url
 * @returns {boolean}
 */
export function isChatglmChatStreamUrl(url) {
    const href = typeof url === 'string' ? url : (url?.href || '');
    if (!href) return false;
    try {
        const parsed = new URL(href);
        return parsed.origin === CHATGLM_ORIGIN && parsed.pathname === CHATGLM_CHAT_STREAM_PATH;
    } catch {
        return false;
    }
}

/**
 * 精确判断 URL 是否属于禁止放行的任务/Agent/旧版流接口
 * @param {string|URL} url
 * @returns {boolean}
 */
export function isChatglmBlockedTaskStreamUrl(url) {
    const href = typeof url === 'string' ? url : (url?.href || '');
    if (!href) return false;
    try {
        const parsed = new URL(href);
        return parsed.origin === CHATGLM_ORIGIN && CHATGLM_BLOCKED_TASK_STREAM_PATHS.includes(parsed.pathname);
    } catch {
        return false;
    }
}

/**
 * 精确判断 URL 是否属于 ChatGLM 任意流接口（用于精准注册/解绑 page.route）
 * @param {string|URL} url
 * @returns {boolean}
 */
export function isChatglmAnyStreamUrl(url) {
    return isChatglmChatStreamUrl(url) || isChatglmBlockedTaskStreamUrl(url);
}

/**
 * 归一化 ChatGLM 模型显示名称用于精确比对（剥离 NEW/Beta 等尾部角标）
 * @param {string} raw
 * @returns {string}
 */
export function normalizeChatglmModelLabel(raw) {
    const lines = String(raw || '')
        .split(/\r?\n/)
        .map(line => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    if (lines.length === 0) return '';

    let primary = lines[0];
    // 若按钮包含 "GLM-5.4 深度" / "GLM-5.4 · 快速"，去掉尾部思考强度词以便单独比对主模型名
    primary = primary.replace(/\s*[·•]?\s*(?:快速|深度|极致|思考强度.*)$/i, '').trim();
    let prev = '';
    while (primary !== prev) {
        prev = primary;
        primary = primary.replace(/\s+(?:new|beta|preview|alpha|free|新|推荐|限免|免费|▾|▼|⌄|v)$/i, '').trim();
    }
    return primary.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 纯函数：改写 ChatGLM `POST /chatglm/agent-api/chat/stream` 请求体
 * - 深拷贝不原地修改入参，绝不修改 `messages` 正文；
 * - 强制 `meta_data.chat_mode = "main_chat"`、`meta_data.is_networking = false`、`meta_data.mcp_list = []`；
 * - 同步 `meta_data.selected_model` 与 `meta_data.reasoning_effort`。
 * @param {any} payload
 * @param {object} [options={}]
 * @param {string} [options.codeName]
 * @param {string} [options.reasoningEffort]
 * @returns {{ modified: boolean, payload: any }}
 */
export function rewriteChatglmRequestPayload(payload, options = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { modified: false, payload };
    }

    const { codeName, reasoningEffort } = options;
    const cloned = structuredClone(payload);
    let modified = false;

    if (!cloned.meta_data || typeof cloned.meta_data !== 'object' || Array.isArray(cloned.meta_data)) {
        cloned.meta_data = {};
        modified = true;
    }

    if (cloned.meta_data.chat_mode !== 'main_chat') {
        cloned.meta_data.chat_mode = 'main_chat';
        modified = true;
    }
    if (cloned.meta_data.is_networking !== false) {
        cloned.meta_data.is_networking = false;
        modified = true;
    }
    if (!Array.isArray(cloned.meta_data.mcp_list) || cloned.meta_data.mcp_list.length > 0) {
        cloned.meta_data.mcp_list = [];
        modified = true;
    }

    if (typeof codeName === 'string' && codeName.trim()) {
        const targetModel = codeName.trim();
        if (cloned.meta_data.selected_model !== targetModel) {
            cloned.meta_data.selected_model = targetModel;
            modified = true;
        }
    }

    if (typeof reasoningEffort === 'string' && CHATGLM_EFFORT_ORDER.includes(reasoningEffort.trim().toLowerCase())) {
        const targetEffort = reasoningEffort.trim().toLowerCase();
        if (cloned.meta_data.reasoning_effort !== targetEffort) {
            cloned.meta_data.reasoning_effort = targetEffort;
            modified = true;
        }
    }

    // 清理可能存在的顶层内置工具/MCP 字段（不动 messages）
    if (Array.isArray(cloned.mcp_list) && cloned.mcp_list.length > 0) {
        cloned.mcp_list = [];
        modified = true;
    }
    if (Array.isArray(cloned.tools) && cloned.tools.length > 0) {
        cloned.tools = [];
        modified = true;
    }

    return { modified, payload: modified ? cloned : payload };
}

/**
 * 校验改写后的 ChatGLM 请求体满足严格对话模式、禁搜、无内置 MCP 工具及模型/思考档位一致（fail-closed 守卫）
 * @param {any} payload
 * @param {{ codeName?: string, reasoningEffort?: string }} [expected={}]
 * @returns {{ ok: boolean, reason?: string }}
 */
export function verifyChatglmRequestSafeForSend(payload, expected = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { ok: false, reason: 'invalid_json_object' };
    }
    const meta = payload.meta_data;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        return { ok: false, reason: 'missing_meta_data' };
    }
    if (meta.chat_mode !== 'main_chat') {
        return { ok: false, reason: `chat_mode_not_main_chat:${String(meta.chat_mode || 'empty')}` };
    }
    if (meta.is_networking !== false) {
        return { ok: false, reason: 'is_networking_not_false' };
    }
    if (!Array.isArray(meta.mcp_list) || meta.mcp_list.length > 0) {
        return { ok: false, reason: 'mcp_list_not_empty' };
    }
    if (Array.isArray(payload.mcp_list) && payload.mcp_list.length > 0) {
        return { ok: false, reason: 'top_mcp_list_not_empty' };
    }
    if (Array.isArray(payload.tools) && payload.tools.length > 0) {
        return { ok: false, reason: 'native_tools_not_empty' };
    }
    if (expected.codeName && meta.selected_model !== expected.codeName) {
        return { ok: false, reason: `selected_model_mismatch:${String(meta.selected_model || 'empty')}` };
    }
    if (expected.reasoningEffort && meta.reasoning_effort !== expected.reasoningEffort) {
        return { ok: false, reason: `reasoning_effort_mismatch:${String(meta.reasoning_effort || 'empty')}` };
    }
    return { ok: true };
}

/**
 * 动态同步 ChatGLM 模型目录（自动按 reasoning_efforts 派生 -thinking / -deep-thinking）
 * @param {object} [context={}]
 */
export async function syncModels(context = {}) {
    const res = await fetchChatglmModels(context);
    if (!res.ok) {
        return res;
    }
    return {
        ...res,
        models: expandChatglmAdapterModels(res.models)
    };
}

/**
 * 检测页面是否存在阻塞发送的登录弹窗 / 验证码弹窗（fail-closed，绝不尝试绕过）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<string|null>}
 */
export async function detectChatglmBlockingDialog(page, options = {}) {
    if (!page || typeof page.evaluate !== 'function') return null;
    const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(100, options.timeoutMs) : 2000;
    try {
        const result = await runWithTimeout(
            () => page.evaluate(() => {
                const dialogs = Array.from(document.querySelectorAll('[role="dialog"], .el-dialog, .el-overlay-dialog, .login-dialog, .captcha-dialog'));
                for (const d of dialogs) {
                    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(d) : null;
                    if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) continue;
                    const rect = d.getBoundingClientRect?.();
                    if (rect && !(rect.width > 0 && rect.height > 0)) continue;
                    const text = (d.innerText || d.textContent || '').trim();
                    if (!text) continue;
                    if (/滑块验证|人机验证|安全验证|请完成验证|captcha|verify you are human/i.test(text)) {
                        return 'CAPTCHA_REQUIRED';
                    }
                    if (/扫码登录|手机号登录|验证码登录|登录后继续|请先登录|立即登录/i.test(text)) {
                        return 'LOGIN_REQUIRED';
                    }
                }
                return null;
            }),
            timeoutMs,
            'CLICK_TIMEOUT(blocking_dialog)'
        );
        if (result === 'CAPTCHA_REQUIRED') {
            return 'ChatGLM 页面触发人机验证弹窗，请先在虚拟显示器中手动完成验证';
        }
        if (result === 'LOGIN_REQUIRED') {
            return 'ChatGLM 页面需要登录，请先在虚拟显示器中完成账号登录';
        }
        return null;
    } catch {
        return null;
    }
}

async function isLocatorVisibleSafe(loc) {
    if (!loc) return false;
    if (typeof loc.isVisible === 'function') {
        return await runWithTimeout(() => loc.isVisible(), 1200, 'CLICK_TIMEOUT(locator_visible)').catch(() => false);
    }
    return true;
}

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

async function enumerateLocatorCandidates(group, maxItems = 16) {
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

export async function findVisibleChatglmControl(page, selectors) {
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

export async function waitForChatglmControlState(checkFn, timeoutMs = 1200, intervalMs = 100, signal = null) {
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

async function hasVisibleChatglmPopup(page, selectors = CHATGLM_ALL_POPUP_SELECTORS) {
    return Boolean(await findVisibleChatglmControl(page, selectors));
}

/**
 * 查找页面顶部非交互空白坐标点（供 Escape 无效的 Element Plus 浮层安全点击外部收起，绝不误点按钮/侧栏/浮层）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{ x: number, y: number }|null>}
 */
async function findSafeChatglmOutsideClickPoint(page) {
    if (!page || typeof page.evaluate !== 'function') return null;
    try {
        return await page.evaluate(() => {
            if (typeof window === 'undefined' || typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') {
                return null;
            }
            const vw = Math.max(320, window.innerWidth || 1280);
            const vh = Math.max(320, window.innerHeight || 720);
            const candidates = [
                { x: Math.round(vw * 0.55), y: 24 },
                { x: Math.round(vw * 0.65), y: 48 },
                { x: Math.round(vw * 0.5), y: Math.min(96, Math.round(vh * 0.12)) },
                { x: Math.round(vw * 0.78), y: 28 }
            ];
            const BLOCKED_SELECTOR = 'button, a, input, textarea, select, [role="button"], [role="menuitem"], [role="option"], [role="dialog"], aside, nav, .sidebar, .el-popper, .chat-sender';
            for (const pt of candidates) {
                const hit = document.elementFromPoint(pt.x, pt.y);
                if (!hit) continue;
                if (typeof hit.closest === 'function' && hit.closest(BLOCKED_SELECTOR)) {
                    continue;
                }
                return pt;
            }
            return null;
        });
    } catch {
        return null;
    }
}

/**
 * 关闭 ChatGLM 页面浮层并验证确实收起：
 * - 先尝试 Escape；因实测 ChatGLM `.chat-sender-add-popover` 不响应 Escape，
 *   仍打开时依次尝试点击触发器或非交互空白处安全收起并校验确实关闭。
 */
export async function closeChatglmPopups(page, options = {}) {
    const {
        popupSelectors = CHATGLM_ALL_POPUP_SELECTORS,
        toggleTrigger = null,
        alwaysEscape = false,
        signal = options.meta?.signal || null,
        meta = {}
    } = options;

    const isStillOpen = async () => await hasVisibleChatglmPopup(page, popupSelectors);
    const initiallyOpen = await isStillOpen();
    if (!initiallyOpen && !alwaysEscape) {
        return { closed: true };
    }

    await page.keyboard?.press?.('Escape').catch(() => { });
    const closedAfterEsc = await waitForChatglmControlState(async () => !(await isStillOpen()), 400, 80, signal);
    if (closedAfterEsc) {
        return { closed: true };
    }

    if (toggleTrigger && await isLocatorClickableVisible(toggleTrigger)) {
        logger.debug('适配器', 'ChatGLM 浮层 Escape 后未收起，点击触发器关闭浮层', meta);
        let toggleSucceeded = false;
        try {
            await safeClick(page, toggleTrigger, {
                bias: 'button',
                waitStable: false,
                timeout: 4500,
                cursorSpeed: CHATGLM_CONTROL_CURSOR_SPEED,
                signal
            });
            toggleSucceeded = true;
        } catch (err) {
            if (isClientAbortError(err, signal) || signal?.aborted) throw createClientAbortError();
        }
        if (!toggleSucceeded && typeof toggleTrigger.click === 'function') {
            const toggleDrain = await waitForInFlightPageOperations(page, 600);
            const toggleView = toggleDrain.drained && await isLocatorClickableVisible(toggleTrigger)
                ? await ensureChatglmControlInView(page, toggleTrigger, { timeout: 1200 })
                : null;
            if (toggleView && toggleView.inView && !toggleView.occluded) {
                await trackInFlightPageOperation(page, Promise.resolve(toggleTrigger.click({ timeout: 2500 }))).catch(() => { });
            }
        }
        const closedAfterToggle = await waitForChatglmControlState(async () => !(await isStillOpen()), 700, 90, signal);
        if (closedAfterToggle) {
            return { closed: true };
        }
    }

    // 实测 ChatGLM `.chat-sender-add-popover` 等 Element Plus 浮层需点击外部空白处关闭
    if (typeof page?.mouse?.click === 'function') {
        const safePt = await findSafeChatglmOutsideClickPoint(page);
        if (safePt) {
            logger.debug('适配器', `ChatGLM 浮层仍可见，点击安全空白区域 (${safePt.x}, ${safePt.y}) 收起浮层`, meta);
            await trackInFlightPageOperation(page, Promise.resolve(page.mouse.click(safePt.x, safePt.y))).catch(() => { });
            const closedAfterOutside = await waitForChatglmControlState(async () => !(await isStillOpen()), 700, 90, signal);
            if (closedAfterOutside) {
                return { closed: true };
            }
        }
    }

    await page.keyboard?.press?.('Escape').catch(() => { });
    const closedFinal = await waitForChatglmControlState(async () => !(await isStillOpen()), 500, 90, signal);
    return { closed: closedFinal };
}

/**
 * 确保控件位于真实视口与滚动容器可见区域，并检查遮挡
 */
export async function ensureChatglmControlInView(page, locator, options = {}) {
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
    if (typeof locator.evaluate === 'function') {
        try {
            const didScroll = await locator.evaluate((el) => {
                if (!el || typeof el.scrollIntoView !== 'function') return false;
                el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                return true;
            });
            if (didScroll) {
                scrolled = true;
                await sleep(80, 140);
            }
        } catch { /* ignore */ }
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
 * ChatGLM 状态驱动拟人化控件点击（复用通用 safeClick，严禁正常路径直接 force click 或穿透遮挡）
 */
export async function clickChatglmControl(page, locator, options = {}) {
    const {
        stage = '点击 ChatGLM 控件',
        bias = 'button',
        timeout = CHATGLM_CONTROL_CLICK_TIMEOUT_MS,
        cursorSpeed = CHATGLM_CONTROL_CURSOR_SPEED,
        verify = null,
        verifyTimeoutMs = 900,
        allowNativeFallback = false,
        allowDomFallback = false,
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
        } catch { /* ignore */ }
    }

    throwIfAborted(signal);
    const errors = [];
    const viewCheck = await ensureChatglmControlInView(page, locator, { timeout: Math.min(timeout, 2500) });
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
        return await waitForChatglmControlState(verify, verifyTimeoutMs, 90, signal);
    };

    let occludedError = null;
    try {
        if (await runHumanizedAttempt()) {
            return { method: 'safeClick' };
        }
        errors.push('safeClick(state_unchanged)');

        if (allowRetryOnUnchanged) {
            throwIfAborted(signal);
            await ensureChatglmControlInView(page, locator, { timeout: Math.min(timeout, 2000) });
            if (await runHumanizedAttempt()) {
                return { method: 'safeClick' };
            }
            errors.push('safeClickRetry(state_unchanged)');
        }
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        const msg = String(e?.message || 'safeClick_failed').replace(/\r?\n/g, ' ').slice(0, 140);
        if (typeof verify === 'function') {
            try {
                if (await verify()) {
                    return { method: 'safeClick' };
                }
            } catch { /* ignore */ }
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

    if (allowNativeFallback && typeof locator.click === 'function') {
        throwIfAborted(signal);
        // 严格门禁：仅当无遮挡、在途底层操作已排空、目标仍可见/未遮挡且预期状态尚未达成时，
        // 允许执行非 force 的原生 locator.click（保留 Playwright 命中与可交互校验，严禁 force 穿透）
        const fallbackDrain = await waitForInFlightPageOperations(page, Math.min(timeout, 1200));
        throwIfAborted(signal);
        if (!fallbackDrain.drained) {
            errors.push(`locatorClick(inflight_not_drained:${fallbackDrain.remaining})`);
        } else if (typeof verify === 'function' && await verify().catch(() => false)) {
            return { method: 'safeClick' };
        } else if (!(await isLocatorClickableVisible(locator))) {
            errors.push('locatorClick(not_visible)');
        } else {
            const recheckView = await ensureChatglmControlInView(page, locator, { timeout: Math.min(timeout, 1500) });
            throwIfAborted(signal);
            if (!recheckView.inView || recheckView.occluded) {
                const occluder = recheckView.hitTag
                    ? `${recheckView.hitTag}${recheckView.hitClass ? `.${recheckView.hitClass.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}`
                    : (recheckView.reason || 'occluded');
                throw new Error(`[${stage}] TARGET_OCCLUDED: 受控降级前复核未通过 (${occluder})`);
            }
            logger.warn('适配器', `[${stage}] 拟人点击未达成预期状态，执行受控非 force 原生点击降级`, { ...meta, stage });
            try {
                await trackInFlightPageOperation(
                    page,
                    Promise.resolve(locator.click({ timeout: Math.min(timeout, 4000) }))
                );
                if (typeof verify !== 'function' || await waitForChatglmControlState(verify, verifyTimeoutMs, 90, signal)) {
                    return { method: 'locatorClick' };
                }
                errors.push('locatorClick(state_unchanged)');
            } catch (e) {
                if (isClientAbortError(e, signal) || signal?.aborted) {
                    throw createClientAbortError();
                }
                const msg = String(e?.message || 'locator_click_failed').replace(/\r?\n/g, ' ').slice(0, 120);
                if (typeof verify === 'function' && await verify().catch(() => false)) {
                    return { method: 'locatorClick' };
                }
                errors.push(`locatorClick(${msg})`);
            }
        }
    }

    if (allowDomFallback && await isLocatorClickableVisible(locator) && typeof locator.evaluate === 'function') {
        throwIfAborted(signal);
        logger.warn('适配器', `[${stage}] 执行受控可见 DOM click 降级`, { ...meta, stage });
        try {
            await locator.evaluate((el) => {
                if (el && typeof el.click === 'function') el.click();
            });
            if (typeof verify !== 'function' || await waitForChatglmControlState(verify, verifyTimeoutMs, 90, signal)) {
                return { method: 'domClick' };
            }
            errors.push('domClick(state_unchanged)');
        } catch (e) {
            if (isClientAbortError(e, signal) || signal?.aborted) {
                throw createClientAbortError();
            }
            errors.push(`domClick(${String(e?.message || 'failed').slice(0, 100)})`);
        }
    }

    throw new Error(`[${stage}] 点击失败: ${errors.join(' -> ')}`);
}

/**
 * 读取首页模式切换栏状态（确认“对话”与“任务”激活态）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{ found: boolean, chatActive: boolean, taskActive: boolean, chatBtn: object|null }>}
 */
async function readChatglmModeSwitchState(page) {
    const switcher = await findVisibleChatglmControl(page, CHATGLM_MODE_SWITCH_SELECTORS);
    if (!switcher) {
        return { found: false, chatActive: false, taskActive: false, chatBtn: null };
    }
    const items = typeof switcher.locator === 'function'
        ? switcher.locator('button.mode-switch__item')
        : page.locator('button.mode-switch__item');
    const candidates = await enumerateLocatorCandidates(items, 8);

    let chatBtn = null;
    let chatActive = false;
    let taskActive = false;

    for (const btn of candidates) {
        if (!(await isLocatorClickableVisible(btn))) continue;
        const txt = ((await btn.innerText?.().catch(() => '')) || '').trim();
        const cls = ((await btn.getAttribute?.('class').catch(() => '')) || '');
        const ariaPressed = ((await btn.getAttribute?.('aria-pressed').catch(() => '')) || '').toLowerCase();
        const isActive = /(?:^|\s)mode-switch__item--active(?:\s|$)/.test(cls) || ariaPressed === 'true';

        if (/^对话$|chat/i.test(txt)) {
            chatBtn = btn;
            chatActive = isActive;
        } else if (/^任务$|task|agent/i.test(txt)) {
            taskActive = isActive;
        }
    }

    return { found: Boolean(chatBtn), chatActive, taskActive, chatBtn };
}

/**
 * 强制确保 ChatGLM 处于「对话」模式（严禁停留在「任务」模式）
 * @param {import('playwright-core').Page} page
 * @param {object} [meta={}]
 * @returns {Promise<{ ok: boolean, alreadyChatMode?: boolean, switched?: boolean, error?: string }>}
 */
export async function ensureChatglmChatMode(page, meta = {}) {
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : CHATGLM_CONTROL_CLICK_TIMEOUT_MS;

    const initial = await readChatglmModeSwitchState(page);
    throwIfAborted(signal);
    if (!initial.found) {
        return {
            ok: false,
            error: '[切换对话模式] 未找到可见的 ChatGLM 模式切换栏 (div.mode-switch)，无法确认处于对话模式'
        };
    }

    if (initial.chatActive && !initial.taskActive) {
        logger.debug('适配器', 'ChatGLM 已处于「对话」模式', meta);
        return { ok: true, alreadyChatMode: true };
    }

    logger.info('适配器', '检测到 ChatGLM 当前非对话模式（如任务模式），正在拟人切换至「对话」模式...', meta);
    try {
        await clickChatglmControl(page, initial.chatBtn, {
            stage: '切换至对话模式',
            bias: 'button',
            timeout: clickTimeoutMs,
            allowNativeFallback: true,
            allowDomFallback: false,
            allowRetryOnUnchanged: true,
            verifyHit: true,
            verify: async () => {
                const st = await readChatglmModeSwitchState(page);
                return st.found && st.chatActive && !st.taskActive;
            },
            verifyTimeoutMs: 1400,
            signal,
            meta
        });
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        return { ok: false, error: `[切换对话模式] ${e.message}` };
    }

    await sleep(160, 260, signal);
    const verified = await readChatglmModeSwitchState(page);
    throwIfAborted(signal);
    if (!verified.found || !verified.chatActive || verified.taskActive) {
        return { ok: false, error: '[切换对话模式] 切换后未能确认「对话」模式激活，已阻止在任务模式下发送' };
    }
    return { ok: true, switched: true };
}

/**
 * 读取模型按钮当前展示的模型名与思考强度文本
 * @param {import('playwright-core').Locator} trigger
 * @returns {Promise<{ raw: string, modelLabel: string, effortText: string }>}
 */
async function readChatglmTriggerState(trigger) {
    const raw = ((await trigger.innerText?.().catch(() => '')) || '').trim();
    let effortText = '';
    if (typeof trigger.locator === 'function') {
        const thinkNode = trigger.locator('.think-text').first();
        if (await thinkNode.count().catch(() => 0) > 0) {
            effortText = ((await thinkNode.innerText().catch(() => '')) || '').trim();
        }
    }
    if (!effortText) {
        const m = raw.match(/(快速|深度|极致)/);
        if (m) effortText = m[1];
    }
    return {
        raw,
        modelLabel: normalizeChatglmModelLabel(raw),
        effortText
    };
}

/**
 * 通过页面 `button.think-mode-button` 选择目标模型与思考强度（快速/深度/极致）
 * 并在模型切换完成后：等待 DOM 稳定 -> 确认弹窗关闭 -> 重置页面 cursor 状态 -> 重新解析触发器核验结果。
 * @param {import('playwright-core').Page} page
 * @param {object} modelConfig
 * @param {object} [meta={}]
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function selectChatglmModelAndEffort(page, modelConfig, meta = {}) {
    if (!modelConfig) return { ok: true };
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    const targetDisplay = (modelConfig.displayName || modelConfig.codeName || modelConfig.id).trim();
    const targetCode = (modelConfig.codeName || modelConfig.id).trim();
    const normalizedTargets = new Set(
        [normalizeChatglmModelLabel(targetDisplay), normalizeChatglmModelLabel(targetCode)].filter(Boolean)
    );

    const declaredEfforts = Array.isArray(modelConfig.reasoningEfforts) && modelConfig.reasoningEfforts.length > 0
        ? modelConfig.reasoningEfforts
        : null;
    let desiredEffort = (modelConfig.reasoningEffort || 'low').toLowerCase();
    if (declaredEfforts && !declaredEfforts.includes(desiredEffort)) {
        desiredEffort = declaredEfforts.includes('low') ? 'low' : declaredEfforts[0];
    }
    const desiredEffortLabel = modelConfig.effortLabel
        || CHATGLM_DEFAULT_EFFORT_LABELS[desiredEffort]
        || '快速';

    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : CHATGLM_CONTROL_CLICK_TIMEOUT_MS;
    const triggerWaitMs = Number.isFinite(meta?.modelTriggerTimeoutMs)
        ? meta.modelTriggerTimeoutMs
        : CHATGLM_TRIGGER_WAIT_MS;

    const findTrigger = async () => await findVisibleChatglmControl(page, CHATGLM_MODEL_TRIGGER_SELECTORS);

    let trigger = null;
    const deadline = Date.now() + Math.max(0, triggerWaitMs);
    while (true) {
        throwIfAborted(signal);
        trigger = await findTrigger();
        if (trigger) break;
        if (Date.now() >= deadline) break;
        await sleep(120, 180, signal);
    }

    if (!trigger) {
        return { ok: false, error: `[定位模型选择器] 未找到可见的 ChatGLM 模型选择器 (button.think-mode-button)，目标: ${targetDisplay}` };
    }

    try {
        const currentState = await readChatglmTriggerState(trigger);
        const modelAlreadyMatched = Boolean(currentState.modelLabel && normalizedTargets.has(currentState.modelLabel));
        const effortAlreadyMatched = !desiredEffortLabel || currentState.effortText.includes(desiredEffortLabel);

        if (modelAlreadyMatched && effortAlreadyMatched) {
            const closeRes = await closeChatglmPopups(page, {
                popupSelectors: CHATGLM_THINK_POPUP_SELECTORS,
                toggleTrigger: trigger,
                meta
            });
            if (!closeRes.closed) {
                return { ok: false, error: '[关闭模型菜单] 当前模型与思考强度已匹配，但残留弹窗未能收起' };
            }
            logger.debug('适配器', `ChatGLM 当前已是目标模型与思考强度: ${targetDisplay} (${desiredEffortLabel})`, meta);
            return { ok: true };
        }

        const openThinkMenu = async () => {
            const freshTrigger = (await findTrigger()) || trigger;
            const popoverAlreadyOpen = await hasVisibleChatglmPopup(page, ['.el-popper.chat-sender-think-popover', '.chat-sender-think-popover']);
            if (popoverAlreadyOpen) return freshTrigger;
            await clickChatglmControl(page, freshTrigger, {
                stage: '打开 ChatGLM 模型菜单',
                bias: 'button',
                timeout: clickTimeoutMs,
                allowNativeFallback: true,
                allowDomFallback: false,
                allowRetryOnUnchanged: true,
                verifyHit: true,
                verify: async () => await hasVisibleChatglmPopup(page, ['.el-popper.chat-sender-think-popover', '.chat-sender-think-popover']),
                verifyTimeoutMs: 1600,
                signal,
                meta
            });
            return freshTrigger;
        };

        // 1. 若需要切换基础模型
        if (!modelAlreadyMatched) {
            await openThinkMenu();

            const modelRows = page.locator('button.sender-think-menu__row--model');
            const candidates = await enumerateLocatorCandidates(modelRows, 20);
            let matchedRow = null;
            for (const row of candidates) {
                if (!(await isLocatorClickableVisible(row))) continue;
                const rowText = await row.innerText?.().catch(() => '');
                const norm = normalizeChatglmModelLabel(rowText);
                if (norm && normalizedTargets.has(norm)) {
                    matchedRow = row;
                    break;
                }
            }

            if (!matchedRow) {
                await closeChatglmPopups(page, { popupSelectors: CHATGLM_THINK_POPUP_SELECTORS, toggleTrigger: trigger, meta });
                return { ok: false, error: `[查找目标模型项] ChatGLM 模型菜单中未找到目标模型: ${targetDisplay}` };
            }

            logger.info('适配器', `切换 ChatGLM 模型 -> ${targetDisplay}`, meta);
            await clickChatglmControl(page, matchedRow, {
                stage: '选择 ChatGLM 模型项',
                bias: 'button',
                timeout: clickTimeoutMs,
                allowNativeFallback: false,
                allowDomFallback: false,
                verifyHit: true,
                meta
            });

            // 模型切换后等待 Vue/DOM 稳定并重置 cursor 状态，随后重新解析 trigger
            await sleep(200, 320, signal);
            resetPageInteractionState(page);
        }

        // 2. 复核思考强度，若未匹配则展开二级菜单 .sender-think-sub-popover 切换（走廊拟人轨迹 + 至多一次安全恢复）
        throwIfAborted(signal);
        const refreshedTriggerForEffort = (await findTrigger()) || trigger;
        const postModelState = await readChatglmTriggerState(refreshedTriggerForEffort);
        const needEffortSwitch = Boolean(desiredEffortLabel) && !postModelState.effortText.includes(desiredEffortLabel);

        if (needEffortSwitch) {
            const checkEffortApplied = async () => {
                const latestTrigger = await findTrigger();
                if (!latestTrigger) return false;
                const latestState = await readChatglmTriggerState(latestTrigger);
                return Boolean(desiredEffortLabel) && latestState.effortText.includes(desiredEffortLabel);
            };

            let effortDone = false;
            let lastEffortError = null;
            for (let attempt = 0; attempt < 2 && !effortDone; attempt++) {
                throwIfAborted(signal);
                if (attempt > 0) {
                    logger.debug('适配器', `ChatGLM 思考强度二级菜单首次切换未完成，收起浮层后重试一次 -> ${desiredEffortLabel}`, meta);
                    await closeChatglmPopups(page, {
                        popupSelectors: CHATGLM_THINK_POPUP_SELECTORS,
                        toggleTrigger: (await findTrigger()) || trigger,
                        alwaysEscape: true,
                        meta
                    });
                    await sleep(140, 220, signal);
                    if (await checkEffortApplied()) {
                        effortDone = true;
                        break;
                    }
                }

                await openThinkMenu();

                const subEntry = await findVisibleChatglmControl(page, [
                    'button.sender-think-menu__row--has-submenu',
                    '.sender-think-menu button:has-text("思考强度")'
                ]);
                if (!subEntry) {
                    break;
                }

                const isSubOpen = async () => await hasVisibleChatglmPopup(page, ['.sender-think-sub-popover']);
                if (!(await isSubOpen())) {
                    await safeHover(page, subEntry, {
                        bias: 'center',
                        timeout: Math.min(clickTimeoutMs, 3500),
                        cursorSpeed: CHATGLM_CONTROL_CURSOR_SPEED,
                        signal
                    }).catch((err) => {
                        if (isClientAbortError(err, signal)) throw err;
                    });
                    await sleep(180, 280, signal);
                }
                if (!(await isSubOpen())) {
                    await clickChatglmControl(page, subEntry, {
                        stage: '展开 ChatGLM 思考强度子菜单',
                        bias: 'button',
                        timeout: clickTimeoutMs,
                        allowNativeFallback: false,
                        allowDomFallback: false,
                        verifyHit: true,
                        verify: isSubOpen,
                        verifyTimeoutMs: 1400,
                        signal,
                        meta
                    });
                }

                const subRows = page.locator('button.sender-think-sub-menu__row');
                const subCandidates = await enumerateLocatorCandidates(subRows, 10);
                let matchedEffortRow = null;
                for (const row of subCandidates) {
                    if (!(await isLocatorClickableVisible(row))) continue;
                    const txt = ((await row.innerText?.().catch(() => '')) || '').trim();
                    if (txt.includes(desiredEffortLabel)) {
                        matchedEffortRow = row;
                        break;
                    }
                }

                if (!matchedEffortRow) {
                    logger.debug('适配器', `ChatGLM 思考强度子菜单中未找到 "${desiredEffortLabel}"，将由请求级路由强制对齐 ${desiredEffort}`, meta);
                    break;
                }

                const corridor = await measureChatglmSubmenuCorridor(page, subEntry, ['.sender-think-sub-popover']);
                const clickOpts = {
                    stage: '选择 ChatGLM 思考强度',
                    bias: 'button',
                    timeout: clickTimeoutMs,
                    allowNativeFallback: false,
                    allowDomFallback: false,
                    allowRetryOnUnchanged: false,
                    verifyHit: true,
                    pathStyle: 'submenu',
                    corridor,
                    signal,
                    meta
                };

                try {
                    if (attempt === 0) {
                        logger.info('适配器', `切换 ChatGLM 思考强度 -> ${desiredEffortLabel} (${desiredEffort})`, meta);
                    }
                    await clickChatglmControl(page, matchedEffortRow, clickOpts);
                    await sleep(160, 260, signal);
                    effortDone = await waitForChatglmControlState(checkEffortApplied, 800, 100, signal);
                    if (!effortDone) {
                        lastEffortError = new Error(`思考强度未切换为 ${desiredEffortLabel}`);
                    }
                } catch (err) {
                    if (isClientAbortError(err, signal) || signal?.aborted) {
                        throw createClientAbortError();
                    }
                    lastEffortError = err;
                    if (await checkEffortApplied()) {
                        effortDone = true;
                    }
                }
            }

            if (!effortDone && lastEffortError) {
                logger.debug('适配器', `ChatGLM 思考强度 UI 切换重试后未确认生效 (${lastEffortError.message})，继续校验菜单关闭并由请求级路由强制对齐 ${desiredEffort}`, meta);
            }
        }

        // 3. 确认模型与子菜单完全收起、等待 DOM 稳定、重置 cursor 状态并重新解析 trigger 验收
        throwIfAborted(signal);
        const freshTriggerFinal = (await findTrigger()) || trigger;
        const closeRes = await closeChatglmPopups(page, {
            popupSelectors: CHATGLM_THINK_POPUP_SELECTORS,
            toggleTrigger: freshTriggerFinal,
            meta
        });
        if (!closeRes.closed) {
            return { ok: false, error: '[关闭模型菜单] 切换模型后弹窗未能收起，已阻止继续操作' };
        }

        await sleep(160, 260, signal);
        resetPageInteractionState(page);

        const verifyTrigger = await findTrigger();
        if (!verifyTrigger) {
            return { ok: false, error: '[确认模型切换] 切换后未能重新定位模型选择器' };
        }
        const finalState = await readChatglmTriggerState(verifyTrigger);
        if (!finalState.modelLabel || !normalizedTargets.has(finalState.modelLabel)) {
            return {
                ok: false,
                error: `[确认模型切换] ChatGLM 模型切换校验不匹配: 期望 ${targetDisplay}，实际为 ${finalState.raw || 'unknown'}`
            };
        }

        return { ok: true };
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            resetPageInteractionState(page, { keepCursorPos: true });
            throw createClientAbortError();
        }
        await closeChatglmPopups(page, { popupSelectors: CHATGLM_THINK_POPUP_SELECTORS, toggleTrigger: trigger, meta }).catch(() => { });
        resetPageInteractionState(page);
        return { ok: false, error: `切换 ChatGLM 模型失败: ${e.message}` };
    }
}

/**
 * 测量悬停二级菜单走廊矩形（父项与当前可见子菜单的真实视口盒模型；任一缺失则返回 null）
 * @param {import('playwright-core').Page} page
 * @param {import('playwright-core').Locator} parentLocator
 * @param {string[]} popupSelectors
 * @returns {Promise<{ parentRect: object, popupRect: object }|null>}
 */
async function measureChatglmSubmenuCorridor(page, parentLocator, popupSelectors) {
    if (!parentLocator || typeof parentLocator.boundingBox !== 'function') return null;
    try {
        const parentRect = await parentLocator.boundingBox({ timeout: 800 }).catch(() => null);
        if (!parentRect || !(parentRect.width > 0 && parentRect.height > 0)) return null;
        const popupLoc = await findVisibleChatglmControl(page, popupSelectors);
        if (!popupLoc || typeof popupLoc.boundingBox !== 'function') return null;
        const popupRect = await popupLoc.boundingBox({ timeout: 800 }).catch(() => null);
        if (!popupRect || !(popupRect.width > 0 && popupRect.height > 0)) return null;
        return { parentRect, popupRect };
    } catch {
        return null;
    }
}

/**
 * 精确判断 ChatGLM 联网子菜单选项（如「关闭」）是否明确可见且处于已勾选态（避免隐藏 svg 误判）
 * @param {import('playwright-core').Locator} optionLocator
 * @returns {Promise<boolean>}
 */
async function isChatglmNetworkOptionChecked(optionLocator) {
    if (!optionLocator) return false;
    if (typeof optionLocator.locator === 'function') {
        const checks = optionLocator.locator('svg.sender-network-menu__check, .sender-network-menu__check');
        const candidates = await enumerateLocatorCandidates(checks, 4);
        for (const icon of candidates) {
            if (await isLocatorClickableVisible(icon)) {
                return true;
            }
        }
    }
    if (typeof optionLocator.getAttribute === 'function') {
        const ariaChecked = ((await optionLocator.getAttribute('aria-checked').catch(() => '')) || '').trim().toLowerCase();
        const ariaSelected = ((await optionLocator.getAttribute('aria-selected').catch(() => '')) || '').trim().toLowerCase();
        if (ariaChecked === 'true' || ariaSelected === 'true') {
            return true;
        }
    }
    return false;
}

/**
 * 检测 ChatGLM 联网状态按钮是否已显示为“已关闭”状态（同时暴露是否存在矛盾的 active 状态）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{ badgeVisible: boolean, isOff: boolean, isActive: boolean }>}
 */
async function checkChatglmNetworkOffBadge(page) {
    const badge = await findVisibleChatglmControl(page, ['button.network-status-button']);
    if (!badge) {
        return { badgeVisible: false, isOff: false, isActive: false };
    }
    const cls = ((await badge.getAttribute?.('class').catch(() => '')) || '');
    const active = /(?:^|\s)network-status-button--active(?:\s|$)/.test(cls);
    return { badgeVisible: true, isOff: !active, isActive: active };
}

/**
 * 打开 `+` 菜单 -> 悬停/展开「联网搜索」二级菜单 -> 定位「关闭」选项与父项矩形
 * @param {import('playwright-core').Page} page
 * @param {number} clickTimeoutMs
 * @param {object} meta
 */
async function openChatglmNetworkSubmenu(page, clickTimeoutMs, meta) {
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    const addBtn = await findVisibleChatglmControl(page, CHATGLM_ADD_MENU_SELECTORS);
    if (!addBtn) {
        return { ok: false, addBtn: null, error: '[禁用联网搜索] 未找到可见的 ChatGLM `+` 工具菜单按钮' };
    }

    try {
        await clickChatglmControl(page, addBtn, {
            stage: '打开 ChatGLM 工具菜单',
            bias: 'button',
            timeout: clickTimeoutMs,
            allowNativeFallback: true,
            allowDomFallback: false,
            allowRetryOnUnchanged: true,
            verifyHit: true,
            verify: async () => await hasVisibleChatglmPopup(page, ['.el-popper.chat-sender-add-popover', '.chat-sender-add-popover']),
            verifyTimeoutMs: 1600,
            signal,
            meta
        });
    } catch (openErr) {
        if (isClientAbortError(openErr, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        return { ok: false, addBtn, error: openErr?.message || '[打开 ChatGLM 工具菜单] 点击失败' };
    }

    const addRows = page.locator('button.sender-add-menu__row');
    const addCandidates = await enumerateLocatorCandidates(addRows, 10);
    let networkRow = null;
    for (const row of addCandidates) {
        if (!(await isLocatorClickableVisible(row))) continue;
        const txt = ((await row.innerText?.().catch(() => '')) || '').trim();
        if (/联网搜索|联网|网络搜索|Web\s*Search/i.test(txt)) {
            networkRow = row;
            break;
        }
    }

    if (!networkRow) {
        await closeChatglmPopups(page, { popupSelectors: CHATGLM_ADD_POPUP_SELECTORS, toggleTrigger: addBtn, alwaysEscape: true, meta });
        return { ok: false, addBtn, error: '[禁用联网搜索] ChatGLM `+` 菜单中未找到「联网搜索」项' };
    }

    const isNetworkMenuOpen = async () => await hasVisibleChatglmPopup(page, ['.chat-sender-network-popover']);
    if (!(await isNetworkMenuOpen())) {
        await safeHover(page, networkRow, {
            bias: 'center',
            timeout: Math.min(clickTimeoutMs, 3500),
            cursorSpeed: CHATGLM_CONTROL_CURSOR_SPEED,
            signal
        }).catch((err) => {
            if (isClientAbortError(err, signal)) throw err;
        });
        await sleep(180, 280, signal);
    }
    if (!(await isNetworkMenuOpen())) {
        try {
            await clickChatglmControl(page, networkRow, {
                stage: '展开 ChatGLM 联网搜索子菜单',
                bias: 'button',
                timeout: clickTimeoutMs,
                allowNativeFallback: true,
                allowDomFallback: false,
                verifyHit: true,
                verify: isNetworkMenuOpen,
                verifyTimeoutMs: 1400,
                signal,
                meta
            });
        } catch (expandErr) {
            if (isClientAbortError(expandErr, signal) || signal?.aborted) {
                throw createClientAbortError();
            }
            return { ok: false, addBtn, error: expandErr?.message || '[展开 ChatGLM 联网搜索子菜单] 点击失败' };
        }
    }

    const netRows = page.locator('button.sender-network-menu__row');
    const netCandidates = await enumerateLocatorCandidates(netRows, 8);
    let closeOption = null;
    for (const row of netCandidates) {
        if (!(await isLocatorClickableVisible(row))) continue;
        const txt = ((await row.innerText?.().catch(() => '')) || '').trim();
        if (/关闭|不再联网/.test(txt)) {
            closeOption = row;
            break;
        }
    }

    if (!closeOption) {
        await closeChatglmPopups(page, { popupSelectors: CHATGLM_ADD_POPUP_SELECTORS, toggleTrigger: addBtn, alwaysEscape: true, meta });
        return { ok: false, addBtn, error: '[禁用联网搜索] 联网子菜单中未找到「关闭」选项' };
    }

    return { ok: true, addBtn, networkRow, closeOption };
}

/**
 * 通过页面 `+` 菜单强制关闭 ChatGLM 联网搜索：
 * - 幂等跳过已确认关闭态；
 * - 使用走廊拟人轨迹（pathStyle='submenu'）由「联网搜索」平滑进入二级菜单点击「关闭」，避免弧线划出热区导致子菜单收起；
 * - 若首次移动/点击途中菜单收起或未确认生效，安全收起浮层后重新悬停并最多恢复一次；
 * - 成功必须具备明确 UI 证据（关闭徽标非激活态，或重开菜单后「关闭」可见勾选且无矛盾激活态）；两次仍无法确认则阻止发送。
 * @param {import('playwright-core').Page} page
 * @param {object} [meta={}]
 * @returns {Promise<{ ok: boolean, alreadyDisabled?: boolean, updated?: boolean, error?: string }>}
 */
export async function ensureChatglmWebSearchDisabled(page, meta = {}) {
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : CHATGLM_CONTROL_CLICK_TIMEOUT_MS;

    let addBtn = null;
    try {
        // 先确保无残留浮层遮挡
        const preClose = await closeChatglmPopups(page, { meta });
        throwIfAborted(signal);
        if (!preClose.closed) {
            return { ok: false, error: '[禁用联网搜索] 页面存在无法收起的残留浮层' };
        }

        // 1. 幂等检查：若 `button.network-status-button` 已显示且非 active，说明联网已关闭
        const badgeState = await checkChatglmNetworkOffBadge(page);
        if (badgeState.badgeVisible && badgeState.isOff) {
            logger.debug('适配器', 'ChatGLM 联网搜索已处于关闭状态（幂等跳过）', meta);
            return { ok: true, alreadyDisabled: true };
        }

        let lastAttemptError = '';
        for (let attempt = 0; attempt < 2; attempt++) {
            throwIfAborted(signal);
            if (attempt > 0) {
                logger.warn('适配器', `ChatGLM 关闭联网搜索第 1 次尝试未确认生效 (${lastAttemptError || 'badge_unverified'})，收起浮层后重新悬停重试一次...`, meta);
                const resetClose = await closeChatglmPopups(page, {
                    popupSelectors: CHATGLM_ADD_POPUP_SELECTORS,
                    toggleTrigger: addBtn,
                    alwaysEscape: true,
                    meta
                });
                if (!resetClose.closed) {
                    return { ok: false, error: '[禁用联网搜索] 重试前无法收起残留联网菜单，已阻止发送' };
                }
                await sleep(140, 220, signal);

                // 重试前先检查是否其实已经关闭成功
                const retryBadge = await checkChatglmNetworkOffBadge(page);
                if (retryBadge.badgeVisible && retryBadge.isOff) {
                    logger.info('适配器', 'ChatGLM 内置「联网搜索」已关闭并校验生效', meta);
                    return { ok: true, updated: true };
                }
            }

            const opened = await openChatglmNetworkSubmenu(page, clickTimeoutMs, meta);
            addBtn = opened.addBtn || addBtn;
            if (!opened.ok) {
                lastAttemptError = opened.error;
                continue;
            }

            const { networkRow, closeOption } = opened;

            // 若「关闭」已明确可见勾选且工具栏无矛盾 active 徽标，幂等关闭菜单返回
            const currentBadge = await checkChatglmNetworkOffBadge(page);
            const alreadyChecked = !currentBadge.isActive && await isChatglmNetworkOptionChecked(closeOption);
            if (alreadyChecked) {
                const closedRes = await closeChatglmPopups(page, {
                    popupSelectors: CHATGLM_ADD_POPUP_SELECTORS,
                    toggleTrigger: addBtn,
                    alwaysEscape: true,
                    meta
                });
                if (!closedRes.closed) {
                    return { ok: false, error: '[禁用联网搜索] 联网菜单未能正常收起' };
                }
                if (attempt > 0) {
                    logger.info('适配器', 'ChatGLM 内置「联网搜索」已通过重开菜单勾选态校验关闭生效', meta);
                    return { ok: true, updated: true };
                }
                return { ok: true, alreadyDisabled: true };
            }

            const corridor = await measureChatglmSubmenuCorridor(page, networkRow, ['.chat-sender-network-popover']);
            if (attempt === 0) {
                logger.info('适配器', '关闭 ChatGLM 内置「联网搜索」...', meta);
            }

            try {
                await clickChatglmControl(page, closeOption, {
                    stage: '选择关闭联网搜索',
                    bias: 'button',
                    timeout: clickTimeoutMs,
                    allowNativeFallback: false,
                    allowDomFallback: false,
                    allowRetryOnUnchanged: false,
                    verifyHit: true,
                    pathStyle: 'submenu',
                    corridor,
                    signal,
                    meta
                });
            } catch (clickErr) {
                if (isClientAbortError(clickErr, signal) || signal?.aborted) {
                    throw createClientAbortError();
                }
                lastAttemptError = clickErr?.message || 'close_option_click_failed';
                // 即使点击抛错也检查是否已经达成关闭态（避免重复点击）
                const postErrBadge = await checkChatglmNetworkOffBadge(page);
                if (postErrBadge.badgeVisible && postErrBadge.isOff) {
                    const closedAfterErr = await closeChatglmPopups(page, {
                        popupSelectors: CHATGLM_ADD_POPUP_SELECTORS,
                        toggleTrigger: addBtn,
                        meta
                    });
                    if (closedAfterErr.closed) {
                        logger.info('适配器', 'ChatGLM 内置「联网搜索」已关闭并校验生效', meta);
                        return { ok: true, updated: true };
                    }
                }
                continue;
            }

            await sleep(160, 260, signal);
            const closedRes = await closeChatglmPopups(page, {
                popupSelectors: CHATGLM_ADD_POPUP_SELECTORS,
                toggleTrigger: addBtn,
                meta
            });
            if (!closedRes.closed) {
                lastAttemptError = 'menu_not_closed';
                continue;
            }

            const badgeVerified = await waitForChatglmControlState(async () => {
                const st = await checkChatglmNetworkOffBadge(page);
                return st.badgeVisible && st.isOff;
            }, 1200, 100, signal);

            if (badgeVerified) {
                logger.info('适配器', 'ChatGLM 内置「联网搜索」已关闭并校验生效', meta);
                return { ok: true, updated: true };
            }

            lastAttemptError = 'network-status-button 未进入关闭态';
        }

        // 两次点击后若仍未见关闭徽标，做一次只读重开菜单确认（兼容不渲染徽标但明确勾选「关闭」的 UI 变体，前提无矛盾激活态）
        throwIfAborted(signal);
        const finalBadge = await checkChatglmNetworkOffBadge(page);
        if (!finalBadge.isActive) {
            const verifyOpened = await openChatglmNetworkSubmenu(page, clickTimeoutMs, meta).catch((err) => {
                if (isClientAbortError(err, signal) || signal?.aborted) throw createClientAbortError();
                return { ok: false };
            });
            if (verifyOpened.ok) {
                const confirmedChecked = await isChatglmNetworkOptionChecked(verifyOpened.closeOption);
                const verifyClosed = await closeChatglmPopups(page, {
                    popupSelectors: CHATGLM_ADD_POPUP_SELECTORS,
                    toggleTrigger: verifyOpened.addBtn || addBtn,
                    alwaysEscape: true,
                    meta
                });
                if (confirmedChecked && verifyClosed.closed) {
                    logger.info('适配器', 'ChatGLM 内置「联网搜索」已通过重开菜单勾选态校验关闭生效', meta);
                    return { ok: true, updated: true };
                }
            }
        }

        await closeChatglmPopups(page, {
            popupSelectors: CHATGLM_ADD_POPUP_SELECTORS,
            toggleTrigger: addBtn,
            alwaysEscape: true,
            meta
        }).catch(() => { });

        return {
            ok: false,
            error: `[禁用联网搜索] 未能确认 ChatGLM 联网搜索已关闭 (${lastAttemptError || 'network-status-button 未进入关闭态'})`
        };
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            resetPageInteractionState(page, { keepCursorPos: true });
            throw createClientAbortError();
        }
        await closeChatglmPopups(page, { popupSelectors: CHATGLM_ADD_POPUP_SELECTORS, toggleTrigger: addBtn, alwaysEscape: true, meta }).catch(() => { });
        return { ok: false, error: `关闭 ChatGLM 联网搜索失败: ${e.message}` };
    }
}

/**
 * 校验候选输入框是否为合法的 ChatGLM 主对话输入框（严格排除隐藏、禁用、侧栏、弹窗、搜索框）
 */
async function isValidChatglmInputCandidate(cand) {
    if (!cand) return false;
    if (!(await isLocatorClickableVisible(cand))) return false;
    if (typeof cand.isDisabled === 'function' && await cand.isDisabled().catch(() => false)) {
        return false;
    }
    if (typeof cand.evaluate === 'function') {
        const metaCheck = await runWithTimeout(
            () => cand.evaluate((el) => {
                if (!el || el.disabled || el.readOnly) return { valid: false };
                if (typeof getComputedStyle === 'function') {
                    const cs = getComputedStyle(el);
                    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0' || cs.pointerEvents === 'none') {
                        return { valid: false };
                    }
                }
                const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
                if (rect && !(rect.width > 0 && rect.height > 0)) return { valid: false };

                const placeholder = (el.getAttribute?.('placeholder') || '').trim();
                const aria = (el.getAttribute?.('aria-label') || '').trim();
                if (/搜索历史|搜索对话|search\s*chats/i.test(`${placeholder} ${aria}`)) {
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
                        /(?:^|[\s_-])(sidebar|side-bar|el-popper|el-dialog|chat-sender-think-popover|chat-sender-add-popover)(?:$|[\s_-])/i.test(cls)
                    ) {
                        return { valid: false };
                    }
                    cur = cur.parentElement;
                }
                return { valid: true };
            }),
            2000,
            'CLICK_TIMEOUT(input_check)'
        ).catch(() => ({ valid: true }));
        if (metaCheck && metaCheck.valid === false) return false;
    }
    return true;
}

/**
 * 统一解析可见的 ChatGLM 主对话输入框
 */
export async function resolveChatglmMessageInput(page, options = {}) {
    const timeout = Number.isFinite(options.timeout) ? options.timeout : TIMEOUTS.INPUT_WAIT;
    const signal = options.signal || null;
    throwIfAborted(signal);
    const startTime = Date.now();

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
            for (const sel of CHATGLM_INPUT_SELECTORS) {
                const group = page.locator(sel);
                const candidates = await enumerateLocatorCandidates(group, 10);
                for (const cand of candidates) {
                    throwIfAborted(signal);
                    if (await isValidChatglmInputCandidate(cand)) {
                        return cand;
                    }
                }
            }
        }
        if (Date.now() >= deadline) {
            const blocking = await detectChatglmBlockingDialog(page);
            if (blocking) throw new Error(blocking);
            throw new Error('未找到可用的 ChatGLM 对话输入框 (textarea.el-textarea__inner)');
        }
        await sleep(120, 200, signal);
    }
}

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

async function readInputElementValue(target, timeoutMs = 2000) {
    if (!target || typeof target.evaluate !== 'function') {
        return { available: false, value: '' };
    }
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
    } catch { /* ignore */ }
    return { available: false, value: '' };
}

function normalizePromptNewlines(s) {
    return String(s || '').replace(/\r\n?/g, '\n');
}

/**
 * 聚焦 ChatGLM 主输入框并拟人输入提示词（复用同一目标，校验焦点与内容完整，绝不记录 prompt 原文）
 */
export async function focusChatglmMessageInput(page, prompt, meta = {}) {
    const signal = meta?.signal || null;
    throwIfAborted(signal);
    const clickTimeoutMs = Number.isFinite(meta?.controlClickTimeoutMs)
        ? meta.controlClickTimeoutMs
        : CHATGLM_CONTROL_CLICK_TIMEOUT_MS;
    const inputTimeoutMs = Number.isFinite(meta?.inputTimeoutMs)
        ? meta.inputTimeoutMs
        : TIMEOUTS.INPUT_WAIT;

    const overlayRes = await closeChatglmPopups(page, { meta });
    throwIfAborted(signal);
    if (!overlayRes.closed) {
        return { ok: false, error: '[聚焦 ChatGLM 输入框] 页面仍有未收起浮层遮挡输入框，已阻止输入与发送' };
    }

    let inputTarget;
    try {
        inputTarget = await resolveChatglmMessageInput(page, { timeout: inputTimeoutMs, signal });
    } catch (e) {
        if (isClientAbortError(e, signal)) throw createClientAbortError();
        return { ok: false, error: e.message };
    }

    try {
        await clickChatglmControl(page, inputTarget, {
            stage: '聚焦 ChatGLM 对话输入框',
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
    let focused = await isInputElementFocused(inputTarget);
    if (!focused && typeof inputTarget.focus === 'function') {
        await runWithTimeout(() => inputTarget.focus(), 2000, 'CLICK_TIMEOUT(input_focus)', signal).catch(() => { });
        focused = await isInputElementFocused(inputTarget);
    }
    if (!focused) {
        return { ok: false, error: '[聚焦 ChatGLM 输入框] 聊天输入框未能获得焦点，已阻止输入与发送' };
    }

    await humanType(page, inputTarget, prompt, { skipFocus: true, signal });
    await sleep(160, 280, signal);

    const stillValid = await isValidChatglmInputCandidate(inputTarget);
    if (!stillValid) {
        return { ok: false, error: '[校验 ChatGLM 输入内容] 输入完成后输入框已失效或不可见' };
    }
    const readRes = await readInputElementValue(inputTarget);
    if (readRes.available) {
        const expectedNorm = normalizePromptNewlines(prompt);
        const actualNorm = normalizePromptNewlines(readRes.value);
        if (actualNorm !== expectedNorm) {
            logger.warn('适配器', `ChatGLM 输入框内容长度与预期不一致 (expected=${expectedNorm.length}, actual=${actualNorm.length})，已阻止发送`, meta);
            return { ok: false, error: '[校验 ChatGLM 输入内容] 对话输入框实际内容与预期不一致，已阻止发送' };
        }
    }

    return { ok: true, input: inputTarget };
}

/**
 * 解析可见且已启用的 ChatGLM 发送按钮
 * 关键：ChatGLM 空输入时原生 `disabled` 仍为 false，禁用态通过 CSS 类 `send-button--disabled` 表示！
 */
export async function resolveChatglmSendButton(page, options = {}) {
    if (!page || typeof page.locator !== 'function') return null;
    const signal = options.signal || null;
    throwIfAborted(signal);
    const timeout = Number.isFinite(options.timeout) ? options.timeout : 3500;
    const deadline = Date.now() + Math.max(0, timeout);

    const isEnabledSendButton = async (cand) => {
        if (!(await isLocatorClickableVisible(cand))) return false;
        if (typeof cand.isDisabled === 'function' && await cand.isDisabled().catch(() => false)) {
            return false;
        }
        if (typeof cand.getAttribute === 'function') {
            const cls = (await cand.getAttribute('class').catch(() => '')) || '';
            if (/(?:^|\s)send-button--(?:disabled|stop)(?:\s|$)/.test(cls)) return false;
            const ariaLabel = ((await cand.getAttribute('aria-label').catch(() => '')) || '').trim();
            if (/停止|stop/i.test(ariaLabel)) return false;
            const disabledAttr = await cand.getAttribute('disabled').catch(() => null);
            const ariaDisabled = ((await cand.getAttribute('aria-disabled').catch(() => '')) || '').trim().toLowerCase();
            if (disabledAttr !== null || ariaDisabled === 'true') return false;
        }
        if (typeof cand.evaluate === 'function') {
            const ok = await runWithTimeout(
                () => cand.evaluate((el) => {
                    if (!el || el.disabled) return false;
                    if (el.classList?.contains('send-button--disabled') || el.classList?.contains('send-button--stop')) return false;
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
        for (const sel of CHATGLM_SEND_BUTTON_SELECTORS) {
            const group = page.locator(sel);
            const candidates = await enumerateLocatorCandidates(group, 8);
            for (const cand of candidates) {
                throwIfAborted(signal);
                if (await isEnabledSendButton(cand)) {
                    return cand;
                }
            }
        }
        if (Date.now() >= deadline) return null;
        await sleep(100, 160, signal);
    }
}

/**
 * 严格判定候选元素是否为 ChatGLM 流式生成中的「停止生成」按钮（排除发送态、禁用态与语音按钮）
 */
async function isChatglmStopButtonActive(cand) {
    if (!cand) return false;
    if (!(await isLocatorClickableVisible(cand))) return false;
    if (typeof cand.isDisabled === 'function' && await cand.isDisabled().catch(() => false)) {
        return false;
    }
    if (typeof cand.getAttribute === 'function') {
        const cls = (await cand.getAttribute('class').catch(() => '')) || '';
        if (!/(?:^|\s)send-button--stop(?:\s|$)/.test(cls)) return false;
        if (/(?:^|\s)send-button--disabled(?:\s|$)/.test(cls)) return false;
        const ariaLabel = ((await cand.getAttribute('aria-label').catch(() => '')) || '').trim();
        if (/^(?:发送|send|语音|voice)$/i.test(ariaLabel)) return false;
    }
    if (typeof cand.evaluate === 'function') {
        const valid = await runWithTimeout(
            () => cand.evaluate((el) => {
                if (!el || el.disabled) return false;
                if (!el.classList?.contains('send-button--stop')) return false;
                if (el.classList?.contains('send-button--disabled')) return false;
                const ariaLabel = (el.getAttribute?.('aria-label') || '').trim();
                if (/^(?:发送|send|语音|voice)$/i.test(ariaLabel)) return false;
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

/**
 * 查找当前可见且处于流式停止态的 ChatGLM「停止生成」按钮
 */
async function findActiveChatglmStopButton(page) {
    if (!page || typeof page.locator !== 'function') return null;
    for (const sel of CHATGLM_STOP_BUTTON_SELECTORS) {
        const group = page.locator(sel);
        const candidates = await enumerateLocatorCandidates(group, 4);
        for (const cand of candidates) {
            if (await isChatglmStopButtonActive(cand)) {
                return cand;
            }
        }
    }
    return null;
}

/**
 * 客户端取消后在独立短预算内安全停止 ChatGLM 网页端流式生成：
 * - 仅允许当前页面拥有者且本任务确已发送请求时执行；
 * - 严格确认目标为 `button.send-button--stop` 且非发送/语音态，至多点击 1 次且绝不使用 Enter；
 * - 延长停止按钮出现等待窗口（默认 1400ms）；仅在确认响应已完成（streamCompleted）且无在途操作时，
 *   未见到停止按钮才可视为已停止；否则绝不伪报 stopped=true，必须升级为独占页面安全隔离；
 * - 隔离失败（如 about:blank 导航抛错且未提供/失败重建页）时严禁吞错伪造成功，诚实返回 stopped=false, isolated=false。
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @returns {Promise<{ attempted: boolean, clicked: boolean, stopped: boolean, isolated: boolean, reason: string }>}
 */
export async function stopChatglmGeneration(page, options = {}) {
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

    // 先等待已提交的底层点击/导航落地，避免残留鼠标事件干扰停止流程
    const initialDrain = await waitForInFlightPageOperations(page, Math.min(600, Math.max(200, Math.floor(totalBudget * 0.25))));
    resetPageInteractionState(page, { keepCursorPos: true });

    // 等待停止按钮出现（覆盖点击发送后按钮延迟切为 stop 态的窗口）
    let stopBtn = await findActiveChatglmStopButton(page);
    const appearDeadline = Math.min(deadline, Date.now() + effectiveAppearBudget);
    while (!stopBtn && Date.now() < appearDeadline) {
        await sleep(80, 120);
        stopBtn = await findActiveChatglmStopButton(page);
    }

    let clicked = false;
    let isolationReason = '';

    if (!stopBtn) {
        if (streamCompleted && initialDrain.drained) {
            return { attempted: true, clicked: false, stopped: true, isolated: false, reason: 'already_completed' };
        }
        isolationReason = 'stop_button_not_observed';
        logger.warn('适配器', 'ChatGLM 取消后在观察窗口内未检测到停止按钮且无法确认生成已结束，升级为独占页面安全隔离', {
            ...meta,
            streamCompleted,
            inFlightDrained: initialDrain.drained,
            appearBudgetMs: effectiveAppearBudget
        });
    } else {
        try {
            // 最终点击前再次确认仍处于停止生成态（防止此时已结束切回发送按钮）
            if (await isChatglmStopButtonActive(stopBtn)) {
                const clickBudget = Math.max(400, Math.min(1200, deadline - Date.now()));
                const triggerPrefix = meta?.stopTrigger === 'native_tool_loop_aborted'
                    ? '检测到原生工具死循环'
                    : (meta?.stopTrigger === 'response_wait_timeout'
                        ? '响应等待超时'
                        : (meta?.stopTrigger === 'generate_exception' ? '生成阶段异常' : '客户端已取消'));
                logger.info('适配器', `${triggerPrefix}，正在点击 ChatGLM「停止生成」按钮...`, meta);
                await safeClick(page, stopBtn, {
                    bias: 'button',
                    waitStable: false,
                    timeout: clickBudget,
                    cursorSpeed: CHATGLM_CONTROL_CURSOR_SPEED,
                    verifyHit: true
                });
                clicked = true;
            }
        } catch (e) {
            logger.debug('适配器', `点击 ChatGLM「停止生成」按钮异常（将继续复核停止态）: ${e.message}`, meta);
        }

        // 轮询确认停止按钮消失（已退出流式生成态）
        let stopped = !(await findActiveChatglmStopButton(page));
        while (!stopped && Date.now() < deadline) {
            await sleep(90, 140);
            stopped = !(await findActiveChatglmStopButton(page));
        }

        if (stopped) {
            // 短稳定复核 + 确认底层操作全部落地，排除停止按钮瞬时闪烁
            await sleep(100, 140);
            const stillInactive = !(await findActiveChatglmStopButton(page));
            const postDrain = await waitForInFlightPageOperations(page, 400);
            if (stillInactive && postDrain.drained) {
                resetPageInteractionState(page, { keepCursorPos: true });
                const reason = clicked ? 'stop_clicked' : 'stop_exited_before_click';
                logger.info('适配器', 'ChatGLM 网页端流式生成已确认停止', { ...meta, clicked, reason });
                return { attempted: true, clicked, stopped: true, isolated: false, reason };
            }
            isolationReason = stillInactive ? 'in_flight_ops_not_drained' : 'stop_button_reappeared';
            logger.warn('适配器', `ChatGLM 停止复核未通过 (${isolationReason})，升级为独占页面安全隔离`, meta);
        } else {
            isolationReason = 'stop_button_still_active';
            logger.warn('适配器', 'ChatGLM 停止按钮点击后仍处于生成态，执行独占页面安全隔离', meta);
        }
    }

    // 强制独占页面安全隔离（绝不关闭共享 Browser/Context，且绝不吞错伪报成功）
    let isolated = false;
    if (typeof recreateIsolatedPage === 'function') {
        try {
            isolated = Boolean(await runWithTimeout(
                () => recreateIsolatedPage(),
                Math.max(4000, totalBudget * 2),
                'CLICK_TIMEOUT(page_isolation)'
            ));
        } catch (isoErr) {
            logger.warn('适配器', `ChatGLM 独占页面重建隔离抛错: ${isoErr.message}`, meta);
            isolated = false;
        }
    } else if (typeof page.goto === 'function') {
        const preIsoDrain = await waitForInFlightPageOperations(page, 500);
        if (!preIsoDrain.drained) {
            logger.warn('适配器', `ChatGLM 仍有 ${preIsoDrain.remaining} 个未结束底层操作，无法通过轻量导航安全隔离`, meta);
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
                    logger.warn('适配器', `ChatGLM 隔离导航后 URL 未切换至 about:blank (${currentUrl})`, meta);
                    isolated = false;
                }
            } catch (navErr) {
                logger.warn('适配器', `ChatGLM 隔离导航 about:blank 失败: ${navErr.message}`, meta);
                isolated = false;
            }
        }
    }

    if (!isolated) {
        logger.warn('适配器', `ChatGLM 独占页面安全隔离失败 (${isolationReason})，页面清理未确认`, meta);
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
 * 采集 ChatGLM 助手回答 DOM 快照（严格隔离 `.task-process` / `.process-node--think` / `.is-full-width` 思考块）
 */
export async function collectChatglmDomSnapshot(page, options = {}) {
    if (!page || typeof page.evaluate !== 'function') {
        return { assistantTurns: [] };
    }
    const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(100, options.timeoutMs) : 2500;
    return await runWithTimeout(() => page.evaluate(() => {
        const EXCLUDED_RE = /task-process|process-node|thought-flat|is-full-width|tool-status|search-result|sidebar|chat-sender|el-popper|el-dialog/i;

        const isExcluded = (el) => {
            let cur = el;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                const tag = (cur.tagName || '').toUpperCase();
                const cls = typeof cur.className === 'string' ? cur.className : '';
                const role = (cur.getAttribute?.('role') || '').toLowerCase();
                if (
                    tag === 'ASIDE' || tag === 'NAV' || tag === 'TEXTAREA' || tag === 'INPUT' ||
                    role === 'dialog' || role === 'navigation' ||
                    EXCLUDED_RE.test(cls)
                ) {
                    return true;
                }
                cur = cur.parentElement;
            }
            return false;
        };

        const rawTurns = Array.from(document.querySelectorAll('.chat-list__message-row[data-message-role="assistant"]'));
        const topTurns = rawTurns.filter(n => !rawTurns.some(o => o !== n && o.contains(n)));

        const assistantTurns = topTurns.map((turnEl) => {
            const status = (turnEl.getAttribute?.('data-message-status') || '').trim().toLowerCase();
            const messageId = (turnEl.getAttribute?.('data-message-id') || '').trim() || null;

            // 严格仅取非 .is-full-width 正文气泡内的 .markdown-body，绝不误取 .task-process 思考块内的 .markdown-body
            const rawAnswerNodes = Array.from(
                turnEl.querySelectorAll('.message-content-wrapper > .part-bubble-container:not(.is-full-width) > .part-bubble > .markdown-body')
            );
            const outerNodes = rawAnswerNodes.filter(n => !rawAnswerNodes.some(o => o !== n && o.contains(n)));
            const answerBlocks = outerNodes
                .map((node) => ({
                    text: (node.innerText || node.textContent || '').trim(),
                    excluded: isExcluded(node)
                }))
                .filter(b => b.text.length > 0);

            return { messageId, status, answerBlocks };
        });

        return { assistantTurns };
    }), timeoutMs, 'CLICK_TIMEOUT(dom_snapshot)');
}

export async function captureChatglmDomBaseline(page) {
    try {
        const snapshot = await collectChatglmDomSnapshot(page);
        return { assistantTurnCount: snapshot.assistantTurns.length };
    } catch {
        return { assistantTurnCount: 0 };
    }
}

/**
 * 采集发送前 ChatGLM 原生工具节点 DOM 基线（严格隔离历史轮次，防止旧对话里的工具节点误触发看门狗）
 * @param {import('playwright-core').Page} page
 * @param {{ timeoutMs?: number }} [options={}]
 * @returns {Promise<{ assistantTurnCount: number, existingMessageIds: string[] }>}
 */
export async function captureChatglmNativeToolBaseline(page, options = {}) {
    if (!page || typeof page.evaluate !== 'function') {
        return { assistantTurnCount: 0, existingMessageIds: [] };
    }
    const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(100, options.timeoutMs) : 1500;
    try {
        const res = await runWithTimeout(
            () => page.evaluate(() => {
                const rawTurns = Array.from(document.querySelectorAll('.chat-list__message-row[data-message-role="assistant"]'));
                const topTurns = rawTurns.filter(n => !rawTurns.some(o => o !== n && o.contains(n)));
                const existingMessageIds = topTurns
                    .map(t => (t.getAttribute?.('data-message-id') || '').trim())
                    .filter(Boolean);
                return {
                    assistantTurnCount: topTurns.length,
                    existingMessageIds
                };
            }),
            timeoutMs,
            'CLICK_TIMEOUT(native_tool_baseline)'
        );
        if (res && Number.isInteger(res.assistantTurnCount)) {
            return {
                assistantTurnCount: res.assistantTurnCount,
                existingMessageIds: Array.isArray(res.existingMessageIds) ? res.existingMessageIds : []
            };
        }
        if (res && Array.isArray(res.assistantTurns)) {
            return {
                assistantTurnCount: res.assistantTurns.length,
                existingMessageIds: res.assistantTurns.map(t => t?.messageId).filter(Boolean)
            };
        }
    } catch { /* ignore */ }
    return { assistantTurnCount: 0, existingMessageIds: [] };
}

/**
 * 有界采样当前新助手轮次中的平台原生工具/MCP 调用节点数（严格跳过历史轮次、思考正文与普通回答气泡）
 * @param {import('playwright-core').Page} page
 * @param {{ assistantTurnCount?: number, existingMessageIds?: string[] }} baseline
 * @param {{ timeoutMs?: number, signal?: AbortSignal|null }} [options={}]
 * @returns {Promise<{ newTurnCount: number, toolCount: number, qingyanContextCount: number }>}
 */
export async function sampleChatglmNativeToolDom(page, baseline = {}, options = {}) {
    if (!page || typeof page.evaluate !== 'function') {
        return { newTurnCount: 0, toolCount: 0, qingyanContextCount: 0 };
    }
    const timeoutMs = Number.isFinite(options?.timeoutMs) ? Math.max(100, options.timeoutMs) : 1000;
    const signal = options?.signal || null;
    const baselineTurnCount = Number.isInteger(baseline?.assistantTurnCount) ? baseline.assistantTurnCount : 0;
    const existingIds = Array.isArray(baseline?.existingMessageIds) ? baseline.existingMessageIds : [];

    const res = await runWithTimeout(
        () => page.evaluate(({ baseCount, baseIds }) => {
            const QINGYAN_RE = /qingyan[-_\s]?context|检索会话历史/i;
            const TOOL_CLASS_RE = /process-node--tool|tool-status|mcp-tool|tool-call/i;
            const idSet = new Set(Array.isArray(baseIds) ? baseIds : []);

            const rawTurns = Array.from(document.querySelectorAll('.chat-list__message-row[data-message-role="assistant"]'));
            const topTurns = rawTurns.filter(n => !rawTurns.some(o => o !== n && o.contains(n)));

            const newTurns = topTurns.filter((turnEl, idx) => {
                const msgId = (turnEl.getAttribute?.('data-message-id') || '').trim();
                if (msgId && idSet.has(msgId)) return false;
                if (msgId && !idSet.has(msgId) && idSet.size > 0) return true;
                return idx >= baseCount;
            });

            if (newTurns.length === 0) {
                return { newTurnCount: 0, toolCount: 0, qingyanContextCount: 0 };
            }

            let toolCount = 0;
            let qingyanContextCount = 0;

            for (const turnEl of newTurns) {
                const explicitToolNodes = Array.from(turnEl.querySelectorAll(
                    '.process-node--tool, [class*="process-node--tool"], [class*="tool-status"], [data-tool-name], [data-mcp-tool], .task-process [class*="mcp"]'
                ));
                const processCandidates = Array.from(turnEl.querySelectorAll('.task-process .process-node:not(.process-node--think)'));
                const extraQingyanNodes = processCandidates.filter((node) => {
                    const cls = typeof node.className === 'string' ? node.className : '';
                    const toolAttr = (node.getAttribute?.('data-tool-name') || node.getAttribute?.('data-mcp-tool') || '');
                    const txt = (node.innerText || node.textContent || '').trim();
                    return TOOL_CLASS_RE.test(cls) || QINGYAN_RE.test(`${cls} ${toolAttr} ${txt}`);
                });

                const mergedSet = new Set([...explicitToolNodes, ...extraQingyanNodes]);
                const merged = Array.from(mergedSet).filter((node) => {
                    // 严格排除普通回答气泡（避免助手正文提及 qingyan-context 时误触发）
                    const inNormalAnswerBubble = typeof node.closest === 'function'
                        && Boolean(node.closest('.part-bubble-container:not(.is-full-width)'));
                    if (inNormalAnswerBubble) return false;
                    // 若位于思考节点内部，仅当其自身为显式原生工具节点（非思考段落）才计入
                    const inThinkNode = typeof node.closest === 'function'
                        && Boolean(node.closest('.process-node--think'));
                    if (inThinkNode) {
                        const selfCls = typeof node.className === 'string' ? node.className : '';
                        const hasToolAttr = Boolean(node.getAttribute?.('data-tool-name') || node.getAttribute?.('data-mcp-tool'));
                        if (!TOOL_CLASS_RE.test(selfCls) && !hasToolAttr) return false;
                    }
                    return true;
                });

                // 仅保留最外层工具节点，避免子节点重复计数
                const outerToolNodes = merged.filter(n => !merged.some(o => o !== n && o.contains(n)));
                toolCount += outerToolNodes.length;

                for (const node of outerToolNodes) {
                    const cls = typeof node.className === 'string' ? node.className : '';
                    const attrs = `${node.getAttribute?.('data-tool-name') || ''} ${node.getAttribute?.('data-mcp-tool') || ''} ${node.getAttribute?.('aria-label') || ''}`;
                    const txt = (node.innerText || node.textContent || '').trim();
                    if (QINGYAN_RE.test(`${cls} ${attrs} ${txt}`)) {
                        qingyanContextCount += 1;
                    }
                }
            }

            return {
                newTurnCount: newTurns.length,
                toolCount,
                qingyanContextCount
            };
        }, { baseCount: baselineTurnCount, baseIds: existingIds }),
        timeoutMs,
        'CLICK_TIMEOUT(native_tool_watch)',
        signal
    );

    if (res && Number.isInteger(res.toolCount)) {
        return {
            newTurnCount: Number.isInteger(res.newTurnCount) ? res.newTurnCount : 0,
            toolCount: res.toolCount,
            qingyanContextCount: Number.isInteger(res.qingyanContextCount) ? res.qingyanContextCount : 0
        };
    }

    // 兼容仅返回 { assistantTurns } 的轻量单测 mock
    if (res && Array.isArray(res.assistantTurns)) {
        const newTurns = res.assistantTurns.slice(baselineTurnCount);
        let toolCount = 0;
        let qingyanContextCount = 0;
        for (const t of newTurns) {
            const nodes = Array.isArray(t?.nativeToolNodes) ? t.nativeToolNodes : [];
            toolCount += nodes.length;
            for (const n of nodes) {
                const desc = typeof n === 'string' ? n : `${n?.name || ''} ${n?.text || ''} ${n?.className || ''}`;
                if (/qingyan[-_\s]?context|检索会话历史/i.test(desc)) {
                    qingyanContextCount += 1;
                }
            }
        }
        return { newTurnCount: newTurns.length, toolCount, qingyanContextCount };
    }

    return { newTurnCount: 0, toolCount: 0, qingyanContextCount: 0 };
}

/**
 * 启动 ChatGLM 原生工具死循环 DOM 看门狗：
 * - 仅用于工具调用模式（allowNativeToolRecovery=true），普通聊天绝不启动；
 * - 允许 1~2 次原生误调留出模型自恢复空间，累计达到阈值（默认 3 次）立即触发熔断；
 * - 绑定 AbortSignal、页面拥有者 isPageOwner 与单次 evaluate 超时，退出时彻底清理定时器。
 * @param {import('playwright-core').Page} page
 * @param {object} [options={}]
 * @returns {{ promise: Promise<object>, stop: () => void, getStats: () => object }}
 */
export function watchChatglmNativeToolLoop(page, options = {}) {
    const {
        baseline = { assistantTurnCount: 0, existingMessageIds: [] },
        threshold = 3,
        pollIntervalMs = 1200,
        evalTimeoutMs = 1000,
        signal = null,
        isPageOwner = () => true
    } = options;

    const effectiveThreshold = Number.isInteger(threshold) && threshold > 0 ? threshold : 3;
    const effectiveInterval = Number.isFinite(pollIntervalMs) && pollIntervalMs > 0 ? Math.max(25, Math.floor(pollIntervalMs)) : 1200;
    const effectiveEvalTimeout = Number.isFinite(evalTimeoutMs) && evalTimeoutMs > 0 ? Math.max(50, Math.floor(evalTimeoutMs)) : 1000;

    let stopped = false;
    let timerId = null;
    let onAbort = null;
    let resolveDone = null;

    const stats = {
        triggered: false,
        reason: 'stopped',
        toolCount: 0,
        qingyanContextCount: 0,
        pollCount: 0,
        firstDetectedAt: null
    };

    const cleanup = () => {
        if (timerId) {
            clearTimeout(timerId);
            timerId = null;
        }
        if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
            onAbort = null;
        }
    };

    const finish = (triggered, reason) => {
        if (stopped) return;
        stopped = true;
        stats.triggered = Boolean(triggered);
        stats.reason = reason;
        cleanup();
        resolveDone?.({ ...stats });
    };

    const promise = new Promise((resolve) => {
        resolveDone = resolve;

        if (signal?.aborted) {
            finish(false, 'aborted');
            return;
        }
        if (typeof page?.isClosed === 'function' && page.isClosed()) {
            finish(false, 'page_closed');
            return;
        }
        if (typeof isPageOwner === 'function' && !isPageOwner()) {
            finish(false, 'not_page_owner');
            return;
        }

        if (signal && typeof signal.addEventListener === 'function') {
            onAbort = () => finish(false, 'aborted');
            signal.addEventListener('abort', onAbort, { once: true });
        }

        const scheduleNext = () => {
            if (stopped) return;
            timerId = setTimeout(runTick, effectiveInterval);
        };

        const runTick = async () => {
            timerId = null;
            if (stopped) return;
            if (signal?.aborted) {
                finish(false, 'aborted');
                return;
            }
            if (typeof page?.isClosed === 'function' && page.isClosed()) {
                finish(false, 'page_closed');
                return;
            }
            if (typeof isPageOwner === 'function' && !isPageOwner()) {
                finish(false, 'not_page_owner');
                return;
            }

            stats.pollCount += 1;
            try {
                const sample = await sampleChatglmNativeToolDom(page, baseline, {
                    timeoutMs: effectiveEvalTimeout,
                    signal
                });
                if (stopped) return;
                if (signal?.aborted) {
                    finish(false, 'aborted');
                    return;
                }
                if (typeof isPageOwner === 'function' && !isPageOwner()) {
                    finish(false, 'not_page_owner');
                    return;
                }

                if (sample.toolCount > stats.toolCount) {
                    stats.toolCount = sample.toolCount;
                }
                if (sample.qingyanContextCount > stats.qingyanContextCount) {
                    stats.qingyanContextCount = sample.qingyanContextCount;
                }
                if (sample.toolCount > 0 && stats.firstDetectedAt === null) {
                    stats.firstDetectedAt = Date.now();
                }

                if (sample.toolCount >= effectiveThreshold) {
                    finish(true, 'native_tool_loop_threshold');
                    return;
                }
            } catch (err) {
                if (isClientAbortError(err, signal) || signal?.aborted) {
                    finish(false, 'aborted');
                    return;
                }
                // 单次采样超时或页面暂态不可读：绝不中断主响应等待，等待下一轮继续监测
            }

            scheduleNext();
        };

        scheduleNext();
    });

    return {
        promise,
        stop: () => finish(false, 'stopped'),
        getStats: () => ({ ...stats })
    };
}

/**
 * 纯函数：从 ChatGLM DOM 快照严格提取本次请求的新助手正文（隔离历史消息、用户回显与思考块）
 */
export function selectChatglmAnswerFromDomSnapshot(snapshot, options = {}) {
    if (!snapshot || !Array.isArray(snapshot.assistantTurns)) return '';
    const baselineCount = Number.isInteger(options.baseline?.assistantTurnCount)
        ? options.baseline.assistantTurnCount
        : 0;
    const targetMessageId = typeof options.messageId === 'string' && options.messageId.trim()
        ? options.messageId.trim()
        : null;
    const normalizedPrompt = typeof options.prompt === 'string' ? options.prompt.trim() : '';
    const normalizedThinking = typeof options.knownThinking === 'string' ? options.knownThinking.trim() : '';

    const turns = snapshot.assistantTurns;
    if (turns.length <= baselineCount) return '';

    const newTurns = turns.slice(baselineCount);
    let targetTurn = null;
    if (targetMessageId) {
        targetTurn = newTurns.find(t => t.messageId === targetMessageId) || null;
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

export async function extractChatglmReplyFromDom(page, options = {}) {
    const {
        baseline = { assistantTurnCount: 0 },
        messageId = null,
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
        const snapshot = await collectChatglmDomSnapshot(page);
        return selectChatglmAnswerFromDomSnapshot(snapshot, { baseline, messageId, prompt, knownThinking });
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        logger.debug('适配器', `ChatGLM DOM 兜底提取失败: ${e.message}`, meta);
        return '';
    }
}

/**
 * 解析请求模型 ID 对应的底层 selected_model 与合法 reasoning_effort
 */
function resolveChatglmModelSpec(modelId, activeModels) {
    const modelConfig = activeModels.find(m => m.id === modelId)
        || manifest.models.find(m => m.id === modelId)
        || null;

    if (modelConfig) {
        const declared = Array.isArray(modelConfig.reasoningEfforts) && modelConfig.reasoningEfforts.length > 0
            ? modelConfig.reasoningEfforts
            : null;
        let effort = (modelConfig.reasoningEffort || 'low').toLowerCase();
        if (declared && !declared.includes(effort)) {
            effort = declared.includes('low') ? 'low' : declared[0];
        }
        return {
            modelConfig,
            codeName: modelConfig.codeName || modelConfig.id,
            reasoningEffort: effort
        };
    }

    const raw = typeof modelId === 'string' ? modelId.trim() : 'glm-5.3-flash';
    if (raw.endsWith('-deep-thinking')) {
        return {
            modelConfig: {
                id: raw,
                codeName: raw.slice(0, -'-deep-thinking'.length),
                displayName: raw.slice(0, -'-deep-thinking'.length),
                reasoningEffort: 'max',
                effortLabel: CHATGLM_DEFAULT_EFFORT_LABELS.max
            },
            codeName: raw.slice(0, -'-deep-thinking'.length),
            reasoningEffort: 'max'
        };
    }
    if (raw.endsWith('-thinking')) {
        return {
            modelConfig: {
                id: raw,
                codeName: raw.slice(0, -'-thinking'.length),
                displayName: raw.slice(0, -'-thinking'.length),
                reasoningEffort: 'high',
                effortLabel: CHATGLM_DEFAULT_EFFORT_LABELS.high
            },
            codeName: raw.slice(0, -'-thinking'.length),
            reasoningEffort: 'high'
        };
    }
    return {
        modelConfig: {
            id: raw,
            codeName: raw,
            displayName: raw,
            reasoningEffort: 'low',
            effortLabel: CHATGLM_DEFAULT_EFFORT_LABELS.low
        },
        codeName: raw,
        reasoningEffort: 'low'
    };
}

/**
 * 执行 ChatGLM 官方网页文本生成任务
 * @param {object} context - 浏览器上下文 { page, config, modelScopeKey }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 图片路径数组（当前 imagePolicy=forbidden）
 * @param {string} [modelId] - 模型 ID
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<{text?: string, reasoning?: string, error?: string, retryable?: boolean}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const signal = meta?.signal || null;
    if (signal?.aborted) {
        return createClientAbortResult();
    }

    if (Array.isArray(imgPaths) && imgPaths.length > 0) {
        return {
            error: 'ChatGLM 文本适配器暂不支持图片输入（imagePolicy=forbidden）',
            retryable: false
        };
    }

    const { page, config, modelScopeKey = null, recreateIsolatedPage = null } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;
    const isPageOwner = typeof meta?.isPageOwner === 'function' ? meta.isPageOwner : () => true;

    // 确保页面已绑定幂等的被动目录捕获监听器
    attachChatglmPageListener(page);

    const activeModels = registry.getResolvedModels('chatglm_text', { scopeKey: modelScopeKey });
    const { modelConfig, codeName: targetCodeName, reasoningEffort: targetEffort } = resolveChatglmModelSpec(modelId, activeModels);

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

    const routeMatcher = (url) => isChatglmAnyStreamUrl(url);

    const routeHandler = async (route) => {
        const request = route.request();
        const url = request.url();

        if (signal?.aborted) {
            routeAbortReason = 'client_aborted';
            await route.abort('aborted').catch(() => { });
            return;
        }

        // 任何任务模式/旧版 Agent 流端点一律 fail-closed 拦截拒绝
        if (isChatglmBlockedTaskStreamUrl(url)) {
            routeAbortReason = 'task_mode_stream_blocked';
            logger.warn('适配器', 'ChatGLM 拦截到非对话模式任务流请求，已按 fail-closed 策略中止发送', meta);
            await route.abort('failed');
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
                logger.warn('适配器', 'ChatGLM 聊天请求体解析失败（非 JSON 对象），已按 fail-closed 策略中止发送', meta);
                await route.abort('failed');
                return;
            }

            const rewritten = rewriteChatglmRequestPayload(rawJson, {
                codeName: targetCodeName,
                reasoningEffort: targetEffort
            });
            const safetyCheck = verifyChatglmRequestSafeForSend(rewritten.payload, {
                codeName: targetCodeName,
                reasoningEffort: targetEffort
            });
            if (!safetyCheck.ok) {
                routeAbortReason = safetyCheck.reason || 'unsafe_payload';
                logger.warn('适配器', `ChatGLM 聊天请求体未能通过安全校验 (${routeAbortReason})，已拦截中止发送`, meta);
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
            routeAbortReason = 'rewrite_exception';
            logger.warn('适配器', `ChatGLM 聊天请求改写异常，已按 fail-closed 策略中止发送: ${e.message}`, meta);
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
    let nativeToolWatcher = null;
    const stopChatglmGenerationOnce = async (triggerReason = 'cleanup') => {
        if (stopOncePromise) return await stopOncePromise;
        if (typeof isPageOwner === 'function' && !isPageOwner()) {
            return { attempted: false, clicked: false, stopped: false, isolated: false, reason: 'not_page_owner' };
        }
        stopOncePromise = (async () => {
            try {
                return await stopChatglmGeneration(page, {
                    isPageOwner,
                    recreateIsolatedPage,
                    streamCompleted,
                    ...(Number.isFinite(meta?.stopBudgetMs) ? { budgetMs: meta.stopBudgetMs } : {}),
                    ...(Number.isFinite(meta?.stopAppearBudgetMs) ? { appearBudgetMs: meta.stopAppearBudgetMs } : {}),
                    meta: { ...meta, stopTrigger: triggerReason }
                });
            } catch (stopErr) {
                logger.warn('适配器', `ChatGLM 停止清理异常 (${triggerReason}): ${stopErr.message}`, meta);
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
        logger.info('适配器', '开启 ChatGLM 新会话...', meta);
        await gotoWithCheck(page, TARGET_URL, { signal });

        // 1. 等待首页输入框就绪并检测登录/验证码阻塞弹窗
        const inputWaitTimeout = Number.isFinite(meta?.inputTimeoutMs) ? meta.inputTimeoutMs : TIMEOUTS.INPUT_WAIT;
        await resolveChatglmMessageInput(page, { timeout: inputWaitTimeout, signal });
        throwIfAborted(signal);
        const preBlock = await detectChatglmBlockingDialog(page);
        if (preBlock) {
            logger.warn('适配器', preBlock, meta);
            return { error: preBlock, retryable: false };
        }

        // 2. 强制确保处于「对话」模式（绝不允许停留在「任务」模式）
        throwIfAborted(signal);
        const modeRes = await ensureChatglmChatMode(page, meta);
        if (!modeRes.ok) {
            logger.warn('适配器', modeRes.error, meta);
            return { error: modeRes.error, retryable: false };
        }

        // 3. 选择目标模型与思考强度（切模后等待稳定、确认菜单关闭并重置 cursor 状态）
        throwIfAborted(signal);
        if (modelConfig) {
            const selectRes = await selectChatglmModelAndEffort(page, modelConfig, meta);
            if (!selectRes.ok) {
                logger.warn('适配器', selectRes.error, meta);
                return { error: selectRes.error, retryable: false };
            }
        }

        // 4. 强制关闭内置联网搜索
        throwIfAborted(signal);
        const searchRes = await ensureChatglmWebSearchDisabled(page, meta);
        if (!searchRes.ok) {
            logger.warn('适配器', searchRes.error, meta);
            return { error: searchRes.error, retryable: false };
        }

        // 5. 聚焦主输入框并拟人输入提示词（复用同一目标，校验焦点与内容）
        throwIfAborted(signal);
        logger.info('适配器', '输入提示词...', meta);
        const inputRes = await focusChatglmMessageInput(page, prompt, meta);
        if (!inputRes.ok) {
            logger.warn('适配器', inputRes.error, meta);
            return { error: inputRes.error, retryable: false };
        }
        const activeInput = inputRes.input;

        // 5.5 采集发送前 DOM 基线（与工具模式原生工具看门狗基线，严格隔离历史轮次）
        throwIfAborted(signal);
        const domBaseline = await captureChatglmDomBaseline(page);
        const allowNativeToolWatchdog = meta?.allowNativeToolRecovery === true;
        const nativeToolBaseline = allowNativeToolWatchdog
            ? await captureChatglmNativeToolBaseline(page)
            : null;

        // 6. 注册精确 fail-closed 路由拦截器（finally 精准解绑）
        throwIfAborted(signal);
        if (typeof page.route === 'function') {
            await page.route(routeMatcher, routeHandler);
            routeRegistered = true;
        }

        // 7. 启动可取消、带 operationToken 防晚到污染的 SSE 响应监听
        responseWaiter = createAbortableResponseWaiter(page, {
            timeout: waitTimeout,
            signal,
            match: (response) => {
                const url = response.url();
                if (!isChatglmChatStreamUrl(url)) return false;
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
                            errorMessage: `HTTP_${status}`,
                            conversationId: null,
                            messageId: null,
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
                    const parsed = parseChatglmSseBody(body);
                    return { done: true, value: parsed };
                } catch (e) {
                    if (isClientAbortError(e, waitSignal)) throw e;
                    logger.debug('适配器', `读取 ChatGLM SSE 响应体失败: ${e.message}`, meta);
                    return { done: false };
                }
            }
        });

        // 8. 单次拟人发送动作（检查 send-button--disabled/stop、可见性与未遮挡；发送前再次校验取消）
        throwIfAborted(signal);
        const sendBtnWaitMs = Number.isFinite(meta?.sendButtonTimeoutMs) ? meta.sendButtonTimeoutMs : 3500;
        const sendBtn = await resolveChatglmSendButton(page, { timeout: sendBtnWaitMs, signal });
        throwIfAborted(signal);
        if (sendBtn) {
            await clickChatglmControl(page, sendBtn, {
                stage: '点击 ChatGLM 发送按钮',
                bias: 'button',
                timeout: Number.isFinite(meta?.controlClickTimeoutMs) ? meta.controlClickTimeoutMs : CHATGLM_CONTROL_CLICK_TIMEOUT_MS,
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
            const hasOverlay = await hasVisibleChatglmPopup(page);
            const inputFocused = await isInputElementFocused(activeInput);
            if (hasOverlay || !inputFocused || chatRequestObserved) {
                return {
                    error: '[发送 ChatGLM 消息] 未找到可用的发送按钮且无法安全执行 Enter 发送，已阻止重复或误发',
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

        // 8.5 发送后快速核查拦截中止与阻塞弹窗
        await sleep(220, 360, signal);
        if (routeAbortReason) {
            if (routeAbortReason === 'client_aborted' || signal?.aborted) {
                throw createClientAbortError();
            }
            return finish({
                error: `ChatGLM 请求在安全校验拦截阶段已中止 (${routeAbortReason})`,
                retryable: false
            });
        }
        const postBlock = await detectChatglmBlockingDialog(page);
        if (postBlock) {
            logger.warn('适配器', postBlock, meta);
            return finish({ error: postBlock, retryable: false });
        }

        logger.info('适配器', '等待 ChatGLM 生成结果...', meta);

        // 9. 等待响应完成（工具调用模式下联动有界原生工具死循环 DOM 看门狗）
        let parsedResult = null;
        try {
            if (allowNativeToolWatchdog) {
                nativeToolWatcher = watchChatglmNativeToolLoop(page, {
                    baseline: nativeToolBaseline,
                    threshold: Number.isInteger(meta?.nativeToolLoopThreshold) && meta.nativeToolLoopThreshold > 0
                        ? meta.nativeToolLoopThreshold
                        : 3,
                    pollIntervalMs: Number.isFinite(meta?.nativeToolWatchIntervalMs) && meta.nativeToolWatchIntervalMs > 0
                        ? meta.nativeToolWatchIntervalMs
                        : 1200,
                    evalTimeoutMs: Number.isFinite(meta?.nativeToolWatchEvalTimeoutMs) && meta.nativeToolWatchEvalTimeoutMs > 0
                        ? meta.nativeToolWatchEvalTimeoutMs
                        : 1000,
                    signal,
                    isPageOwner
                });
            }

            const waitRespPromise = responseWaiter.promise.then(
                (value) => ({ source: 'response', ok: true, value }),
                (error) => ({ source: 'response', ok: false, error })
            );
            waitRespPromise.catch(() => { });

            const racers = [waitRespPromise];
            if (nativeToolWatcher) {
                const watchTriggerPromise = nativeToolWatcher.promise.then((watchRes) => {
                    if (watchRes?.triggered) {
                        return { source: 'native_tool_loop', watchRes };
                    }
                    // 看门狗未触发时绝不提前结束主响应等待
                    return new Promise(() => { });
                });
                watchTriggerPromise.catch(() => { });
                racers.push(watchTriggerPromise);
            }

            const winner = await Promise.race(racers);
            nativeToolWatcher?.stop();

            if (winner.source === 'native_tool_loop') {
                const watchRes = winner.watchRes;
                responseWaiter?.dispose();
                if (signal?.aborted) {
                    throw createClientAbortError();
                }
                const stopResult = await stopChatglmGenerationOnce('native_tool_loop_aborted');
                const pageCleanupConfirmed = Boolean(stopResult?.stopped);
                logger.warn(
                    '适配器',
                    `检测到 ChatGLM 连续误调平台原生工具/MCP (${watchRes.toolCount} 次, qingyanContext=${watchRes.qingyanContextCount})，已主动熔断死循环并停止生成`,
                    {
                        ...meta,
                        toolCount: watchRes.toolCount,
                        qingyanContextCount: watchRes.qingyanContextCount,
                        pollCount: watchRes.pollCount,
                        firstDetectedAt: watchRes.firstDetectedAt,
                        stopClicked: Boolean(stopResult?.clicked),
                        stopConfirmed: pageCleanupConfirmed,
                        stopReason: stopResult?.reason || 'unknown'
                    }
                );
                return finish({
                    text: '',
                    nativeToolAttempted: true,
                    nativeToolLoopAborted: true,
                    pageCleanupConfirmed,
                    stopResult,
                    nativeToolWatchDiagnostics: {
                        toolCount: watchRes.toolCount,
                        qingyanContextCount: watchRes.qingyanContextCount,
                        pollCount: watchRes.pollCount,
                        firstDetectedAt: watchRes.firstDetectedAt,
                        stopSucceeded: pageCleanupConfirmed,
                        cleanupConfirmed: pageCleanupConfirmed
                    }
                });
            }

            if (!winner.ok) {
                throw winner.error;
            }
            parsedResult = winner.value;
            streamCompleted = Boolean(parsedResult && (parsedResult.isComplete || parsedResult.isTerminalError));
        } catch (e) {
            nativeToolWatcher?.stop();
            responseWaiter?.dispose();
            if (isClientAbortError(e, signal) || signal?.aborted) {
                throw createClientAbortError();
            }
            if (routeAbortReason) {
                return finish({
                    error: `ChatGLM 请求在安全校验拦截阶段已中止 (${routeAbortReason})`,
                    retryable: false
                });
            }
            const stopResult = (sendInitiated || chatRequestObserved) && !streamCompleted
                ? await stopChatglmGenerationOnce('response_wait_timeout')
                : null;
            const cleanupFields = stopResult
                ? { pageCleanupConfirmed: Boolean(stopResult.stopped), stopResult }
                : {};
            const blockAfterTimeout = await detectChatglmBlockingDialog(page);
            if (blockAfterTimeout) {
                return finish({ error: blockAfterTimeout, retryable: false, ...cleanupFields });
            }
            const pageError = normalizePageError(e, meta);
            if (pageError) {
                return finish({ ...pageError, ...cleanupFields });
            }
            if (stopResult) {
                return finish({
                    error: `等待 ChatGLM 响应失败: ${e.message}`,
                    retryable: true,
                    ...cleanupFields
                });
            }
            throw e;
        }

        throwIfAborted(signal);
        if (routeAbortReason) {
            return finish({
                error: `ChatGLM 请求在安全校验拦截阶段已中止 (${routeAbortReason})`,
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
            logger.warn('适配器', `ChatGLM 响应未正常完成 | 诊断: ${JSON.stringify(diagnostics)}`, meta);
            const detail = parsedResult?.errorMessage ? `: ${parsedResult.errorMessage}` : '';
            return finish({ error: `回复未完成 (${diagnostics.finishStatus}${detail})` });
        }

        let textContent = parsedResult.text || '';
        const thinkingContent = parsedResult.reasoning || '';
        const nativeToolAttempted = parsedResult.nativeToolAttempted === true;

        if (!textContent) {
            throwIfAborted(signal);
            diagnostics.domAttempted = true;
            const domText = await extractChatglmReplyFromDom(page, {
                baseline: domBaseline,
                messageId: parsedResult.messageId,
                prompt,
                knownThinking: thinkingContent,
                skipDelay: meta?.skipDomFallbackDelay === true,
                meta
            });
            throwIfAborted(signal);
            if (domText) {
                textContent = domText;
                diagnostics.domSucceeded = true;
                diagnostics.domTextLength = domText.length;
                diagnostics.textLength = domText.length;
                logger.warn('适配器', `ChatGLM SSE 正文为空，已通过严格隔离 DOM 兜底提取 | 诊断: ${JSON.stringify(diagnostics)}`, meta);
            }
        }

        if (nativeToolAttempted) {
            logger.warn('适配器', `ChatGLM SSE 检测到平台原生工具/MCP 调用块 (nativeToolChunks=${diagnostics.nativeToolChunks ?? 0})，已过滤且不混入正文`, meta);
        }

        // 工具调用模式且 SSE 已明确正常完成、并检测到原生工具误调时，允许空正文透传给工具调用流水线触发静默纠错；
        // 普通聊天或非原生误调空正文仍按原逻辑报错。
        if (!textContent || textContent.trim() === '') {
            if (nativeToolAttempted && meta?.allowNativeToolRecovery === true) {
                const recoveryResult = { text: '', nativeToolAttempted: true };
                if (thinkingContent.trim()) {
                    recoveryResult.reasoning = thinkingContent.trim();
                }
                return finish(recoveryResult);
            }
            logger.warn('适配器', `ChatGLM 回复内容为空 | 诊断: ${JSON.stringify(diagnostics)}`, meta);
            return finish({ error: '回复内容为空' });
        }

        logger.info('适配器', `已获取 ChatGLM 文本内容 (${textContent.length} 字符)`, meta);
        const result = { text: textContent.trim() };
        if (nativeToolAttempted) {
            result.nativeToolAttempted = true;
        }
        if (thinkingContent.trim()) {
            logger.info('适配器', `已获取 ChatGLM 思考过程 (${thinkingContent.trim().length} 字符)`, meta);
            result.reasoning = thinkingContent.trim();
        }
        return finish(result);
    } catch (err) {
        nativeToolWatcher?.stop();
        if (isClientAbortError(err, signal) || signal?.aborted) {
            responseWaiter?.dispose();
            let stopResult = null;
            let pageCleanupConfirmed = false;

            if (sendInitiated || chatRequestObserved) {
                stopResult = await stopChatglmGenerationOnce('client_abort');
                pageCleanupConfirmed = Boolean(stopResult?.stopped);
            } else {
                const preDrain = await waitForInFlightPageOperations(page, 1000);
                if (preDrain.drained) {
                    if (isPageOwner()) {
                        resetPageInteractionState(page, { keepCursorPos: true });
                    }
                    pageCleanupConfirmed = true;
                } else {
                    logger.warn('适配器', `ChatGLM 发送前取消时仍有 ${preDrain.remaining} 个底层操作未落地，尝试安全隔离独占页面`, meta);
                    if (typeof recreateIsolatedPage === 'function') {
                        try {
                            pageCleanupConfirmed = Boolean(await recreateIsolatedPage());
                        } catch (isoErr) {
                            logger.warn('适配器', `ChatGLM 发送前取消页面隔离失败: ${isoErr.message}`, meta);
                            pageCleanupConfirmed = false;
                        }
                    } else {
                        pageCleanupConfirmed = false;
                    }
                }
            }

            if (pageCleanupConfirmed) {
                logger.info('适配器', 'ChatGLM 生成任务已响应客户端取消并完成清理', {
                    ...meta,
                    sendInitiated,
                    chatRequestObserved,
                    stopReason: stopResult?.reason || 'pre_send_clean',
                    clicked: stopResult?.clicked ?? false,
                    isolated: stopResult?.isolated ?? false
                });
            } else {
                logger.warn('适配器', 'ChatGLM 取消后未能确认停止或隔离页面，已上报工作池禁止直接复用该页面', {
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
            ? await stopChatglmGenerationOnce('generate_exception')
            : null;
        const cleanupFields = stopResult
            ? { pageCleanupConfirmed: Boolean(stopResult.stopped), stopResult }
            : {};
        const pageError = normalizePageError(err, meta);
        if (pageError) return finish({ ...pageError, ...cleanupFields });
        logger.error('适配器', 'ChatGLM 生成任务失败', { ...meta, error: err.message });
        return finish({ error: `生成任务失败: ${err.message}`, ...cleanupFields });
    } finally {
        nativeToolWatcher?.stop();
        responseWaiter?.dispose();
        if (signal && typeof signal.removeEventListener === 'function') {
            signal.removeEventListener('abort', onGenerateAbort);
        }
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
                    logger.warn('适配器', `ChatGLM 路由拦截器解绑超时或失败，已标记页面需要安全隔离: ${unrouteErr.message}`, meta);
                    markPageInteractionPoisoned(page, 'route_cleanup_timeout');
                    if (finalResult && typeof finalResult === 'object') {
                        finalResult.pageCleanupConfirmed = false;
                    }
                }
            }
        }
    }
}

export { parseChatglmSseBody, materializeChatglmResponse, expandChatglmAdapterModels };

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'chatglm_text',
    displayName: 'ChatGLM (文本生成)',
    description: '使用智谱清言官方网页 (chatglm.cn) 生成文本，支持登录态自动同步模型列表（按 reasoning_efforts 自动派生思考档位）、强制对话模式（禁任务模式）、禁用联网搜索与内置工具、思考过程严格隔离与结构化工具调用。建议在虚拟显示器中登录 ChatGLM 账号使用。',

    getTargetUrl() {
        return TARGET_URL;
    },

    // 静态安全兜底目录（运行时由被动捕获与 syncModels 按 Worker 作用域自动刷新）
    models: expandChatglmAdapterModels(CHATGLM_FALLBACK_MODELS),

    // 页面初始化被动监听钩子（Worker 建页/重建时幂等绑定一次）
    attachPageListeners: attachChatglmPageListener,

    // 动态模型目录同步钩子与登录态轻量检测钩子
    syncModels,
    isPageAuthenticated: isChatglmPageAuthenticated,

    navigationHandlers: [],

    generate
};
