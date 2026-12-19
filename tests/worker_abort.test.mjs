import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { executeWithFailover } from '../src/backend/strategies/failover.js';
import { PoolManager } from '../src/backend/pool/PoolManager.js';
import { Worker } from '../src/backend/pool/Worker.js';
import { registry } from '../src/backend/registry.js';
import { createAbortableResponseWaiter } from '../src/backend/utils/responseWaiter.js';
import { trackInFlightPageOperation } from '../src/backend/engine/utils.js';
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

test('4. Worker 页面隔离失败升级重建与双重失败禁复用（绝不吞错伪造成功，绝不关闭共享 Browser）', async () => {
    // 4a. about:blank 导航失败 -> 仅关闭原独占标签页 + browser.newPage() 重建干净页，shared browser.close 零调用，下一请求在干净新页执行
    {
        let oldPageClosed = false;
        let browserClosed = false;
        let newPageCount = 0;

        const oldPage = new EventEmitter();
        oldPage.name = 'old-stuck-page';
        oldPage.isClosed = () => oldPageClosed;
        oldPage.url = () => 'https://chatglm.cn/main/detail';
        oldPage.goto = async () => { throw new Error('Navigation stuck on crashed renderer'); };
        oldPage.close = async () => {
            oldPageClosed = true;
            oldPage.emit('close');
        };

        const createFreshPage = () => {
            newPageCount += 1;
            const p = new EventEmitter();
            p.name = `fresh-page-${newPageCount}`;
            let closed = false;
            p.isClosed = () => closed;
            p.url = () => 'about:blank';
            p.goto = async () => { };
            p.close = async () => { closed = true; p.emit('close'); };
            return p;
        };

        const worker = new Worker({ browser: {} }, {
            name: 'isolate-recreate-test',
            type: 'chatglm_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = oldPage;
        worker.browser = {
            isClosed: () => browserClosed,
            close: async () => { browserClosed = true; },
            newPage: async () => createFreshPage()
        };
        worker._registerPageCloseHandler();

        const seenPages = [];
        const origGetAdapter = registry.getAdapter.bind(registry);
        registry.getAdapter = (type) => {
            if (type === '__mock_isolate_recreate__') {
                return {
                    async generate(ctx, prompt, _paths, _modelId, meta) {
                        seenPages.push({ prompt, pageName: ctx.page?.name });
                        if (prompt === 'task-abort') {
                            const isolated = await ctx.recreateIsolatedPage();
                            assert.equal(isolated, true, '导航失败后通过 newPage 重建独占页应返回 true');
                            return { ...createClientAbortResult(), pageCleanupConfirmed: isolated };
                        }
                        return { text: `OK:${ctx.page?.name}` };
                    }
                };
            }
            return origGetAdapter(type);
        };

        try {
            const ac = new AbortController();
            const res1 = await worker._executeAdapter({}, '__mock_isolate_recreate__', 'm1', 'task-abort', [], { signal: ac.signal });
            assert.equal(res1.aborted, true);
            assert.equal(oldPageClosed, true, '必须关闭卡死的旧独占标签页');
            assert.equal(browserClosed, false, '严禁关闭共享 Browser/Context');
            assert.equal(newPageCount, 1, '必须仅重建一次干净新标签页（不得触发 close 竞态二次重建）');
            assert.equal(worker.page?.name, 'fresh-page-1');
            assert.equal(worker.initialized, true);

            const res2 = await worker._executeAdapter({}, '__mock_isolate_recreate__', 'm1', 'task-next', [], {});
            assert.equal(res2.text, 'OK:fresh-page-1', '下一任务必须在干净的新标签页运行');
            assert.deepEqual(seenPages, [
                { prompt: 'task-abort', pageName: 'old-stuck-page' },
                { prompt: 'task-next', pageName: 'fresh-page-1' }
            ]);
        } finally {
            registry.getAdapter = origGetAdapter;
        }
    }

    // 4b. about:blank 抛错且 browser.newPage() 也失败 -> 诚实返回 false，禁止复用原页 (page=null, initialized=false)，绝不关闭共享 Browser
    {
        let oldPageClosed = false;
        let browserClosed = false;
        let newPageAttempts = 0;

        const stuckPage = new EventEmitter();
        stuckPage.name = 'stuck-page-double-fail';
        stuckPage.isClosed = () => oldPageClosed;
        stuckPage.url = () => 'https://chat.qwen.ai/c/stuck';
        stuckPage.goto = async () => { throw new Error('ERR_ABORTED: page hung'); };
        stuckPage.close = async () => { oldPageClosed = true; stuckPage.emit('close'); };

        const worker = new Worker({ browser: {} }, {
            name: 'isolate-double-fail-test',
            type: 'qwen_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = stuckPage;
        worker.browser = {
            isClosed: () => browserClosed,
            close: async () => { browserClosed = true; },
            newPage: async () => {
                newPageAttempts += 1;
                throw new Error('Context target creation failed');
            }
        };

        const seenByAdapter = [];
        const origGetAdapter = registry.getAdapter.bind(registry);
        registry.getAdapter = (type) => {
            if (type === '__mock_double_fail__') {
                return {
                    async generate(ctx, prompt) {
                        seenByAdapter.push({ prompt, pageName: ctx.page?.name });
                        const isolated = await ctx.recreateIsolatedPage();
                        assert.equal(isolated, false, '导航与重建均失败时绝不得吞错返回 true');
                        return { ...createClientAbortResult(), pageCleanupConfirmed: false };
                    }
                };
            }
            return origGetAdapter(type);
        };

        try {
            const ac = new AbortController();
            const resAbort = await worker._executeAdapter({}, '__mock_double_fail__', 'm1', 'task-fail', [], { signal: ac.signal });
            assert.equal(resAbort.aborted, true);
            assert.equal(browserClosed, false, '双重隔离失败时仍绝不得关闭共享 Browser/Context');
            assert.equal(worker.page, null, '未确认清理的旧页面必须从 worker.page 摘除禁止复用');
            assert.equal(worker.initialized, false, '未确认清理时 worker.initialized 必须置 false');
            assert.equal(worker.busyCount, 0);
            assert.ok(newPageAttempts >= 1);

            // 紧接着发起下一请求：因旧页面已禁复用且 browser.newPage 仍失败，必须报错而不是复用到 stuckPage！
            const resNext = await worker._executeAdapter({}, '__mock_double_fail__', 'm1', 'task-after-fail', [], {});
            assert.ok(resNext.error && resNext.error.includes('重建标签页失败'), `应拒绝复用故障页面并返回清晰错误，实际: ${JSON.stringify(resNext)}`);
            assert.equal(seenByAdapter.length, 1, '被禁复用的故障页面绝不得进入下一个 adapter.generate');
        } finally {
            registry.getAdapter = origGetAdapter;
        }
    }
});

test('5. 取消后已提交底层操作落地门禁与超时自动换页隔离：下一请求绝不被延迟导航/点击污染', async () => {
    // 5a. 在途操作在预算内落地：Task B 必须等待 Task A 的在途操作真正结束后才进入执行，零交错污染
    {
        const events = [];
        let finishSlowOp = null;
        const slowOpPromise = new Promise((resolve) => {
            finishSlowOp = () => {
                events.push('A_inflight_op_finished');
                resolve();
            };
        });

        const fakePage = new EventEmitter();
        fakePage.name = 'shared-page-drain';
        fakePage.isClosed = () => false;
        fakePage.url = () => 'https://chatglm.cn/';
        fakePage.goto = async () => { };

        const worker = new Worker({ browser: {} }, {
            name: 'drain-wait-test',
            type: 'chatglm_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = fakePage;
        worker.browser = { isClosed: () => false };

        let taskAStartedResolve = null;
        const taskAStarted = new Promise((r) => { taskAStartedResolve = r; });

        const origGetAdapter = registry.getAdapter.bind(registry);
        registry.getAdapter = (type) => {
            if (type === '__mock_drain_adapter__') {
                return {
                    async generate(ctx, prompt, _paths, _modelId, meta) {
                        events.push(`enter:${prompt}:${ctx.page?.name}`);
                        if (prompt === 'task-A') {
                            trackInFlightPageOperation(ctx.page, slowOpPromise);
                            taskAStartedResolve();
                            await new Promise((resolve) => {
                                if (meta.signal?.aborted) return resolve();
                                meta.signal?.addEventListener('abort', resolve, { once: true });
                            });
                            events.push('A_returning_abort');
                            return createClientAbortResult();
                        }
                        return { text: `B_OK:${ctx.page?.name}` };
                    }
                };
            }
            return origGetAdapter(type);
        };

        try {
            const acA = new AbortController();
            const pA = worker._executeAdapter({}, '__mock_drain_adapter__', 'm1', 'task-A', [], { signal: acA.signal });
            await taskAStarted;

            const pB = worker._executeAdapter({}, '__mock_drain_adapter__', 'm1', 'task-B', [], {});
            acA.abort(createClientAbortError());

            // 延迟 120ms 让在途操作落地，在此之前 Task B 绝不能抢先进入
            await new Promise((r) => setTimeout(r, 80));
            assert.equal(events.some((e) => e.startsWith('enter:task-B')), false, '在途操作尚未落地前 Task B 绝不得进入执行');

            finishSlowOp();
            const [resA, resB] = await Promise.all([pA, pB]);
            assert.equal(resA.aborted, true);
            assert.equal(resB.text, 'B_OK:shared-page-drain');
            assert.ok(
                events.indexOf('A_inflight_op_finished') < events.indexOf('enter:task-B:shared-page-drain'),
                `在途操作必须严格先于 Task B 执行完成，实际顺序: ${JSON.stringify(events)}`
            );
        } finally {
            registry.getAdapter = origGetAdapter;
        }
    }

    // 5b. 挂死永不返回的在途操作超出 drain 预算 -> Worker 升级关闭旧页并重建新页后，Task B 拿到全新干净页面
    {
        let oldClosed = false;
        let browserClosed = false;
        const hungPage = new EventEmitter();
        hungPage.name = 'hung-inflight-page';
        hungPage.isClosed = () => oldClosed;
        hungPage.url = () => 'https://chat.qwen.ai/';
        hungPage.goto = async () => { };
        hungPage.close = async () => { oldClosed = true; hungPage.emit('close'); };

        const cleanPage = new EventEmitter();
        cleanPage.name = 'clean-recreated-page';
        cleanPage.isClosed = () => false;
        cleanPage.url = () => 'about:blank';
        cleanPage.goto = async () => { };

        const worker = new Worker({ browser: {} }, {
            name: 'drain-timeout-isolate-test',
            type: 'qwen_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = hungPage;
        worker.browser = {
            isClosed: () => browserClosed,
            close: async () => { browserClosed = true; },
            newPage: async () => cleanPage
        };

        let hungStartedResolve = null;
        const hungStarted = new Promise((r) => { hungStartedResolve = r; });

        const origGetAdapter = registry.getAdapter.bind(registry);
        registry.getAdapter = (type) => {
            if (type === '__mock_hung_op_adapter__') {
                return {
                    async generate(ctx, prompt, _paths, _modelId, meta) {
                        if (prompt === 'task-hung') {
                            // 模拟底层永不 resolve 的滞留点击/导航
                            trackInFlightPageOperation(ctx.page, new Promise(() => { }));
                            hungStartedResolve();
                            await new Promise((resolve) => {
                                if (meta.signal?.aborted) return resolve();
                                meta.signal?.addEventListener('abort', resolve, { once: true });
                            });
                            return createClientAbortResult();
                        }
                        return { text: `CLEAN:${ctx.page?.name}` };
                    }
                };
            }
            return origGetAdapter(type);
        };

        try {
            const ac = new AbortController();
            const pHung = worker._executeAdapter({}, '__mock_hung_op_adapter__', 'm1', 'task-hung', [], { signal: ac.signal });
            await hungStarted;
            const pNext = worker._executeAdapter({}, '__mock_hung_op_adapter__', 'm1', 'task-next', [], {});
            ac.abort(createClientAbortError());

            const [resHung, resNext] = await Promise.all([pHung, pNext]);
            assert.equal(resHung.aborted, true);
            assert.equal(oldClosed, true, '滞留未落地操作的旧页必须被关闭隔离');
            assert.equal(browserClosed, false, '绝不得关闭共享 Browser/Context');
            assert.equal(resNext.text, 'CLEAN:clean-recreated-page', '紧随其后的下一任务必须拿到全新干净页面');
        } finally {
            registry.getAdapter = origGetAdapter;
        }
    }
});

test('6. Worker 硬 watchdog、非取消脏页自动隔离、close() 挂死有界保护与 newPage() 失败禁复用', async () => {
    // 6a. 非取消超时/错误返回 pageCleanupConfirmed: false -> Worker 必须自动换页隔离，下一次任务拿到干净新页
    {
        let oldClosed = false;
        let browserClosed = false;
        const dirtyPage = new EventEmitter();
        dirtyPage.name = 'dirty-timeout-page';
        dirtyPage.isClosed = () => oldClosed;
        dirtyPage.url = () => 'https://chatglm.cn/chat/general/stuck';
        dirtyPage.goto = async () => { throw new Error('Renderer busy after timeout'); };
        dirtyPage.close = async () => { oldClosed = true; dirtyPage.emit('close'); };

        const freshPage = new EventEmitter();
        freshPage.name = 'fresh-after-timeout-page';
        freshPage.isClosed = () => false;
        freshPage.url = () => 'about:blank';
        freshPage.goto = async () => { };

        const worker = new Worker({ browser: {} }, {
            name: 'non-abort-dirty-test',
            type: 'chatglm_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = dirtyPage;
        worker.browser = {
            isClosed: () => browserClosed,
            close: async () => { browserClosed = true; },
            newPage: async () => freshPage
        };

        const origGetAdapter = registry.getAdapter.bind(registry);
        registry.getAdapter = (type) => {
            if (type === '__mock_timeout_dirty__') {
                return {
                    async generate(ctx, prompt) {
                        if (prompt === 'first') {
                            return { error: '请求超时', retryable: true, pageCleanupConfirmed: false };
                        }
                        return { text: `RECOVERED:${ctx.page?.name}` };
                    }
                };
            }
            return origGetAdapter(type);
        };

        try {
            const r1 = await worker._executeAdapter({}, '__mock_timeout_dirty__', 'm1', 'first', [], {});
            assert.equal(r1.error, '请求超时');
            assert.equal(oldClosed, true, '非取消场景 pageCleanupConfirmed=false 必须触发页面隔离');
            assert.equal(browserClosed, false, '绝不得关闭共享 Browser');
            assert.equal(worker.busyCount, 0);
            assert.equal(worker._activePageOwner, null);

            const r2 = await worker._executeAdapter({}, '__mock_timeout_dirty__', 'm1', 'second', [], {});
            assert.equal(r2.text, 'RECOVERED:fresh-after-timeout-page');
        } finally {
            registry.getAdapter = origGetAdapter;
        }
    }

    // 6b. 适配器永久挂死（且 oldPage.close() 同样永不返回）-> Worker 硬 watchdog 触发、有界放弃旧页、不关共享 Browser、释放锁与 busyCount，下一排队任务在干净新页成功！
    {
        let browserClosed = false;
        let closeAttempted = 0;
        let watchdogAbortedSignal = false;

        const deadlockedPage = new EventEmitter();
        deadlockedPage.name = 'deadlocked-ipc-page';
        deadlockedPage.isClosed = () => false;
        deadlockedPage.url = () => 'https://chatglm.cn/';
        deadlockedPage.goto = () => new Promise(() => { });
        deadlockedPage.close = () => {
            closeAttempted += 1;
            return new Promise(() => { }); // 模拟 close() 挂死
        };

        const freshPage = new EventEmitter();
        freshPage.name = 'fresh-after-watchdog-page';
        freshPage.isClosed = () => false;
        freshPage.url = () => 'about:blank';
        freshPage.goto = async () => { };

        const worker = new Worker({ browser: {} }, {
            name: 'hard-watchdog-test',
            type: 'chatglm_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = deadlockedPage;
        worker.browser = {
            isClosed: () => browserClosed,
            close: async () => { browserClosed = true; },
            newPage: async () => freshPage
        };

        const origGetAdapter = registry.getAdapter.bind(registry);
        registry.getAdapter = (type) => {
            if (type === '__mock_deadlock_adapter__') {
                return {
                    async generate(ctx, prompt, _paths, _modelId, meta) {
                        if (prompt === 'hang-forever') {
                            meta.signal?.addEventListener('abort', () => {
                                watchdogAbortedSignal = true;
                            }, { once: true });
                            return await new Promise(() => { });
                        }
                        return { text: `NEXT_OK:${ctx.page?.name}` };
                    }
                };
            }
            return origGetAdapter(type);
        };

        try {
            const t0 = Date.now();
            const pHung = worker._executeAdapter({}, '__mock_deadlock_adapter__', 'm1', 'hang-forever', [], {
                hardTaskTimeoutMs: 120,
                watchdogGraceMs: 60,
                isolationCloseTimeoutMs: 80,
                isolationDrainTimeoutMs: 60
            });
            const pQueued = worker._executeAdapter({}, '__mock_deadlock_adapter__', 'm1', 'follow-up', [], {});

            const [rHung, rQueued] = await Promise.all([pHung, pQueued]);
            const elapsed = Date.now() - t0;

            assert.ok(elapsed < 2500, `硬 watchdog 与挂死 close() 保护应在短时间内结束，实际 ${elapsed}ms`);
            assert.equal(watchdogAbortedSignal, true, '硬 watchdog 必须通过内部 signal 通知适配器中止');
            assert.equal(rHung.watchdogTriggered, true);
            assert.equal(rHung.retryable, true);
            assert.equal(closeAttempted, 1);
            assert.equal(browserClosed, false, 'close() 挂死时也绝不得关闭共享 Browser');
            assert.equal(rQueued.text, 'NEXT_OK:fresh-after-watchdog-page', '排队任务必须在重建的干净标签页成功执行');
            assert.equal(worker.busyCount, 0, '异常路径后 busyCount 必须归零');
            assert.equal(worker._activePageOwner, null, '异常路径后页面锁必须释放');
        } finally {
            registry.getAdapter = origGetAdapter;
        }
    }

    // 6c. 客户端取消后 stop 清理自身挂死 -> abortCleanupTimeoutMs 有界兜底隔离页面并释放锁
    {
        let browserClosed = false;
        const stuckStopPage = new EventEmitter();
        stuckStopPage.name = 'stuck-stop-page';
        stuckStopPage.isClosed = () => false;
        stuckStopPage.url = () => 'https://chatglm.cn/';
        stuckStopPage.close = async () => { stuckStopPage.emit('close'); };

        const cleanPage = new EventEmitter();
        cleanPage.name = 'clean-after-stuck-stop';
        cleanPage.isClosed = () => false;
        cleanPage.url = () => 'about:blank';

        const worker = new Worker({ browser: {} }, {
            name: 'stuck-stop-test',
            type: 'chatglm_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = stuckStopPage;
        worker.browser = {
            isClosed: () => browserClosed,
            close: async () => { browserClosed = true; },
            newPage: async () => cleanPage
        };

        let enteredResolve = null;
        const entered = new Promise((r) => { enteredResolve = r; });

        const origGetAdapter = registry.getAdapter.bind(registry);
        registry.getAdapter = (type) => {
            if (type === '__mock_stuck_stop__') {
                return {
                    async generate(ctx, prompt, _paths, _modelId, meta) {
                        if (prompt === 'stuck-stop') {
                            enteredResolve();
                            // 忽略 abort，模拟 stop 清理卡死
                            return await new Promise(() => { });
                        }
                        return { text: `AFTER_STUCK_STOP:${ctx.page?.name}` };
                    }
                };
            }
            return origGetAdapter(type);
        };

        try {
            const ac = new AbortController();
            const pStuck = worker._executeAdapter({}, '__mock_stuck_stop__', 'm1', 'stuck-stop', [], {
                signal: ac.signal,
                abortCleanupTimeoutMs: 100
            });
            await entered;
            ac.abort(createClientAbortError());
            const res = await pStuck;
            assert.equal(res.aborted, true);
            assert.equal(worker.busyCount, 0);
            assert.equal(worker._activePageOwner, null);
            assert.equal(browserClosed, false);

            const rNext = await worker._executeAdapter({}, '__mock_stuck_stop__', 'm1', 'next', [], {});
            assert.equal(rNext.text, 'AFTER_STUCK_STOP:clean-after-stuck-stop');
        } finally {
            registry.getAdapter = origGetAdapter;
        }
    }

    // 6d. newPage() 失败时：Worker 必须保持 this.page=null, initialized=false（严禁复用脏页），释放锁且不关闭共享 Browser
    {
        let browserClosed = false;
        const dirtyPage = new EventEmitter();
        dirtyPage.name = 'poisoned-unrecreatable-page';
        dirtyPage.isClosed = () => false;
        dirtyPage.url = () => 'https://chatglm.cn/';
        dirtyPage.goto = async () => { throw new Error('goto failed'); };
        dirtyPage.close = async () => { dirtyPage.emit('close'); };

        const worker = new Worker({ browser: {} }, {
            name: 'newpage-fail-test',
            type: 'chatglm_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = dirtyPage;
        worker.browser = {
            isClosed: () => browserClosed,
            close: async () => { browserClosed = true; },
            newPage: async () => { throw new Error('newPage target limit reached'); }
        };

        const origGetAdapter = registry.getAdapter.bind(registry);
        registry.getAdapter = (type) => {
            if (type === '__mock_newpage_fail__') {
                return {
                    async generate() {
                        return { error: '请求超时', retryable: true, pageCleanupConfirmed: false };
                    }
                };
            }
            return origGetAdapter(type);
        };

        try {
            await worker._executeAdapter({}, '__mock_newpage_fail__', 'm1', 'p1', [], {});
            assert.equal(worker.page, null, '重建失败时必须禁止保留原脏页引用');
            assert.equal(worker.initialized, false);
            assert.equal(browserClosed, false, '绝不得关闭共享 Browser');
            assert.equal(worker.busyCount, 0);
            assert.equal(worker._activePageOwner, null);

            // 下次调用尝试重建仍失败时应返回明确错误，绝不复用脏页
            const r2 = await worker._executeAdapter({}, '__mock_newpage_fail__', 'm1', 'p2', [], {});
            assert.match(String(r2.error || ''), /重建标签页失败/);
            assert.equal(worker.page, null);
            assert.equal(worker.busyCount, 0);
            assert.equal(worker._activePageOwner, null);
        } finally {
            registry.getAdapter = origGetAdapter;
        }
    }
});
