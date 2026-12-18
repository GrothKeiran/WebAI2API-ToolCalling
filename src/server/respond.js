/**
 * @fileoverview 统一响应写出模块
 * @description 封装 JSON、SSE 响应和错误响应的统一处理函数
 */

import { getErrorDetails } from './errors.js';
import { createToolStreamFilter } from './tools/xmlParser.js';

/**
 * 检查 HTTP 响应流是否仍处于安全可写状态（排除已结束、已销毁或底层 socket 已断开的情况）
 * @param {import('http').ServerResponse} res
 * @returns {boolean}
 */
export function isResponseWritable(res) {
    if (!res) return false;
    if (res.writableEnded || res.destroyed || res.writableFinished) return false;
    if (res.socket && res.socket.destroyed) return false;
    return true;
}

/**
 * 发送 JSON 响应
 * @param {import('http').ServerResponse} res - HTTP 响应对象
 * @param {number} status - HTTP 状态码
 * @param {object} payload - 响应数据
 */
export function sendJson(res, status, payload) {
    if (!isResponseWritable(res)) return;
    try {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
    } catch {
        // 客户端已断开连接，静默忽略写入异常
    }
}

/**
 * 发送 SSE 事件
 * @param {import('http').ServerResponse} res - HTTP 响应对象
 * @param {object} payload - 事件数据
 */
export function sendSse(res, payload) {
    if (!isResponseWritable(res)) return;
    try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch {
        // 客户端已断开连接，静默忽略写入异常
    }
}

/**
 * 发送 SSE 结束标记
 * @param {import('http').ServerResponse} res - HTTP 响应对象
 */
export function sendSseDone(res) {
    if (!isResponseWritable(res)) return;
    try {
        res.write(`data: [DONE]\n\n`);
        res.end();
    } catch {
        // 客户端已断开连接，静默忽略写入异常
    }
}

/**
 * 发送 SSE 心跳包
 * @param {import('http').ServerResponse} res - HTTP 响应对象
 * @param {string} mode - 心跳模式 ('comment' | 'content')
 * @param {string} [modelName] - 模型名称（content 模式需要）
 */
export function sendHeartbeat(res, mode, modelName) {
    if (!isResponseWritable(res)) return;

    try {
        if (mode === 'comment') {
            res.write(`:keepalive\n\n`);
        } else {
            // content 模式：发送空 delta
            const chunk = {
                id: 'chatcmpl-' + Date.now(),
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: modelName || 'default-model',
                choices: [{
                    index: 0,
                    delta: { content: '' },
                    finish_reason: null
                }]
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
    } catch {
        // 客户端已断开连接，静默忽略写入异常
    }
}

/**
 * 发送统一 API 错误响应 (OpenAI 标准格式)
 * @param {import('http').ServerResponse} res - HTTP 响应对象
 * @param {object} options - 错误选项
 * @param {string} [options.code] - 错误码（使用 ERROR_CODES 枚举）
 * @param {string} [options.message] - 自定义错误消息（如提供则覆盖 code 对应的消息）
 * @param {number} [options.status] - 自定义 HTTP 状态码
 * @param {boolean} [options.isStreaming=false] - 是否为流式响应
 */
export function sendApiError(res, options) {
    if (!isResponseWritable(res)) return;
    const { code, message, status, isStreaming = false } = options;

    // 获取错误详情
    const details = code ? getErrorDetails(code) : null;
    const errorMessage = message || (details ? details.message : '未知错误');
    const errorType = details?.type || 'server_error';
    const httpStatus = status || (details ? details.status : 500);

    // 构造 OpenAI 标准错误响应体
    const payload = {
        error: {
            message: errorMessage,
            type: errorType,
            code: code || 'INTERNAL_ERROR'
        }
    };

    if (isStreaming) {
        // 流式响应：发送错误事件然后结束
        sendSse(res, payload);
        sendSseDone(res);
    } else {
        // 非流式响应
        sendJson(res, httpStatus, payload);
    }
}

/**
 * 构造 OpenAI 格式的聊天完成响应（非流式）
 * @param {string|null} content - 响应内容
 * @param {string} [modelName] - 模型名称
 * @param {string|null} [reasoningContent] - 思考/推理过程内容 (OpenAI o1 格式)
 * @param {object} [options] - 可选扩展参数
 * @param {Array<object>} [options.toolCalls] - OpenAI 标准 tool_calls 数组
 * @returns {object} OpenAI 格式的响应对象
 */
export function buildChatCompletion(content, modelName, reasoningContent, options = {}) {
    const hasToolCalls = Array.isArray(options?.toolCalls) && options.toolCalls.length > 0;
    const message = {
        role: 'assistant',
        content: hasToolCalls ? (content || null) : content
    };
    if (reasoningContent) {
        message.reasoning_content = reasoningContent;
    }
    if (hasToolCalls) {
        message.tool_calls = options.toolCalls;
    }

    return {
        id: options?.id || ('chatcmpl-' + Date.now()),
        object: 'chat.completion',
        created: options?.created || Math.floor(Date.now() / 1000),
        model: modelName || 'default-model',
        choices: [{
            index: 0,
            message,
            finish_reason: hasToolCalls ? 'tool_calls' : 'stop'
        }]
    };
}

/**
 * 构造 OpenAI 格式的流式聊天完成响应块
 * @param {string|null|undefined} content - 响应内容
 * @param {string} [modelName] - 模型名称
 * @param {string|null} [finishReason='stop'] - 完成原因
 * @param {string|null} [reasoningContent] - 思考/推理过程内容 (OpenAI o1 格式)
 * @param {object} [options] - 可选扩展参数（用于标准分片流与 tool_calls 增量）
 * @returns {object} OpenAI 格式的流式响应块
 */
export function buildChatCompletionChunk(content, modelName, finishReason = 'stop', reasoningContent, options = {}) {
    const delta = {};
    if (options?.role) {
        delta.role = options.role;
    }
    if (content !== undefined && !options?.omitContent) {
        delta.content = content;
    }
    if (reasoningContent) {
        delta.reasoning_content = reasoningContent;
    }
    if (Array.isArray(options?.toolCalls) && options.toolCalls.length > 0) {
        delta.tool_calls = options.toolCalls;
    }

    return {
        id: options?.id || ('chatcmpl-' + Date.now()),
        object: 'chat.completion.chunk',
        created: options?.created || Math.floor(Date.now() / 1000),
        model: modelName || 'default-model',
        choices: [{
            index: 0,
            delta,
            finish_reason: finishReason
        }]
    };
}

/**
 * 以标准 OpenAI / DeepSeek SSE 多分片协议输出纯文本与思维链响应：
 * 1. 若含 reasoningContent，先独立发出 `delta: { role: "assistant", reasoning_content }`（`finish_reason: null`，不含 `content`）；
 * 2. 再发出 `delta: { content }`（`finish_reason: null`）；
 * 3. 最后发出空 delta 的 `finish_reason: "stop"` 终结块与 `data: [DONE]`；
 * 彻底避免把 `reasoning_content`、`content` 与 `finish_reason: "stop"` 挤在同一帧导致 CLIProxyAPI / Cherry Studio 等客户端忽略思维链。
 * @param {import('http').ServerResponse} res
 * @param {object} params
 * @param {string} [params.id]
 * @param {number} [params.created]
 * @param {string} [params.modelName]
 * @param {string} [params.content='']
 * @param {string|null} [params.reasoningContent=null]
 */
export function sendTextSse(res, {
    id,
    created,
    modelName,
    content = '',
    reasoningContent = null
}) {
    if (!isResponseWritable(res)) return;
    const chunkId = id || ('chatcmpl-' + Date.now());
    const chunkCreated = created || Math.floor(Date.now() / 1000);
    let roleSent = false;

    if (reasoningContent) {
        roleSent = true;
        sendSse(res, buildChatCompletionChunk(undefined, modelName, null, reasoningContent, {
            id: chunkId,
            created: chunkCreated,
            omitContent: true,
            role: 'assistant'
        }));
    }

    const contentOpts = {
        id: chunkId,
        created: chunkCreated,
        ...(roleSent ? {} : { role: 'assistant' })
    };
    roleSent = true;
    sendSse(res, buildChatCompletionChunk(content ?? '', modelName, null, null, contentOpts));

    sendSse(res, buildChatCompletionChunk(undefined, modelName, 'stop', null, {
        id: chunkId,
        created: chunkCreated,
        omitContent: true
    }));
    sendSseDone(res);
}

/**
 * 以标准 OpenAI SSE 格式输出 tool_calls 响应序列
 * @param {import('http').ServerResponse} res - HTTP 响应对象
 * @param {object} params
 * @param {string} [params.id]
 * @param {number} [params.created]
 * @param {string} [params.modelName]
 * @param {string|null} [params.content] - 工具调用前的引导正文（可选）
 * @param {string|null} [params.reasoningContent] - 思考过程（可选）
 * @param {Array<object>} params.toolCalls - 标准 OpenAI tool_calls 数组
 * @param {boolean} [params.skipRoleChunk=false] - 流式阶段已发过 role 首包时置 true
 * @param {boolean} [params.skipContent=false] - 流式阶段已透传正文时置 true
 * @param {boolean} [params.skipReasoning=false] - 流式阶段已透传思考块时置 true
 */
export function sendToolCallSse(res, {
    id,
    created,
    modelName,
    content = null,
    reasoningContent = null,
    toolCalls = [],
    skipRoleChunk = false,
    skipContent = false,
    skipReasoning = false
}) {
    if (!isResponseWritable(res)) return;
    const chunkId = id || ('chatcmpl-' + Date.now());
    const chunkCreated = created || Math.floor(Date.now() / 1000);
    let roleSent = skipRoleChunk;

    const sendRoleIfNeeded = () => {
        if (roleSent) return;
        roleSent = true;
        sendSse(res, buildChatCompletionChunk('', modelName, null, null, {
            id: chunkId,
            created: chunkCreated,
            role: 'assistant'
        }));
    };

    if (reasoningContent && !skipReasoning) {
        const chunkOpts = {
            id: chunkId,
            created: chunkCreated,
            omitContent: true,
            ...(roleSent ? {} : { role: 'assistant' })
        };
        roleSent = true;
        sendSse(res, buildChatCompletionChunk(undefined, modelName, null, reasoningContent, chunkOpts));
    }

    if (content && !skipContent) {
        const chunkOpts = {
            id: chunkId,
            created: chunkCreated,
            ...(roleSent ? {} : { role: 'assistant' })
        };
        roleSent = true;
        sendSse(res, buildChatCompletionChunk(content, modelName, null, null, chunkOpts));
    }

    sendRoleIfNeeded();

    for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i];
        const fnName = tc?.function?.name || '';
        const fnArgs = typeof tc?.function?.arguments === 'string'
            ? tc.function.arguments
            : JSON.stringify(tc?.function?.arguments || {});

        // 1. 先发工具调用头（id / type / name / 空 arguments）
        sendSse(res, buildChatCompletionChunk(undefined, modelName, null, null, {
            id: chunkId,
            created: chunkCreated,
            omitContent: true,
            toolCalls: [{
                index: i,
                id: tc.id,
                type: 'function',
                function: {
                    name: fnName,
                    arguments: ''
                }
            }]
        }));

        // 2. 再发参数载荷
        if (fnArgs) {
            sendSse(res, buildChatCompletionChunk(undefined, modelName, null, null, {
                id: chunkId,
                created: chunkCreated,
                omitContent: true,
                toolCalls: [{
                    index: i,
                    function: {
                        arguments: fnArgs
                    }
                }]
            }));
        }
    }

    // 3. 发送 finish_reason: "tool_calls" 终结块 + [DONE]
    sendSse(res, buildChatCompletionChunk(undefined, modelName, 'tool_calls', null, {
        id: chunkId,
        created: chunkCreated,
        omitContent: true
    }));
    sendSseDone(res);
}

/**
 * 创建带流式防泄漏/防抢答状态机的 SSE 输出控制器（仅工具调用流水线使用）
 * - 支持逐块真流式适配器：正文实时透传，检测到 `<bridge_call>` / `<tool_call>` 前缀立即暂停并缓冲，
 *   闭合后检测到伪造 `<bridge_result>` / `<tool_result>` 或多余复读立即截断；
 * - 支持非流式整段返回适配器：在整段校验/清洗完毕后统一按 OpenAI 标准 SSE 输出。
 *
 * @param {import('http').ServerResponse} res
 * @param {object} options
 * @param {string} [options.modelName]
 * @param {{mode: string, name?: string}} [options.toolChoice]
 * @param {Function} [options.onFirstChunk] - 首次写出业务 SSE 数据块时回调（用于停止心跳）
 * @param {Function} [options.onAbortStream] - 防抢答截断回调
 * @param {AbortSignal|null} [options.signal] - 客户端取消信号
 */
export function createToolSseStreamController(res, options = {}) {
    const {
        modelName,
        toolChoice = { mode: 'auto' },
        onFirstChunk = null,
        onAbortStream = null,
        signal = null
    } = options;

    const canWrite = () => isResponseWritable(res) && !signal?.aborted;

    const streamId = 'chatcmpl-' + Date.now();
    const created = Math.floor(Date.now() / 1000);

    let roleSent = false;
    let firstChunkNotified = false;
    let receivedAnyDelta = false;
    let emittedReasoning = '';

    const notifyFirstChunk = () => {
        if (!firstChunkNotified) {
            firstChunkNotified = true;
            if (typeof onFirstChunk === 'function') {
                onFirstChunk();
            }
        }
    };

    const filter = createToolStreamFilter({
        toolChoice,
        onTextDelta: (safeText) => {
            if (!safeText || !canWrite()) return;
            notifyFirstChunk();
            const chunkOpts = {
                id: streamId,
                created,
                ...(roleSent ? {} : { role: 'assistant' })
            };
            roleSent = true;
            sendSse(res, buildChatCompletionChunk(safeText, modelName, null, null, chunkOpts));
        },
        onAbortStream
    });

    return {
        streamId,
        created,

        /**
         * 推送思考块增量（与工具解析器严格隔离，直接透传 reasoning_content）
         * @param {string} chunk
         */
        pushReasoningDelta(chunk) {
            if (!chunk || typeof chunk !== 'string' || !canWrite()) return;
            receivedAnyDelta = true;
            emittedReasoning += chunk;
            notifyFirstChunk();
            const chunkOpts = {
                id: streamId,
                created,
                omitContent: true,
                ...(roleSent ? {} : { role: 'assistant' })
            };
            roleSent = true;
            sendSse(res, buildChatCompletionChunk(undefined, modelName, null, chunk, chunkOpts));
        },

        /**
         * 推送正文增量（经状态机防泄漏/防抢答过滤）
         * @param {string} chunk
         */
        pushContentDelta(chunk) {
            if (!chunk || typeof chunk !== 'string') return;
            receivedAnyDelta = true;
            filter.push(chunk);
        },

        /**
         * 适配器是否真实推送过流式分片
         * @returns {boolean}
         */
        hasReceivedStreamDelta() {
            return receivedAnyDelta;
        },

        /**
         * 结束上游流采集并汇总缓冲结果
         */
        finishStream() {
            const summary = filter.finish();
            return {
                ...summary,
                hasStreamed: receivedAnyDelta,
                roleSent,
                emittedReasoning,
                streamId,
                created
            };
        },

        /**
         * 以标准 OpenAI tool_calls SSE 完成响应
         */
        completeWithToolCalls({ content = null, reasoningContent = null, toolCalls = [] }) {
            if (!canWrite()) return;
            notifyFirstChunk();
            const alreadyEmittedText = filter.getEmittedText();
            // 如果流式阶段已经透传了引导正文，不再重复发送 content
            const skipContent = alreadyEmittedText.length > 0;
            const skipReasoning = emittedReasoning.length > 0;

            sendToolCallSse(res, {
                id: streamId,
                created,
                modelName,
                content,
                reasoningContent,
                toolCalls,
                skipRoleChunk: roleSent,
                skipContent,
                skipReasoning
            });
        },

        /**
         * 以纯文本（或安全降级正文）SSE 完成响应
         */
        completeWithPlainText({ content = '', reasoningContent = null }) {
            if (!canWrite()) return;
            notifyFirstChunk();
            const alreadyEmittedText = filter.getEmittedText();
            const skipReasoning = emittedReasoning.length > 0;

            if (reasoningContent && !skipReasoning) {
                const opts = {
                    id: streamId,
                    created,
                    omitContent: true,
                    ...(roleSent ? {} : { role: 'assistant' })
                };
                roleSent = true;
                sendSse(res, buildChatCompletionChunk(undefined, modelName, null, reasoningContent, opts));
            }

            if (alreadyEmittedText.length > 0) {
                // 流式阶段已透传过部分/全部正文，仅补发尚未发出的残余（如无残余则发空 stop 终结块）
                let remaining = '';
                if (content && content.startsWith(alreadyEmittedText)) {
                    remaining = content.slice(alreadyEmittedText.length);
                }
                if (remaining) {
                    sendSse(res, buildChatCompletionChunk(remaining, modelName, null, null, {
                        id: streamId,
                        created
                    }));
                }
                sendSse(res, buildChatCompletionChunk(undefined, modelName, 'stop', null, {
                    id: streamId,
                    created,
                    omitContent: true
                }));
                sendSseDone(res);
                return;
            }

            // 整段返回或 HOLD_ALL 模式：按标准 SSE 分发正文 + 终结块
            const opts = {
                id: streamId,
                created,
                ...(roleSent ? {} : { role: 'assistant' })
            };
            roleSent = true;
            sendSse(res, buildChatCompletionChunk(content, modelName, null, null, opts));
            sendSse(res, buildChatCompletionChunk(undefined, modelName, 'stop', null, {
                id: streamId,
                created,
                omitContent: true
            }));
            sendSseDone(res);
        }
    };
}
