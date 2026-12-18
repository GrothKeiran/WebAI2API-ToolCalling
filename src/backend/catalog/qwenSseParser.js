/**
 * @fileoverview Qwen 官方网页 (chat.qwen.ai) SSE 流纯函数状态机解析器
 * @description 基于 2026-12-18 实测 POST /api/v2/chat/completions?chat_id=... SSE 样本实现：
 * - 无 data: [DONE] 时以 delta.phase === 'answer' && delta.status === 'finished' 作为整条回复完成信号；
 * - 兼容 thinking_summary（delta.extra.summary_thought.content[]）与经典 think/reasoning_content 思考段；
 * - thinking_summary / think 的 status === 'finished' 仅结束思考阶段，绝不误判为整条回复完成；
 * - 未知 phase 严禁进入正文，仅脱敏计入诊断；所有诊断字段严禁包含 prompt、回复正文、思考内容或敏感头。
 */

const ANSWER_PHASES = new Set(['answer']);
const THINK_PHASES = new Set(['think', 'thinking', 'thinking_summary', 'reasoning', 'thought']);
const NON_TEXT_PHASES = new Set([
    'web_search',
    'search',
    'function',
    'function_call',
    'tool',
    'tool_call',
    'mcp',
    'code_interpreter',
    'image_gen',
    'artifact',
    'status',
    'citation'
]);
const ERROR_STATUSES = new Set(['error', 'failed', 'incomplete', 'content_filter', 'interrupted']);
const ERROR_FINISH_REASONS = new Set(['length', 'content_filter', 'error']);

/**
 * 将 phase 归一化为脱敏诊断枚举（防止任意未知字段值进入日志）
 * @param {string} phase
 * @returns {string}
 */
function sanitizePhaseForDiag(phase) {
    const lower = typeof phase === 'string' ? phase.trim().toLowerCase() : '';
    if (!lower) return 'NONE';
    if (ANSWER_PHASES.has(lower) || THINK_PHASES.has(lower) || NON_TEXT_PHASES.has(lower)) {
        return lower;
    }
    return 'UNKNOWN';
}

/**
 * 从字符串或字符串数组中提取非空文本段
 * @param {any} value
 * @returns {string[]}
 */
function extractStringArray(value) {
    if (typeof value === 'string' && value.length > 0) return [value];
    if (Array.isArray(value)) {
        return value.filter(item => typeof item === 'string' && item.length > 0);
    }
    return [];
}

/**
 * 向思考缓冲追加段落（保留原文本，不做 trim 破坏换行）
 * @param {object} state
 * @param {string} piece
 * @param {boolean} [asBlock=false]
 */
function appendThinking(state, piece, asBlock = false) {
    if (typeof piece !== 'string' || piece.length === 0) return;
    if (asBlock && state.thinking.length > 0 && !state.thinking.endsWith('\n')) {
        state.thinking += '\n';
    }
    state.thinking += piece;
    state.stats.thinkingChunks += 1;
}

/**
 * 创建初始 SSE 解析状态
 * @returns {object}
 */
export function createQwenSseState() {
    return {
        text: '',
        thinking: '',
        phase: null,
        status: null,
        responseId: null,
        thinkFinished: false,
        answerFinished: false,
        complete: false,
        terminalError: null,
        finishStatus: 'NONE',
        currentEvent: '',
        phaseCounts: {},
        stats: {
            lines: 0,
            dataLines: 0,
            jsonLines: 0,
            ignoredLines: 0,
            answerChunks: 0,
            thinkingChunks: 0,
            nonTextPhaseChunks: 0,
            unknownPhaseChunks: 0,
            doneEvents: 0
        }
    };
}

/**
 * 处理单个解析后的 JSON 帧
 * @param {object} state
 * @param {object} data
 */
function applyQwenJsonFrame(state, data) {
    if (!data || typeof data !== 'object') {
        state.stats.ignoredLines += 1;
        return;
    }

    // 1. 显式错误帧（顶层 error 或 success: false）
    if (data.error || data.success === false) {
        state.terminalError = 'API_ERROR';
        state.finishStatus = 'ERROR';
        return;
    }

    // 2. 建流头：{"response.created": {"chat_id": ..., "response_id": ...}}
    if (data['response.created'] && typeof data['response.created'] === 'object') {
        const created = data['response.created'];
        if (typeof created.response_id === 'string' && created.response_id.trim()) {
            state.responseId = created.response_id.trim();
        }
        return;
    }

    if (typeof data.response_id === 'string' && data.response_id.trim() && !state.responseId) {
        state.responseId = data.response_id.trim();
    }

    // 3. 兼容 output.message 形态（若上游存在）
    if (data.output && typeof data.output === 'object') {
        const msg = data.output.message;
        if (msg && typeof msg === 'object') {
            applyDeltaObject(state, msg, null);
        }
        if (data.output.finished === true && !state.terminalError) {
            state.complete = true;
            state.finishStatus = 'FINISHED';
        }
        return;
    }

    // 4. 标准 Qwen /api/v2/chat/completions choices[0].delta 帧
    if (Array.isArray(data.choices) && data.choices.length > 0) {
        for (const choice of data.choices) {
            if (!choice || typeof choice !== 'object') continue;
            const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : null;
            const finishReason = typeof choice.finish_reason === 'string' && choice.finish_reason.trim()
                ? choice.finish_reason.trim().toLowerCase()
                : null;
            applyDeltaObject(state, delta, finishReason);
        }
        return;
    }

    state.stats.ignoredLines += 1;
}

/**
 * 处理单条 choice.delta 或 message 增量对象
 * @param {object} state
 * @param {object|null} delta
 * @param {string|null} finishReason
 */
function applyDeltaObject(state, delta, finishReason) {
    if (finishReason) {
        if (finishReason === 'stop') {
            if (!state.terminalError) {
                state.complete = true;
                state.finishStatus = 'FINISHED';
            }
        } else if (ERROR_FINISH_REASONS.has(finishReason)) {
            state.terminalError = finishReason.toUpperCase();
            state.finishStatus = finishReason.toUpperCase();
            return;
        }
    }

    if (!delta || typeof delta !== 'object') return;

    const hasExplicitPhase = typeof delta.phase === 'string' && delta.phase.trim() !== '';
    const rawPhase = hasExplicitPhase ? delta.phase.trim().toLowerCase() : '';
    const effectivePhase = rawPhase || state.phase || '';
    const rawStatus = typeof delta.status === 'string' ? delta.status.trim().toLowerCase() : '';

    if (rawPhase) {
        state.phase = rawPhase;
        const diagPhase = sanitizePhaseForDiag(rawPhase);
        state.phaseCounts[diagPhase] = (state.phaseCounts[diagPhase] || 0) + 1;
    }

    if (rawStatus) {
        state.status = rawStatus;
        if (ERROR_STATUSES.has(rawStatus)) {
            state.terminalError = rawStatus.toUpperCase();
            state.finishStatus = rawStatus.toUpperCase();
            return;
        }
    }

    // 思考阶段：严格隔离到 thinking，绝不进入正文
    if (effectivePhase && THINK_PHASES.has(effectivePhase)) {
        // 实测 Qwen3.7/3.8 thinking_summary 格式：思考正文在 delta.extra.summary_thought.content[]
        if (delta.extra && typeof delta.extra === 'object') {
            const thoughts = extractStringArray(delta.extra.summary_thought?.content);
            if (thoughts.length > 0) {
                appendThinking(state, thoughts.join('\n'), true);
            } else {
                const titles = extractStringArray(delta.extra.summary_title?.content);
                if (titles.length > 0) {
                    appendThinking(state, titles.join('\n'), true);
                }
            }
        }
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            appendThinking(state, delta.reasoning_content, false);
        }
        if (typeof delta.content === 'string' && delta.content.length > 0) {
            appendThinking(state, delta.content, false);
        }
        // 思考阶段 finished 仅标记思考结束，绝不标记整条回复完成
        if (rawStatus === 'finished') {
            state.thinkFinished = true;
        }
        return;
    }

    // 正文阶段：严格白名单（显式 answer，或无 phase 时的标准 OpenAI delta.content）
    if (ANSWER_PHASES.has(effectivePhase) || (!hasExplicitPhase && !state.phase)) {
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            appendThinking(state, delta.reasoning_content, false);
        }
        if (typeof delta.content === 'string' && delta.content.length > 0) {
            state.text += delta.content;
            state.stats.answerChunks += 1;
        }
        // 实测 Qwen 整条回复终态信号：phase === 'answer' && status === 'finished'
        if (rawStatus === 'finished' && ANSWER_PHASES.has(effectivePhase)) {
            state.answerFinished = true;
            if (!state.terminalError) {
                state.complete = true;
                state.finishStatus = 'FINISHED';
            }
        }
        return;
    }

    // 已知非文本阶段（web_search / mcp / tool 等）：忽略正文与思考
    if (NON_TEXT_PHASES.has(effectivePhase)) {
        state.stats.nonTextPhaseChunks += 1;
        return;
    }

    // 未知 phase：只计入诊断，绝不拼入正文或思考
    state.stats.unknownPhaseChunks += 1;
}

/**
 * 向状态机喂入单行 SSE 文本
 * @param {object} state
 * @param {string} rawLine
 */
export function feedQwenSseLine(state, rawLine) {
    state.stats.lines += 1;
    const line = String(rawLine || '').trim();
    if (!line) {
        state.currentEvent = '';
        return;
    }

    if (line.startsWith('event:')) {
        state.currentEvent = line.slice(6).trim().toLowerCase();
        if (state.currentEvent === 'error') {
            state.terminalError = 'ERROR_EVENT';
            state.finishStatus = 'ERROR_EVENT';
        } else if (state.currentEvent === 'finish' || state.currentEvent === 'done') {
            state.stats.doneEvents += 1;
            if (!state.terminalError) {
                state.complete = true;
                state.finishStatus = 'FINISHED';
            }
        }
        return;
    }

    if (!line.startsWith('data:')) {
        state.stats.ignoredLines += 1;
        return;
    }

    state.stats.dataLines += 1;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === '{}') {
        state.stats.ignoredLines += 1;
        return;
    }

    if (dataStr === '[DONE]') {
        state.stats.doneEvents += 1;
        if (!state.terminalError) {
            state.complete = true;
            state.finishStatus = 'FINISHED';
        }
        return;
    }

    if (state.currentEvent === 'error') {
        state.terminalError = 'ERROR_EVENT';
        state.finishStatus = 'ERROR_EVENT';
        return;
    }

    try {
        const parsed = JSON.parse(dataStr);
        state.stats.jsonLines += 1;
        applyQwenJsonFrame(state, parsed);
    } catch {
        // 单行非法 JSON 不破坏后续合法分片
        state.stats.ignoredLines += 1;
    }
}

/**
 * 将解析状态物化为最终返回对象与脱敏诊断信息
 * @param {object} state
 * @returns {{
 *   text: string,
 *   reasoning: string,
 *   isComplete: boolean,
 *   isTerminalError: boolean,
 *   finishStatus: string,
 *   responseId: string|null,
 *   diagnostics: object
 * }}
 */
export function materializeQwenResponse(state) {
    const isTerminalError = Boolean(state.terminalError);
    const isComplete = !isTerminalError && Boolean(state.complete);
    const trimmedText = state.text.trim();
    const trimmedReasoning = state.thinking.trim();
    const finishStatus = state.terminalError
        ? state.terminalError
        : (isComplete ? 'FINISHED' : (state.finishStatus || 'NONE'));

    return {
        text: trimmedText,
        reasoning: trimmedReasoning,
        isComplete,
        isTerminalError,
        finishStatus,
        responseId: state.responseId || null,
        diagnostics: {
            ...state.stats,
            phaseCounts: { ...state.phaseCounts },
            isComplete,
            isTerminalError,
            finishStatus,
            thinkFinished: state.thinkFinished,
            answerFinished: state.answerFinished,
            hasResponseId: Boolean(state.responseId),
            textLength: trimmedText.length,
            reasoningLength: trimmedReasoning.length,
            domAttempted: false,
            domSucceeded: false,
            domTextLength: 0
        }
    };
}

/**
 * 解析完整 Qwen /api/v2/chat/completions SSE 响应体
 * @param {string} body
 * @returns {ReturnType<typeof materializeQwenResponse>}
 */
export function parseQwenSseBody(body) {
    const state = createQwenSseState();
    const lines = String(body || '').split(/\r?\n/);
    for (const rawLine of lines) {
        feedQwenSseLine(state, rawLine);
    }
    return materializeQwenResponse(state);
}
