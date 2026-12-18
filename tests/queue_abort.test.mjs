import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createQueueManager } from '../src/server/queue.js';
import { runToolCallingPipeline } from '../src/server/tools/pipeline.js';
import { normalizeToolDefinitions } from '../src/server/tools/schema.js';
import { CLIENT_ABORTED_CODE, createClientAbortError } from '../src/utils/abort.js';

function createMemoryHistoryHooks() {
    const created = [];
    const updates = [];
    const byId = new Map();
    return {
        createRecord(rec) {
            created.push(rec);
            byId.set(rec.id, { ...rec, updateCount: 0 });
        },
        updateRecord(id, patch) {
            updates.push({ id, patch });
            const cur = byId.get(id) || { id, updateCount: 0 };
            byId.set(id, { ...cur, ...patch, updateCount: (cur.updateCount || 0) + 1 });
        },
        getRecord: (id) => byId.get(id) || null,
        getCreated: () => created,
        getUpdates: () => updates
    };
}

function createMockRes() {
    const writes = [];
    const res = {
        writableEnded: false,
        destroyed: false,
        writable: true,
        headersSent: false,
        statusCode: 200,
        writeHead(code) {
            this.statusCode = code;
            this.headersSent = true;
        },
        write(chunk) {
            if (this.writableEnded || this.destroyed || !this.writable) {
                throw new Error('WRITE_AFTER_DISCONNECT');
            }
            writes.push(String(chunk));
            return true;
        },
        end(chunk) {
            if (chunk !== undefined) {
                this.write(chunk);
            }
            this.writableEnded = true;
            this.writable = false;
        },
        simulateDisconnect() {
            this.destroyed = true;
            this.writable = false;
        },
        getWrites: () => writes
    };
    return res;
}

test('1. 排队中任务被客户端取消：立即从队列移出、清理临时文件与监听，且绝不触发 generate', async () => {
    const tempDir = path.join(process.cwd(), '.test-cache-queue-abort-1');
    await fs.mkdir(tempDir, { recursive: true });
    const tempImg = path.join(tempDir, 'queued-temp.png');
    await fs.writeFile(tempImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    let releaseTask1 = null;
    const task1Started = new Promise((r) => { releaseTask1 = r; });
    let finishTask1 = null;
    const task1Gate = new Promise((r) => { finishTask1 = r; });
    const generatedIds = [];

    const historyHooks = createMemoryHistoryHooks();
    const queueManager = createQueueManager(
        { maxConcurrent: 1, queueBuffer: 4, keepaliveMode: 'comment' },
        {
            initBrowser: async () => ({ poolManager: {} }),
            generate: async (_ctx, _prompt, _imgs, _modelId, meta) => {
                generatedIds.push(meta.id);
                if (meta.id === 'task-1') {
                    releaseTask1();
                    await task1Gate;
                    return { text: 'TASK1_OK' };
                }
                return { text: 'UNEXPECTED' };
            },
            historyHooks,
            config: {}
        }
    );

    try {
        const res1 = createMockRes();
        const ac1 = new AbortController();
        queueManager.addTask({
            req: {},
            res: res1,
            prompt: 'first',
            imagePaths: [],
            modelId: 'glm-5.4',
            modelName: 'glm-5.4',
            id: 'task-1',
            isStreaming: false,
            signal: ac1.signal
        });

        await task1Started;

        const res2 = createMockRes();
        const ac2 = new AbortController();
        let lifecycleCleaned = 0;
        queueManager.addTask({
            req: {},
            res: res2,
            prompt: 'second queued',
            imagePaths: [tempImg],
            modelId: 'glm-5.4',
            modelName: 'glm-5.4',
            id: 'task-2-queued',
            isStreaming: false,
            signal: ac2.signal,
            onLifecycleCleanup: () => { lifecycleCleaned += 1; }
        });

        assert.equal(queueManager.getStatus().queueLength, 1);
        assert.equal(queueManager.getStatus().processing, 1);

        // 取消排队中的 task-2
        res2.simulateDisconnect();
        ac2.abort(createClientAbortError());

        // 立即移出队列
        assert.equal(queueManager.getStatus().queueLength, 0, '排队中的任务取消后必须立即移出队列');

        // 等待异步临时文件删除
        await new Promise((r) => setTimeout(r, 80));
        await assert.rejects(() => fs.stat(tempImg), '排队中取消必须清理临时图片文件');
        assert.equal(lifecycleCleaned, 1, '生命周期清理回调必须且仅执行一次');

        // 放行 task-1，验证 task-1 正常完成且 task-2 绝未被执行
        finishTask1();
        await new Promise((r) => setTimeout(r, 80));

        assert.deepEqual(generatedIds, ['task-1'], '被取消的排队任务绝不得进入 generate');
        assert.equal(queueManager.getStatus().processing, 0);
        assert.equal(queueManager.getStatus().queueLength, 0);
        assert.ok(res1.getWrites().join('').includes('TASK1_OK'));
        assert.equal(historyHooks.getRecord('task-2-queued'), null, '排队中被取消的任务不应创建或残留历史记录');
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test('2. 运行中流式任务被客户端取消：立即停止心跳、断开后零写入、历史终态幂等落库 CLIENT_ABORTED、processingCount 仅在清理后归零', async () => {
    const recordId = `abort-run-${Date.now()}`;
    const historyHooks = createMemoryHistoryHooks();

    let generateStartedResolve = null;
    const generateStarted = new Promise((r) => { generateStartedResolve = r; });
    let finishCleanupResolve = null;
    const cleanupGate = new Promise((r) => { finishCleanupResolve = r; });

    let signalAbortedInsideGenerate = false;
    let cleanupCompleted = false;

    const queueManager = createQueueManager(
        { maxConcurrent: 1, queueBuffer: 2, keepaliveMode: 'comment' },
        {
            initBrowser: async () => ({ poolManager: {} }),
            generate: async (_ctx, _prompt, _imgs, _modelId, meta) => {
                generateStartedResolve();
                await new Promise((resolve) => {
                    if (meta.signal?.aborted) return resolve();
                    meta.signal?.addEventListener('abort', resolve, { once: true });
                });
                signalAbortedInsideGenerate = true;
                // 模拟浏览器点击 Stop 的异步清理窗口
                await cleanupGate;
                cleanupCompleted = true;
                return { aborted: true, code: CLIENT_ABORTED_CODE, error: CLIENT_ABORTED_CODE, retryable: false };
            },
            historyHooks,
            config: {}
        }
    );

    const res = createMockRes();
    const ac = new AbortController();
    let lifecycleCleaned = 0;

    queueManager.addTask({
        req: {},
        res,
        prompt: 'long streaming task',
        imagePaths: [],
        modelId: 'glm-5.4',
        modelName: 'glm-5.4',
        id: recordId,
        isStreaming: true,
        signal: ac.signal,
        onLifecycleCleanup: () => { lifecycleCleaned += 1; }
    });

    await generateStarted;
    assert.equal(queueManager.getStatus().processing, 1);

    // 客户端断开并取消
    res.simulateDisconnect();
    ac.abort(createClientAbortError());

    // 等信号到达 generate
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(signalAbortedInsideGenerate, true, '运行中取消必须立即传播至 generate');
    // 浏览器清理未结束前，processingCount 仍应保持 1（防止早释放并发槽）
    assert.equal(queueManager.getStatus().processing, 1, '浏览器清理完成前不得提前递减 processingCount');
    assert.equal(cleanupCompleted, false);

    const writesAtAbort = res.getWrites().length;
    // 放行浏览器清理
    finishCleanupResolve();
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(cleanupCompleted, true);
    assert.equal(queueManager.getStatus().processing, 0, '清理完成后 processingCount 必须归零');
    assert.equal(lifecycleCleaned, 1);
    assert.equal(res.getWrites().length, writesAtAbort, '断开后绝不得再写入任何心跳、错误或 [DONE]');

    const detail = historyHooks.getRecord(recordId);
    assert.ok(detail, '已创建的历史记录应存在');
    assert.equal(detail.status, 'failed', '取消终态应保持在合法枚举 failed');
    assert.equal(detail.updateCount, 1, '历史记录终态必须严格幂等、仅更新一次');
    assert.ok(
        typeof detail.errorMessage === 'string' && detail.errorMessage.includes(CLIENT_ABORTED_CODE),
        `历史记录 errorMessage 必须包含 ${CLIENT_ABORTED_CODE}，实际: ${detail.errorMessage}`
    );
});

test('3. 工具调用流水线取消：首轮或小模型清洗期间取消立即中止，零 fallbackCleaner/silent_retry 后续调用', async () => {
    const { tools } = normalizeToolDefinitions({
        tools: [{
            type: 'function',
            function: {
                name: 'read_file',
                description: 'Read a file',
                parameters: {
                    type: 'object',
                    properties: { path: { type: 'string' } },
                    required: ['path']
                }
            }
        }]
    });

    // 3a. 首轮主模型返回畸形内容，但 signal 在首轮生成后立即取消 -> 绝不进入 fallbackCleaner 与 silent_retry
    {
        const ac = new AbortController();
        let cleanerCalls = 0;
        let retryCalls = 0;

        const result = await runToolCallingPipeline({
            initialResult: { text: '<bridge_call><name>read_file</name>' }, // 残缺 XML，正常会走 cleaner + retry
            toolContext: {
                tools,
                toolChoice: { mode: 'required' },
                parallelToolCalls: true,
                prompt: 'read a.txt'
            },
            toolConfig: {
                fallback_cleaner: {
                    enabled: true,
                    base_url: 'http://127.0.0.1:9999/v1',
                    api_key: 'k',
                    model: 'tiny',
                    timeout_ms: 5000
                },
                silent_retry: { enabled: true, max_retries: 2 }
            },
            fetchImpl: async () => {
                cleanerCalls += 1;
                throw new Error('SHOULD_NOT_CALL_CLEANER');
            },
            retryGenerate: async () => {
                retryCalls += 1;
                throw new Error('SHOULD_NOT_CALL_RETRY');
            },
            signal: (() => {
                ac.abort(createClientAbortError());
                return ac.signal;
            })()
        });

        assert.equal(result.mode, 'aborted');
        assert.equal(result.code, CLIENT_ABORTED_CODE);
        assert.equal(cleanerCalls, 0, '已取消时绝不得触发 fallbackCleaner');
        assert.equal(retryCalls, 0, '已取消时绝不得触发 silent_retry');
    }

    // 3b. 进入 fallbackCleaner 慢通道 fetch 期间客户端取消 -> 立刻中止 fetch，绝不进入 silent_retry 或降级输出
    {
        const ac = new AbortController();
        let fetchStartedResolve = null;
        const fetchStarted = new Promise((r) => { fetchStartedResolve = r; });
        let fetchAborted = false;
        let retryCalls = 0;

        const pipelinePromise = runToolCallingPipeline({
            initialResult: { text: '<bridge_call><name>read_file</name>' },
            toolContext: {
                tools,
                toolChoice: { mode: 'required' },
                parallelToolCalls: true,
                prompt: 'read a.txt'
            },
            toolConfig: {
                fallback_cleaner: {
                    enabled: true,
                    base_url: 'http://127.0.0.1:9999/v1',
                    api_key: 'k',
                    model: 'tiny',
                    timeout_ms: 10000
                },
                silent_retry: { enabled: true, max_retries: 2 }
            },
            fetchImpl: async (_url, opts = {}) => {
                fetchStartedResolve();
                return await new Promise((_resolve, reject) => {
                    const onAbort = () => {
                        fetchAborted = true;
                        const err = new Error('aborted');
                        err.name = 'AbortError';
                        reject(err);
                    };
                    if (opts.signal?.aborted) return onAbort();
                    opts.signal?.addEventListener('abort', onAbort, { once: true });
                });
            },
            retryGenerate: async () => {
                retryCalls += 1;
                return { text: 'SHOULD_NOT_RETRY' };
            },
            signal: ac.signal
        });

        await fetchStarted;
        ac.abort(createClientAbortError());
        const res = await pipelinePromise;

        assert.equal(fetchAborted, true, 'fallbackCleaner 的 fetch 必须响应父 signal 立即中止');
        assert.equal(res.mode, 'aborted');
        assert.equal(res.code, CLIENT_ABORTED_CODE);
        assert.equal(retryCalls, 0, 'cleaner 期间取消后绝不得触发 silent_retry');
    }
});
