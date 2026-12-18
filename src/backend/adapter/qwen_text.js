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
    safeClick
} from '../engine/utils.js';
import {
    normalizePageError,
    waitForInput,
    gotoWithCheck,
    disableWebToolToggles
} from '../utils/index.js';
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
const INPUT_SELECTOR = 'textarea.message-input-textarea, textarea#chat-input, textarea';
const SEND_BUTTON_SELECTOR = 'button.send-button, div.chat-prompt-send-button button, button[type="submit"]';
const KNOWN_SEARCH_FEATURE_KEYS = ['web_search', 'search_enabled', 'auto_search', 'enable_search', 'mcp_enabled'];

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
 * 归一化模型显示文本用于精确相等比对（避免 Max / Plus 子串误匹配）
 * @param {string} raw
 * @returns {string}
 */
function normalizeModelLabel(raw) {
    return String(raw || '').replace(/\s+/g, ' ').trim().toLowerCase();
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
export async function detectQwenBlockingDialog(page) {
    if (!page || typeof page.evaluate !== 'function') return null;
    try {
        const result = await page.evaluate(() => {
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
        });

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
 * 读取模型选项的规范化主标题（优先 .wms-list__name-text，避免描述文本干扰精确匹配）
 * @param {import('playwright-core').Locator} opt
 * @returns {Promise<string>}
 */
async function readOptionModelTitle(opt) {
    if (typeof opt.locator === 'function') {
        const nameNode = opt.locator('.wms-list__name-text').first();
        if (await nameNode.count().catch(() => 0) > 0) {
            const nameText = await nameNode.innerText().catch(() => '');
            if (nameText && nameText.trim()) {
                return normalizeModelLabel(nameText);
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
        return await loc.isVisible().catch(() => false);
    }
    return true;
}

/**
 * 在指定选项列表中按完整模型名精确查找可见匹配项
 * @param {import('playwright-core').Locator} optionsLocator
 * @param {Set<string>} normalizedTargetSet
 * @returns {Promise<import('playwright-core').Locator|null>}
 */
async function findExactVisibleModelOption(optionsLocator, normalizedTargetSet) {
    const count = await optionsLocator.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
        const opt = optionsLocator.nth(i);
        if (!(await isLocatorVisibleSafe(opt))) continue;
        const title = await readOptionModelTitle(opt);
        if (title && normalizedTargetSet.has(title)) {
            return opt;
        }
    }
    return null;
}

/**
 * 通过页面模型选择器切换目标模型
 * 流程：检查当前模型 -> 打开 .wms-trigger -> 主菜单精确匹配 -> 未命中时 hover .wms-more-entry（未展开再 click）
 *      -> 等待可见 .wms-popup--secondary -> 二级菜单精确匹配并点击 -> 重读 .wms-trigger 确认切换成功
 * @param {import('playwright-core').Page} page
 * @param {object} modelConfig
 * @param {object} meta
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function selectQwenModel(page, modelConfig, meta = {}) {
    if (!modelConfig) return { ok: true };
    const targetName = (modelConfig.displayName || modelConfig.codeName || modelConfig.id).trim();
    const targetCode = (modelConfig.codeName || modelConfig.id).trim();
    const normalizedTargetSet = new Set(
        [normalizeModelLabel(targetName), normalizeModelLabel(targetCode)].filter(Boolean)
    );

    const isTriggerMatched = async (trigger) => {
        const currentText = normalizeModelLabel(await trigger.innerText().catch(() => ''));
        return Boolean(currentText) && normalizedTargetSet.has(currentText);
    };

    try {
        const trigger = page.locator('div.wms-trigger[role="button"], button[aria-label*="Select Model" i], div.wms-trigger').first();
        if (await trigger.count() === 0) {
            return { ok: false, error: `未找到 Qwen 模型选择器，无法确认目标模型: ${targetName}` };
        }

        if (await isTriggerMatched(trigger)) {
            logger.debug('适配器', `Qwen 当前已选中目标模型: ${targetName}`, meta);
            return { ok: true };
        }

        await safeClick(page, trigger, { bias: 'button' });
        await sleep(250, 400);

        // 1. 先在主下拉菜单中精确查找可见选项
        const primaryOptions = page.locator('div.wms-list__item[role="option"]');
        let matchedOpt = await findExactVisibleModelOption(primaryOptions, normalizedTargetSet);

        // 2. 主菜单未命中时，展开「展开更多模型」(.wms-more-entry) 二级菜单
        if (!matchedOpt) {
            const moreEntry = page.locator('.wms-more-entry').first();
            if (await moreEntry.count().catch(() => 0) > 0 && await isLocatorVisibleSafe(moreEntry)) {
                const secondaryPopup = page.locator('.wms-popup--secondary').first();

                // 先 hover，仅在二级菜单未展开时再 click（避免 hover 已展开后 click 反而收起）
                if (typeof moreEntry.hover === 'function') {
                    await moreEntry.hover().catch(() => { });
                    await sleep(250, 400);
                }

                let secondaryVisible = (await secondaryPopup.count().catch(() => 0)) > 0
                    && await isLocatorVisibleSafe(secondaryPopup);

                if (!secondaryVisible) {
                    await safeClick(page, moreEntry, { bias: 'button' });
                    await sleep(250, 400);
                    if (typeof secondaryPopup.waitFor === 'function') {
                        await secondaryPopup.waitFor({ state: 'visible', timeout: 2500 }).catch(() => { });
                    }
                    secondaryVisible = (await secondaryPopup.count().catch(() => 0)) > 0
                        && await isLocatorVisibleSafe(secondaryPopup);
                }

                if (secondaryVisible) {
                    const secondaryOptions = page.locator('.wms-popup--secondary div.wms-list__item[role="option"]');
                    matchedOpt = await findExactVisibleModelOption(secondaryOptions, normalizedTargetSet);
                }

                // 兜底在当前全部可见 option 中再次精确匹配（适配无 secondary 包裹类的变更）
                if (!matchedOpt) {
                    matchedOpt = await findExactVisibleModelOption(primaryOptions, normalizedTargetSet);
                }
            }
        }

        if (!matchedOpt) {
            await page.keyboard.press('Escape').catch(() => { });
            return { ok: false, error: `Qwen 页面模型列表中未找到目标模型: ${targetName}` };
        }

        logger.info('适配器', `切换 Qwen 模型 -> ${targetName}`, meta);
        await safeClick(page, matchedOpt, { bias: 'button' });
        await sleep(250, 400);

        // 3. 重新读取当前模型确认切换确实生效，绝不静默退回默认模型
        if (await isTriggerMatched(trigger)) {
            return { ok: true };
        }

        // 某些情况下 React 状态更新稍有延迟，短暂再核验一次
        await sleep(200, 350);
        if (await isTriggerMatched(trigger)) {
            return { ok: true };
        }

        const actualAfter = ((await trigger.innerText().catch(() => '')) || '').trim() || 'unknown';
        await page.keyboard.press('Escape').catch(() => { });
        return { ok: false, error: `切换 Qwen 模型后校验不匹配: 期望 ${targetName}，实际为 ${actualAfter}` };
    } catch (e) {
        await page.keyboard.press('Escape').catch(() => { });
        return { ok: false, error: `切换 Qwen 模型失败: ${e.message}` };
    }
}

/**
 * 配置 Qwen 思考模式选择器（.qwen-thinking-selector：快速 Fast / 思考 Thinking）
 * @param {import('playwright-core').Page} page
 * @param {boolean} thinking
 * @param {object} meta
 */
async function configureQwenThinkingMode(page, thinking, meta = {}) {
    const desiredMode = thinking ? 'thinking' : 'fast';
    const labelRegex = thinking ? /思考|Thinking/i : /快速|Fast/i;

    try {
        const selector = page.locator('.qwen-thinking-selector').first();
        if (await selector.count() === 0) return;

        const currentMode = ((await selector.getAttribute('data-mode').catch(() => '')) || '').trim().toLowerCase();
        if (currentMode === desiredMode) {
            logger.debug('适配器', `Qwen 思考模式已是目标状态: ${desiredMode}`, meta);
            return;
        }

        const trigger = selector.locator('.qwen-chat-v2-dropdown-menu-select').first();
        const clickTarget = (await trigger.count()) > 0 ? trigger : selector;
        await safeClick(page, clickTarget, { bias: 'button' });
        await sleep(200, 350);

        const menuItem = page.locator('[role="menuitem"].qwen-chat-v2-dropdown-menu-item').filter({ hasText: labelRegex }).first();
        if (await menuItem.count() > 0) {
            logger.info('适配器', `切换 Qwen 思考模式: ${currentMode || 'unknown'} -> ${desiredMode}`, meta);
            await safeClick(page, menuItem, { bias: 'button' });
            await sleep(200, 350);
        } else {
            await page.keyboard.press('Escape').catch(() => { });
        }
    } catch (e) {
        logger.debug('适配器', `调整 Qwen 思考模式异常: ${e.message}`, meta);
        await page.keyboard.press('Escape').catch(() => { });
    }
}

/**
 * 关闭输入栏已选的网页模式胶囊（如 网页搜索 / 深入研究 / 网页开发 等）
 * @param {import('playwright-core').Page} page
 * @param {object} [meta={}]
 * @returns {Promise<number>} 关闭的胶囊数
 */
export async function clearQwenSelectedModes(page, meta = {}) {
    let closedCount = 0;
    try {
        const closeBtns = page.locator('div.mode-select-current-mode span.mode-select-current-mode-close');
        const count = await closeBtns.count();
        for (let i = 0; i < count; i++) {
            logger.info('适配器', '关闭 Qwen 输入栏已选网页模式胶囊（如网页搜索/工具）', meta);
            await safeClick(page, closeBtns.first(), { bias: 'button' });
            closedCount += 1;
            await sleep(150, 300);
        }
    } catch (e) {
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
    const closeMenuSafely = async () => {
        await page.keyboard?.press?.('Escape').catch(() => { });
        await sleep(120, 220);
    };

    try {
        const modeBtn = page.locator('.mode-select-open, [aria-label="选择模式"], [aria-label="Select mode"]').first();
        const modeBtnCount = await modeBtn.count().catch(() => 0);

        if (modeBtnCount === 0) {
            // 仅当页面已处于登录态却缺失模式菜单时 fail-closed；未登录/极简测试页面允许交由请求级强拦截保护
            const authed = await isQwenPageAuthenticated(page);
            if (authed) {
                return { ok: false, error: '未找到 Qwen 模式选择菜单，无法确认内置工具已关闭' };
            }
            return { ok: true, guestDisabled: true };
        }

        // 1. 打开 `+` 模式菜单
        await safeClick(page, modeBtn, { bias: 'button' });
        await sleep(220, 360);

        const switchLoc = page.locator(
            '.mode-select-tools-right button[role="switch"], [role="menuitem"].mode-select-common-item--control button[role="switch"]'
        ).first();
        const switchCount = await switchLoc.count().catch(() => 0);

        if (switchCount === 0) {
            await closeMenuSafely();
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

        // 2. 幂等：已处于关闭状态，直接收起菜单，绝不重复点击或写入设置
        if (ariaChecked === 'false') {
            logger.debug('适配器', 'Qwen 内置「工具」开关已处于关闭状态（幂等跳过）', meta);
            await closeMenuSafely();
            return { ok: true, alreadyDisabled: true };
        }

        // 3. 访客态开关被页面置灰禁用（无账号级持久化工具设置，交由请求级 auto_search=false 强制拦截）
        if (switchIsDisabled) {
            logger.debug('适配器', 'Qwen 内置「工具」开关为访客禁用态，将由请求级强制关闭 auto_search', meta);
            await closeMenuSafely();
            return { ok: true, guestDisabled: true };
        }

        if (ariaChecked !== 'true') {
            await closeMenuSafely();
            return { ok: false, error: `Qwen 内置「工具」开关状态无法确认 (aria-checked=${ariaChecked || 'empty'})` };
        }

        // 4. 登录态开启 -> 点击关闭并监听页面自身发起的 settings/update 响应
        const expectedKeys = await resolveExpectedQwenToolKeys(page);
        let capturedUpdateBody = null;
        let updateHttpStatus = 0;
        let updateSuccessFlag = true;

        const settingsTimeoutMs = meta?.settingsTimeoutMs ?? 6000;
        const settingsRespPromise = typeof page.waitForResponse === 'function'
            ? page.waitForResponse(async (resp) => {
                const req = typeof resp.request === 'function' ? resp.request() : null;
                const method = req && typeof req.method === 'function' ? req.method() : 'POST';
                if (method !== 'POST') return false;
                if (!isQwenSettingsUpdateUrl(resp.url())) return false;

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
                        const body = await resp.json();
                        if (body && body.success === false) {
                            updateSuccessFlag = false;
                        }
                    } else if (typeof resp.text === 'function') {
                        const txt = await resp.text();
                        if (txt) {
                            const parsed = JSON.parse(txt);
                            if (parsed && parsed.success === false) {
                                updateSuccessFlag = false;
                            }
                        }
                    }
                } catch { /* ignore non-json ok response */ }
                return true;
            }, { timeout: settingsTimeoutMs })
            : Promise.reject(new Error('page.waitForResponse unavailable'));
        settingsRespPromise.catch(() => { });

        logger.info('适配器', '关闭 Qwen 账号级内置「工具」总开关...', meta);
        await safeClick(page, switchLoc, { bias: 'center' });

        try {
            await settingsRespPromise;
        } catch (err) {
            await closeMenuSafely();
            return { ok: false, error: `关闭 Qwen 内置工具失败: 未收到设置更新确认 (${err?.message || 'timeout'})` };
        }

        if (updateHttpStatus < 200 || updateHttpStatus >= 300 || !updateSuccessFlag) {
            await closeMenuSafely();
            return { ok: false, error: `关闭 Qwen 内置工具失败: 设置更新接口返回异常 (HTTP ${updateHttpStatus})` };
        }

        const payloadCheck = verifyQwenToolsUpdatePayload(capturedUpdateBody, expectedKeys);
        if (!payloadCheck.ok) {
            await closeMenuSafely();
            return { ok: false, error: `关闭 Qwen 内置工具未完整生效 (${payloadCheck.reason})` };
        }

        // 5. 二次读取开关状态确认 UI 已切为 false
        await sleep(120, 250);
        const finalChecked = ((await switchLoc.getAttribute('aria-checked').catch(() => '')) || '').trim().toLowerCase();
        await closeMenuSafely();

        if (finalChecked !== 'false') {
            return { ok: false, error: `关闭 Qwen 内置工具后开关状态仍未变为 false (当前: ${finalChecked || 'empty'})` };
        }

        logger.info('适配器', 'Qwen 账号级内置「工具」总开关已关闭并校验生效', meta);
        return { ok: true, updated: true };
    } catch (e) {
        await closeMenuSafely();
        return { ok: false, error: `关闭 Qwen 内置工具异常: ${e.message}` };
    }
}

/**
 * 配置 Qwen 网页工具 / 联网搜索状态：所有 Qwen 文本请求均强制清除模式胶囊并关闭账号级内置工具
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
    if (options.disableWebTools === true) {
        await disableWebToolToggles(page, {}, meta).catch(() => { });
    }
    return { ok: true };
}

/**
 * 从浏览器页面采集 Qwen 回答 DOM 结构快照（严格区分正文区与右侧思考面板）
 * @param {import('playwright-core').Page} page
 * @returns {Promise<{ assistantTurns: Array<object> }>}
 */
export async function collectQwenDomSnapshot(page) {
    if (!page || typeof page.evaluate !== 'function') {
        return { assistantTurns: [] };
    }
    return await page.evaluate(() => {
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
    });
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
        meta = {}
    } = options;

    try {
        if (!skipDelay) {
            await sleep(350, 600);
        }
        const snapshot = await collectQwenDomSnapshot(page);
        return selectQwenAnswerFromDomSnapshot(snapshot, { baseline, responseId, prompt, knownThinking });
    } catch (e) {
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
 * @returns {Promise<{text?: string, reasoning?: string, error?: string, retryable?: boolean}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    // 图片输入显式拒绝，绝不静默丢弃
    if (Array.isArray(imgPaths) && imgPaths.length > 0) {
        return {
            error: 'Qwen 文本适配器暂不支持图片输入（imagePolicy=forbidden）',
            retryable: false
        };
    }

    const { page, config, modelScopeKey = null } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;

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

    const routeMatcher = (url) => isQwenChatCompletionUrl(url);

    const routeHandler = async (route) => {
        const request = route.request();
        if (request.method() !== 'POST') {
            await route.continue();
            return;
        }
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

    try {
        logger.info('适配器', '开启 Qwen 新会话...', meta);
        await gotoWithCheck(page, TARGET_URL);

        // 1. 等待输入框加载并检查登录/年龄验证弹窗
        await waitForInput(page, INPUT_SELECTOR, { click: false });
        const preBlock = await detectQwenBlockingDialog(page);
        if (preBlock) {
            logger.warn('适配器', preBlock, meta);
            return { error: preBlock, retryable: false };
        }

        // 2. 通过 UI 选择目标模型（支持主菜单与「展开更多模型」二级菜单，不匹配时明确报错）
        if (modelConfig) {
            const selectRes = await selectQwenModel(page, modelConfig, meta);
            if (!selectRes.ok) {
                logger.warn('适配器', selectRes.error, meta);
                return { error: selectRes.error, retryable: false };
            }
        }

        // 3. 配置思考模式（快速 Fast / 思考 Thinking）与强制关闭网页内置工具（幂等且 fail-closed）
        await configureQwenThinkingMode(page, thinking, meta);
        const webToolsRes = await configureQwenWebTools(page, { disableWebTools }, meta);
        if (!webToolsRes.ok) {
            logger.warn('适配器', webToolsRes.error, meta);
            return { error: webToolsRes.error, retryable: false };
        }

        // 4. 输入提示词
        logger.info('适配器', '输入提示词...', meta);
        await safeClick(page, INPUT_SELECTOR, { bias: 'input' });
        await humanType(page, INPUT_SELECTOR, prompt);
        await sleep(250, 450);

        // 4.5 发送前采集 DOM 基线
        const domBaseline = await captureQwenDomBaseline(page);

        // 5. 注册精确请求拦截器（finally 精准解绑，绝不调用 page.unroute('**/*')）
        if (typeof page.route === 'function') {
            await page.route(routeMatcher, routeHandler);
            routeRegistered = true;
        }

        // 6. 先启动 API 响应监听
        let parsedResult = null;
        const responsePromise = page.waitForResponse(async (response) => {
            const url = response.url();
            if (!routeMatcher(url)) return false;
            if (response.request().method() !== 'POST') return false;

            const status = response.status();
            if (status !== 200) {
                parsedResult = {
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
                };
                return true;
            }

            try {
                const body = await response.text();
                const parsed = parseQwenSseBody(body);
                if (parsed.isComplete || parsed.isTerminalError) {
                    parsedResult = parsed;
                    return true;
                }
                return false;
            } catch (e) {
                logger.debug('适配器', `读取 Qwen SSE 响应体失败: ${e.message}`, meta);
                return false;
            }
        }, { timeout: waitTimeout });
        responsePromise.catch(() => { });

        // 7. 点击发送按钮（优先实测 button.send-button，回退 Enter）
        const sendBtn = page.locator(SEND_BUTTON_SELECTOR).first();
        if (await sendBtn.count() > 0) {
            await safeClick(page, sendBtn, { bias: 'button' });
        } else {
            await page.keyboard.press('Enter');
        }

        // 7.5 发送后快速检查是否被拦截器 fail-closed 中止或弹出了年龄验证/登录弹窗
        await sleep(250, 400);
        if (routeAbortReason) {
            return {
                error: `Qwen 请求在强制禁搜拦截阶段已安全中止 (${routeAbortReason})`,
                retryable: false
            };
        }
        const postBlock = await detectQwenBlockingDialog(page);
        if (postBlock) {
            logger.warn('适配器', postBlock, meta);
            return { error: postBlock, retryable: false };
        }

        logger.info('适配器', '等待 Qwen 生成结果...', meta);

        // 8. 等待 API 响应结束
        try {
            await responsePromise;
        } catch (e) {
            if (routeAbortReason) {
                return {
                    error: `Qwen 请求在强制禁搜拦截阶段已安全中止 (${routeAbortReason})`,
                    retryable: false
                };
            }
            const blockAfterTimeout = await detectQwenBlockingDialog(page);
            if (blockAfterTimeout) {
                return { error: blockAfterTimeout, retryable: false };
            }
            const pageError = normalizePageError(e, meta);
            if (pageError) return pageError;
            throw e;
        }

        if (routeAbortReason) {
            return {
                error: `Qwen 请求在强制禁搜拦截阶段已安全中止 (${routeAbortReason})`,
                retryable: false
            };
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
            return { error: `回复未完成 (${diagnostics.finishStatus})` };
        }

        let textContent = parsedResult.text || '';
        const thinkingContent = parsedResult.reasoning || '';

        if (diagnostics.unknownPhaseChunks > 0) {
            logger.warn('适配器', `Qwen 存在未识别 phase 分片（已忽略不拼入正文） | 诊断: ${JSON.stringify(diagnostics)}`, meta);
        }

        // 仅在 SSE 确认正常完成且正文为空时执行基线隔离 DOM 兜底
        if (!textContent) {
            diagnostics.domAttempted = true;
            const domText = await extractQwenReplyFromDom(page, {
                baseline: domBaseline,
                responseId: parsedResult.responseId,
                prompt,
                knownThinking: thinkingContent,
                skipDelay: meta?.skipDomFallbackDelay === true,
                meta
            });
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
            return { error: '回复内容为空' };
        }

        logger.info('适配器', `已获取 Qwen 文本内容 (${textContent.length} 字符)`, meta);
        const result = { text: textContent.trim() };
        if (thinkingContent.trim()) {
            logger.info('适配器', `已获取 Qwen 思考过程 (${thinkingContent.trim().length} 字符)`, meta);
            result.reasoning = thinkingContent.trim();
        }
        return result;
    } catch (err) {
        const pageError = normalizePageError(err, meta);
        if (pageError) return pageError;
        logger.error('适配器', 'Qwen 生成任务失败', { ...meta, error: err.message });
        return { error: `生成任务失败: ${err.message}` };
    } finally {
        // 精准解绑本次注册的拦截器，绝不调用 page.unroute('**/*')
        if (routeRegistered && typeof page.unroute === 'function') {
            await page.unroute(routeMatcher, routeHandler).catch(() => { });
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
