/**
 * @fileoverview DeepSeek 文本生成适配器
 */

import {
    sleep,
    humanType,
    safeClick
} from '../engine/utils.js';
import {
    normalizePageError,
    waitForInput,
    gotoWithCheck
} from '../utils/index.js';
import { logger } from '../../utils/logger.js';

// --- 配置常量 ---
const TARGET_URL = 'https://chat.deepseek.com/';
const INPUT_SELECTOR = 'textarea';

/**
 * 切换功能按钮状态（兼容中英文按钮名）
 * @param {import('playwright-core').Page} page - 页面对象
 * @param {string|RegExp} buttonName - 按钮名称或正则 (DeepThink/深度思考、Search/联网搜索)
 * @param {boolean} targetState - 目标状态 (true=开启, false=关闭)
 * @param {object} meta - 日志元数据
 * @returns {Promise<boolean>} 是否成功切换
 */
async function toggleButton(page, buttonName, targetState, meta = {}) {
    const labelStr = buttonName instanceof RegExp ? buttonName.source : String(buttonName);
    try {
        const btn = page.getByRole('button', { name: buttonName }).first();
        const btnCount = await btn.count();
        if (btnCount === 0) {
            logger.debug('适配器', `未找到 ${labelStr} 按钮`, meta);
            return false;
        }

        // 获取当前状态 (检查 class 是否包含 ds-toggle-button--selected 或 aria-pressed="true")
        const isSelected = await btn.evaluate(el =>
            el.classList.contains('ds-toggle-button--selected') ||
            el.getAttribute('aria-pressed') === 'true'
        );

        if (isSelected !== targetState) {
            logger.info('适配器', `切换 ${labelStr}: ${isSelected} -> ${targetState}`, meta);
            await safeClick(page, btn, { bias: 'button' });
            await sleep(300, 500);
            return true;
        } else {
            logger.debug('适配器', `${labelStr} 已是目标状态: ${targetState}`, meta);
            return true;
        }
    } catch (e) {
        logger.warn('适配器', `切换 ${labelStr} 失败: ${e.message}`, meta);
        return false;
    }
}

/**
 * 配置模型功能 (thinking / search)
 * @param {import('playwright-core').Page} page - 页面对象
 * @param {object|undefined} modelConfig - 模型配置
 * @param {object} meta - 日志元数据
 */
async function configureModel(page, modelConfig, meta = {}) {
    const thinking = modelConfig?.thinking || false;
    const disableWebTools = meta?.disableWebTools === true;
    // 工具调用模式开启 force_disable_web_tools 时，强制关闭 DeepSeek 网页端联网搜索
    const search = disableWebTools ? false : (modelConfig?.search || false);

    if (disableWebTools) {
        logger.info('适配器', '工具调用模式: 强制关闭 DeepSeek 网页端 Search/联网搜索', meta);
    }

    // 切换 DeepThink 状态（仅在存在模型配置时调整思考开关）
    if (modelConfig) {
        await toggleButton(page, /DeepThink|深度思考/i, thinking, meta);
        await sleep(200, 400);
    }

    // 切换 Search 状态
    await toggleButton(page, /Search|联网搜索/i, search, meta);
    await sleep(200, 400);
}

// --- SSE JSON-Patch 状态机辅助常量 ---
const THINK_FRAGMENT_TYPES = new Set(['THINK', 'THINKING', 'REASONING']);
const RESPONSE_FRAGMENT_TYPES = new Set(['RESPONSE', 'TEXT', 'ANSWER', 'OUTPUT']);
const NON_TEXT_FRAGMENT_TYPES = new Set(['SEARCH', 'READ_LINK', 'TOOL', 'TIP', 'CITATION', 'REFERENCE', 'STATUS', 'SYSTEM']);
const TERMINAL_STATUSES = new Set(['FINISHED', 'INCOMPLETE', 'CONTENT_FILTER']);
const KNOWN_STATUSES = new Set(['WIP', 'GENERATING', 'PENDING', 'FINISHED', 'INCOMPLETE', 'CONTENT_FILTER', 'FAILED']);

/**
 * 归一化路径（去除首尾斜杠）
 * @param {string} p
 * @returns {string}
 */
function normalizePatchPath(p) {
    if (typeof p !== 'string') return '';
    return p.trim().replace(/^\/+|\/+$/g, '');
}

/**
 * 拼接父子 JSON-Patch 路径（兼容绝对路径与相对路径）
 * @param {string} basePath
 * @param {string} subPath
 * @returns {string}
 */
function joinPatchPath(basePath, subPath) {
    const base = normalizePatchPath(basePath);
    const sub = normalizePatchPath(subPath);
    if (!base) return sub;
    if (!sub) return base;
    if (sub === base || sub.startsWith(`${base}/`) || sub.startsWith('response/')) {
        return sub;
    }
    return `${base}/${sub}`;
}

/**
 * 归一化单个 fragment 对象
 * @param {any} raw
 * @returns {{ id: string|number|null, type: string, content: string }|null}
 */
function normalizeFragment(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = (typeof raw.id === 'string' || typeof raw.id === 'number') ? raw.id : null;
    const type = typeof raw.type === 'string' ? raw.type.trim().toUpperCase() : '';
    const content = typeof raw.content === 'string' ? raw.content : '';
    return { id, type, content };
}

/**
 * 解析并确保 fragments 索引存在（支持负数下标如 -1）
 * @param {object} state
 * @param {number} rawIndex
 * @param {string} [defaultType='RESPONSE']
 * @returns {number}
 */
function resolveFragmentIndex(state, rawIndex, defaultType = 'RESPONSE') {
    if (rawIndex < 0) {
        if (state.fragments.length === 0) {
            state.fragments.push({ id: null, type: defaultType, content: '' });
            return 0;
        }
        const resolved = state.fragments.length + rawIndex;
        return resolved >= 0 ? resolved : 0;
    }
    while (state.fragments.length <= rawIndex) {
        state.fragments.push({ id: null, type: defaultType, content: '' });
    }
    return rawIndex;
}

/**
 * 向 archivedFragments 归档被 SET 移出的非空 fragment（按 id 去重）
 * @param {object} state
 * @param {{ id: string|number|null, type: string, content: string }} frag
 */
function archiveFragment(state, frag) {
    if (!frag || !frag.content) return;
    if (frag.id !== null) {
        const existingIdx = state.archivedFragments.findIndex(item => item.id === frag.id);
        if (existingIdx >= 0) {
            state.archivedFragments[existingIdx] = { ...frag };
            return;
        }
    }
    state.archivedFragments.push({ ...frag });
}

/**
 * 应用 fragments 数组变更（兼容 APPEND / SET / 省略 op）
 * @param {object} state
 * @param {any[]} incomingRawList
 * @param {string} op - 'APPEND' | 'SET'
 */
function applyFragmentsList(state, incomingRawList, op) {
    const incoming = incomingRawList.map(normalizeFragment).filter(Boolean);
    if (incoming.length === 0) {
        if (op === 'SET' && state.fragments.length > 0) {
            for (const old of state.fragments) {
                archiveFragment(state, old);
            }
            state.fragments = [];
            state.activeFragmentIndex = -1;
        }
        return;
    }

    if (op === 'APPEND') {
        for (const frag of incoming) {
            state.fragments.push(frag);
            if (frag.type) state.seenFragmentTypes.add(frag.type);
        }
        state.activeFragmentIndex = state.fragments.length - 1;
        return;
    }

    // SET 语义：替换当前 fragments 数组，同时保护已流式累积的同 id 内容并归档被移除的非空段
    const oldById = new Map();
    const oldNoIdByType = new Map();
    for (const old of state.fragments) {
        if (old.id !== null) {
            oldById.set(old.id, old);
        } else if (old.type && old.content) {
            oldNoIdByType.set(old.type, old);
        }
    }

    const retainedIds = new Set();
    const incomingTypes = new Set();
    const nextFragments = [];

    for (const frag of incoming) {
        if (frag.id !== null && oldById.has(frag.id)) {
            const prev = oldById.get(frag.id);
            if (!frag.content && prev.content) frag.content = prev.content;
            if (!frag.type && prev.type) frag.type = prev.type;
            retainedIds.add(frag.id);
        } else if (frag.id === null && frag.type && !frag.content && oldNoIdByType.has(frag.type)) {
            frag.content = oldNoIdByType.get(frag.type).content;
        }
        if (frag.type) {
            incomingTypes.add(frag.type);
            state.seenFragmentTypes.add(frag.type);
        }
        nextFragments.push(frag);
    }

    for (const old of state.fragments) {
        if (old.id !== null) {
            if (!retainedIds.has(old.id)) {
                archiveFragment(state, old);
            }
        } else if (old.content && (!old.type || !incomingTypes.has(old.type))) {
            archiveFragment(state, old);
        }
    }

    state.fragments = nextFragments;
    state.activeFragmentIndex = nextFragments.length - 1;
}

/**
 * 应用 response 快照对象（如初始包 data.v.response 或 p="response"）
 * @param {object} state
 * @param {object} respObj
 */
function applyResponseSnapshot(state, respObj) {
    if (!respObj || typeof respObj !== 'object') return;
    if (Array.isArray(respObj.fragments)) {
        applyFragmentsList(state, respObj.fragments, 'SET');
    }
    if (typeof respObj.content === 'string' && respObj.content) {
        state.flatTextContent = respObj.content;
    }
    if (typeof respObj.thinking_content === 'string' && respObj.thinking_content) {
        state.flatThinkingContent = respObj.thinking_content;
    }
    for (const statusField of [respObj.status, respObj.quasi_status]) {
        if (typeof statusField === 'string' && TERMINAL_STATUSES.has(statusField.toUpperCase())) {
            state.isComplete = true;
            state.finishStatus = statusField.toUpperCase();
        }
    }
}

/**
 * 递归应用单条 DeepSeek JSON-Patch 帧
 * @param {object} state
 * @param {object} patch
 * @param {string} [basePath='']
 * @param {boolean} [inBatch=false]
 */
function applyDeepSeekPatch(state, patch, basePath = '', inBatch = false) {
    if (!patch || typeof patch !== 'object') return;

    const hasExplicitPath = typeof patch.p === 'string' && patch.p.trim() !== '';
    const hasExplicitOp = typeof patch.o === 'string' && patch.o.trim() !== '';
    const rawOp = hasExplicitOp ? patch.o.trim().toUpperCase() : '';
    if (rawOp) state.seenOps.add(rawOp);

    // 兼容 OpenAI 风格 choices[0].delta（防御性支持）
    if (Array.isArray(patch.choices) && patch.choices.length > 0) {
        const choice = patch.choices[0];
        if (typeof choice?.delta?.content === 'string') {
            state.flatTextContent += choice.delta.content;
        }
        if (typeof choice?.delta?.reasoning_content === 'string') {
            state.flatThinkingContent += choice.delta.reasoning_content;
        }
        if (choice?.finish_reason) {
            state.isComplete = true;
            state.finishStatus = String(choice.finish_reason).toUpperCase();
        }
    }

    // 1. 根快照：{"v": {"response": {...}}}
    if (!hasExplicitPath && !rawOp && patch.v && typeof patch.v === 'object' && !Array.isArray(patch.v) && patch.v.response) {
        applyResponseSnapshot(state, patch.v.response);
        if (!inBatch) {
            state.stickyPath = 'response/fragments';
            state.stickyOp = 'SET';
        }
        return;
    }

    // 2. 计算当前路径与有效操作码
    const currentPath = hasExplicitPath
        ? joinPatchPath(basePath, patch.p)
        : (inBatch ? normalizePatchPath(basePath) : state.stickyPath);

    if (hasExplicitPath) {
        state.seenPaths.add(currentPath);
    }

    // 3. BATCH 递归处理（支持显式 o="BATCH" 及省略 p/o 的粘性 patch 数组）
    const isImplicitBatchArray = !hasExplicitPath && !rawOp && Array.isArray(patch.v) && patch.v.length > 0
        && typeof patch.v[0] === 'object' && patch.v[0] !== null
        && ('p' in patch.v[0] || 'o' in patch.v[0] || ('v' in patch.v[0] && !('type' in patch.v[0])));

    if ((rawOp === 'BATCH' || isImplicitBatchArray) && Array.isArray(patch.v)) {
        const batchBase = hasExplicitPath
            ? currentPath
            : (inBatch ? normalizePatchPath(basePath) : (isImplicitBatchArray ? state.stickyBatchPath : ''));
        if (!inBatch && hasExplicitPath) {
            state.stickyBatchPath = batchBase;
        }
        for (const item of patch.v) {
            applyDeepSeekPatch(state, item, batchBase, true);
        }
        return;
    }

    // 4. 处理完整 response 对象路径
    if (currentPath === 'response' && patch.v && typeof patch.v === 'object' && !Array.isArray(patch.v)) {
        applyResponseSnapshot(state, patch.v);
        if (!inBatch) {
            state.stickyPath = currentPath;
            state.stickyOp = rawOp || 'SET';
        }
        return;
    }

    // 5. 处理 status / quasi_status 完成信号
    if (/^(?:response\/)?(?:status|quasi_status)$/.test(currentPath)) {
        if (!inBatch && hasExplicitPath) {
            state.stickyPath = currentPath;
            state.stickyOp = rawOp || 'SET';
        }
        if (typeof patch.v === 'string') {
            const upper = patch.v.trim().toUpperCase();
            if (TERMINAL_STATUSES.has(upper)) {
                state.isComplete = true;
                state.finishStatus = upper;
            }
        }
        return;
    }

    // 6. 处理 response/fragments 列表变更（同时支持 SET / APPEND / 省略 o）
    if (/^(?:response\/)?fragments$/.test(currentPath)) {
        const list = Array.isArray(patch.v)
            ? patch.v
            : (patch.v && typeof patch.v === 'object' ? [patch.v] : null);
        if (list) {
            const effectiveOp = rawOp || (!hasExplicitPath && state.stickyOp === 'APPEND' ? 'APPEND' : 'SET');
            applyFragmentsList(state, list, effectiveOp === 'APPEND' ? 'APPEND' : 'SET');
            state.stickyPath = 'response/fragments';
            state.stickyOp = effectiveOp;
            return;
        }
        // 紧跟在 response/fragments 初始化后的裸字符串续传 {"v": "..."}
        if (!hasExplicitPath && typeof patch.v === 'string') {
            const idx = state.activeFragmentIndex >= 0
                ? state.activeFragmentIndex
                : resolveFragmentIndex(state, -1, 'RESPONSE');
            state.fragments[idx].content += patch.v;
            return;
        }
    }

    // 7. 处理单条 fragment 路径（如 response/fragments/0 或 response/fragments/-1）
    const singleFragMatch = currentPath.match(/^(?:response\/)?fragments\/(-?\d+)$/);
    if (singleFragMatch) {
        const rawIdx = Number(singleFragMatch[1]);
        if (patch.v && typeof patch.v === 'object' && !Array.isArray(patch.v)) {
            const frag = normalizeFragment(patch.v);
            if (frag) {
                const idx = resolveFragmentIndex(state, rawIdx, frag.type || 'RESPONSE');
                const prev = state.fragments[idx];
                if (prev) {
                    if (!frag.type && prev.type) frag.type = prev.type;
                    if (!frag.content && prev.content && frag.id === prev.id) frag.content = prev.content;
                }
                state.fragments[idx] = frag;
                if (frag.type) state.seenFragmentTypes.add(frag.type);
                state.activeFragmentIndex = idx;
                state.stickyPath = `response/fragments/${idx}/content`;
                state.stickyOp = rawOp || 'APPEND';
            }
            return;
        }
        if (!hasExplicitPath && typeof patch.v === 'string') {
            const idx = resolveFragmentIndex(state, rawIdx, 'RESPONSE');
            state.fragments[idx].content += patch.v;
            state.activeFragmentIndex = idx;
            return;
        }
    }

    // 8. 处理 fragment 类型字段修改（response/fragments/<idx>/type）
    const fragTypeMatch = currentPath.match(/^(?:response\/)?fragments\/(-?\d+)\/type$/);
    if (fragTypeMatch && typeof patch.v === 'string') {
        const idx = resolveFragmentIndex(state, Number(fragTypeMatch[1]), 'RESPONSE');
        const upperType = patch.v.trim().toUpperCase();
        state.fragments[idx].type = upperType;
        if (upperType) state.seenFragmentTypes.add(upperType);
        state.activeFragmentIndex = idx;
        if (!inBatch && hasExplicitPath) {
            state.stickyPath = currentPath;
            state.stickyOp = rawOp || 'SET';
        }
        return;
    }

    // 9. 处理 fragment 文本内容路径（response/fragments/<idx>/content）
    const fragContentMatch = currentPath.match(/^(?:response\/)?fragments\/(-?\d+)\/content$/);
    if (fragContentMatch && typeof patch.v === 'string') {
        const idx = resolveFragmentIndex(state, Number(fragContentMatch[1]), 'RESPONSE');
        // 裸续传（无 p）一律追加；显式 SET 覆盖；APPEND 或省略 o 追加
        if (hasExplicitPath && rawOp === 'SET') {
            state.fragments[idx].content = patch.v;
        } else {
            state.fragments[idx].content += patch.v;
        }
        state.activeFragmentIndex = idx;
        state.stickyPath = currentPath;
        state.stickyOp = rawOp || 'APPEND';
        return;
    }

    // 10. 处理扁平字段 response/content 与 response/thinking_content
    if (/^(?:response\/)?content$/.test(currentPath) && typeof patch.v === 'string') {
        if (hasExplicitPath && rawOp === 'SET') {
            state.flatTextContent = patch.v;
        } else {
            state.flatTextContent += patch.v;
        }
        state.stickyPath = currentPath;
        state.stickyOp = rawOp || 'APPEND';
        return;
    }

    if (/^(?:response\/)?thinking_content$/.test(currentPath) && typeof patch.v === 'string') {
        if (hasExplicitPath && rawOp === 'SET') {
            state.flatThinkingContent = patch.v;
        } else {
            state.flatThinkingContent += patch.v;
        }
        state.stickyPath = currentPath;
        state.stickyOp = rawOp || 'APPEND';
        return;
    }

    // 11. 顶层其他已知非内容路径：更新 stickyPath（不让 BATCH 内的 elapsed_secs/token 统计污染粘性内容路径）
    if (!inBatch && hasExplicitPath) {
        state.stickyPath = currentPath;
        state.stickyOp = rawOp || 'SET';
        return;
    }

    // 12. 兜底处理无路径纯字符串分片 {"v": "..."} 或 {"o": "APPEND", "v": "..."}
    if (!hasExplicitPath && typeof patch.v === 'string' && (!rawOp || rawOp === 'APPEND')) {
        // 如果粘性路径是 status 且值是状态枚举，绝不拼进正文
        if (/status$/i.test(state.stickyPath) && KNOWN_STATUSES.has(patch.v.trim().toUpperCase())) {
            if (TERMINAL_STATUSES.has(patch.v.trim().toUpperCase())) {
                state.isComplete = true;
                state.finishStatus = patch.v.trim().toUpperCase();
            }
            return;
        }
        // 仅当存在活跃 fragment 且粘性路径不是明确的元数据字段时追加
        const isSafeStickyForText = !state.stickyPath
            || state.stickyPath === 'response'
            || /^(?:response\/)?fragments(?:\/-?\d+(?:\/content)?)?$/.test(state.stickyPath);
        if (isSafeStickyForText && state.activeFragmentIndex >= 0 && state.fragments[state.activeFragmentIndex]) {
            state.fragments[state.activeFragmentIndex].content += patch.v;
        }
    }
}

/**
 * 解析 DeepSeek chat/completion 完整 SSE 响应体（纯函数，便于单元测试）
 * @param {string} body - 原始 SSE 文本
 * @returns {{
 *   text: string,
 *   reasoning: string,
 *   isComplete: boolean,
 *   finishStatus: string,
 *   diagnostics: {
 *     lineCount: number,
 *     dataEventCount: number,
 *     fragmentCount: number,
 *     fragmentTypes: string[],
 *     paths: string[],
 *     ops: string[],
 *     sawFinishEvent: boolean,
 *     usedUnknownFragmentFallback: boolean
 *   }
 * }}
 */
export function parseDeepSeekSseBody(body) {
    const state = {
        fragments: [],
        archivedFragments: [],
        activeFragmentIndex: -1,
        stickyPath: '',
        stickyOp: '',
        stickyBatchPath: 'response',
        flatTextContent: '',
        flatThinkingContent: '',
        isComplete: false,
        finishStatus: '',
        sawFinishEvent: false,
        seenPaths: new Set(),
        seenOps: new Set(),
        seenFragmentTypes: new Set()
    };

    const lines = String(body || '').split(/\r?\n/);
    let currentEvent = '';
    let dataEventCount = 0;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            currentEvent = '';
            continue;
        }

        if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim().toLowerCase();
            if (currentEvent === 'close' || currentEvent === 'finish' || currentEvent === 'done') {
                state.sawFinishEvent = true;
            }
            continue;
        }

        if (!line.startsWith('data:')) continue;

        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '{}') continue;
        if (dataStr === '[DONE]') {
            state.sawFinishEvent = true;
            continue;
        }

        dataEventCount += 1;

        try {
            const data = JSON.parse(dataStr);
            // event: title / event: ready / event: update_session 等辅助事件不参与正文 patch
            if (currentEvent === 'title' || currentEvent === 'ready' || currentEvent === 'update_session') {
                continue;
            }
            applyDeepSeekPatch(state, data, '', false);
        } catch {
            // 忽略单行非法 JSON
        }
    }

    // 合并归档与当前 fragment（按 id 去重）
    const liveIds = new Set(state.fragments.filter(f => f.id !== null).map(f => f.id));
    const orderedFragments = [];
    for (const archived of state.archivedFragments) {
        if (archived.id !== null && liveIds.has(archived.id)) continue;
        orderedFragments.push(archived);
    }
    for (const live of state.fragments) {
        orderedFragments.push(live);
    }

    const responseParts = [];
    const thinkingParts = [];
    const unknownParts = [];

    for (const frag of orderedFragments) {
        if (!frag.content) continue;
        if (RESPONSE_FRAGMENT_TYPES.has(frag.type)) {
            responseParts.push(frag.content);
        } else if (THINK_FRAGMENT_TYPES.has(frag.type)) {
            thinkingParts.push(frag.content);
        } else if (!NON_TEXT_FRAGMENT_TYPES.has(frag.type)) {
            unknownParts.push(frag.content);
        }
    }

    let usedUnknownFragmentFallback = false;
    let text = responseParts.join('') || state.flatTextContent;
    if (!text && unknownParts.length > 0) {
        text = unknownParts.join('');
        usedUnknownFragmentFallback = true;
    }
    const reasoning = thinkingParts.join('') || state.flatThinkingContent;

    const isComplete = state.isComplete || state.sawFinishEvent || text.trim().length > 0;

    return {
        text: text.trim(),
        reasoning: reasoning.trim(),
        isComplete,
        finishStatus: state.finishStatus,
        diagnostics: {
            lineCount: lines.length,
            dataEventCount,
            fragmentCount: orderedFragments.length,
            fragmentTypes: Array.from(state.seenFragmentTypes),
            paths: Array.from(state.seenPaths).slice(0, 20),
            ops: Array.from(state.seenOps),
            sawFinishEvent: state.sawFinishEvent,
            usedUnknownFragmentFallback
        }
    };
}

/**
 * 页面 DOM 兜底提取（仅当 SSE 解析结果为空时触发，排除思考/搜索区块）
 * @param {import('playwright-core').Page} page
 * @param {string} knownThinking
 * @param {object} meta
 * @returns {Promise<string>}
 */
async function extractReplyFromDom(page, knownThinking = '', meta = {}) {
    try {
        await sleep(350, 600);
        const extracted = await page.evaluate((thinkingText) => {
            const isInsideNonAnswerBlock = (el) => {
                let cur = el.parentElement;
                while (cur) {
                    const cls = typeof cur.className === 'string' ? cur.className : '';
                    const testId = cur.getAttribute ? (cur.getAttribute('data-testid') || '') : '';
                    const combined = `${cls} ${testId}`.toLowerCase();
                    if (
                        combined.includes('think') ||
                        combined.includes('reason') ||
                        combined.includes('search')
                    ) {
                        return true;
                    }
                    cur = cur.parentElement;
                }
                return false;
            };

            const selectors = [
                '.ds-markdown',
                '[class*="ds-markdown"]',
                '[data-testid="chat-message-text"]'
            ];

            const candidates = [];
            for (const sel of selectors) {
                const nodes = Array.from(document.querySelectorAll(sel));
                for (const node of nodes) {
                    const text = (node.innerText || node.textContent || '').trim();
                    if (!text) continue;
                    candidates.push({
                        text,
                        inNonAnswer: isInsideNonAnswerBlock(node)
                    });
                }
                if (candidates.length > 0) break;
            }

            if (candidates.length === 0) return '';

            // 优先取最后一条不在思考/搜索容器内的正文块
            const answerCandidates = candidates.filter(c => !c.inNonAnswer);
            if (answerCandidates.length > 0) {
                return answerCandidates[answerCandidates.length - 1].text;
            }

            // 兜底：避免把已知思考内容误当成正文
            const last = candidates[candidates.length - 1].text;
            if (thinkingText && last === thinkingText.trim()) {
                return '';
            }
            return last;
        }, knownThinking || '');

        if (extracted && extracted.trim()) {
            logger.warn('适配器', `DeepSeek SSE 正文为空，已通过页面 DOM 兜底提取 (${extracted.trim().length} 字符)`, meta);
            return extracted.trim();
        }
        return '';
    } catch (e) {
        logger.debug('适配器', `DeepSeek DOM 兜底提取失败: ${e.message}`, meta);
        return '';
    }
}

/**
 * 执行文本生成任务
 * @param {object} context - 浏览器上下文 { page, config }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 图片路径数组 (此适配器不支持)
 * @param {string} [modelId] - 模型 ID
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<{text?: string, reasoning?: string, error?: string}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;

    try {
        logger.info('适配器', '开启新会话...', meta);
        await gotoWithCheck(page, TARGET_URL);

        // 1. 等待输入框加载
        await waitForInput(page, INPUT_SELECTOR, { click: false });

        // 1.5 切换基础/专业模式 (Instant / Expert)
        try {
            const isExpert = modelId ? modelId.endsWith('-expert') : false;
            const targetType = isExpert ? 'expert' : 'default';
            const modeBtn = page.locator(`div[data-model-type="${targetType}"]`).first();
            
            if (await modeBtn.count() > 0) {
                logger.info('适配器', `切换 ${isExpert ? 'Expert' : 'Instant'} 模式...`, meta);
                await safeClick(page, modeBtn, { bias: 'button' });
                await sleep(300, 500);
            }
        } catch (e) {
            logger.debug('适配器', `模式切换异常 (部分账号可能无此入口): ${e.message}`, meta);
        }

        // 2. 配置模型功能 (thinking / search；工具调用模式强制关闭 Search)
        const modelConfig = manifest.models.find(m => m.id === modelId);
        if (modelConfig || meta?.disableWebTools === true) {
            await configureModel(page, modelConfig, meta);
        }

        // 3. 输入提示词
        logger.info('适配器', '输入提示词...', meta);
        await safeClick(page, INPUT_SELECTOR, { bias: 'input' });
        await humanType(page, INPUT_SELECTOR, prompt);
        await sleep(300, 500);

        // 4. 先启动 API 监听
        logger.debug('适配器', '启动 API 监听...', meta);

        let parsedResult = null;

        const responsePromise = page.waitForResponse(async (response) => {
            const url = response.url();
            if (!url.includes('chat/completion')) return false;
            if (response.request().method() !== 'POST') return false;
            if (response.status() !== 200) return false;

            try {
                const body = await response.text();
                const parsed = parseDeepSeekSseBody(body);
                if (parsed.isComplete || parsed.diagnostics.dataEventCount > 0) {
                    parsedResult = parsed;
                    return true;
                }
                return false;
            } catch (e) {
                logger.debug('适配器', `读取 DeepSeek SSE 响应体失败: ${e.message}`, meta);
                return false;
            }
        }, { timeout: waitTimeout });

        // 5. 发送提示词
        logger.debug('适配器', '发送提示词...', meta);
        await page.keyboard.press('Enter');

        logger.info('适配器', '等待生成结果...', meta);

        // 6. 等待 API 响应
        try {
            await responsePromise;
        } catch (e) {
            const pageError = normalizePageError(e, meta);
            if (pageError) return pageError;
            throw e;
        }

        let textContent = parsedResult?.text || '';
        const thinkingContent = parsedResult?.reasoning || '';

        if (parsedResult?.diagnostics?.usedUnknownFragmentFallback) {
            logger.warn('适配器', `DeepSeek 出现未识别 fragment 类型，已启用未知段回退: ${JSON.stringify(parsedResult.diagnostics)}`, meta);
        }

        // 若 SSE 未提取出正文，记录脱敏结构诊断并尝试从页面 DOM 兜底提取
        if (!textContent) {
            logger.warn('适配器', `DeepSeek SSE 未提取到正文，诊断摘要: ${JSON.stringify(parsedResult?.diagnostics || {})}`, meta);
            textContent = await extractReplyFromDom(page, thinkingContent, meta);
        }

        if (!textContent || textContent.trim() === '') {
            logger.warn('适配器', '回复内容为空', meta);
            return { error: '回复内容为空' };
        }

        logger.info('适配器', `已获取文本内容 (${textContent.length} 字符)`, meta);
        logger.info('适配器', '文本生成完成，任务完成', meta);

        const trimmedThinking = thinkingContent.trim();
        const result = { text: textContent.trim() };

        // 返回结果（如果有 thinking 则包含 reasoning）
        if (trimmedThinking) {
            logger.info('适配器', `已获取思考过程 (${trimmedThinking.length} 字符)`, meta);
            result.reasoning = trimmedThinking;
        }
        return result;

    } catch (err) {
        // 顶层错误处理
        const pageError = normalizePageError(err, meta);
        if (pageError) return pageError;
        logger.error('适配器', '生成任务失败', { ...meta, error: err.message });
        return { error: `生成任务失败: ${err.message}` };
    } finally { }
}

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'deepseek_text',
    displayName: 'DeepSeek (文本生成)',
    description: '使用 DeepSeek 官网生成文本，支持 DeepThink 深度思考和 Search 搜索模式。需要已登录的 DeepSeek 账户。',

    // 入口 URL
    getTargetUrl(config, workerConfig) {
        return TARGET_URL;
    },

    // 模型列表
    models: [
        { id: 'deepseek', imagePolicy: 'forbidden', type: 'text' },
        { id: 'deepseek-thinking', imagePolicy: 'forbidden', type: 'text', thinking: true },
        { id: 'deepseek-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'deepseek-thinking-search', imagePolicy: 'forbidden', type: 'text', thinking: true, search: true },
        { id: 'deepseek-expert', imagePolicy: 'forbidden', type: 'text' },
        { id: 'deepseek-thinking-expert', imagePolicy: 'forbidden', type: 'text', thinking: true },
        { id: 'deepseek-search-expert', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'deepseek-thinking-search-expert', imagePolicy: 'forbidden', type: 'text', thinking: true, search: true },
    ],

    // 无需导航处理器
    navigationHandlers: [],

    // 核心文本生成方法
    generate
};
