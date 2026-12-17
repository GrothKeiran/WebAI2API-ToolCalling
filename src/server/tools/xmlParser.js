/**
 * @fileoverview 纯 XML 块级工具调用解析器、思考块隔离与流式防泄漏/防抢答状态机
 */

// 触发前缀监听标签（全部小写比较）
const TOOL_CALL_OPEN_TAG = '<tool_call';
const TOOL_RESULT_OPEN_TAG = '<tool_result';
const THINK_OPEN_TAG = '<think>';
const DETAILS_REASONING_PREFIX = '<details';

const STREAM_TRIGGER_PREFIXES = [
    TOOL_CALL_OPEN_TAG,
    TOOL_RESULT_OPEN_TAG,
    THINK_OPEN_TAG,
    DETAILS_REASONING_PREFIX
];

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
 * 判断闭合 `</tool_call>` 之后的尾随内容是否属于疑似伪造的 `<tool_result>` 或多余复读/抢答
 * @param {string} trailingText
 * @returns {boolean}
 */
export function isFabricatedTrailingContent(trailingText) {
    if (!trailingText) return false;
    const trimmed = trailingText.trim();
    if (!trimmed) return false;

    const lower = trimmed.toLowerCase();

    // 1. 如果尾随内容本身就是下一个 <tool_call> 的合法起始或其不完整前缀，不算伪造
    if (lower.startsWith('<tool_call') || '<tool_call>'.startsWith(lower)) {
        return false;
    }

    // 2. 明确出现 <tool_result（或前缀），必然是模型抢答编造工具返回
    if (lower.includes('<tool_result') || '<tool_result'.startsWith(lower)) {
        return true;
    }

    // 3. 出现常见伪造工具输出/观测标签或非空续写复读
    if (/^(?:tool\s*result|observation|output|result|返回结果|执行结果|工具结果)\s*[:：]/i.test(trimmed)) {
        return true;
    }

    // 4. 在已经闭合的 </tool_call> 后方如果输出了超过 16 字符且非新 <tool_call> 的多余正文，视为抢答/复读并截断
    if (trimmed.length >= 16) {
        return true;
    }

    return false;
}

/**
 * 对整段文本执行防抢答截断：
 * - 若包含闭合的 `</tool_call>` 且后方出现疑似伪造的 `<tool_result>` 或多余复读，截断到最后一个合法 `</tool_call>`；
 * - 若无 `<tool_call>` 却出现伪造 `<tool_result>...</tool_result>`，予以剥离。
 * @param {string} text
 * @returns {{text: string, truncated: boolean}}
 */
export function truncateFabricatedToolOutput(text) {
    if (!text || typeof text !== 'string') {
        return { text: '', truncated: false };
    }

    const closeRegex = /<\/tool_call\s*>/gi;
    let lastCloseEnd = -1;
    let match;
    while ((match = closeRegex.exec(text)) !== null) {
        lastCloseEnd = match.index + match[0].length;
    }

    if (lastCloseEnd !== -1) {
        const trailing = text.slice(lastCloseEnd);
        // 如果尾随里还有未闭合的 <tool_call>，保留它让解析器报 malformed（触发清洗或重试），仅切掉其后的 <tool_result>
        const hasNextOpenCall = /<tool_call\b/i.test(trailing);
        if (!hasNextOpenCall && isFabricatedTrailingContent(trailing)) {
            return {
                text: text.slice(0, lastCloseEnd),
                truncated: true
            };
        }

        // 若尾随有未闭合 <tool_call> 且后面跟了 <tool_result>，切掉 <tool_result> 部分
        const fakeResultIdx = trailing.search(/<tool_result\b/i);
        if (fakeResultIdx !== -1) {
            return {
                text: text.slice(0, lastCloseEnd + fakeResultIdx).trimEnd(),
                truncated: true
            };
        }

        return { text, truncated: false };
    }

    // 未出现 </tool_call>，但出现了 <tool_result>
    const resultIdx = text.search(/<tool_result\b/i);
    if (resultIdx !== -1) {
        return {
            text: text.slice(0, resultIdx).trimEnd(),
            truncated: true
        };
    }

    return { text, truncated: false };
}

/**
 * 解析单个 `<tool_call>...</tool_call>` 内部体
 * @param {string} innerBody
 * @returns {{ok: boolean, name?: string, rawParams?: Record<string, string>, errors: string[]}}
 */
function parseSingleToolCallBody(innerBody) {
    const errors = [];

    // 1. 提取 <name>...</name>
    const nameMatch = innerBody.match(/<name\s*>([\s\S]*?)<\/name\s*>/i);
    if (!nameMatch) {
        errors.push('tool_call 块缺少 <name>...</name> 标签');
        return { ok: false, errors };
    }

    const name = nameMatch[1].trim();
    if (!name) {
        errors.push('tool_call 块中的 <name> 为空');
        return { ok: false, errors };
    }

    // 去掉已匹配的 <name>...</name> 片段后扫描剩余参数
    const afterName = innerBody.slice(0, nameMatch.index) + innerBody.slice(nameMatch.index + nameMatch[0].length);

    // 2. 提取所有 <param name="...">...</param>（支持双引号或单引号）
    const rawParams = {};
    const paramRegex = /<param\s+name\s*=\s*(?:"([^"]+)"|'([^']+)')\s*>([\s\S]*?)<\/param\s*>/gi;
    let remaining = afterName;
    let paramMatch;
    const matchedRanges = [];

    while ((paramMatch = paramRegex.exec(afterName)) !== null) {
        const paramName = (paramMatch[1] ?? paramMatch[2] ?? '').trim();
        const paramVal = paramMatch[3];
        if (paramName) {
            rawParams[paramName] = paramVal;
        }
        matchedRanges.push([paramMatch.index, paramMatch.index + paramMatch[0].length]);
    }

    // 拼出未匹配残余文本以检测未闭合 <param> 或非法结构（如裸 JSON / <arguments>）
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
        if (/<param\b/i.test(trimmedRemaining)) {
            errors.push(`工具 "${name}" 存在未闭合或缺少 name 属性的 <param> 标签`);
        } else if (/<\/param\s*>/i.test(trimmedRemaining)) {
            errors.push(`工具 "${name}" 存在多余的 </param> 闭合标签`);
        } else if (/<arguments\b/i.test(trimmedRemaining) || /^[\[{]/.test(trimmedRemaining)) {
            errors.push(`工具 "${name}" 未使用 <param name="..."> 格式传递参数`);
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
 * 检测纯文本是否像“模型想调工具但未包裹 <tool_call> 的裸 JSON / 伪标签”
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
 * 解析上游模型输出中的所有 `<tool_call>` XML 块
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

    // 2. 防抢答截断（移除 </tool_call> 后伪造的 <tool_result> 或多余复读）
    const { text: cleanedText, truncated: truncatedFabrication } = truncateFabricatedToolOutput(withoutThinking);

    const openMatches = cleanedText.match(/<tool_call\b[^>]*>/gi) || [];
    const closeMatches = cleanedText.match(/<\/tool_call\s*>/gi) || [];
    const hasToolCallTags = openMatches.length > 0 || closeMatches.length > 0;

    const malformedReasons = [];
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

    if (openMatches.length !== closeMatches.length) {
        malformedReasons.push(
            `XML 标签未正确配对: 检测到 ${openMatches.length} 个 <tool_call> 与 ${closeMatches.length} 个 </tool_call>`
        );
    }

    // 匹配所有完整闭合的 <tool_call>...</tool_call>
    const blockRegex = /<tool_call\b[^>]*>([\s\S]*?)<\/tool_call\s*>/gi;
    let firstBlockIndex = -1;
    let blockMatch;

    while ((blockMatch = blockRegex.exec(cleanedText)) !== null) {
        if (firstBlockIndex === -1) {
            firstBlockIndex = blockMatch.index;
        }
        const parsedBody = parseSingleToolCallBody(blockMatch[1]);
        if (parsedBody.ok) {
            rawCalls.push({
                name: parsedBody.name,
                rawParams: parsedBody.rawParams,
                rawBlock: blockMatch[0]
            });
        } else {
            malformedReasons.push(...parsedBody.errors);
        }
    }

    // 如果有 <tool_call> 但一个完整闭合块都没匹配到
    if (rawCalls.length === 0 && malformedReasons.length === 0) {
        malformedReasons.push('检测到 <tool_call> 标签但未能解析出有效工具调用');
    }

    const firstOpenIdx = cleanedText.search(/<tool_call\b/i);
    const cutIdx = firstBlockIndex !== -1 ? firstBlockIndex : (firstOpenIdx !== -1 ? firstOpenIdx : cleanedText.length);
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
    const maxCheck = Math.min(lower.length, 16);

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
        { idx: lower.indexOf(TOOL_CALL_OPEN_TAG), type: 'tool_call' },
        { idx: lower.indexOf(TOOL_RESULT_OPEN_TAG), type: 'tool_result' },
        { idx: lower.indexOf(THINK_OPEN_TAG), type: 'think' }
    ];

    // <details type="reasoning" ...>
    const detailsMatch = lower.match(/<details\s+[^>]*type\s*=\s*["']reasoning["'][^>]*>/i);
    if (detailsMatch) {
        candidates.push({ idx: detailsMatch.index, type: 'details_reasoning' });
    }

    for (const c of candidates) {
        if (c.idx !== -1 && (best === null || c.idx < best.idx)) {
            best = { index: c.idx, type: c.type };
        }
    }

    return best;
}

/**
 * 【流式防泄漏与防抢答状态机】
 * - 正文正常流式透传，末尾保留极短前缀窗口防止 `<tool_call>` 半截标签泄漏；
 * - 一旦检测到 `<tool_call` 起始，立即暂停向客户端推送正文并缓存后续所有分片；
 * - 一旦检测到内联 `<think>` / `<details type="reasoning">`，静默跳过，不把草稿里的标签当成工具调用；
 * - 待检测到 `</tool_call>` 闭合且后方出现疑似伪造 `<tool_result>` 或多余复读时，立即截断本轮并通知上游中止。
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
        const opens = (bufferedToolText.match(/<tool_call\b[^>]*>/gi) || []).length;
        const closes = (bufferedToolText.match(/<\/tool_call\s*>/gi) || []).length;
        if (closes === 0 || opens > closes) return;

        const closeRegex = /<\/tool_call\s*>/gi;
        let lastCloseEnd = -1;
        let m;
        while ((m = closeRegex.exec(bufferedToolText)) !== null) {
            lastCloseEnd = m.index + m[0].length;
        }
        if (lastCloseEnd === -1) return;

        const trailing = bufferedToolText.slice(lastCloseEnd);
        if (isFabricatedTrailingContent(trailing)) {
            bufferedToolText = bufferedToolText.slice(0, lastCloseEnd);
            truncatedFabrication = true;
            state = 'TRUNCATED';
            notifyAbort('fabricated_tool_result');
        }
    };

    const processPendingInPassthrough = () => {
        while (state === 'PASSTHROUGH' && pending.length > 0) {
            // 如果 pending 包含不完整的 `<details ...` 尚未见到 `>`（限制等待窗口防异常 HTML 长期阻塞），先保留等待
            const detailsOpenIdx = pending.toLowerCase().indexOf('<details');
            if (detailsOpenIdx !== -1 && pending.indexOf('>', detailsOpenIdx) === -1 && (pending.length - detailsOpenIdx) < 120) {
                if (detailsOpenIdx > 0) {
                    emitSafe(pending.slice(0, detailsOpenIdx));
                    pending = pending.slice(detailsOpenIdx);
                }
                return;
            }

            const trigger = findEarliestTrigger(pending);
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
                // 尚未调用工具就直接输出 <tool_result>，立即截断防抢答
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
                // HOLD_ALL 模式下也实时检测 </tool_call> 后伪造 <tool_result> 以便提前中止上游流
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
                    hadToolCallCandidate: /<tool_call\b/i.test(rawHoldText),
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
                hadToolCallCandidate: bufferedToolText.length > 0 || /<tool_call\b/i.test(fullText),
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
