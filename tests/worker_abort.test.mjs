import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { executeWithFailover } from '../src/backend/strategies/failover.js';
import { PoolManager } from '../src/backend/pool/PoolManager.js';
import { Worker } from '../src/backend/pool/Worker.js';
import { registry } from '../src/backend/registry.js';
import { createAbortableResponseWaiter } from '../src/backend/utils/responseWaiter.js';
import { CLIENT_ABORTED_CODE, createClientAbortError, createClientAbortResult } from '../src/utils/abort.js';

test('1. 双层 failover 收到客户端取消立即中止，绝不继续尝试第二个 Worker 或第二个 Adapter', async () => {
    // 1a. PoolManager + failover.js 层：Worker-1 取消 -> Worker-2 零调用，且不经 normalizeError 转为 retryable
    const workerCalls = [];
    const ac = new AbortController();

    const pool = new PoolManager({
        backend: {
            pool: {
                strategy: 'round_robin',
                failover: { enabled: true, maxRetries: 3 }
            }
        }
    });

    const w1 = {
        name: 'w1',
        busyCount: 0,
        supports: () => true,
        async generate(_ctx, _prompt, _paths, _modelId, meta) {
            workerCalls.push('w1');
            ac.abort(createClientAbortError());
            return createClientAbortResult();
        }
    };
    const w2 = {
        name: 'w2',
        busyCount: 0,
        supports: () => true,
        async generate() {
            workerCalls.push('w2');
            return { text: 'SHOULD_NOT_REACH_W2' };
        }
    };
    pool.workers = [w1, w2];

    const poolRes = await pool.generate({}, 'hello', [], 'glm-5.4', { signal: ac.signal });
    assert.equal(poolRes.aborted, true);
    assert.equal(poolRes.code, CLIENT_ABORTED_CODE);
    assert.equal(poolRes.retryable, false);
    assert.deepEqual(workerCalls, ['w1'], 'PoolManager failover 收到 CLIENT_ABORTED 后绝不得尝试第二个 Worker');

    // 1b. 直接调用 executeWithFailover：第一个候选抛 CLIENT_ABORTED 异常 -> 立即中止
    const directCalls = [];
    const ac2 = new AbortController();
    const failoverRes = await executeWithFailover(
        [{ name: 'c1' }, { name: 'c2' }],
        async (cand) => {
            directCalls.push(cand.name);
            ac2.abort(createClientAbortError());
            return createClientAbortResult();
        },
        { maxRetries: 3, signal: ac2.signal }
    );
    assert.equal(failoverRes.aborted, true);
    assert.equal(failoverRes.code, CLIENT_ABORTED_CODE);
    assert.deepEqual(directCalls, ['c1']);

    // 1c. Worker._generateWithFailover 层（merge 模式两个候选适配器）：第 1 个取消 -> 第 2 个零调用
    const adapterCalls = [];
    const ac3 = new AbortController();
    const worker = new Worker({ browser: {} }, {
        name: 'merge-test',
        type: 'merge',
        mergeTypes: ['adapter_a', 'adapter_b'],
        userDataDir: '/tmp/unused'
    });
    worker._getCandidateTypes = () => [
        { type: 'adapter_a', modelId: 'm1' },
        { type: 'adapter_b', modelId: 'm1' }
    ];
    worker._executeAdapter = async (_ctx, type) => {
        adapterCalls.push(type);
        ac3.abort(createClientAbortError());
        return createClientAbortResult();
    };

    const mergeRes = await worker._generateWithFailover({}, 'hi', [], 'm1', { signal: ac3.signal }, { maxRetries: 2 });
    assert.equal(mergeRes.aborted, true);
    assert.equal(mergeRes.code, CLIENT_ABORTED_CODE);
    assert.deepEqual(adapterCalls, ['adapter_a'], 'Worker 内部 merge failover 收到取消后绝不得尝试第二个适配器');
});

test('2. Worker 单页 FIFO 独占执行锁：等待者取消绝不误伤当前页面拥有者；拥有者完成清理后才释放 busyCount 供下一任务复用', async () => {
    const events = [];
    let taskAEnteredResolve = null;
    const taskAEntered = new Promise((r) => { taskAEnteredResolve = r; });
    let taskACleanupRelease = null;
    const taskACleanupGate = new Promise((r) => { taskACleanupRelease = r; });

    const fakePage = {
        isClosed: () => false,
        async goto() { events.push('page_goto_blank'); }
    };

    const worker = new Worker({ browser: {} }, {
        name: 'owner-test',
        type: 'chatglm_text',
        userDataDir: '/tmp/unused'
    });
    worker.initialized = true;
    worker.page = fakePage;
    worker.browser = { isClosed: () => false };

    const origGetAdapter = registry.getAdapter.bind(registry);
    registry.getAdapter = (type) => {
        if (type === '__mock_lock_adapter__') {
            return {
                async generate(_ctx, prompt, _paths, _modelId, meta) {
                    events.push(`start:${prompt}:owner=${meta.isPageOwner()}`);
                    if (prompt === 'task-A') {
                        taskAEnteredResolve();
                        await new Promise((resolve) => {
                            if (meta.signal?.aborted) return resolve();
                            meta.signal?.addEventListener('abort', resolve, { once: true });
                        });
                        events.push(`A_cleanup_begin:owner=${meta.isPageOwner()}:busy=${worker.busyCount}`);
                        await taskACleanupGate;
                        events.push(`A_cleanup_end:owner=${meta.isPageOwner()}:busy=${worker.busyCount}`);
                        return createClientAbortResult();
                    }
                    return { text: `DONE:${prompt}:owner=${meta.isPageOwner()}` };
                }
            };
        }
        return origGetAdapter(type);
    };

    try {
        const acA = new AbortController();
        const acB = new AbortController();
        const acC = new AbortController();

        // 启动 Task A 占用页面
        const pA = worker._executeAdapter({}, '__mock_lock_adapter__', 'm1', 'task-A', [], { signal: acA.signal });
        await taskAEntered;
        assert.equal(worker.busyCount, 1);

        // Task B 和 Task C 依次排队等待同一页面锁
        const pB = worker._executeAdapter({}, '__mock_lock_adapter__', 'm1', 'task-B', [], { signal: acB.signal });
        const pC = worker._executeAdapter({}, '__mock_lock_adapter__', 'm1', 'task-C', [], { signal: acC.signal });

        // 等待锁的 Task B 取消 -> 立刻返回 CLIENT_ABORTED，不打扰 Task A，也不动 busyCount
        acB.abort(createClientAbortError());
        const resB = await pB;
        assert.equal(resB.aborted, true);
        assert.equal(resB.code, CLIENT_ABORTED_CODE);
        assert.equal(worker.busyCount, 1, '等待锁的任务取消不得递减正在运行的 Task A 的 busyCount');

        // 此时取消 Task A -> Task A 进入清理阶段，在清理完成前 Task C 绝不能抢占页面
        acA.abort(createClientAbortError());
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(worker.busyCount, 1, 'Task A 清理未结束前 busyCount 仍必须为 1');
        assert.ok(!events.some((e) => e.startsWith('start:task-C')), 'Task A 清理完成前 Task C 绝不得抢占页面');

        // 放行 Task A 清理 -> Task A 释放锁，Task C 顺利获得页面所有权并成功返回
        taskACleanupRelease();
        const [resA, resC] = await Promise.all([pA, pC]);

        assert.equal(resA.aborted, true);
        assert.equal(resC.text, 'DONE:task-C:owner=true');
        assert.equal(worker.busyCount, 0, '所有任务结束后 Worker busyCount 必须归零');
        assert.ok(events.includes('A_cleanup_begin:owner=true:busy=1'));
        assert.ok(events.includes('A_cleanup_end:owner=true:busy=1'));
        assert.ok(!events.some((e) => e.includes('task-B')), '被取消的等待任务 B 绝不得进入 adapter.generate');
    } finally {
        registry.getAdapter = origGetAdapter;
    }
});

test('3. createAbortableResponseWaiter：长 SSE 取消立即退出、operationToken 丢弃迟到响应、解绑监听且零未捕获拒绝', async () => {
    let unhandled = 0;
    const onUnhandled = () => { unhandled += 1; };
    process.on('unhandledRejection', onUnhandled);

    try {
        // 3a. response.text() 挂起期间收到取消 -> 立即 reject CLIENT_ABORTED，监听归零，迟到 resolve/reject 均被忽略
        const page = new EventEmitter();
        page.isClosed = () => false;

        let resolveLateText = null;
        let rejectLateText = null;
        let mutatedAfterAbort = false;

        const ac = new AbortController();
        const waiter = createAbortableResponseWaiter(page, {
            timeout: 15000,
            signal: ac.signal,
            match: (resp) => resp.url().includes('/chat/stream'),
            handle: async (resp, { signal, isCurrent }) => {
                const text = await resp.text();
                if (!isCurrent() || signal?.aborted) {
                    return { done: false };
                }
                mutatedAfterAbort = true;
                return { done: true, value: text };
            }
        });

        assert.equal(page.listenerCount('response'), 1);
        assert.equal(page.listenerCount('close'), 1);

        // 推送一个挂起 response.text() 的长流式响应
        page.emit('response', {
            url: () => 'https://chatglm.cn/chatglm/agent-api/chat/stream',
            request: () => ({ method: 'POST' }),
            status: () => 200,
            text: () => new Promise((resolve, reject) => {
                resolveLateText = resolve;
                rejectLateText = reject;
            })
        });

        const t0 = Date.now();
        ac.abort(createClientAbortError());
        await assert.rejects(() => waiter.promise, (err) => err?.code === CLIENT_ABORTED_CODE);
        const elapsed = Date.now() - t0;

        assert.ok(elapsed < 500, `取消应立即退出等待而非耗尽 15s 超时，实际 ${elapsed}ms`);
        assert.equal(page.listenerCount('response'), 0, '取消后必须解绑 response 监听器');
        assert.equal(page.listenerCount('close'), 0, '取消后必须解绑 close 监听器');

        // 触发迟到的 text() 完成 -> operationToken 必须阻止任何副作用
        resolveLateText('LATE_BODY');
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(mutatedAfterAbort, false, '迟到响应绝不得触发后续处理');

        // 3b. 另一场景：迟到 response.text() reject -> 零 unhandledRejection
        const page2 = new EventEmitter();
        page2.isClosed = () => false;
        const ac2 = new AbortController();
        const waiter2 = createAbortableResponseWaiter(page2, {
            timeout: 15000,
            signal: ac2.signal,
            match: () => true,
            handle: async (resp) => ({ done: true, value: await resp.text() })
        });
        let rejectHanging = null;
        page2.emit('response', {
            url: () => 'https://chat.qwen.ai/api/v2/chat/completions',
            request: () => ({ method: 'POST' }),
            status: () => 200,
            text: () => new Promise((_r, rej) => { rejectHanging = rej; })
        });
        ac2.abort(createClientAbortError());
        await assert.rejects(() => waiter2.promise, (err) => err?.code === CLIENT_ABORTED_CODE);
        rejectHanging(new Error('Target page, context or browser has been closed'));
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(page2.listenerCount('response'), 0);
        assert.equal(page2.listenerCount('close'), 0);

        // 3c. 页面意外关闭 -> 清晰 reject PAGE_CLOSED 且解绑监听
        const page3 = new EventEmitter();
        page3.isClosed = () => false;
        const waiter3 = createAbortableResponseWaiter(page3, {
            timeout: 15000,
            match: () => true,
            handle: async () => ({ done: false })
        });
        page3.emit('close');
        await assert.rejects(() => waiter3.promise, /closed/i);
        assert.equal(page3.listenerCount('response'), 0);
        assert.equal(page3.listenerCount('close'), 0);

        assert.equal(unhandled, 0, '迟到响应或取消绝不得产生 unhandledRejection');
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});
