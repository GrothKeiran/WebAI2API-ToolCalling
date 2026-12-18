import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';

import { createOpenAIRouter } from '../src/server/api/openai/routes.js';
import { parseRequest } from '../src/server/api/openai/parse.js';
import { createQueueManager } from '../src/server/queue.js';
import { createClientAbortError, isClientAbortError } from '../src/utils/abort.js';

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function startTestServer(router) {
    const server = http.createServer((req, res) => {
        const parsedUrl = new URL(req.url, 'http://127.0.0.1');
        const pathname = parsedUrl.pathname.startsWith('/v1')
            ? parsedUrl.pathname.slice(3)
            : parsedUrl.pathname;
        router(req, res, pathname, parsedUrl).catch((err) => {
            if (!res.headersSent && !res.writableEnded) {
                res.writeHead(500);
                res.end(String(err?.message || err));
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    return {
        server,
        port: addr.port,
        close: () => new Promise((resolve) => server.close(resolve))
    };
}

function httpPostJson({ port, body, stream = false }) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: '/v1/chat/completions',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf8')
                });
            });
        });
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}

test('1. 真实 Node HTTP POST 正常完成（非流式 & 流式）绝不因 req close 被误判为客户端取消', async () => {
    const tempDir = path.join(process.cwd(), '.test-cache-req-abort-1');
    await fs.mkdir(tempDir, { recursive: true });

    const observedSignals = [];
    const queueManager = createQueueManager(
        { maxConcurrent: 2, queueBuffer: 2, keepaliveMode: 'comment' },
        {
            initBrowser: async () => ({ poolManager: {} }),
            generate: async (_ctx, prompt, _imgs, _modelId, meta) => {
                // 等待一小段时间确保 Node 18+ 在读完 POST body 后已触发 req 'close'
                await new Promise((r) => setTimeout(r, 60));
                observedSignals.push({
                    aborted: meta.signal?.aborted === true,
                    promptLen: prompt.length
                });
                return { text: 'NORMAL_OK' };
            },
            config: {}
        }
    );

    const router = createOpenAIRouter({
        backendName: 'pool',
        getModels: () => ({ object: 'list', data: [{ id: 'glm-5.4' }] }),
        getImagePolicy: () => 'optional',
        getModelType: () => 'text',
        tempDir,
        imageLimit: 5,
        queueManager,
        config: {}
    });

    const srv = await startTestServer(router);
    try {
        // 1a. 非流式正常 POST
        const nonStream = await httpPostJson({
            port: srv.port,
            body: {
                model: 'glm-5.4',
                stream: false,
                messages: [{ role: 'user', content: 'hello non-stream' }]
            }
        });
        assert.equal(nonStream.statusCode, 200);
        const parsed = JSON.parse(nonStream.body);
        assert.equal(parsed.choices[0].message.content, 'NORMAL_OK');

        // 1b. 流式正常 POST
        const streamRes = await httpPostJson({
            port: srv.port,
            body: {
                model: 'glm-5.4',
                stream: true,
                messages: [{ role: 'user', content: 'hello stream' }]
            }
        });
        assert.equal(streamRes.statusCode, 200);
        assert.ok(streamRes.body.includes('NORMAL_OK'));
        assert.ok(streamRes.body.includes('data: [DONE]'));

        assert.equal(observedSignals.length, 2);
        assert.equal(observedSignals[0].aborted, false, 'Node 18+ req close 后正常非流式 POST 绝不得误判取消');
        assert.equal(observedSignals[1].aborted, false, 'Node 18+ req close 后正常流式 POST 绝不得误判取消');
    } finally {
        await srv.close();
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test('2. 真实 Node HTTP 客户端主动断开 socket（非流式 & 流式）立即触发 task.signal 取消且不抛出未捕获异常', async () => {
    const tempDir = path.join(process.cwd(), '.test-cache-req-abort-2');
    await fs.mkdir(tempDir, { recursive: true });

    let unhandled = 0;
    const onUnhandled = () => { unhandled += 1; };
    process.on('unhandledRejection', onUnhandled);

    const events = [];
    let currentTaskStarted = null;
    let currentTaskAbortObserved = null;

    const queueManager = createQueueManager(
        { maxConcurrent: 2, queueBuffer: 2, keepaliveMode: 'comment' },
        {
            initBrowser: async () => ({ poolManager: {} }),
            generate: async (_ctx, _prompt, _imgs, _modelId, meta) => {
                events.push('generate_started');
                if (currentTaskStarted) currentTaskStarted();
                return await new Promise((resolve) => {
                    const timer = setTimeout(() => resolve({ text: 'SHOULD_NOT_FINISH' }), 15000);
                    const onAbort = () => {
                        clearTimeout(timer);
                        events.push('generate_aborted');
                        if (currentTaskAbortObserved) currentTaskAbortObserved();
                        resolve({ aborted: true, code: 'CLIENT_ABORTED', error: 'CLIENT_ABORTED', retryable: false });
                    };
                    if (meta.signal?.aborted) {
                        onAbort();
                        return;
                    }
                    meta.signal?.addEventListener('abort', onAbort, { once: true });
                });
            },
            config: {}
        }
    );

    const router = createOpenAIRouter({
        backendName: 'pool',
        getModels: () => ({ object: 'list', data: [{ id: 'glm-5.4' }] }),
        getImagePolicy: () => 'optional',
        getModelType: () => 'text',
        tempDir,
        imageLimit: 5,
        queueManager,
        config: {}
    });

    const srv = await startTestServer(router);
    try {
        for (const isStreaming of [false, true]) {
            const startedPromise = new Promise((r) => { currentTaskStarted = r; });
            const abortedPromise = new Promise((r) => { currentTaskAbortObserved = r; });

            const payload = JSON.stringify({
                model: 'glm-5.4',
                stream: isStreaming,
                messages: [{ role: 'user', content: `abort me stream=${isStreaming}` }]
            });
            const req = http.request({
                hostname: '127.0.0.1',
                port: srv.port,
                path: '/v1/chat/completions',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                }
            });
            req.on('error', () => { /* expected ECONNRESET after destroy */ });
            req.write(payload);
            req.end();

            await startedPromise;
            const t0 = Date.now();
            req.destroy();
            await Promise.race([
                abortedPromise,
                new Promise((_, reject) => setTimeout(() => reject(new Error(`stream=${isStreaming} abort 未在 1.5s 内传播到 generate`)), 1500))
            ]);
            const elapsed = Date.now() - t0;
            assert.ok(elapsed < 1500, `客户端断开应在毫秒级传播至下游生成，实际 ${elapsed}ms`);
        }

        // 等待队列清理归零
        await new Promise((r) => setTimeout(r, 80));
        assert.deepEqual(events, ['generate_started', 'generate_aborted', 'generate_started', 'generate_aborted']);
        assert.equal(queueManager.getStatus().processing, 0);
        assert.equal(queueManager.getStatus().queueLength, 0);
        assert.equal(unhandled, 0, '断开连接不得产生未捕获 Promise rejection');
    } finally {
        process.off('unhandledRejection', onUnhandled);
        await srv.close();
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});

test('3. 入队前在 parseRequest（含小模型工具定义修复与临时图片落盘）阶段断开连接：中止外部 fetch、清理临时图片且绝不入队', async () => {
    const tempDir = path.join(process.cwd(), '.test-cache-req-abort-3');
    await fs.mkdir(tempDir, { recursive: true });

    let fetchStartedResolve = null;
    const fetchStarted = new Promise((r) => { fetchStartedResolve = r; });
    let fetchAborted = false;
    let addTaskCalled = 0;

    const fakeFetch = async (_url, opts = {}) => {
        if (fetchStartedResolve) fetchStartedResolve();
        return await new Promise((_resolve, reject) => {
            const onAbort = () => {
                fetchAborted = true;
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
            };
            if (opts.signal?.aborted) {
                onAbort();
                return;
            }
            opts.signal?.addEventListener('abort', onAbort, { once: true });
        });
    };

    const fakeQueueManager = {
        canAcceptNonStreaming: () => true,
        getStatus: () => ({ queueLength: 0, processing: 0, total: 0 }),
        addTask: () => { addTaskCalled += 1; }
    };

    const router = createOpenAIRouter({
        backendName: 'pool',
        getModels: () => ({ object: 'list', data: [{ id: 'glm-5.4' }] }),
        getImagePolicy: () => 'optional',
        getModelType: () => 'text',
        tempDir,
        imageLimit: 5,
        queueManager: fakeQueueManager,
        fetchImpl: fakeFetch,
        config: {
            tool_calling: {
                fallback_cleaner: {
                    enabled: true,
                    base_url: 'http://127.0.0.1:9999/v1',
                    api_key: 'test-key',
                    model: 'tiny-cleaner',
                    timeout_ms: 10000
                }
            }
        }
    });

    const srv = await startTestServer(router);
    try {
        // 3a. 畸形工具定义（parameters 非对象）触发 parse.js -> repairToolDefinitionsWithSmallModel
        const payload = JSON.stringify({
            model: 'glm-5.4',
            stream: false,
            tools: [{
                type: 'function',
                function: {
                    name: 'bad_tool',
                    parameters: 'not_an_object'
                }
            }],
            messages: [{ role: 'user', content: 'run tool' }]
        });

        const req = http.request({
            hostname: '127.0.0.1',
            port: srv.port,
            path: '/v1/chat/completions',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            }
        });
        req.on('error', () => { /* expected */ });
        req.write(payload);
        req.end();

        // 等小模型 fetch 启动后再主动断开客户端
        await Promise.race([
            fetchStarted,
            new Promise((_, reject) => setTimeout(() => reject(new Error('repairToolDefinitionsWithSmallModel fetch 未在 1.5s 内触发')), 1500))
        ]);
        req.destroy();

        // 等待路由 catch/清理完成
        await new Promise((r) => setTimeout(r, 150));

        assert.equal(fetchAborted, true, 'parseRequest 内部小模型修复 fetch 必须立即感知客户端取消');
        assert.equal(addTaskCalled, 0, '入队前取消绝不得调用 queueManager.addTask');

        // 3b. 解析图片落盘后中途取消 -> 必须清理已写入 tempDir 的临时图片并抛出 CLIENT_ABORTED
        const ac = new AbortController();
        let sawSavedFileBeforeAbort = false;
        await assert.rejects(
            () => parseRequest({
                model: 'glm-5.4',
                stream: false,
                messages: [{
                    role: 'user',
                    content: [
                        { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG_BASE64}` } },
                        {
                            get type() {
                                ac.abort(createClientAbortError());
                                return 'text';
                            },
                            text: 'should not continue'
                        },
                        { type: 'text', text: 'trailing' }
                    ]
                }]
            }, {
                tempDir,
                imageLimit: 5,
                backendName: 'pool',
                getSupportedModels: () => ({ object: 'list', data: [{ id: 'glm-5.4' }] }),
                getImagePolicy: () => 'optional',
                getModelType: () => 'text',
                signal: ac.signal,
                logger: { info() { }, warn() { }, debug() { }, error() { } }
            }),
            (err) => err?.code === 'CLIENT_ABORTED'
        );

        const filesAfterAbort = await fs.readdir(tempDir);
        assert.equal(filesAfterAbort.length, 0, `解析阶段取消必须清理已落盘的临时图片，残留: ${JSON.stringify(filesAfterAbort)}`);
        void sawSavedFileBeforeAbort;
    } finally {
        await srv.close();
        await fs.rm(tempDir, { recursive: true, force: true });
    }
});
