/**
 * @fileoverview ChatGLM 官方网页 (https://chatglm.cn/) SSE 流纯函数状态机解析器
 * @description 基于 2026-12-18 实测 POST /chatglm/agent-api/chat/stream SSE 帧与前端 Jr 解析逻辑构建：
 * - 支持 `meta_data.if_increase_push` / `meta_data.full` 增量帧与完整快照帧无重复合并；
 * - 严格按 `parts[].logic_id` 管理多个输出段，并隔离 `think`（思考过程）与 `text`（最终正文）；
 * - 严格过滤 `tool_calls`、`tool_result`、`meta_data.show_type === "mc_tool_result2"`、`file`、`dir`、`widget`、`todo_list`、`image` 等非正文分片；
 * - 识别 `last_error.{intervene_text,err_msg,error_code}`、外层 `status: "error"|"fail"|"intervene"` 与分片 `status: "intervene"|"error"`，防止半截流或错误流误判成功。
 */

const NATIVE_TOOL_CONTENT_TYPES = new Set([
    'tool_calls',
    'tool_result',
    'mcp_tool',
    'mc_tool_result2'
]);

const IGNORED_CONTENT_TYPES = new Set([
    ...NATIVE_TOOL_CONTENT_TYPES,
    'image',
    'file',
    'dir',
    'widget',
    'todo_list',
    'browser_result',
    'quote_result',
    'search_result',
    'citation'
]);

const TERMINAL_ERROR_STATUSES = new Set([
    'error',
    'fail',
    'failed',
    'intervene',
    'cancelled',
    'canceled',
    'aborted'
]);

/**
 * 创建初始 ChatGLM SSE 解析状态
 * @returns {object}
 */
export function createChatglmSseState() {
    return {
        partsByKey: new Map(),
        partOrder: [],
        conversationId: null,
        messageId: null,
        isComplete: false,
        isTerminalError: false,
        sawFullFinishTextPart: false,
        sawOuterFinish: false,
        sawDoneMarker: false,
        finishStatus: 'NONE',
        errorMessage: '',
        lineCount: 0,
        dataEventCount: 0,
        textChunkCount: 0,
        thinkChunkCount: 0,
        nativeToolChunks: 0,
        filteredToolChunks: 0,
        unknownTypeChunks: 0
    };
}

/**
 * 从 last_error 或 part.error 对象中提取非空错误消息
 * @param {any} errObj
 * @returns {string}
 */
function extractErrorText(errObj) {
    if (!errObj || typeof errObj !== 'object') return '';
    if (typeof errObj.intervene_text === 'string' && errObj.intervene_text.trim()) {
        return errObj.intervene_text.trim();
    }
    if (typeof errObj.err_msg === 'string' && errObj.err_msg.trim()) {
        return errObj.err_msg.trim();
    }
    if (typeof errObj.message === 'string' && errObj.message.trim()) {
        return errObj.message.trim();
    }
    if (errObj.error_code !== undefined && errObj.error_code !== null && errObj.error_code !== 0 && errObj.error_code !== '') {
        return `error_code_${errObj.error_code}`;
    }
    return '';
}

/**
 * 获取或创建某个 logic_id 对应的输出段状态
 * @param {object} state
 * @param {string} key
 * @returns {{ key: string, type: string, text: string, think: string, status: string }}
 */
function ensurePartEntry(state, key) {
    let entry = state.partsByKey.get(key);
    if (!entry) {
        entry = {
            key,
            type: 'unknown',
            text: '',
            think: '',
            status: 'init'
        };
        state.partsByKey.set(key, entry);
        state.partOrder.push(key);
    }
    return entry;
}

/**
 * 将单个已解析的 JSON SSE 帧并入状态机
 * @param {object} state
 * @param {object} frame
 */
function applyChatglmJsonFrame(state, frame) {
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;

    if (typeof frame.conversation_id === 'string' && frame.conversation_id.trim()) {
        state.conversationId = frame.conversation_id.trim();
    }
    if (typeof frame.id === 'string' && frame.id.trim()) {
        state.messageId = frame.id.trim();
    }

    // 1. 检查顶层错误信号
    const topErr = extractErrorText(frame.last_error);
    if (topErr) {
        state.isTerminalError = true;
        state.finishStatus = frame.last_error?.intervene_text ? 'INTERVENE' : 'ERROR';
        state.errorMessage = topErr;
        return;
    }

    const outerStatus = typeof frame.status === 'string' ? frame.status.trim().toLowerCase() : '';
    if (TERMINAL_ERROR_STATUSES.has(outerStatus)) {
        state.isTerminalError = true;
        state.finishStatus = outerStatus.toUpperCase();
        state.errorMessage = state.errorMessage || `stream_${outerStatus}`;
        return;
    }

    // 2. 官方增量/全量判定规则（与 ChatList Jr 一致）：
    //    若显式存在 boolean meta_data.if_increase_push 则以之为准；否则看 !meta_data.full
    const isIncremental = typeof frame.meta_data?.if_increase_push === 'boolean'
        ? frame.meta_data.if_increase_push
        : !(frame.meta_data?.full === true);

    const isFullSnapshot = frame.meta_data?.full === true;

    // 3. 解析 parts[]
    if (Array.isArray(frame.parts)) {
        for (let idx = 0; idx < frame.parts.length; idx++) {
            const part = frame.parts[idx];
            if (!part || typeof part !== 'object') continue;

            const partStatus = typeof part.status === 'string' ? part.status.trim().toLowerCase() : '';
            const partErr = extractErrorText(part.error);
            if (TERMINAL_ERROR_STATUSES.has(partStatus) || partErr) {
                state.isTerminalError = true;
                state.finishStatus = partStatus ? partStatus.toUpperCase() : 'ERROR';
                state.errorMessage = partErr || `part_${partStatus || 'error'}`;
                return;
            }

            // 仅处理 assistant 输出段（跳过 user 回显或 system/tool 角色）
            if (typeof part.role === 'string' && part.role.trim() && part.role.trim().toLowerCase() !== 'assistant') {
                continue;
            }

            // 特殊工具展示标记：show_type === 'mc_tool_result2' 绝不混入正文，并计为结构化原生工具误调信号
            if (part.meta_data?.show_type === 'mc_tool_result2') {
                state.nativeToolChunks += 1;
                state.filteredToolChunks += 1;
                continue;
            }

            if (typeof part.meta_data?.message_id === 'string' && part.meta_data.message_id.trim()) {
                state.messageId = part.meta_data.message_id.trim();
            }

            const partKey = (typeof part.logic_id === 'string' && part.logic_id.trim())
                ? part.logic_id.trim()
                : ((typeof part.id === 'string' && part.id.trim()) ? `${part.id.trim()}#${idx}` : `part_${idx}`);
            const entry = ensurePartEntry(state, partKey);
            if (partStatus) {
                entry.status = partStatus;
            }

            if (Array.isArray(part.content)) {
                let frameText = '';
                let frameThink = '';
                let sawTextInPart = false;
                let sawThinkInPart = false;

                for (const item of part.content) {
                    if (!item || typeof item !== 'object') continue;
                    const itemType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';

                    if (itemType === 'think' || itemType === 'thought' || itemType === 'reasoning') {
                        const chunk = typeof item.think === 'string'
                            ? item.think
                            : (typeof item.text === 'string' ? item.text : '');
                        frameThink += chunk;
                        sawThinkInPart = true;
                        state.thinkChunkCount += 1;
                        continue;
                    }

                    if (itemType === 'text') {
                        const chunk = typeof item.text === 'string' ? item.text : '';
                        frameText += chunk;
                        sawTextInPart = true;
                        state.textChunkCount += 1;
                        continue;
                    }

                    if (IGNORED_CONTENT_TYPES.has(itemType)) {
                        if (NATIVE_TOOL_CONTENT_TYPES.has(itemType)) {
                            state.nativeToolChunks += 1;
                        }
                        state.filteredToolChunks += 1;
                        continue;
                    }

                    if (itemType) {
                        state.unknownTypeChunks += 1;
                    }
                }

                if (sawThinkInPart) {
                    entry.type = entry.type === 'text' ? 'mixed' : 'think';
                    entry.think = isIncremental ? (entry.think + frameThink) : frameThink;
                }
                if (sawTextInPart) {
                    entry.type = entry.type === 'think' ? 'mixed' : 'text';
                    entry.text = isIncremental ? (entry.text + frameText) : frameText;
                }
            }

            // 实测 ChatGLM 文本回答结束信号：text 段 status === 'finish'（常见伴随外层 meta_data.full === true）
            if (partStatus === 'finish' && (entry.type === 'text' || entry.type === 'mixed')) {
                if (isFullSnapshot || entry.text.length > 0) {
                    state.sawFullFinishTextPart = true;
                    if (state.finishStatus === 'NONE') {
                        state.finishStatus = 'FINISH';
                    }
                }
            }
        }
    }

    if (outerStatus === 'finish') {
        state.sawOuterFinish = true;
        state.isComplete = true;
        state.finishStatus = 'FINISH';
    }
}

/**
 * 向 ChatGLM SSE 状态机喂入单行原始文本
 * @param {object} state
 * @param {string} rawLine
 */
export function feedChatglmSseLine(state, rawLine) {
    state.lineCount += 1;
    const line = String(rawLine || '').replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(':')) return;
    if (!trimmed.startsWith('data:')) return;

    const dataStr = trimmed.slice(5).trim();
    if (!dataStr) return;

    state.dataEventCount += 1;
    if (dataStr === '[DONE]') {
        state.sawDoneMarker = true;
        return;
    }

    let parsed;
    try {
        parsed = JSON.parse(dataStr);
    } catch {
        return;
    }

    applyChatglmJsonFrame(state, parsed);
}

/**
 * 将状态机收敛为标准结果对象（正文与思考严格隔离，不将错误或半截流判为完成）
 * @param {object} state
 */
export function materializeChatglmResponse(state) {
    const textParts = [];
    const thinkParts = [];

    for (const key of state.partOrder) {
        const entry = state.partsByKey.get(key);
        if (!entry) continue;
        if (entry.think) thinkParts.push(entry.think);
        if (entry.text) textParts.push(entry.text);
    }

    const text = textParts.join('');
    const reasoning = thinkParts.join('');

    const isComplete = !state.isTerminalError
        && (state.sawOuterFinish || state.sawFullFinishTextPart || (state.sawDoneMarker && text.length > 0));

    const finishStatus = state.isTerminalError
        ? (state.finishStatus || 'ERROR')
        : (isComplete ? (state.finishStatus === 'NONE' ? 'FINISH' : state.finishStatus) : 'INCOMPLETE');

    const nativeToolAttempted = state.nativeToolChunks > 0;

    return {
        text,
        reasoning,
        nativeToolAttempted,
        isComplete,
        isTerminalError: state.isTerminalError,
        finishStatus,
        errorMessage: state.errorMessage || '',
        conversationId: state.conversationId,
        messageId: state.messageId,
        diagnostics: {
            lineCount: state.lineCount,
            dataEventCount: state.dataEventCount,
            partCount: state.partOrder.length,
            textChunkCount: state.textChunkCount,
            thinkChunkCount: state.thinkChunkCount,
            nativeToolChunks: state.nativeToolChunks,
            nativeToolAttempted,
            filteredToolChunks: state.filteredToolChunks,
            unknownTypeChunks: state.unknownTypeChunks,
            isComplete,
            isTerminalError: state.isTerminalError,
            finishStatus,
            textLength: text.length,
            reasoningLength: reasoning.length,
            domAttempted: false,
            domSucceeded: false,
            domTextLength: 0
        }
    };
}

/**
 * 解析完整 ChatGLM `/chatglm/agent-api/chat/stream` SSE 响应体
 * @param {string} body
 * @returns {ReturnType<typeof materializeChatglmResponse>}
 */
export function parseChatglmSseBody(body) {
    const state = createChatglmSseState();
    const lines = String(body || '').split(/\r?\n/);
    for (const rawLine of lines) {
        feedChatglmSseLine(state, rawLine);
    }
    return materializeChatglmResponse(state);
}
