/**
 * @fileoverview Tool Calling 提示词减法注入、完整多轮消息转换、尾部锚定与静默纠错提示构造
 */

import { formatToolsAsTypeScript, parseJsonWithRepair } from './schema.js';

/**
 * 将单个历史工具调用序列化为统一的纯 XML `<tool_call>` 块
 * @param {string} name - 工具名
 * @param {string|object|undefined} rawArguments - OpenAI assistant.tool_calls[].function.arguments
 * @returns {string}
 */
export function serializeToolCallToXml(name, rawArguments) {
    let argsObj = {};

    if (typeof rawArguments === 'string' && rawArguments.trim()) {
        const parsed = parseJsonWithRepair(rawArguments);
        if (parsed.ok && parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) {
            argsObj = parsed.value;
        } else {
            argsObj = { raw: rawArguments };
        }
    } else if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
        argsObj = rawArguments;
    }

    const lines = ['<tool_call>', `<name>${name}</name>`];
    for (const [paramName, paramValue] of Object.entries(argsObj)) {
        if (paramValue === undefined) continue;
        const renderedValue = typeof paramValue === 'string'
            ? paramValue
            : JSON.stringify(paramValue);
        lines.push(`<param name="${paramName}">${renderedValue}</param>`);
    }
    lines.push('</tool_call>');
    return lines.join('\n');
}

/**
 * 将 `role: "tool"`（或旧版 `role: "function"`）消息包装为清晰的 `<tool_result>` 文本块
 * @param {object} msg - 消息对象
 * @param {string} textContent - 已提取的文本内容
 * @param {Map<string, string>} toolCallNameMap - tool_call_id -> tool_name 映射
 * @returns {string}
 */
export function serializeToolResultToXml(msg, textContent, toolCallNameMap) {
    const callId = typeof msg.tool_call_id === 'string' ? msg.tool_call_id.trim() : '';
    const resolvedName = (typeof msg.name === 'string' && msg.name.trim())
        ? msg.name.trim()
        : (callId && toolCallNameMap.get(callId)) || '';

    const attrs = [];
    if (callId) attrs.push(`tool_call_id="${callId}"`);
    if (resolvedName) attrs.push(`name="${resolvedName}"`);

    const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
    return `<tool_result${attrStr}>\n${textContent}\n</tool_result>`;
}

/**
 * 构造紧凑的系统工具调用协议段（提示词减法：紧凑 TS 签名 + 纯 XML 块级格式）
 * @param {Array<{name: string, description: string, parameters: object}>} tools
 * @param {{mode: 'auto'|'none'|'required'|'specific', name?: string}} toolChoice
 * @param {boolean} parallelToolCalls
 * @returns {string}
 */
export function buildToolSystemPrompt(tools, toolChoice, parallelToolCalls) {
    const tsSignatures = formatToolsAsTypeScript(tools);

    let choiceRule = '仅在需要外部信息或执行操作时调用工具；无需工具时直接用自然语言回答。';
    if (toolChoice?.mode === 'none') {
        choiceRule = '本轮严禁调用任何工具，请直接用纯文本回答，不要输出 <tool_call> 标签。';
    } else if (toolChoice?.mode === 'required') {
        choiceRule = '本轮必须调用至少一个工具，禁止仅用纯文本回复。';
    } else if (toolChoice?.mode === 'specific' && toolChoice.name) {
        choiceRule = `本轮必须调用工具 "${toolChoice.name}"。`;
    }

    const parallelRule = parallelToolCalls === false
        ? '每轮最多只输出 1 个 <tool_call> 块。'
        : '如需并行调用多个工具，可连续输出多个 <tool_call> 块。';

    return [
        '=== 工具调用协议 (Tools) ===',
        '可用工具签名 (TypeScript):',
        '```ts',
        tsSignatures,
        '```',
        '',
        '调用格式（纯 XML 块级，禁止对代码或字符串做 JSON 转义）：',
        '<tool_call>',
        '<name>工具名</name>',
        '<param name="参数名">参数原始值（保持双引号、反斜杠、换行原样输出；object/array 参数填合法 JSON）</param>',
        '</tool_call>',
        '',
        `规则：1) ${choiceRule} 2) ${parallelRule} 3) 输出 </tool_call> 后立即结束本轮，严禁自行编造 <tool_result> 或模拟工具输出。`
    ].join('\n');
}

/**
 * 【尾部锚定】追加 2 行极短格式提醒
 * @param {{mode: 'auto'|'none'|'required'|'specific', name?: string}} toolChoice
 * @returns {string}
 */
export function buildTailReminder(toolChoice) {
    if (toolChoice?.mode === 'none') {
        return [
            '[格式提醒] 本轮禁止调用工具，请直接用纯文本作答；',
            '严禁输出 <tool_call> 或自行编造 <tool_result> 标签。'
        ].join('\n');
    }

    if (toolChoice?.mode === 'specific' && toolChoice.name) {
        return [
            `[格式提醒] 本轮必须调用工具 ${toolChoice.name}，请严格使用 <tool_call><name>${toolChoice.name}</name><param name="参数名">原始值</param></tool_call> 输出；`,
            '输出 </tool_call> 后请立即停止，严禁自己编造 <tool_result>。'
        ].join('\n');
    }

    if (toolChoice?.mode === 'required') {
        return [
            '[格式提醒] 本轮必须调用工具，请严格使用 <tool_call><name>工具名</name><param name="参数名">原始值</param></tool_call> 输出；',
            '输出 </tool_call> 后请立即停止，严禁自己编造 <tool_result>。'
        ].join('\n');
    }

    return [
        '[格式提醒] 如需调用工具，请严格使用 <tool_call><name>工具名</name><param name="参数名">原始值</param></tool_call> 输出（字符串保持原样无需 JSON 转义）；',
        '输出 </tool_call> 后请立即停止，严禁自己编造 <tool_result>。'
    ].join('\n');
}

/**
 * 完整多轮消息序列化：保留全部 system/developer/user/assistant(含 tool_calls)/tool(tool_result) 顺序不截断
 * @param {Array<object>} messages - OpenAI messages 数组
 * @param {object} options
 * @param {Array<{name: string, description: string, parameters: object}>} options.tools
 * @param {{mode: string, name?: string}} options.toolChoice
 * @param {boolean} options.parallelToolCalls
 * @param {(content: any) => Promise<string>} options.processContent - 内容/图片提取回调
 * @returns {Promise<string>} 拼装好的最终 Prompt
 */
export async function buildToolConversationPrompt(messages, options) {
    const { tools, toolChoice, parallelToolCalls, processContent } = options;

    // 1. 聚合全部 system / developer 消息（保留原始顺序）
    const systemParts = [];
    const dialogueMessages = [];
    const toolCallNameMap = new Map();

    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        if (msg.role === 'system' || msg.role === 'developer') {
            const text = await processContent(msg.content);
            if (text && text.trim()) {
                systemParts.push(text.trim());
            }
        } else {
            dialogueMessages.push(msg);
        }
    }

    // 2. 构建系统提示词 + 紧凑工具调用协议
    const toolProtocol = buildToolSystemPrompt(tools, toolChoice, parallelToolCalls);
    const systemSectionLines = ['=== 系统指令 (永远置顶) ==='];
    if (systemParts.length > 0) {
        systemSectionLines.push(systemParts.join('\n\n'));
        systemSectionLines.push('');
    }
    systemSectionLines.push(toolProtocol);
    const systemPrompt = `${systemSectionLines.join('\n')}\n\n`;

    // 3. 完整按时间顺序序列化所有非 system 消息（绝不以 lastUserIndex 截断尾部的 assistant.tool_calls / role: tool）
    const serializedTurns = [];
    for (const msg of dialogueMessages) {
        if (msg.role === 'user') {
            const text = await processContent(msg.content);
            serializedTurns.push({
                role: 'user',
                text: `User: ${text}`
            });
            continue;
        }

        if (msg.role === 'assistant') {
            const parts = [];
            const text = await processContent(msg.content);
            if (text && text.trim()) {
                parts.push(text.trim());
            }

            // 还原标准 tool_calls
            if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
                for (const tc of msg.tool_calls) {
                    const fnName = tc?.function?.name;
                    if (!fnName) continue;
                    if (tc.id) {
                        toolCallNameMap.set(tc.id, fnName);
                    }
                    parts.push(serializeToolCallToXml(fnName, tc.function.arguments));
                }
            }

            // 兼容旧版 assistant.function_call
            if (msg.function_call?.name) {
                parts.push(serializeToolCallToXml(msg.function_call.name, msg.function_call.arguments));
            }

            serializedTurns.push({
                role: 'assistant',
                text: `AI: ${parts.join('\n')}`
            });
            continue;
        }

        if (msg.role === 'tool' || msg.role === 'function') {
            const text = await processContent(msg.content);
            serializedTurns.push({
                role: 'tool',
                text: serializeToolResultToXml(msg, text, toolCallNameMap)
            });
            continue;
        }

        // 其他罕见自定义角色兜底保留
        const fallbackText = await processContent(msg.content);
        if (fallbackText) {
            serializedTurns.push({
                role: msg.role || 'unknown',
                text: `${msg.role || 'Message'}: ${fallbackText}`
            });
        }
    }

    // 4. 划分历史段与当前输入段（以最后一条消息或其所属的连续尾部 tool_result 组为当前输入，不丢失任何一轮）
    let currentStartIdx = serializedTurns.length - 1;
    if (currentStartIdx > 0 && serializedTurns[currentStartIdx].role === 'tool') {
        // 如果尾部是连续多个并行 tool_result，一起放入“当前输入”段，让模型清晰看到本轮所有工具返回
        while (currentStartIdx > 0 && serializedTurns[currentStartIdx - 1].role === 'tool') {
            currentStartIdx--;
        }
    }

    const historyTurns = currentStartIdx > 0 ? serializedTurns.slice(0, currentStartIdx) : [];
    const currentTurns = currentStartIdx >= 0 ? serializedTurns.slice(currentStartIdx) : [];

    let historyPrompt = '';
    if (historyTurns.length > 0) {
        historyPrompt = `=== 历史对话 ===\n${historyTurns.map(t => t.text).join('\n')}\n\n`;
    }

    const currentBody = currentTurns.map(t => t.text).join('\n');
    const tailReminder = buildTailReminder(toolChoice);
    const currentPrompt = `=== 当前输入 ===\n${currentBody}\n\n${tailReminder}`;

    return systemPrompt + historyPrompt + currentPrompt;
}

/**
 * 构造静默纠错重试提示词（仅用于代理层内部临时重发，严禁暴露给客户端）
 * @param {object} params
 * @param {string} params.basePrompt - 本轮原始构建的完整 Prompt
 * @param {string} params.previousOutput - 上一次主模型返回的原始正文
 * @param {string[]} params.failureReasons - 精准的校验失败原因列表
 * @param {{mode: string, name?: string}} params.toolChoice - 工具选择策略
 * @param {boolean} [params.sameSession=false] - 若适配器支持同页续聊，则只返回追加纠错句，否则拼在完整上下文末尾
 * @returns {string}
 */
export function buildSilentRetryPrompt({ basePrompt, previousOutput, failureReasons, toolChoice, sameSession = false }) {
    const reasonsText = (failureReasons && failureReasons.length > 0)
        ? failureReasons.map((r, idx) => `${idx + 1}. ${r}`).join('\n')
        : '1. 工具调用格式不合法或缺少必要参数';

    const targetHint = toolChoice?.mode === 'specific' && toolChoice.name
        ? `请务必调用工具 "${toolChoice.name}"。`
        : (toolChoice?.mode === 'required' ? '本轮必须输出合法的工具调用。' : '如需调用工具，请输出完整合法的 XML 调用块。');

    const correctionBlock = [
        '=== 格式纠错指令（请立即修正并重新输出） ===',
        '你上一条回复中的工具调用未通过严格校验，具体问题如下：',
        reasonsText,
        '',
        `请修正以上问题并重新输出。${targetHint}`,
        '要求：严格使用 <tool_call><name>工具名</name><param name="参数名">原始值</param></tool_call> 格式，补齐全部必填参数并确保参数类型合法；输出 </tool_call> 后立即停止，严禁编造 <tool_result>。'
    ].join('\n');

    if (sameSession) {
        return correctionBlock;
    }

    // 截断过长的上一轮失败输出，避免二次重发爆输入框长度
    const clippedPrev = typeof previousOutput === 'string' && previousOutput.length > 2000
        ? previousOutput.slice(0, 2000) + '\n...[已截断]'
        : (previousOutput || '(空回复)');

    return `${basePrompt}\n\n=== 上一次尝试回复（格式/校验有误） ===\nAI: ${clippedPrev}\n\n${correctionBlock}`;
}
