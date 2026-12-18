/**
 * @fileoverview 纯 XML 块级工具调用解析器、思考块隔离与流式防泄漏/防抢答状态机
 * @description 主协议支持 `<bridge_call>` / `<bridge_param>` / `<bridge_result>`，
 * 同时向后兼容 `<tool_call>` / `<param>` / `<tool_result>`，并严格禁止跨协议标签错配闭合。
 */

import {
    BRIDGE_CALL_OPEN_PREFIX,
    LEGACY_CALL_OPEN_PREFIX,
    BRIDGE_RESULT_OPEN_PREFIX,
    LEGACY_RESULT_OPEN_PREFIX,
    THINK_OPEN_TAG,
    STREAM_TRIGGER_PREFIXES,
    MAX_STREAM_TRIGGER_PREFIX_LENGTH,
    ANY_CALL_OPEN_RE,
    ANY_RESULT_OPEN_RE,
    ANY_PARAM_OPEN_RE,
    ANY_PARAM_CLOSE_RE,
    createCallTagTokenRegex,
    createCallCloseTagRegex,
    createParamBlockRegex
} from './xmlProtocol.js';

/**
 * 思考块隔离：剥离可能混入正文中的 `<think>...</think>` 与 `<details type="reasoning">...</details>`
 * （适配器的 `reasoning` 字段天然独立不传入解析器；此处作为正文兜底防线，防止草稿里的标签被误解析）
 * @param {string} text
 * @returns {string}
 */
export function stripThinkingBlocks(text) {
    if (!text || typeof text !== 'string') return '';
    return text
        .replace(/<think>[\s\S]*?<\/think>\s*/gi, '')
        .replace(/<details\s+[^>]*type\s*=\s*["']reasoning["'][^>]*>[\s\S]*?<\/details>\s*/gi, '');
}

/**
 * 判断闭合 `</bridge_call>` / `</tool_call>` 之后的尾随内容是否属于疑似伪造的 `<bridge_result>` / `<tool_result>` 或多余复读/抢答
 * @param {string} trailingText
 * @returns {boolean}
 */
export function isFabricatedTrailingContent(trailingText) {
    if (!trailingText) return false;
    const trimmed = trailingText.trim();
    if (!trimmed) return false;

    const lower = trimmed.toLowerCase();

    // 1. 如果尾随内容本身就是下一个 <bridge_call> / <tool_call> 的合法起始或其不完整前缀，不算伪造
    if (
        lower.startsWith(BRIDGE_CALL_OPEN_PREFIX)
        || '<bridge_call>'.startsWith(lower)
        || lower.startsWith(LEGACY_CALL_OPEN_PREFIX)
        || '<tool_call>'.startsWith(lower)
    ) {
        return false;
    }

    // 2. 明确出现 <bridge_result / <tool_result（或其前缀），必然是模型抢答编造工具返回
    if (
        lower.includes(BRIDGE_RESULT_OPEN_PREFIX)
        || BRIDGE_RESULT_OPEN_PREFIX.startsWith(lower)
        || lower.includes(LEGACY_RESULT_OPEN_PREFIX)
        || LEGACY_RESULT_OPEN_PREFIX.startsWith(lower)
    ) {
        return true;
    }

    // 3. 出现常见伪造工具输出/观测标签或非空续写复读
    if (/^(?:tool\s*result|bridge\s*result|observation|output|result|返回结果|执行结果|工具结果)\s*[:：]/i.test(trimmed)) {
        return true;
    }

    // 4. 在已经闭合的 </bridge_call> / </tool_call> 后方如果输出了超过 16 字符且非新调用块的多余正文，视为抢答/复读并截断
    if (trimmed.length >= 16) {
        return true;
    }

    return false;
}

/**
 * 对整段文本执行从左到右可信边界防抢答截断：
 * - 按时间/词法顺序依次扫描顶层闭合调用块，严格校验块前前缀与相邻块间隙：
 *   - 首个调用块之前出现 `<bridge_result>` / `<tool_result>`：立即截断在该伪造结果处（其后嵌套的调用块绝不进入 rawCalls）；
 *   - 相邻调用块之间出现 `<bridge_result>` / `<tool_result>` 或伪造复读正文：立即截断在上一合法调用块闭合处（阻断伪造结果内部调用被提取）；
 *   - 最后一个合法闭合调用块之后出现疑似伪造结果或多余复读：截断到该闭合标签处；
 * - 合法调用块 `<bridge_param>` / `<param>` 内部的业务代码文本完全不受影响。
 * @param {string} text
 * @returns {{text: string, truncated: boolean}}
 */
export function truncateFabricatedToolOutput(text) {
    if (!text || typeof text !== 'string') {
        return { text: '', truncated: false };
    }

    const scan = scanCallBlocks(text);

    if (scan.blocks.length > 0) {
        // 1. 首个调用块之前若已出现伪造结果标签，立即截断（丢弃其后所有包括嵌套在内的伪造调用）
        const beforeFirst = text.slice(0, scan.blocks[0].start);
        const preResultIdx = beforeFirst.search(ANY_RESULT_OPEN_RE);
        if (preResultIdx !== -1) {
            return {
                text: text.slice(0, preResultIdx).trimEnd(),
                truncated: true
            };
        }

        // 2. 依次检查相邻调用块之间的间隙：任何间隙内出现伪造结果或多余复读，硬截断于上一合法调用块闭合处
        let lastTrustedBlock = scan.blocks[0];
        for (let i = 1; i < scan.blocks.length; i++) {
            const nextBlock = scan.blocks[i];
            const gap = text.slice(lastTrustedBlock.end, nextBlock.start);
            if (ANY_RESULT_OPEN_RE.test(gap) || isFabricatedTrailingContent(gap)) {
                return {
                    text: text.slice(0, lastTrustedBlock.end),
                    truncated: true
                };
            }
            lastTrustedBlock = nextBlock;
        }

        // 3. 检查最后一个可信闭合块之后的尾随文本
        const trailing = text.slice(lastTrustedBlock.end);
        const fakeResultInTrailing = trailing.search(ANY_RESULT_OPEN_RE);
        const nextOpenCallInTrailing = trailing.search(ANY_CALL_OPEN_RE);

        if (fakeResultInTrailing !== -1 && (nextOpenCallInTrailing === -1 || fakeResultInTrailing < nextOpenCallInTrailing)) {
            return {
                text: text.slice(0, lastTrustedBlock.end),
                truncated: true
            };
        }

        // 如果尾随里还有未闭合的调用块，保留它让解析器报 malformed（触发清洗或重试），仅切掉其后的伪造结果
        if (nextOpenCallInTrailing === -1 && isFabricatedTrailingContent(trailing)) {
            return {
                text: text.slice(0, lastTrustedBlock.end),
                truncated: true
            };
        }

        if (fakeResultInTrailing !== -1) {
            return {
                text: text.slice(0, lastTrustedBlock.end + fakeResultInTrailing).trimEnd(),
                truncated: true
            };
        }

        return { text, truncated: false };
    }

    // 未出现闭合调用块，但出现了 <bridge_result> / <tool_result>
    const resultIdx = text.search(ANY_RESULT_OPEN_RE);
    if (resultIdx !== -1) {
        return {
            text: text.slice(0, resultIdx).trimEnd(),
            truncated: true
        };
    }

    return { text, truncated: false };
}

/**
 * 解析单个 `<bridge_call>...</bridge_call>` 或 `<tool_call>...</tool_call>` 内部体
 * 支持 `<bridge_param name="...">...</bridge_param>` 与向后兼容 `<param name="...">...</param>`（要求开闭同名）
 * @param {string} innerBody
 * @returns {{ok: boolean, name?: string, rawParams?: Record<string, string>, errors: string[]}}
 */
function parseSingleToolCallBody(innerBody) {
    const errors = [];

    // 1. 提取 <name>...</name>
    const nameMatch = innerBody.match(/<name\s*>([\s\S]*?)<\/name\s*>/i);
    if (!nameMatch) {
        errors.push('XML 调用块缺少 <name>...</name> 标签');
        return { ok: false, errors };
    }

    const name = nameMatch[1].trim();
    if (!name) {
        errors.push('XML 调用块中的 <name> 为空');
        return { ok: false, errors };
    }

    // 去掉已匹配的 <name>...</name> 片段后扫描剩余参数
    const afterName = innerBody.slice(0, nameMatch.index) + innerBody.slice(nameMatch.index + nameMatch[0].length);

    // 2. 提取所有同名闭合的 <bridge_param name="...">...</bridge_param> 或 <param name="...">...</param>
    const rawParams = {};
    const paramRegex = createParamBlockRegex();
    let remaining = afterName;
    let paramMatch;
    const matchedRanges = [];

    while ((paramMatch = paramRegex.exec(afterName)) !== null) {
        const paramName = (paramMatch[2] ?? paramMatch[3] ?? '').trim();
        const paramVal = paramMatch[4];
        if (paramName) {
            rawParams[paramName] = paramVal;
        }
        matchedRanges.push([paramMatch.index, paramMatch.index + paramMatch[0].length]);
    }

    // 拼出未匹配残余文本以检测未闭合、错配闭合或非法结构（如裸 JSON / <arguments>）
    if (matchedRanges.length > 0) {
        let cursor = 0;
        let leftover = '';
        for (const [start, end] of matchedRanges) {
            leftover += afterName.slice(cursor, start);
            cursor = end;
        }
        leftover += afterName.slice(cursor);
        remaining = leftover;
    }

    const trimmedRemaining = remaining.trim();
    if (trimmedRemaining) {
        if (ANY_PARAM_OPEN_RE.test(trimmedRemaining)) {
            errors.push(`工具 "${name}" 存在未闭合、错配闭合或缺少 name 属性的 <bridge_param> 标签`);
        } else if (ANY_PARAM_CLOSE_RE.test(trimmedRemaining)) {
            errors.push(`工具 "${name}" 存在多余的 </bridge_param> 闭合标签`);
        } else if (/<arguments\b/i.test(trimmedRemaining) || /^[\[{]/.test(trimmedRemaining)) {
            errors.push(`工具 "${name}" 未使用 <bridge_param name="..."> 格式传递参数`);
        }
    }

    return {
        ok: errors.length === 0,
        name,
        rawParams,
        errors
    };
}

/**
 * 扫描并校验所有 `<bridge_call>` / `<tool_call>` 块的配对、嵌套与顺序
 * @param {string} text
 * @returns {{
 *   hasCallTags: boolean,
 *   blocks: Array<{tag: string, start: number, end: number, innerBody: string, rawBlock: string}>,
 *   firstTagIndex: number,
 *   errors: string[],
 *   hasUnclosed: boolean
 * }}
 */
function scanCallBlocks(text) {
    const tokenRegex = createCallTagTokenRegex();
    const stack = [];
    const blocks = [];
    const errors = [];
    let hasCallTags = false;
    let firstTagIndex = -1;
    let match;

    while ((match = tokenRegex.exec(text)) !== null) {
        hasCallTags = true;
        if (firstTagIndex === -1) {
            firstTagIndex = match.index;
        }
        const isClosing = match[1] === '/';
        const tagName = match[2].toLowerCase();
        const tokenEnd = match.index + match[0].length;

        if (!isClosing) {
            if (stack.length > 0) {
                errors.push(`检测到嵌套或未先闭合的 <${tagName}> 标签`);
            }
            stack.push({
                tag: tagName,
                start: match.index,
                bodyStart: tokenEnd,
                nested: stack.length > 0
            });
            continue;
        }

        if (stack.length === 0) {
            errors.push(`检测到多余的闭合标签 </${tagName}>`);
            continue;
        }

        const top = stack.pop();
        if (top.tag !== tagName) {
            errors.push(`XML 标签配对错误: <${top.tag}> 与 </${tagName}> 不匹配`);
            continue;
        }

        if (!top.nested) {
            blocks.push({
                tag: tagName,
                start: top.start,
                end: tokenEnd,
                innerBody: text.slice(top.bodyStart, match.index),
                rawBlock: text.slice(top.start, tokenEnd)
            });
        }
    }

    const hasUnclosed = stack.length > 0;
    for (const unclosed of stack) {
        errors.push(`XML 标签未闭合: 缺少与 <${unclosed.tag}> 对应的 </${unclosed.tag}>`);
    }

    return {
        hasCallTags,
        blocks,
        firstTagIndex,
        errors,
        hasUnclosed
    };
}

/**
 * 检测纯文本是否像“模型想调工具但未包裹 XML 调用块的裸 JSON / 伪标签”
 * @param {string} text
 * @param {string[]} knownToolNames
 * @returns {boolean}
 */
function detectSuspectedUnformattedCall(text, knownToolNames) {
    if (!text || knownToolNames.length === 0) return false;

    // 1. 常见其他模型的伪工具调用标签
    if (/<(?:function_call|tool_use|invoke|function=)/i.test(text)) {
        return true;
    }

    // 2. 裸 JSON 或代码块里包含 "name": "<已知工具名>" 且同时有 "arguments" 或 "parameters"
    const hasToolNameRef = knownToolNames.some(toolName => {
        const escaped = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`["']?name["']?\\s*[:=]\\s*["']${escaped}["']`).test(text);
    });
    if (hasToolNameRef && /["']?(?:arguments|parameters|params|input|tool_calls)["']?\s*:/i.test(text)) {
        return true;
    }

    return false;
}

/**
 * 解析上游模型输出中的所有 `<bridge_call>`（及向后兼容 `<tool_call>`）XML 块
 * @param {string} rawText - 模型正文输出（不含 reasoning_content）
 * @param {string[]} [knownToolNames=[]] - 当前请求注册的工具名列表
 * @returns {{
 *   leadingText: string,
 *   rawCalls: Array<{name: string, rawParams: Record<string, string>, rawBlock: string}>,
 *   hasToolCallTags: boolean,
 *   hasSuspectedUnformattedCall: boolean,
 *   malformed: boolean,
 *   malformedReasons: string[],
 *   truncatedFabrication: boolean,
 *   cleanedText: string
 * }}
 */
export function parseXmlToolCalls(rawText, knownToolNames = []) {
    // 1. 思考块隔离
    const withoutThinking = stripThinkingBlocks(rawText);

    // 2. 防抢答截断（移除闭合标签后伪造的 <bridge_result>/<tool_result> 或多余复读）
    const { text: cleanedText, truncated: truncatedFabrication } = truncateFabricatedToolOutput(withoutThinking);

    const scan = scanCallBlocks(cleanedText);
    const hasToolCallTags = scan.hasCallTags;

    const malformedReasons = [...scan.errors];
    const rawCalls = [];

    if (!hasToolCallTags) {
        const hasSuspectedUnformattedCall = detectSuspectedUnformattedCall(cleanedText, knownToolNames);
        return {
            leadingText: cleanedText.trim(),
            rawCalls: [],
            hasToolCallTags: false,
            hasSuspectedUnformattedCall,
            malformed: false,
            malformedReasons: [],
            truncatedFabrication,
            cleanedText
        };
    }

    for (const block of scan.blocks) {
        const parsedBody = parseSingleToolCallBody(block.innerBody);
        if (parsedBody.ok) {
            rawCalls.push({
                name: parsedBody.name,
                rawParams: parsedBody.rawParams,
                rawBlock: block.rawBlock
            });
        } else {
            malformedReasons.push(...parsedBody.errors);
        }
    }

    // 如果有调用标签但一个完整闭合块都没匹配到
    if (rawCalls.length === 0 && malformedReasons.length === 0) {
        malformedReasons.push('检测到 XML 工具调用标签但未能解析出有效工具调用');
    }

    const cutIdx = scan.firstTagIndex !== -1 ? scan.firstTagIndex : cleanedText.length;
    const leadingText = cleanedText.slice(0, cutIdx).trim();

    return {
        leadingText,
        rawCalls,
        hasToolCallTags: true,
        hasSuspectedUnformattedCall: false,
        malformed: malformedReasons.length > 0,
        malformedReasons,
        truncatedFabrication,
        cleanedText
    };
}

/**
 * 计算 buffer 末尾可能成为任意触发标签前缀的最长长度（用于流式滑动窗口防泄漏）
 * @param {string} buffer
 * @returns {number}
 */
function getPotentialTagPrefixLength(buffer) {
    if (!buffer) return 0;
    const lower = buffer.toLowerCase();
    const maxCheck = Math.min(lower.length, MAX_STREAM_TRIGGER_PREFIX_LENGTH);

    for (let len = maxCheck; len >= 1; len--) {
        const suffix = lower.slice(lower.length - len);
        for (const tag of STREAM_TRIGGER_PREFIXES) {
            if (tag.startsWith(suffix)) {
                return len;
            }
        }
    }
    return 0;
}

/**
 * 在文本中查找最早出现的流式触发标签位置
 * @param {string} buffer
 * @returns {{index: number, type: 'tool_call'|'tool_result'|'think'|'details_reasoning'} | null}
 */
function findEarliestTrigger(buffer) {
    const lower = buffer.toLowerCase();
    let best = null;

    const candidates = [
        { idx: lower.indexOf(BRIDGE_CALL_OPEN_PREFIX), type: 'tool_call' },
        { idx: lower.indexOf(LEGACY_CALL_OPEN_PREFIX), type: 'tool_call' },
        { idx: lower.indexOf(BRIDGE_RESULT_OPEN_PREFIX), type: 'tool_result' },
        { idx: lower.indexOf(LEGACY_RESULT_OPEN_PREFIX), type: 'tool_result' },
        { idx: lower.indexOf(THINK_OPEN_TAG), type: 'think' }
    ];

    // <details type="reasoning" ...>
    const detailsMatch = lower.match(/<details\s+[^>]*type\s*=\s*["']reasoning["'][^>]*>/i);
    if (detailsMatch) {
        candidates.push({ idx: detailsMatch.index, type: 'details_reasoning' });
    }

    for (const c of candidates) {
        if (c.idx !== -1 && (best === null || c.idx < best.index)) {
            best = { index: c.idx, type: c.type };
        }
    }

    return best;
}

/**
 * 【流式防泄漏与防抢答状态机】
 * - 正文正常流式透传，末尾保留极短前缀窗口防止 `<bridge_call>` / `<tool_call>` 半截标签泄漏；
 * - 一旦检测到 `<bridge_call` 或 `<tool_call` 起始，立即暂停向客户端推送正文并缓存后续所有分片；
 * - 一旦检测到内联 `<think>` / `<details type="reasoning">`，静默跳过，不把草稿里的标签当成工具调用；
 * - 待检测到完整闭合且后方出现疑似伪造 `<bridge_result>` / `<tool_result>` 或多余复读时，立即截断本轮并通知上游中止。
 *
 * @param {object} [options]
 * @param {{mode: string, name?: string}} [options.toolChoice] - 工具选择策略
 * @param {Function} [options.onTextDelta] - 安全正文增量回调 `(textChunk: string) => void`
 * @param {Function} [options.onAbortStream] - 防抢答截断回调 `(reason: string) => void`
 */
export function createToolStreamFilter(options = {}) {
    const {
        toolChoice = { mode: 'auto' },
        onTextDelta = null,
        onAbortStream = null
    } = options;

    // 当 tool_choice 强制调用工具时，整轮暂不透传正文，避免静默重试前发生文本泄漏
    const holdAllUntilFinish = toolChoice?.mode === 'required' || toolChoice?.mode === 'specific';

    let state = holdAllUntilFinish ? 'HOLD_ALL' : 'PASSTHROUGH';
    let pending = '';
    let emittedText = '';
    let bufferedToolText = '';
    let rawHoldText = '';
    let thinkingCloseTag = '';
    let truncatedFabrication = false;
    let abortNotified = false;

    const emitSafe = (chunk) => {
        if (!chunk) return;
        emittedText += chunk;
        if (typeof onTextDelta === 'function') {
            onTextDelta(chunk);
        }
    };

    const notifyAbort = (reason) => {
        if (abortNotified) return;
        abortNotified = true;
        if (typeof onAbortStream === 'function') {
            onAbortStream(reason);
        }
    };

    const checkAndTruncateAfterToolClose = () => {
        const { text: cut, truncated } = truncateFabricatedToolOutput(bufferedToolText);
        if (truncated) {
            bufferedToolText = cut;
            truncatedFabrication = true;
            state = 'TRUNCATED';
            notifyAbort('fabricated_tool_result');
        }
    };

    const processPendingInPassthrough = () => {
        while (state === 'PASSTHROUGH' && pending.length > 0) {
            const trigger = findEarliestTrigger(pending);

            // 查找末尾未闭合的 `<details ...`（尚未见到 `>` 且长度受控）：
            // 仅当其严格早于任意协议触发点（或当前无协议触发点）时才暂留等待，绝不让未闭合 `<details` 越过前置 `<bridge_call>`/`<tool_call>` 导致协议 XML 泄漏。
            const lowerPending = pending.toLowerCase();
            const lastDetailsIdx = lowerPending.lastIndexOf('<details');
            const hasUnclosedDetails = lastDetailsIdx !== -1
                && pending.indexOf('>', lastDetailsIdx) === -1
                && (pending.length - lastDetailsIdx) < 120;

            if (hasUnclosedDetails && (!trigger || lastDetailsIdx < trigger.index)) {
                if (lastDetailsIdx > 0) {
                    emitSafe(pending.slice(0, lastDetailsIdx));
                    pending = pending.slice(lastDetailsIdx);
                }
                return;
            }

            if (!trigger) {
                // 未出现完整触发标签：保留尾部可能成为标签前缀的若干字符，其余立即透传
                const holdLen = getPotentialTagPrefixLength(pending);
                const flushEnd = pending.length - holdLen;
                if (flushEnd > 0) {
                    emitSafe(pending.slice(0, flushEnd));
                    pending = pending.slice(flushEnd);
                }
                return;
            }

            // 先把触发标签之前的纯正文全部安全透传
            if (trigger.index > 0) {
                emitSafe(pending.slice(0, trigger.index));
                pending = pending.slice(trigger.index);
            }

            if (trigger.type === 'tool_call') {
                bufferedToolText = pending;
                pending = '';
                state = 'BUFFERING_TOOL_CALL';
                checkAndTruncateAfterToolClose();
                return;
            }

            if (trigger.type === 'tool_result') {
                // 尚未调用工具就直接输出伪造结果标签，立即截断防抢答
                pending = '';
                truncatedFabrication = true;
                state = 'TRUNCATED';
                notifyAbort('fabricated_tool_result_without_call');
                return;
            }

            if (trigger.type === 'think') {
                thinkingCloseTag = '</think>';
                pending = pending.slice(THINK_OPEN_TAG.length);
                state = 'IN_THINKING';
                processThinkingState();
                continue;
            }

            if (trigger.type === 'details_reasoning') {
                const closeBracket = pending.indexOf('>');
                thinkingCloseTag = '</details>';
                pending = pending.slice(closeBracket + 1);
                state = 'IN_THINKING';
                processThinkingState();
                continue;
            }
        }
    };

    const processThinkingState = () => {
        if (state !== 'IN_THINKING') return;
        const closeIdx = pending.toLowerCase().indexOf(thinkingCloseTag);
        if (closeIdx === -1) {
            // 只保留可能匹配闭合标签的尾部长度，避免无限占内存
            const keep = thinkingCloseTag.length;
            if (pending.length > keep) {
                pending = pending.slice(pending.length - keep);
            }
            return;
        }
        pending = pending.slice(closeIdx + thinkingCloseTag.length);
        thinkingCloseTag = '';
        state = 'PASSTHROUGH';
    };

    return {
        /**
         * 推送一个正文增量分片
         * @param {string} chunk
         */
        push(chunk) {
            if (!chunk || typeof chunk !== 'string') return;
            if (state === 'TRUNCATED') return;

            if (state === 'HOLD_ALL') {
                rawHoldText += chunk;
                // HOLD_ALL 模式下也实时检测闭合后伪造结果以便提前中止上游流
                const { text: cut, truncated } = truncateFabricatedToolOutput(stripThinkingBlocks(rawHoldText));
                if (truncated) {
                    rawHoldText = cut;
                    truncatedFabrication = true;
                    state = 'TRUNCATED';
                    notifyAbort('fabricated_tool_result');
                }
                return;
            }

            if (state === 'BUFFERING_TOOL_CALL') {
                bufferedToolText += chunk;
                checkAndTruncateAfterToolClose();
                return;
            }

            pending += chunk;
            if (state === 'IN_THINKING') {
                processThinkingState();
            }
            if (state === 'PASSTHROUGH') {
                processPendingInPassthrough();
            }
        },

        /**
         * 流结束时冲刷状态并返回完整汇总
         * @returns {{
         *   state: string,
         *   emittedText: string,
         *   bufferedToolText: string,
         *   fullText: string,
         *   hadToolCallCandidate: boolean,
         *   truncatedFabrication: boolean
         * }}
         */
        finish() {
            if (state === 'PASSTHROUGH' && pending.length > 0) {
                emitSafe(pending);
                pending = '';
            }

            if (state === 'HOLD_ALL') {
                return {
                    state,
                    emittedText: '',
                    bufferedToolText: rawHoldText,
                    fullText: rawHoldText,
                    hadToolCallCandidate: ANY_CALL_OPEN_RE.test(rawHoldText),
                    truncatedFabrication
                };
            }

            const fullText = holdAllUntilFinish
                ? rawHoldText
                : (emittedText + bufferedToolText);

            return {
                state,
                emittedText,
                bufferedToolText,
                fullText,
                hadToolCallCandidate: bufferedToolText.length > 0 || ANY_CALL_OPEN_RE.test(fullText),
                truncatedFabrication
            };
        },

        /**
         * 获取当前是否已触发防抢答截断
         * @returns {boolean}
         */
        isTruncated() {
            return truncatedFabrication;
        },

        /**
         * 获取已向客户端透传的正文内容
         * @returns {string}
         */
        getEmittedText() {
            return emittedText;
        }
    };
}
