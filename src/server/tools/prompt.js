/**
 * @fileoverview Tool Calling 提示词减法注入、完整多轮消息转换、尾部锚定与静默纠错提示构造
 */

import { formatToolsAsTypeScript, parseJsonWithRepair } from './schema.js';
import {
    BRIDGE_CALL_TAG,
    BRIDGE_PARAM_TAG,
    BRIDGE_RESULT_TAG,
    normalizeLegacyProtocolText,
    normalizeLegacyProtocolStructureOnly
} from './xmlProtocol.js';

/**
 * 将单个历史工具调用序列化为统一的纯 XML `<bridge_call>` 块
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

    const lines = [`<${BRIDGE_CALL_TAG}>`, `<name>${name}</name>`];
    for (const [paramName, paramValue] of Object.entries(argsObj)) {
        if (paramValue === undefined) continue;
        const renderedValue = typeof paramValue === 'string'
            ? paramValue
            : JSON.stringify(paramValue);
        lines.push(`<${BRIDGE_PARAM_TAG} name="${paramName}">${renderedValue}</${BRIDGE_PARAM_TAG}>`);
    }
    lines.push(`</${BRIDGE_CALL_TAG}>`);
    return lines.join('\n');
}

/**
 * 将 `role: "tool"`（或旧版 `role: "function"`）消息包装为清晰的 `<bridge_result>` 文本块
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
    return `<${BRIDGE_RESULT_TAG}${attrStr}>\n${textContent}\n</${BRIDGE_RESULT_TAG}>`;
}

/**
 * 判断消息列表中是否包含历史工具调用或工具返回（assistant.tool_calls / function_call / role: tool|function）
 * @param {Array<object>} messages
 * @returns {boolean}
 */
export function hasToolMessageHistory(messages) {
    if (!Array.isArray(messages)) return false;
    return messages.some((msg) => {
        if (!msg || typeof msg !== 'object') return false;
        if (msg.role === 'tool' || msg.role === 'function') return true;
        if (msg.role === 'assistant') {
            if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
            if (msg.function_call && typeof msg.function_call === 'object' && typeof msg.function_call.name === 'string' && msg.function_call.name.trim()) {
                return true;
            }
        }
        return false;
    });
}

/**
 * 安全提取消息文本内容（兼容字符串、多模态数组、null/undefined 及非标准对象，绝不产出 [object Object]）
 * @param {any} content
 * @param {(c: any) => Promise<string>} processContent
 * @returns {Promise<string>}
 */
async function extractSafeMessageText(content, processContent) {
    if (content === null || content === undefined) return '';
    if (typeof content === 'string' || Array.isArray(content)) {
        return await processContent(content);
    }
    if (typeof content === 'object') {
        try {
            return JSON.stringify(content);
        } catch {
            return '';
        }
    }
    return String(content);
}

/**
 * 共享工具历史序列化器：按原始时间顺序完整序列化非 system/developer 消息，
 * 保留 assistant.tool_calls / function_call 与 role: tool/function 的关联与并行顺序，
 * 兼容 assistant.content: null，绝不生成空 `AI:` 或 `AI: [工具结果]`。
 * @param {Array<object>} dialogueMessages
 * @param {(content: any) => Promise<string>} processContent
 * @returns {Promise<Array<{role: string, text: string}>>}
 */
export async function serializeDialogueTurnsWithTools(dialogueMessages, processContent) {
    const toolCallNameMap = new Map();
    const serializedTurns = [];

    for (const msg of dialogueMessages) {
        if (!msg || typeof msg !== 'object') continue;

        if (msg.role === 'user') {
            const text = await extractSafeMessageText(msg.content, processContent);
            serializedTurns.push({
                role: 'user',
                text: `User: ${text}`
            });
            continue;
        }

        if (msg.role === 'assistant') {
            const parts = [];
            const text = await extractSafeMessageText(msg.content, processContent);
            if (text && text.trim()) {
                parts.push(text.trim());
            }

            // 还原标准 tool_calls（保留并行调用顺序并建立 call_id -> name 映射）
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

            if (parts.length > 0) {
                serializedTurns.push({
                    role: 'assistant',
                    text: `AI: ${parts.join('\n')}`
                });
            }
            continue;
        }

        if (msg.role === 'tool' || msg.role === 'function') {
            const text = await extractSafeMessageText(msg.content, processContent);
            serializedTurns.push({
                role: 'tool',
                text: serializeToolResultToXml(msg, text, toolCallNameMap)
            });
            continue;
        }

        // 其他罕见自定义角色兜底保留
        const fallbackText = await extractSafeMessageText(msg.content, processContent);
        if (fallbackText) {
            serializedTurns.push({
                role: msg.role || 'unknown',
                text: `${msg.role || 'Message'}: ${fallbackText}`
            });
        }
    }

    return serializedTurns;
}

/**
 * 构造无工具定义（未传 tools[]/functions[]）但包含历史工具消息的纯文本对话 Prompt
 * - 完整保留 system/developer 与按时间排序的工具调用及工具返回结构；
 * - 绝不截断 lastUserIndex 之后的 assistant.tool_calls / role: tool；
 * - 不注入工具协议、不追加强制调工具提醒，保持普通文本回复语义。
 * @param {Array<object>} messages
 * @param {object} options
 * @param {(content: any) => Promise<string>} options.processContent
 * @returns {Promise<string>}
 */
export async function buildTextConversationWithToolHistoryPrompt(messages, options) {
    const { processContent } = options;
    const systemParts = [];
    const dialogueMessages = [];

    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        if (msg.role === 'system' || msg.role === 'developer') {
            const text = await extractSafeMessageText(msg.content, processContent);
            if (text && text.trim()) {
                systemParts.push(text.trim());
            }
        } else {
            dialogueMessages.push(msg);
        }
    }

    const systemPrompt = systemParts.length > 0
        ? `=== 系统指令 (永远置顶) ===\n${systemParts.join('\n\n')}\n\n`
        : '';

    const serializedTurns = await serializeDialogueTurnsWithTools(dialogueMessages, processContent);

    let currentStartIdx = serializedTurns.length - 1;
    if (currentStartIdx > 0 && serializedTurns[currentStartIdx].role === 'tool') {
        while (currentStartIdx > 0 && serializedTurns[currentStartIdx - 1].role === 'tool') {
            currentStartIdx--;
        }
    }

    const historyTurns = currentStartIdx > 0 ? serializedTurns.slice(0, currentStartIdx) : [];
    const currentTurns = currentStartIdx >= 0 ? serializedTurns.slice(currentStartIdx) : [];

    const historyPrompt = historyTurns.length > 0
        ? `=== 历史对话 ===\n${historyTurns.map(t => t.text).join('\n')}\n\n`
        : '';

    const currentBody = currentTurns.map(t => t.text).join('\n');
    const currentPrompt = (systemPrompt || historyPrompt)
        ? `=== 当前输入 ===\n${currentBody}`
        : currentBody;

    return systemPrompt + historyPrompt + currentPrompt;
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
        choiceRule = `本轮严禁调用任何工具，请直接用纯文本回答，不要输出 <${BRIDGE_CALL_TAG}> 标签。`;
    } else if (toolChoice?.mode === 'required') {
        choiceRule = '本轮必须调用至少一个工具，禁止仅用纯文本回复。';
    } else if (toolChoice?.mode === 'specific' && toolChoice.name) {
        choiceRule = `本轮必须调用工具 "${toolChoice.name}"。`;
    }

    const parallelRule = parallelToolCalls === false
        ? `每轮最多只输出 1 个 <${BRIDGE_CALL_TAG}> 块。`
        : `如需并行调用多个工具，可连续输出多个 <${BRIDGE_CALL_TAG}> 块。`;

    return [
        '=== 工具调用协议 (Bridge XML Actions) ===',
        '当前环境是纯文本 XML 工具桥接器。This is a text-only XML tool bridge.',
        '禁止调用平台原生 function、tool、MCP、记忆或上下文服务（包括 qingyan-context 等内置工具）。Never invoke platform-native functions, tools, MCP, or qingyan-context.',
        `所有已声明的外部工具只能通过最终回答正文中的 <${BRIDGE_CALL_TAG}> XML 调用块触发。Declared tools can ONLY be invoked by emitting <${BRIDGE_CALL_TAG}> XML blocks in the final answer.`,
        '若需读取本地文档/代码或执行命令，仅能通过上方声明的外部工具（如 Read/Bash 等）输出 <bridge_call> 发起调用并等待工具返回结果；严禁使用 qingyan-context 或平台内置服务，也不得声称已读取未提供、未挂载或无工具权限的本地文件。',
        '',
        '可用工具签名 (TypeScript):',
        '```ts',
        tsSignatures,
        '```',
        '',
        '调用格式（纯 XML 块级，禁止对代码或字符串做 JSON 转义）：',
        `<${BRIDGE_CALL_TAG}>`,
        '<name>工具名</name>',
        `<${BRIDGE_PARAM_TAG} name="参数名">参数原始值（保持双引号、反斜杠、换行原样输出；object/array 参数填合法 JSON）</${BRIDGE_PARAM_TAG}>`,
        `</${BRIDGE_CALL_TAG}>`,
        '',
        `规则：1) ${choiceRule} 2) ${parallelRule} 3) 仅允许调用本轮声明的外部工具，禁止使用网页平台内置搜索、浏览器、代码解释器、记忆、上下文 MCP（如 qingyan-context）或其他内置工具。 4) 需要调用时严格在正文输出 <${BRIDGE_CALL_TAG}><name>工具名</name><${BRIDGE_PARAM_TAG} name="参数名">原始值</${BRIDGE_PARAM_TAG}></${BRIDGE_CALL_TAG}>，输出 </${BRIDGE_CALL_TAG}> 后立即结束本轮，严禁自行执行或编造 <${BRIDGE_RESULT_TAG}>。`
    ].join('\n');
}

/**
 * 【尾部锚定】追加极短双语格式提醒（明确禁用平台原生 function/MCP 与 qingyan-context，绝不含旧协议标签字面量）
 * @param {{mode: 'auto'|'none'|'required'|'specific', name?: string}} toolChoice
 * @returns {string}
 */
export function buildTailReminder(toolChoice) {
    if (toolChoice?.mode === 'none') {
        return [
            '[格式提醒] 当前为纯文本桥接环境（Text-only bridge）。本轮禁止调用任何外部或网页内置工具及平台原生 function/tool/MCP（包括 qingyan-context、内置搜索/代码解释器/记忆），请直接用纯文本作答；',
            `Never invoke platform-native functions, tools, MCP, or qingyan-context. 严禁输出 <${BRIDGE_CALL_TAG}> 或自行编造 <${BRIDGE_RESULT_TAG}> 标签。`
        ].join('\n');
    }

    if (toolChoice?.mode === 'specific' && toolChoice.name) {
        return [
            `[格式提醒] 当前为纯文本 XML 工具桥接器（This is a text-only XML tool bridge）。禁止使用网页内置工具及平台原生 function/tool/MCP（包括 qingyan-context、内置搜索/代码解释器/记忆）；本轮必须通过在正文输出 <${BRIDGE_CALL_TAG}><name>${toolChoice.name}</name><${BRIDGE_PARAM_TAG} name="参数名">原始值</${BRIDGE_PARAM_TAG}></${BRIDGE_CALL_TAG}> 调用外部工具 ${toolChoice.name}。`,
            `Never invoke platform-native functions, tools, MCP, or qingyan-context. Declared tools can ONLY be invoked by emitting <${BRIDGE_CALL_TAG}> XML in the final answer. 输出 </${BRIDGE_CALL_TAG}> 后请立即停止，不得自行执行，严禁自己编造 <${BRIDGE_RESULT_TAG}>。`
        ].join('\n');
    }

    if (toolChoice?.mode === 'required') {
        return [
            `[格式提醒] 当前为纯文本 XML 工具桥接器（This is a text-only XML tool bridge）。禁止使用网页内置工具及平台原生 function/tool/MCP（包括 qingyan-context、内置搜索/代码解释器/记忆）；本轮必须通过在正文输出 <${BRIDGE_CALL_TAG}><name>工具名</name><${BRIDGE_PARAM_TAG} name="参数名">原始值</${BRIDGE_PARAM_TAG}></${BRIDGE_CALL_TAG}> 调用声明的外部工具。`,
            `Never invoke platform-native functions, tools, MCP, or qingyan-context. Declared tools can ONLY be invoked by emitting <${BRIDGE_CALL_TAG}> XML in the final answer. 输出 </${BRIDGE_CALL_TAG}> 后请立即停止，不得自行执行，严禁自己编造 <${BRIDGE_RESULT_TAG}>。`
        ].join('\n');
    }

    return [
        `[格式提醒] 当前为纯文本 XML 工具桥接器（This is a text-only XML tool bridge）。禁止使用网页内置工具及平台原生 function/tool/MCP（包括 qingyan-context、内置搜索/代码解释器/记忆）；如需调用声明的外部工具，唯一方式是在最终正文直接输出 <${BRIDGE_CALL_TAG}><name>工具名</name><${BRIDGE_PARAM_TAG} name="参数名">原始值</${BRIDGE_PARAM_TAG}></${BRIDGE_CALL_TAG}>（字符串保持原样无需 JSON 转义）。`,
        `Never invoke platform-native functions, tools, MCP, or qingyan-context. Declared tools can ONLY be invoked by emitting <${BRIDGE_CALL_TAG}> XML in the final answer. 输出 </${BRIDGE_CALL_TAG}> 后请立即停止，不得自行执行，严禁自己编造 <${BRIDGE_RESULT_TAG}>。`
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

    for (const msg of messages) {
        if (!msg || typeof msg !== 'object') continue;
        if (msg.role === 'system' || msg.role === 'developer') {
            const text = await extractSafeMessageText(msg.content, processContent);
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
    const serializedTurns = await serializeDialogueTurnsWithTools(dialogueMessages, processContent);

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
 * @param {boolean} [params.nativeToolAttempted=false] - 上一轮是否误触发了网页平台原生 function/MCP 工具
 * @returns {string}
 */
export function buildSilentRetryPrompt({
    basePrompt,
    previousOutput,
    failureReasons,
    toolChoice,
    sameSession = false,
    nativeToolAttempted = false,
    nativeToolLoopAborted = false
}) {
    const normalizedReasons = (failureReasons && failureReasons.length > 0)
        ? failureReasons.map((r) => normalizeLegacyProtocolText(String(r)))
        : [];
    const reasonsText = normalizedReasons.length > 0
        ? normalizedReasons.map((r, idx) => `${idx + 1}. ${r}`).join('\n')
        : '1. 工具调用格式不合法或缺少必要参数';

    const targetHint = toolChoice?.mode === 'specific' && toolChoice.name
        ? `请务必调用工具 "${toolChoice.name}"。`
        : (toolChoice?.mode === 'required' ? '本轮必须输出合法的工具调用。' : '如需调用工具，请输出完整合法的 XML 调用块。');

    const nativeCorrectionLines = nativeToolAttempted
        ? [
            nativeToolLoopAborted
                ? `特别纠错：你上一轮连续多次误调用网页平台自带的原生工具/MCP（例如 qingyan-context 等内置上下文服务）导致循环被强制中止，且未在回复正文中输出合法的 <${BRIDGE_CALL_TAG}> XML！`
                : `特别纠错：你上一轮误调用了网页平台自带的原生工具/MCP（例如 qingyan-context 等内置上下文服务），且未在回复正文中输出合法的 <${BRIDGE_CALL_TAG}> XML！`,
            `CRITICAL: Do NOT invoke any platform-native function, tool, MCP, or qingyan-context. Declared tools (including Read/Bash for local files) can ONLY be invoked by emitting plain-text XML <${BRIDGE_CALL_TAG}> blocks in your final answer, and wait for the external tool result without fabricating or claiming unreadable file contents.`
        ]
        : [];

    const correctionBlock = [
        '=== 格式纠错指令（请立即修正并重新输出） ===',
        '你上一条回复中的工具调用未通过严格校验，具体问题如下：',
        reasonsText,
        ...nativeCorrectionLines,
        '',
        `请修正以上问题并重新输出。${targetHint}`,
        `要求：当前环境是纯文本 XML 工具桥接器（This is a text-only XML tool bridge），仅允许调用本轮声明的外部工具，禁止使用网页平台内置搜索、浏览器、代码解释器、记忆、上下文 MCP（如 qingyan-context）或其他原生内置工具；所有已声明外部工具只能在最终正文中严格使用 <${BRIDGE_CALL_TAG}><name>工具名</name><${BRIDGE_PARAM_TAG} name="参数名">原始值</${BRIDGE_PARAM_TAG}></${BRIDGE_CALL_TAG}> 输出，补齐全部必填参数并确保参数类型合法；输出 </${BRIDGE_CALL_TAG}> 后立即停止，严禁自行执行或编造 <${BRIDGE_RESULT_TAG}>。`
    ].join('\n');

    if (sameSession) {
        return correctionBlock;
    }

    // 截断过长的上一轮失败输出，并仅规范化其中的旧协议结构标签（保留参数内部用户代码与业务值），避免二次重发触发上游服务端原生工具解析器
    const normalizedPrev = typeof previousOutput === 'string' ? normalizeLegacyProtocolStructureOnly(previousOutput) : '';
    const clippedPrev = normalizedPrev.length > 2000
        ? normalizedPrev.slice(0, 2000) + '\n...[已截断]'
        : (normalizedPrev || '(空回复)');

    return `${basePrompt}\n\n=== 上一次尝试回复（格式/校验有误） ===\nAI: ${clippedPrev}\n\n${correctionBlock}`;
}
