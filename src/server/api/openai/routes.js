/**
 * @fileoverview OpenAI 兼容 API 路由
 * @description 处理 /v1 路径下的所有 API 请求
 */

import fs from 'fs/promises';
import crypto from 'crypto';
import { logger } from '../../../utils/logger.js';
import { createClientAbortError, isClientAbortError } from '../../../utils/abort.js';
import { ERROR_CODES } from '../../errors.js';
import { sendJson, sendApiError, isResponseWritable } from '../../respond.js';
import { parseRequest } from './parse.js';

/**
 * 创建 OpenAI API 路由处理器
 * @param {object} context - 路由上下文
 * @returns {Function} 路由处理函数
 */
export function createOpenAIRouter(context) {
    const {
        backendName,
        getModels,
        refreshModels,
        getImagePolicy,
        getModelType,
        tempDir,
        imageLimit,
        queueManager,
        config,
        fetchImpl
    } = context;

    /**
     * 处理 GET /v1/models（支持按 TTL 自动刷新及 ?refresh=1 强制刷新）
     */
    async function handleModels(res, parsedUrl) {
        if (typeof refreshModels === 'function') {
            const refreshParam = parsedUrl?.searchParams?.get('refresh');
            const force = refreshParam === '1' || refreshParam === 'true';
            try {
                await refreshModels({ force });
            } catch (err) {
                logger.debug('服务器', `动态刷新模型目录失败（将沿用现有有效目录）: ${err.message}`);
            }
        }
        const models = getModels();
        sendJson(res, 200, models);
    }

    /**
     * 处理 GET /v1/cookies
     */
    async function handleCookies(res, requestId, workerName, domain) {
        const poolContext = queueManager.getPoolContext();

        if (!poolContext?.poolManager) {
            sendApiError(res, { code: ERROR_CODES.BROWSER_NOT_INITIALIZED });
            return;
        }

        try {
            const result = await queueManager.getWorkerCookies(workerName, domain);
            sendJson(res, 200, {
                worker: result.worker,
                cookies: result.cookies
            });
        } catch (err) {
            logger.error('服务器', '获取 Cookies 失败', { id: requestId, error: err.message });

            if (err.message.includes('Worker 不存在') || err.message.includes('Worker not found')) {
                sendApiError(res, {
                    code: ERROR_CODES.INVALID_MODEL,
                    message: err.message
                });
            } else {
                sendApiError(res, {
                    code: ERROR_CODES.INTERNAL_ERROR,
                    message: err.message
                });
            }
        }
    }

    async function cleanupTempImages(paths) {
        if (!Array.isArray(paths) || paths.length === 0) return;
        for (const p of paths) {
            try {
                await fs.unlink(p);
            } catch {
                // ignore cleanup errors
            }
        }
    }

    /**
     * 处理 POST /v1/chat/completions
     */
    async function handleChatCompletions(req, res, requestId) {
        const controller = new AbortController();
        const { signal } = controller;
        let isStreaming = false;
        let sseHeadersSent = false;
        let handedOffToQueue = false;
        let listenersCleaned = false;

        const abortClient = () => {
            if (!signal.aborted) {
                controller.abort(createClientAbortError());
            }
        };

        // Node.js 18+ 在读完 POST body 后会自然触发 req 'close'，严禁以 req.on('close') 判定取消；
        // 仅使用 req 'aborted' 与 res 'close'（且 !res.writableEnded）精确识别客户端提前断开。
        const onResClose = () => {
            if (!res.writableEnded) {
                abortClient();
            }
        };

        const cleanupListeners = () => {
            if (listenersCleaned) return;
            listenersCleaned = true;
            if (typeof req.off === 'function') req.off('aborted', abortClient);
            else if (typeof req.removeListener === 'function') req.removeListener('aborted', abortClient);
            if (typeof res.off === 'function') res.off('close', onResClose);
            else if (typeof res.removeListener === 'function') res.removeListener('close', onResClose);
        };

        if (typeof req.once === 'function') {
            req.once('aborted', abortClient);
        }
        if (typeof res.once === 'function') {
            res.once('close', onResClose);
        }

        try {
            const chunks = [];
            for await (const chunk of req) {
                if (signal.aborted) return;
                chunks.push(chunk);
            }

            if (signal.aborted || !isResponseWritable(res)) {
                logger.info('服务器', '客户端在读取请求体期间已断开，放弃处理', { id: requestId });
                return;
            }

            const body = Buffer.concat(chunks).toString();
            const data = JSON.parse(body);
            isStreaming = data.stream === true;

            // 限流检查
            if (!isStreaming && !queueManager.canAcceptNonStreaming()) {
                const status = queueManager.getStatus();
                logger.warn('服务器', '非流式请求被拒绝 (队列已满)', { id: requestId, queueSize: status.total });
                sendApiError(res, {
                    code: ERROR_CODES.SERVER_BUSY,
                    message: `服务器繁忙（队列: ${status.total}/${queueManager.maxQueueSize}）。请使用流式模式 (stream: true) 或稍后重试。`
                });
                return;
            }

            if (signal.aborted || !isResponseWritable(res)) {
                logger.info('服务器', '客户端在入队前已取消请求', { id: requestId });
                return;
            }

            // 先完成请求解析与参数校验，确保无效模型/非法工具定义等前置错误返回真实 HTTP 4xx JSON，
            // 避免提前写出 HTTP 200 SSE 导致上游代理层把真实 4xx 报错吞并成不透明的 HTTP 502
            const parseResult = await parseRequest(data, {
                tempDir,
                imageLimit,
                backendName,
                getSupportedModels: getModels,
                getImagePolicy,
                getModelType,
                toolConfig: config?.tool_calling,
                fetchImpl,
                requestId,
                signal,
                logger
            });

            if (signal.aborted || !isResponseWritable(res)) {
                if (parseResult?.success && parseResult.data?.imagePaths) {
                    await cleanupTempImages(parseResult.data.imagePaths);
                }
                logger.info('服务器', '客户端在请求解析阶段已取消，未加入任务队列', { id: requestId });
                return;
            }

            if (!parseResult.success) {
                if (parseResult.error?.code === 'CLIENT_ABORTED') {
                    return;
                }
                sendApiError(res, {
                    code: parseResult.error.code,
                    message: parseResult.error.error,
                    isStreaming: sseHeadersSent
                });
                return;
            }

            // 设置 SSE 响应头（仅在参数校验通过、即将进入队列执行时开启流）
            if (isStreaming) {
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive'
                });
                sseHeadersSent = true;
            }

            const {
                prompt,
                imagePaths,
                modelId,
                modelName,
                toolContext,
                disableWebTools
            } = parseResult.data;
            const reasoning = data.reasoning === true;

            if (signal.aborted || !isResponseWritable(res)) {
                await cleanupTempImages(imagePaths);
                logger.info('服务器', '客户端在入队前已取消，已清理临时文件', { id: requestId });
                return;
            }

            logger.info('服务器', `[队列] 请求入队: ${prompt.slice(0, 100)}...`, {
                id: requestId,
                images: imagePaths.length,
                ...(toolContext ? { toolCalling: true, tools: toolContext.tools.length, disableWebTools: !!disableWebTools } : {})
            });

            // 加入队列：将取消信号与监听清理职责移交给任务生命周期管理
            handedOffToQueue = true;
            queueManager.addTask({
                req,
                res,
                prompt,
                imagePaths,
                modelId,
                modelName,
                id: requestId,
                isStreaming,
                reasoning,
                toolContext,
                disableWebTools,
                signal,
                abortController: controller,
                onLifecycleCleanup: cleanupListeners
            });

        } catch (err) {
            if (isClientAbortError(err, signal) || signal.aborted || !isResponseWritable(res)) {
                logger.info('服务器', '客户端在请求处理前已取消/断开', { id: requestId });
                return;
            }
            logger.error('服务器', '请求处理失败', { id: requestId, error: err.message });
            sendApiError(res, {
                code: ERROR_CODES.INTERNAL_ERROR,
                message: err.message,
                isStreaming: sseHeadersSent
            });
        } finally {
            if (!handedOffToQueue) {
                cleanupListeners();
            }
        }
    }

    /**
     * OpenAI API 路由处理函数
     * @param {import('http').IncomingMessage} req
     * @param {import('http').ServerResponse} res
     * @param {string} pathname - 去除 /v1 前缀后的路径
     * @param {URL} parsedUrl - 解析后的 URL 对象
     */
    return async function handleOpenAIRequest(req, res, pathname, parsedUrl) {
        const requestId = crypto.randomUUID().slice(0, 8);

        if (req.method === 'GET' && pathname === '/models') {
            await handleModels(res, parsedUrl);
        } else if (req.method === 'GET' && pathname === '/cookies') {
            const workerName = parsedUrl.searchParams.get('name');
            const domain = parsedUrl.searchParams.get('domain');
            await handleCookies(res, requestId, workerName, domain);
        } else if (req.method === 'POST' && pathname.startsWith('/chat/completions')) {
            await handleChatCompletions(req, res, requestId);
        } else {
            res.writeHead(404);
            res.end();
        }
    };
}
