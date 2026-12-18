/**
 * @fileoverview 任务队列管理模块
 * @description 负责请求队列、并发控制和心跳机制，适配 Pool 模式架构
 */

import { logger } from '../utils/logger.js';
import {
    sendJson,
    sendSse,
    sendSseDone,
    sendTextSse,
    sendHeartbeat,
    sendApiError,
    isResponseWritable,
    buildChatCompletion,
    buildChatCompletionChunk,
    createToolSseStreamController
} from './respond.js';
import { ERROR_CODES } from './errors.js';
import {
    CLIENT_ABORTED_CODE,
    CLIENT_ABORTED_MESSAGE,
    isClientAbortError,
    isClientAbortResult
} from '../utils/abort.js';
import { incrementSuccess, incrementFailed } from '../utils/stats.js';
import { createRecord, updateRecord, processResponseMedia } from '../utils/history.js';
import { runToolCallingPipeline } from './tools/index.js';

/**
 * @typedef {object} TaskContext
 * @property {import('http').IncomingMessage} req - HTTP 请求对象
 * @property {import('http').ServerResponse} res - HTTP 响应对象
 * @property {string} prompt - 用户提示词
 * @property {string[]} imagePaths - 图片路径列表
 * @property {string|null} modelId - 模型 ID
 * @property {string|null} modelName - 模型名称
 * @property {string} id - 请求唯一标识
 * @property {boolean} isStreaming - 是否流式请求
 */

/**
 * @typedef {object} QueueConfig
 * @property {number} maxConcurrent - 最大并发数
 * @property {number} maxQueueSize - 最大队列大小
 * @property {string} keepaliveMode - 心跳模式 ('comment' | 'content')
 */

/**
 * @typedef {object} PoolContext
 * @property {import('../backend/pool.js').PoolManager} poolManager - Pool 管理器
 * @property {object} config - 配置对象
 */

/**
 * 创建任务队列管理器
 * @param {QueueConfig} queueConfig - 队列配置
 * @param {object} callbacks - 回调函数
 * @param {Function} callbacks.initBrowser - 初始化 Pool 函数
 * @param {Function} callbacks.generate - 生成图片函数
 * @param {object} callbacks.config - 配置对象
 * @param {Function} [callbacks.navigateToMonitor] - 监控导航函数
 * @param {Function} [callbacks.getCookies] - 获取 Cookies 函数
 * @returns {object} 队列管理器
 */
export function createQueueManager(queueConfig, callbacks) {
    const { maxConcurrent, queueBuffer, keepaliveMode } = queueConfig;
    const {
        initBrowser,
        generate,
        config,
        navigateToMonitor,
        getCookies,
        historyHooks = null
    } = callbacks;
    const createHistoryRecord = historyHooks?.createRecord || createRecord;
    const updateHistoryRecord = historyHooks?.updateRecord || updateRecord;

    // 计算有效队列大小：0 表示不限制，否则为 maxConcurrent + buffer
    const effectiveQueueSize = queueBuffer === 0 ? Infinity : (maxConcurrent + queueBuffer);

    /** @type {TaskContext[]} */
    const queue = [];

    /** @type {TaskContext[]} */
    const processingTasks = [];  // 跟踪正在处理的任务

    /** @type {number} */
    let processingCount = 0;

    /** @type {PoolContext|null} */
    let poolContext = null;

    /**
     * 清理任务临时文件与生命周期监听（幂等，最多执行一次）
     * @param {TaskContext} task - 任务上下文
     */
    async function cleanupTask(task) {
        if (!task || task._cleanedUp) return;
        task._cleanedUp = true;

        if (task.signal && task._onAbort) {
            task.signal.removeEventListener('abort', task._onAbort);
            task._onAbort = null;
        }
        if (typeof task.onLifecycleCleanup === 'function') {
            try {
                task.onLifecycleCleanup();
            } catch {
                // ignore
            }
        }
        if (task.imagePaths && task.imagePaths.length > 0) {
            const fs = await import('fs/promises');
            for (const p of task.imagePaths) {
                try {
                    await fs.unlink(p);
                } catch (e) {
                    logger.debug('服务器', `临时文件清理失败: ${p}`);
                }
            }
        }
    }

    /**
     * 幂等写入已创建历史记录的终态（确保每条任务记录终态只落库一次）
     */
    function finalizeHistoryOnce(task, updates) {
        if (!task || !task._recordCreated || task._recordFinalized) return;
        task._recordFinalized = true;
        try {
            updateHistoryRecord(task.id, updates);
        } catch (e) {
            logger.debug('服务器', `更新历史记录失败: ${e.message}`);
        }
    }

    /**
     * 处理单个任务
     * @param {TaskContext} task - 任务上下文
     */
    async function processTask(task) {
        const {
            res,
            prompt,
            imagePaths,
            modelId,
            modelName,
            id,
            isStreaming,
            reasoning,
            toolContext,
            disableWebTools,
            signal = null
        } = task;
        const startTime = Date.now();
        const isAborted = () => Boolean(signal?.aborted) || !isResponseWritable(res);

        // 出队后、启动生成前再次确认客户端未取消
        if (isAborted()) {
            logger.info('服务器', '[队列] 任务出队后检测到客户端已取消，跳过执行', { id });
            return;
        }

        logger.info('服务器', '[队列] 开始处理任务', { id, remaining: queue.length });

        // 创建历史记录
        try {
            createHistoryRecord({
                id,
                modelId,
                modelName,
                prompt,
                inputImages: imagePaths,
                isStreaming,
                status: 'pending'
            });
            task._recordCreated = true;
        } catch (e) {
            logger.debug('服务器', `创建历史记录失败: ${e.message}`);
        }

        // 启动心跳（流式请求）
        let heartbeatInterval = null;
        const stopHeartbeat = () => {
            if (heartbeatInterval) {
                clearInterval(heartbeatInterval);
                heartbeatInterval = null;
            }
        };
        task._stopHeartbeat = stopHeartbeat;

        const handleClientAborted = async () => {
            stopHeartbeat();
            logger.info('服务器', '[队列] 客户端已取消请求，终止响应写出并更新历史终态', { id });
            finalizeHistoryOnce(task, {
                status: 'failed',
                errorMessage: `${CLIENT_ABORTED_CODE}: ${CLIENT_ABORTED_MESSAGE}`,
                durationMs: Date.now() - startTime
            });
        };

        if (isStreaming && !isAborted()) {
            heartbeatInterval = setInterval(() => {
                if (isAborted()) {
                    stopHeartbeat();
                    return;
                }
                sendHeartbeat(res, keepaliveMode, modelName);
            }, 3000);
        }

        try {
            if (isAborted()) {
                await handleClientAborted();
                return;
            }

            // 确保 Pool 已初始化
            if (!poolContext) {
                poolContext = await initBrowser(config);
            }

            if (isAborted()) {
                await handleClientAborted();
                return;
            }

            // ============================================================
            // 工具调用专用流水线（仅当请求携带 tools[] / functions[] 且为文本模型时触发）
            // 普通聊天与生图/生视频请求完全走下方原有逻辑，零影响。
            // ============================================================
            if (toolContext) {
                const streamController = isStreaming
                    ? createToolSseStreamController(res, {
                        modelName,
                        toolChoice: toolContext.toolChoice,
                        signal,
                        onFirstChunk: stopHeartbeat,
                        onAbortStream: (reason) => {
                            logger.info('工具调用', '[ToolCall] stream_truncated_fabrication', { id, reason });
                        }
                    })
                    : null;

                const allowNativeToolRecovery = toolContext.toolChoice?.mode !== 'none';
                const generateMeta = {
                    id,
                    reasoning,
                    disableWebTools: !!disableWebTools,
                    allowNativeToolRecovery,
                    signal
                };

                if (streamController) {
                    generateMeta.onDelta = (delta) => {
                        if (isAborted()) return;
                        if (delta?.reasoning) {
                            streamController.pushReasoningDelta(delta.reasoning);
                        }
                        if (delta?.content) {
                            streamController.pushContentDelta(delta.content);
                        }
                    };
                }

                const result = await generate(poolContext, prompt, imagePaths, modelId, generateMeta);

                if (isAborted() || isClientAbortResult(result, signal)) {
                    await handleClientAborted();
                    return;
                }

                if (result.error) {
                    stopHeartbeat();
                    await incrementFailed();
                    finalizeHistoryOnce(task, {
                        status: 'failed',
                        errorMessage: result.error,
                        durationMs: Date.now() - startTime
                    });
                    sendApiError(res, {
                        code: ERROR_CODES.GENERATION_FAILED,
                        message: result.error,
                        status: result.retryable ? 503 : 502,
                        isStreaming
                    });
                    return;
                }

                // 若上游适配器推送过真流式增量，汇总状态机缓冲结果；否则直接使用整段 result
                let initialResult = result;
                if (streamController && streamController.hasReceivedStreamDelta()) {
                    const streamSummary = streamController.finishStream();
                    initialResult = {
                        ...result,
                        text: streamSummary.fullText || result.text || '',
                        reasoning: result.reasoning || streamSummary.emittedReasoning || null
                    };
                }

                // 执行快慢双通道 + 静默纠错重试闭环（心跳在非流式整段/静默重试期间保持保活）
                const pipelineResult = await runToolCallingPipeline({
                    initialResult,
                    toolContext,
                    toolConfig: config?.tool_calling,
                    signal,
                    retryGenerate: async (retryPrompt, attempt) => {
                        return await generate(poolContext, retryPrompt, imagePaths, modelId, {
                            id,
                            reasoning,
                            disableWebTools: !!disableWebTools,
                            allowNativeToolRecovery,
                            silentRetryAttempt: attempt,
                            signal
                        });
                    },
                    meta: { id, modelId, modelName }
                });

                if (isAborted() || pipelineResult?.mode === 'aborted') {
                    await handleClientAborted();
                    return;
                }

                if (pipelineResult.mode === 'error') {
                    stopHeartbeat();
                    await incrementFailed();
                    const errMsg = pipelineResult.error || '工具调用生成结果为空';
                    finalizeHistoryOnce(task, {
                        status: 'failed',
                        errorMessage: errMsg,
                        reasoningContent: pipelineResult.reasoning || null,
                        durationMs: Date.now() - startTime
                    });
                    sendApiError(res, {
                        code: ERROR_CODES.GENERATION_FAILED,
                        message: errMsg,
                        status: 502,
                        isStreaming
                    });
                    return;
                }

                stopHeartbeat();
                await incrementSuccess();

                const historyText = pipelineResult.mode === 'tool_calls'
                    ? JSON.stringify({
                        content: pipelineResult.content,
                        tool_calls: pipelineResult.toolCalls
                    })
                    : (pipelineResult.content || '');

                finalizeHistoryOnce(task, {
                    status: 'success',
                    responseText: historyText,
                    reasoningContent: pipelineResult.reasoning || null,
                    responseMedia: [],
                    durationMs: Date.now() - startTime
                });

                if (isStreaming) {
                    if (pipelineResult.mode === 'tool_calls') {
                        streamController.completeWithToolCalls({
                            content: pipelineResult.content,
                            reasoningContent: pipelineResult.reasoning,
                            toolCalls: pipelineResult.toolCalls
                        });
                    } else {
                        streamController.completeWithPlainText({
                            content: pipelineResult.content || '',
                            reasoningContent: pipelineResult.reasoning
                        });
                    }
                    logger.info('服务器', '流式工具调用响应已结束', { id, mode: pipelineResult.mode, path: pipelineResult.path });
                } else {
                    const response = pipelineResult.mode === 'tool_calls'
                        ? buildChatCompletion(pipelineResult.content, modelName, pipelineResult.reasoning, {
                            toolCalls: pipelineResult.toolCalls
                        })
                        : buildChatCompletion(pipelineResult.content || '', modelName, pipelineResult.reasoning);
                    sendJson(res, 200, response);
                    logger.info('服务器', 'JSON 工具调用响应已发送', { id, mode: pipelineResult.mode, path: pipelineResult.path });
                }
                return;
            }

            // 调用核心生图/普通对话逻辑 (通过 Pool 分发，透传 signal)
            const result = await generate(poolContext, prompt, imagePaths, modelId, { id, reasoning, signal });

            // 清除心跳
            stopHeartbeat();

            if (isAborted() || isClientAbortResult(result, signal)) {
                await handleClientAborted();
                return;
            }

            // 处理结果
            if (result.error) {
                // 生成失败：记录统计和历史
                await incrementFailed();
                finalizeHistoryOnce(task, {
                    status: 'failed',
                    errorMessage: result.error,
                    durationMs: Date.now() - startTime
                });
                sendApiError(res, {
                    code: ERROR_CODES.GENERATION_FAILED,
                    message: result.error,
                    status: result.retryable ? 503 : 502,
                    isStreaming
                });
                return;
            }

            // 生成成功
            let finalContent = '';
            let reasoningContent = null;  // 思考过程内容
            let historyResponseText = '';  // 历史记录中存储的文本（不含 base64）

            if (result.image) {
                // 判断是否开启 Markdown 格式
                const imageMarkdown = config?.server?.imageMarkdown || false;
                if (imageMarkdown) {
                    finalContent = `![generated](${result.image})`;
                } else {
                    finalContent = result.image;
                }
                // 历史记录只存原始 URL，不存 base64
                historyResponseText = result.imageUrl || '';
            } else {
                finalContent = result.text || '生成失败';
                historyResponseText = result.text || '';
            }

            // 提取思考过程（如果有）
            if (result.reasoning) {
                reasoningContent = result.reasoning;
            }

            logger.info('服务器', '结果已准备就绪', { id });
            await incrementSuccess();

            // 更新历史记录（异步处理媒体，不阻塞响应）
            processResponseMedia(result, id).then(responseMedia => {
                finalizeHistoryOnce(task, {
                    status: 'success',
                    responseText: historyResponseText,
                    reasoningContent,
                    responseMedia,
                    durationMs: Date.now() - startTime
                });
            }).catch(e => {
                logger.debug('服务器', `处理响应媒体失败: ${e.message}`);
            });

            // 发送成功响应
            logger.info('服务器', '准备发送响应...', { id, isStreaming, contentLength: finalContent.length, hasReasoning: !!reasoningContent });
            if (isStreaming) {
                sendTextSse(res, {
                    modelName,
                    content: finalContent,
                    reasoningContent
                });
                logger.info('服务器', '流式响应已结束', { id });
            } else {
                const response = buildChatCompletion(finalContent, modelName, reasoningContent);
                sendJson(res, 200, response);
                logger.info('服务器', 'JSON 响应已发送', { id });
            }

        } catch (err) {
            // 清除心跳
            stopHeartbeat();

            if (isClientAbortError(err, signal) || isAborted()) {
                await handleClientAborted();
                return;
            }

            // 记录失败统计和历史
            await incrementFailed();
            finalizeHistoryOnce(task, {
                status: 'failed',
                errorMessage: err.message,
                durationMs: Date.now() - startTime
            });
            logger.error('服务器', '任务处理失败', { id, error: err.message });
            sendApiError(res, {
                code: ERROR_CODES.INTERNAL_ERROR,
                message: err.message,
                isStreaming
            });
        } finally {
            stopHeartbeat();
            task._stopHeartbeat = null;
        }
    }

    /**
     * 处理队列中的任务
     */
    async function processQueue() {
        while (processingCount < maxConcurrent && queue.length > 0) {
            // 取出下一个任务（跳过已取消任务，不占用并发槽位）
            const task = queue.shift();
            if (!task || task._state === 'cancelled_queued' || task.signal?.aborted) {
                await cleanupTask(task);
                continue;
            }

            task._state = 'running';
            processingCount++;
            processingTasks.push(task);  // 添加到处理中列表

            // 异步执行当前槽位任务；单个统一 finally 保证计数与清理幂等
            (async () => {
                try {
                    await processTask(task);
                } finally {
                    task._state = 'finished';
                    const idx = processingTasks.indexOf(task);
                    if (idx !== -1) processingTasks.splice(idx, 1);
                    await cleanupTask(task);
                    processingCount--;
                    processQueue();
                }
            })();
        }

        // 队列空闲时，触发监控跳转
        if (processingCount === 0 && queue.length === 0 && navigateToMonitor) {
            navigateToMonitor().catch(() => { });
        }
    }

    /**
     * 添加任务到队列
     * @param {TaskContext} task - 任务上下文
     */
    function addTask(task) {
        task._state = 'queued';
        task._recordCreated = false;
        task._recordFinalized = false;
        task._cleanedUp = false;

        if (task.signal?.aborted) {
            task._state = 'cancelled_queued';
            logger.info('服务器', '[队列] 入队时检测到客户端已取消，直接清理跳过', { id: task.id });
            cleanupTask(task).catch(() => { });
            return;
        }

        if (task.signal) {
            const onAbort = () => {
                if (task._state === 'queued') {
                    task._state = 'cancelled_queued';
                    const idx = queue.indexOf(task);
                    if (idx !== -1) {
                        queue.splice(idx, 1);
                    }
                    logger.info('服务器', '[队列] 排队中的任务已被客户端取消并立即移出队列', { id: task.id, remaining: queue.length });
                    cleanupTask(task).catch(() => { });
                    return;
                }
                if (task._state === 'running') {
                    if (typeof task._stopHeartbeat === 'function') {
                        task._stopHeartbeat();
                    }
                    logger.info('服务器', '[队列] 运行中的任务收到客户端取消信号，已停止心跳并通知下游中止', { id: task.id });
                }
            };
            task._onAbort = onAbort;
            task.signal.addEventListener('abort', onAbort, { once: true });
        }

        queue.push(task);
        processQueue();
    }

    /**
     * 获取当前队列状态
     * @returns {{queueLength: number, processing: number, total: number}}
     */
    function getStatus() {
        return {
            queueLength: queue.length,
            processing: processingCount,
            total: processingCount + queue.length
        };
    }

    /**
     * 获取详细队列状态（包含任务列表）
     * @returns {{processing: object[], waiting: object[]}}
     */
    function getDetailedStatus() {
        return {
            processing: processingTasks.map(t => ({
                id: t.id,
                model: t.modelName || t.modelId,
                isStreaming: t.isStreaming
            })),
            waiting: queue.map(t => ({
                id: t.id,
                model: t.modelName || t.modelId,
                isStreaming: t.isStreaming
            }))
        };
    }

    /**
     * 检查是否可以接受新请求（非流式）
     * @returns {boolean}
     */
    function canAcceptNonStreaming() {
        return processingCount + queue.length < effectiveQueueSize;
    }

    /**
     * 初始化 Pool
     * @returns {Promise<PoolContext>}
     */
    async function initializePool() {
        poolContext = await initBrowser(config);
        // 初始化完成后，触发首次监控跳转
        if (navigateToMonitor) {
            navigateToMonitor().catch(() => { });
        }
        return poolContext;
    }

    /**
     * 获取 Pool 上下文
     * @returns {PoolContext|null}
     */
    function getPoolContext() {
        return poolContext;
    }

    /**
     * 获取指定 Worker 的 Cookies (代理到后端)
     * @param {string} [workerName] - Worker 名称
     * @param {string} [domain] - 域名
     * @returns {Promise<{worker: string, cookies: object[]}>}
     */
    async function getWorkerCookies(workerName, domain) {
        if (!getCookies) {
            throw new Error('getCookies 回调未注册');
        }
        return await getCookies(workerName, domain);
    }

    return {
        addTask,
        getStatus,
        getDetailedStatus,
        canAcceptNonStreaming,
        initializePool,
        getPoolContext,
        getWorkerCookies
    };
}
