/**
 * @fileoverview Qwen 官方网页 (https://chat.qwen.ai/) 文本生成适配器
 * @description
 * - 动态模型目录：通过 GET /api/v2/models（优先页内同源登录态，按 Worker 作用域隔离）自动同步，
 *   并为支持思考的基础模型自动派生 `<modelId>-thinking` 思考变体；
 * - 聊天协议：基于 2026-12-18 实测 POST /api/v2/chat/completions?chat_id=... SSE 流解析，
 *   支持 `thinking_summary`（`extra.summary_thought.content[]`）与 `answer` 阶段严格分离；
 * - 工具调用兼容：携带 `disableWebTools: true` 时同时在 UI 层关闭网页搜索/模式胶囊，并在精确解绑的
 *   `page.route` 拦截器中关闭请求体中已存在的搜索/MCP 开关（绝不注入未确认的猜测字段，绝不改写消息正文）；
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
 * 将基础模型目录展开为「快速（默认）」与「深度思考（-thinking）」模型项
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
        const supportsThinking = Boolean(base.thinking || base.capabilities?.thinking || base.autoThinking);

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
 * - 仅改写已确认且存在于请求中的字段，不凭空注入猜测字段；
 * - 严禁改写 messages[].content（保护用户正文与 XML Tool Calling 提示词）。
 * @param {any} payload
 * @param {object} [options={}]
 * @param {string} [options.codeName] - 目标底层模型 ID（如 qwen3.7-plus）
 * @param {boolean} [options.thinking] - 是否开启思考模式
 * @param {boolean} [options.disableWebTools=false] - 工具调用模式下强制关闭网页搜索与内置工具
 * @returns {{ modified: boolean, payload: any }}
 */
export function rewriteQwenRequestPayload(payload, options = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return { modified: false, payload };
    }

    const { codeName, thinking, disableWebTools = false } = options;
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
                    for (const key of KNOWN_SEARCH_FEATURE_KEYS) {
                        if (typeof msg.feature_config[key] === 'boolean' && msg.feature_config[key] !== false) {
                            msg.feature_config[key] = false;
                            modified = true;
                        }
                    }
                }
                if (msg.extra && typeof msg.extra === 'object' && Array.isArray(msg.extra.mcp) && msg.extra.mcp.length > 0) {
                    msg.extra.mcp = [];
                    modified = true;
                }
            }
        }
    }

    return { modified, payload: modified ? cloned : payload };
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
 * 通过页面模型选择器切换目标模型（div.wms-trigger -> .wms-list__item）
 * @param {import('playwright-core').Page} page
 * @param {object} modelConfig
 * @param {object} meta
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function selectQwenModel(page, modelConfig, meta = {}) {
    if (!modelConfig) return { ok: true };
    const targetName = (modelConfig.displayName || modelConfig.codeName || modelConfig.id).trim();
    const targetCode = (modelConfig.codeName || modelConfig.id).trim();
    const normalizedTargets = [targetName.toLowerCase(), targetCode.toLowerCase()];

    try {
        const trigger = page.locator('div.wms-trigger[role="button"], button[aria-label*="Select Model" i], div.wms-trigger').first();
        if (await trigger.count() === 0) {
            logger.debug('适配器', '未找到 Qwen 模型选择器，将依赖请求改写与默认模型', meta);
            return { ok: true };
        }

        const currentText = ((await trigger.innerText().catch(() => '')) || '').trim().toLowerCase();
        if (normalizedTargets.some(t => currentText.includes(t))) {
            logger.debug('适配器', `Qwen 当前已选中目标模型: ${targetName}`, meta);
            return { ok: true };
        }

        await safeClick(page, trigger, { bias: 'button' });
        await sleep(250, 450);

        const options = page.locator('div.wms-list__item[role="option"]');
        const optionCount = await options.count();
        for (let i = 0; i < optionCount; i++) {
            const opt = options.nth(i);
            const optText = ((await opt.innerText().catch(() => '')) || '').trim().toLowerCase();
            if (normalizedTargets.some(t => optText.includes(t))) {
                logger.info('适配器', `切换 Qwen 模型 -> ${targetName}`, meta);
                await safeClick(page, opt, { bias: 'button' });
                await sleep(250, 400);
                return { ok: true };
            }
        }

        await page.keyboard.press('Escape').catch(() => { });
        return { ok: false, error: `Qwen 页面模型列表中未找到目标模型: ${targetName}` };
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
 * 配置 Qwen 网页工具 / 联网搜索状态（disableWebTools 时关闭所有已选模式胶囊）
 * @param {import('playwright-core').Page} page
 * @param {{ search?: boolean, disableWebTools?: boolean }} options
 * @param {object} meta
 */
async function configureQwenWebTools(page, { search = false, disableWebTools = false } = {}, meta = {}) {
    const shouldDisable = disableWebTools || !search;
    if (shouldDisable) {
        try {
            const closeBtns = page.locator('div.mode-select-current-mode span.mode-select-current-mode-close');
            const count = await closeBtns.count();
            for (let i = 0; i < count; i++) {
                logger.info('适配器', '关闭 Qwen 输入栏已选网页模式胶囊（如网页搜索/工具）', meta);
                await safeClick(page, closeBtns.first(), { bias: 'button' });
                await sleep(150, 300);
            }
        } catch (e) {
            logger.debug('适配器', `关闭 Qwen 模式胶囊失败: ${e.message}`, meta);
        }

        if (disableWebTools) {
            await disableWebToolToggles(page, {}, meta).catch(() => { });
        }
    }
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
    const disableWebTools = meta?.disableWebTools === true;

    const routeMatcher = (url) => {
        const href = typeof url === 'string' ? url : (url?.href || '');
        return href.includes('/api/v2/chat/completions') || href.includes('/api/chat/completions');
    };

    const routeHandler = async (route) => {
        const request = route.request();
        if (request.method() !== 'POST') {
            await route.continue();
            return;
        }
        try {
            const rawJson = request.postDataJSON();
            const rewritten = rewriteQwenRequestPayload(rawJson, {
                codeName: targetCodeName,
                thinking,
                disableWebTools
            });
            if (rewritten.modified) {
                await route.continue({ postData: JSON.stringify(rewritten.payload) });
                return;
            }
        } catch (e) {
            logger.debug('适配器', `Qwen 请求体非 JSON 或改写跳过，已原样放行: ${e.message}`, meta);
        }
        await route.continue();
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

        // 2. 通过 UI 选择目标模型（不匹配时明确报错，不误用错误模型）
        if (modelConfig) {
            const selectRes = await selectQwenModel(page, modelConfig, meta);
            if (!selectRes.ok) {
                logger.warn('适配器', selectRes.error, meta);
                return { error: selectRes.error, retryable: false };
            }
        }

        // 3. 配置思考模式（快速 Fast / 思考 Thinking）与网页工具开关
        await configureQwenThinkingMode(page, thinking, meta);
        await configureQwenWebTools(page, { search: Boolean(modelConfig?.search), disableWebTools }, meta);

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

        // 7. 点击发送按钮（优先实测 button.send-button，回退 Enter）
        const sendBtn = page.locator(SEND_BUTTON_SELECTOR).first();
        if (await sendBtn.count() > 0) {
            await safeClick(page, sendBtn, { bias: 'button' });
        } else {
            await page.keyboard.press('Enter');
        }

        // 7.5 发送后快速检查是否弹出了年龄验证或登录弹窗（避免白等 120s 超时）
        await sleep(250, 400);
        const postBlock = await detectQwenBlockingDialog(page);
        if (postBlock) {
            responsePromise.catch(() => { });
            logger.warn('适配器', postBlock, meta);
            return { error: postBlock, retryable: false };
        }

        logger.info('适配器', '等待 Qwen 生成结果...', meta);

        // 8. 等待 API 响应结束
        try {
            await responsePromise;
        } catch (e) {
            const blockAfterTimeout = await detectQwenBlockingDialog(page);
            if (blockAfterTimeout) {
                return { error: blockAfterTimeout, retryable: false };
            }
            const pageError = normalizePageError(e, meta);
            if (pageError) return pageError;
            throw e;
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
    description: '使用 Qwen 官方网页 (chat.qwen.ai) 生成文本，支持动态同步模型列表、快速/深度思考模式隔离与工具调用。建议在虚拟显示器中登录 Qwen 账号使用。',

    getTargetUrl() {
        return TARGET_URL;
    },

    // 静态兜底目录（运行时由 syncModels 按 Worker 作用域自动从 /api/v2/models 刷新）
    models: expandQwenAdapterModels(QWEN_FALLBACK_MODELS),

    // 动态模型目录同步钩子
    syncModels,

    navigationHandlers: [],

    generate
};
