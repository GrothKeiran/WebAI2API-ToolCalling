import test from 'node:test';
import assert from 'node:assert/strict';
import {
    safeClick,
    safeScroll,
    safeHover,
    humanType,
    getRealViewport,
    getVisibleClickRect,
    buildSafeHumanPath,
    buildSubmenuHumanPath,
    resetPageInteractionState,
    drainAndResetPageInteractionState,
    isPageInteractionPoisoned,
    getPageInteractionSnapshot
} from '../src/backend/engine/utils.js';
import { CLIENT_ABORTED_CODE, createClientAbortError } from '../src/utils/abort.js';

function createMockClickPage({
    humanizeCursorMode = true,
    viewport = { width: 1280, height: 720 },
    moveDelayMs = 0,
    closeAfterMoves = Infinity
} = {}) {
    const events = [];
    let closed = false;
    let moveCount = 0;
    let cdpCalled = false;
    let cursorClickCalled = false;
    let cursorMoveCalled = false;

    const page = {
        _humanizeCursorMode: humanizeCursorMode,
        isClosed: () => closed,
        closeNow: () => { closed = true; },
        viewportSize: () => ({ ...viewport }),
        context: () => ({
            async newCDPSession() {
                cdpCalled = true;
                throw new Error('CDP is not supported in Firefox/Camoufox');
            }
        }),
        cursor: {
            getLocation: () => ({ x: 10, y: 10 }),
            async moveTo() {
                events.push({ type: 'legacy_moveTo' });
            },
            async click() {
                cursorClickCalled = true;
                throw new Error('SHOULD_NOT_CALL_CURSOR_CLICK');
            },
            async move() {
                cursorMoveCalled = true;
                throw new Error('SHOULD_NOT_CALL_CURSOR_MOVE');
            }
        },
        mouse: {
            async move(x, y) {
                moveCount += 1;
                if (moveDelayMs > 0) {
                    await new Promise((r) => setTimeout(r, moveDelayMs));
                }
                if (moveCount >= closeAfterMoves) {
                    closed = true;
                }
                events.push({ type: 'move', x, y, t: Date.now() });
            },
            async click(x, y, opts = {}) {
                events.push({ type: 'mouse_click', x, y, clickCount: opts.clickCount ?? 1, t: Date.now() });
            },
            async wheel(dx, dy) {
                events.push({ type: 'wheel', dx, dy });
            }
        },
        async evaluate(fn) {
            const prevWindow = globalThis.window;
            globalThis.window = { innerWidth: viewport.width, innerHeight: viewport.height };
            try {
                return fn();
            } finally {
                if (prevWindow === undefined) delete globalThis.window;
                else globalThis.window = prevWindow;
            }
        },
        getMetrics: () => ({
            events,
            moves: events.filter((e) => e.type === 'move'),
            mouseClicks: events.filter((e) => e.type === 'mouse_click'),
            wheels: events.filter((e) => e.type === 'wheel'),
            cdpCalled,
            cursorClickCalled,
            cursorMoveCalled
        })
    };

    return page;
}

function createMockElement({
    box = { x: 200, y: 200, width: 120, height: 36 },
    boxAfterScroll = null,
    scrollHang = false,
    scrollThrows = false,
    occludedBy = null,
    nativeClickThrows = false
} = {}) {
    let currentBox = box;
    let scrollCalls = 0;
    let nativeClicks = [];

    const el = {
        asElement: () => el,
        async boundingBox() {
            return currentBox ? { ...currentBox } : null;
        },
        async scrollIntoViewIfNeeded() {
            scrollCalls += 1;
            if (scrollHang) {
                return await new Promise(() => { });
            }
            if (scrollThrows) {
                throw new Error('scroll failed');
            }
            if (boxAfterScroll) {
                currentBox = boxAfterScroll;
            }
        },
        async click(opts = {}) {
            if (nativeClickThrows) {
                throw new Error('native click failed');
            }
            nativeClicks.push(opts);
        },
        async hover() {},
        async evaluate(fn, arg) {
            const prevWindow = globalThis.window;
            const prevDocument = globalThis.document;
            const prevGetComputedStyle = globalThis.getComputedStyle;
            const prevPerf = globalThis.performance;
            const prevRaf = globalThis.requestAnimationFrame;

            const fakeNode = {
                tagName: 'BUTTON',
                className: 'target-btn',
                parentElement: null,
                getBoundingClientRect: () => currentBox
                    ? {
                        x: currentBox.x,
                        y: currentBox.y,
                        left: currentBox.x,
                        top: currentBox.y,
                        right: currentBox.x + currentBox.width,
                        bottom: currentBox.y + currentBox.height,
                        width: currentBox.width,
                        height: currentBox.height
                    }
                    : { x: 0, y: 0, left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 },
                contains: (other) => other === fakeNode,
                scrollIntoView: () => {
                    scrollCalls += 1;
                    if (boxAfterScroll) currentBox = boxAfterScroll;
                }
            };

            globalThis.window = { innerWidth: 1280, innerHeight: 720 };
            globalThis.getComputedStyle = () => ({ overflow: 'visible', overflowX: 'visible', overflowY: 'visible' });
            globalThis.document = {
                body: {},
                documentElement: {},
                elementFromPoint: () => occludedBy
                    ? { tagName: occludedBy.tagName || 'DIV', className: occludedBy.className || 'overlay-popup' }
                    : fakeNode
            };
            globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 1);

            try {
                return await fn(fakeNode, arg);
            } finally {
                if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
                if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
                if (prevGetComputedStyle === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = prevGetComputedStyle;
                if (prevPerf === undefined) delete globalThis.performance; else globalThis.performance = prevPerf;
                if (prevRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = prevRaf;
            }
        },
        getStats: () => ({ scrollCalls, nativeClicks })
    };

    return el;
}

test('1. safeClick 兼容 CSS selector、Locator、ElementHandle 且已在视口内时不触发多余滚动', async () => {
    const page = createMockClickPage({ humanizeCursorMode: true });
    const elSelector = createMockElement({ box: { x: 100, y: 120, width: 100, height: 32 } });
    const elLocator = createMockElement({ box: { x: 300, y: 180, width: 100, height: 32 } });
    const elHandle = createMockElement({ box: { x: 500, y: 240, width: 100, height: 32 } });

    page.$ = async (sel) => (sel === '.btn-sel' ? elSelector : null);
    const locator = { async elementHandle() { return elLocator; } };

    await safeClick(page, '.btn-sel', { bias: 'button', waitStable: false, timeout: 2000 });
    await safeClick(page, locator, { bias: 'center', waitStable: false, timeout: 2000, clickCount: 2 });
    await safeClick(page, elHandle, { bias: 'input', waitStable: true, timeout: 2000 });

    assert.equal(elSelector.getStats().scrollCalls, 0, '已在视口内不应触发 scrollIntoViewIfNeeded');
    assert.equal(elLocator.getStats().scrollCalls, 0, '已在视口内不应触发 scrollIntoViewIfNeeded');
    assert.equal(elHandle.getStats().scrollCalls, 0, '已在视口内不应触发 scrollIntoViewIfNeeded');

    const m = page.getMetrics();
    assert.ok(m.moves.length >= 10, `ghost-cursor 模式必须存在多步鼠标移动轨迹，实际 ${m.moves.length}`);
    assert.equal(m.mouseClicks.length, 3);
    assert.equal(m.mouseClicks[1].clickCount, 2, 'clickCount=2 应原样透传');
    assert.equal(m.cdpCalled, false);
    assert.equal(m.cursorClickCalled, false);

    // 验证每次点击前均有先发生的鼠标移动
    const firstClickIdx = m.events.findIndex((e) => e.type === 'mouse_click');
    assert.ok(firstClickIdx > 0 && m.events[firstClickIdx - 1].type === 'move');
});

test('2. elementHandle() 缓慢与 scrollIntoViewIfNeeded() 挂起均受预算约束，绝不卡死默认 30 秒', async () => {
    const page = createMockClickPage({ humanizeCursorMode: true });

    // 2a. elementHandle() 永不返回 -> 在预算内超时
    const slowLocator = {
        elementHandle() {
            return new Promise(() => { });
        }
    };
    const t0 = Date.now();
    await assert.rejects(
        () => safeClick(page, slowLocator, { timeout: 120, cursorSpeed: 1000, waitStable: false }),
        /CLICK_TIMEOUT/
    );
    const elapsedSlow = Date.now() - t0;
    assert.ok(elapsedSlow < 1200, `缓慢 elementHandle 应在预算内退出，实际耗时 ${elapsedSlow}ms`);

    // 2b. scrollIntoViewIfNeeded() 挂起且目标在视口外 -> 有界超时后回退 DOM scrollIntoView 成功滚入并点击
    const hangingScrollEl = createMockElement({
        box: { x: 200, y: 900, width: 100, height: 32 },
        boxAfterScroll: { x: 200, y: 300, width: 100, height: 32 },
        scrollHang: true
    });
    const t1 = Date.now();
    await safeClick(page, hangingScrollEl, { timeout: 900, cursorSpeed: 200, waitStable: false });
    const elapsedScroll = Date.now() - t1;
    assert.ok(elapsedScroll < 2500, `挂起的 scrollIntoViewIfNeeded 不应卡满 30 秒，实际 ${elapsedScroll}ms`);
    assert.ok(page.getMetrics().mouseClicks.length === 1);
    assert.ok(page.getMetrics().mouseClicks[0].y >= 300 && page.getMetrics().mouseClicks[0].y <= 332);
});

test('3. boundingBox() === null 时绝不调用 page.cursor.click(el) 或 Chromium CDP 分支', async () => {
    const page = createMockClickPage({ humanizeCursorMode: true });
    const nullBoxEl = createMockElement({ box: null });

    await assert.rejects(
        () => safeClick(page, nullBoxEl, { timeout: 500, waitStable: false }),
        /TARGET_NOT_VISIBLE/
    );
    const m = page.getMetrics();
    assert.equal(m.cdpCalled, false);
    assert.equal(m.cursorClickCalled, false);
    assert.equal(m.mouseClicks.length, 0);

    // safeScroll 遇到空盒模型同样不得进入 page.cursor.move(el)
    const noHoverNullEl = {
        asElement: () => noHoverNullEl,
        async boundingBox() { return null; }
    };
    await assert.rejects(
        () => safeScroll(page, noHoverNullEl, { deltaY: 120, timeout: 400 }),
        /TARGET_NOT_VISIBLE/
    );
    assert.equal(page.getMetrics().cursorMoveCalled, false);
});

test('4. 视口交集计算、视口外先滚后测、部分视口外仅点交集，且被遮挡时拒绝穿透点击', async () => {
    // 4a. getVisibleClickRect 边界
    assert.equal(getVisibleClickRect({ x: 100, y: 650, width: 40, height: 20 }, { width: 1100, height: 640 }), null);
    assert.deepEqual(
        getVisibleClickRect({ x: 1080, y: 620, width: 60, height: 40 }, { width: 1100, height: 640 }),
        { x: 1080, y: 620, width: 20, height: 20 }
    );

    // 4b. 部分位于视口外（即使滚动后仍在边缘） -> 仅点击真实交集内坐标
    const page = createMockClickPage({ humanizeCursorMode: true, viewport: { width: 1100, height: 640 } });
    const partialEl = createMockElement({
        box: { x: 1060, y: 610, width: 80, height: 60 },
        boxAfterScroll: { x: 1060, y: 610, width: 80, height: 60 }
    });
    await safeClick(page, partialEl, { timeout: 1500, waitStable: false });
    const pt = page.getMetrics().mouseClicks[0];
    assert.ok(pt.x >= 1060 && pt.x <= 1100, `x=${pt.x} 必须落在视口交集 [1060,1100]`);
    assert.ok(pt.y >= 610 && pt.y <= 640, `y=${pt.y} 必须落在视口交集 [610,640]`);

    // 4c. 完全位于视口外且滚动无效 -> 绝不强行钳位到边缘点空
    const permanentlyOutEl = createMockElement({
        box: { x: 200, y: 800, width: 60, height: 30 },
        boxAfterScroll: { x: 200, y: 800, width: 60, height: 30 }
    });
    await assert.rejects(
        () => safeClick(page, permanentlyOutEl, { timeout: 1000, waitStable: false }),
        /TARGET_OUT_OF_VIEWPORT/
    );

    // 4d. 元素被弹窗遮挡（verifyHit: true） -> 抛出 TARGET_OCCLUDED 且不执行任何点击
    const occludedEl = createMockElement({
        box: { x: 220, y: 260, width: 300, height: 32 },
        occludedBy: { tagName: 'DIV', className: 'wms-popup__auth' }
    });
    const clicksBefore = page.getMetrics().mouseClicks.length;
    await assert.rejects(
        () => safeClick(page, occludedEl, { bias: 'input', verifyHit: true, waitStable: false, timeout: 1500 }),
        /TARGET_OCCLUDED.*wms-popup__auth/
    );
    assert.equal(page.getMetrics().mouseClicks.length, clicksBefore, '被遮挡时不得发出鼠标点击');
});

test('5. Camoufox 原生模式 ("camou") 与普通模式 (false) 保留原生点击路径', async () => {
    for (const mode of ['camou', false]) {
        const page = createMockClickPage({ humanizeCursorMode: mode });
        const el = createMockElement({ box: { x: 100, y: 100, width: 100, height: 32 } });
        await safeClick(page, el, { clickCount: 2, waitStable: false, timeout: 1500 });
        assert.equal(el.getStats().nativeClicks.length, 1);
        assert.equal(el.getStats().nativeClicks[0].clickCount, 2);
        assert.equal(el.getStats().nativeClicks[0].force, true);
        assert.equal(page.getMetrics().mouseClicks.length, 0);
    }
});

test('6. 超时后立即中止移动、绝不发出迟到点击且无残留后台移动；页面关闭无未捕获异常', async () => {
    // 6a. 慢速移动触发超时 -> 立即停止且后续不再增加 move，更不触发 mouse.click
    const slowMovePage = createMockClickPage({ humanizeCursorMode: true, moveDelayMs: 40 });
    const el = createMockElement({ box: { x: 900, y: 500, width: 100, height: 32 } });
    await assert.rejects(
        () => safeClick(slowMovePage, el, { timeout: 80, cursorSpeed: 1000, waitStable: false }),
        /CLICK_TIMEOUT/
    );
    const movesAtReject = slowMovePage.getMetrics().moves.length;
    const clicksAtReject = slowMovePage.getMetrics().mouseClicks.length;
    assert.equal(clicksAtReject, 0, '超时后绝不得执行迟到点击');

    await new Promise((r) => setTimeout(r, 220));
    assert.equal(slowMovePage.getMetrics().mouseClicks.length, 0, '超时等待后依然绝不得出现迟到点击');
    assert.ok(
        slowMovePage.getMetrics().moves.length <= movesAtReject + 1,
        `超时后不得继续残留后台轨迹循环 (atReject=${movesAtReject}, later=${slowMovePage.getMetrics().moves.length})`
    );

    // 6b. 同一页面串行化：并发发起两次点击时不交错执行
    const serialPage = createMockClickPage({ humanizeCursorMode: true, moveDelayMs: 2 });
    const elA = createMockElement({ box: { x: 100, y: 100, width: 60, height: 30 } });
    const elB = createMockElement({ box: { x: 600, y: 400, width: 60, height: 30 } });
    await Promise.all([
        safeClick(serialPage, elA, { waitStable: false, cursorSpeed: 200, timeout: 3000 }),
        safeClick(serialPage, elB, { waitStable: false, cursorSpeed: 200, timeout: 3000 })
    ]);
    const evs = serialPage.getMetrics().events;
    const clickIndices = evs.map((e, idx) => (e.type === 'mouse_click' ? idx : -1)).filter((i) => i >= 0);
    assert.equal(clickIndices.length, 2);
    assert.ok(clickIndices[0] > 0 && clickIndices[1] > clickIndices[0] + 1, '两次点击应完全串行，各有独立移动段');

    // 6c. 移动途中页面关闭 -> 清晰报错 PAGE_CLOSED，无未捕获异常
    let unhandled = 0;
    const onUnhandled = () => { unhandled += 1; };
    process.on('unhandledRejection', onUnhandled);
    try {
        const closingPage = createMockClickPage({ humanizeCursorMode: true, closeAfterMoves: 3 });
        await assert.rejects(
            () => safeClick(closingPage, el, { waitStable: false, cursorSpeed: 100, timeout: 2000 }),
            /PAGE_CLOSED/
        );
        await safeHover(closingPage, el, { timeout: 500 }).catch(() => { });
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(unhandled, 0, '页面关闭时不得产生未捕获 Promise rejection');
    } finally {
        process.off('unhandledRejection', onUnhandled);
    }
});

test('7. 防御 ghost-cursor 同点 NaN 污染、超短距离、非有限坐标与步数上限裁剪', async () => {
    // 7a. 同点与超短距离（0px / 1px / 1.5px）绝不产出 NaN
    for (const [start, dest] of [
        [{ x: 100, y: 100 }, { x: 100, y: 100 }],
        [{ x: 100, y: 100 }, { x: 100.5, y: 100 }],
        [{ x: 100, y: 100 }, { x: 101, y: 101 }]
    ]) {
        const pts = buildSafeHumanPath(start, dest, { cursorSpeed: 55, viewport: { width: 1280, height: 720 } });
        assert.ok(pts.length >= 2);
        assert.ok(pts.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)), '轨迹不得包含 NaN/Infinity');
        assert.deepEqual(pts[pts.length - 1], dest);
    }

    // 7b. 底层路径生成器返回 NaN / Infinity 或抛错 -> 自动回退有限二次贝塞尔弧线，绝不出现 NaN
    const nanFallback = buildSafeHumanPath(
        { x: 10, y: 20 },
        { x: 600, y: 400 },
        {
            viewport: { width: 1280, height: 720 },
            maxPoints: 24,
            pathGenerator: () => [{ x: 10, y: 20 }, { x: NaN, y: Infinity }, { x: 600, y: 400 }]
        }
    );
    assert.ok(nanFallback.length >= 8 && nanFallback.length <= 24);
    assert.ok(nanFallback.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)));
    assert.deepEqual(nanFallback[nanFallback.length - 1], { x: 600, y: 400 });

    const throwFallback = buildSafeHumanPath(
        { x: NaN, y: Infinity },
        { x: 500, y: 300 },
        {
            viewport: { width: 1280, height: 720 },
            maxPoints: 20,
            pathGenerator: () => { throw new Error('broken generator'); }
        }
    );
    assert.ok(throwFallback.length >= 8 && throwFallback.length <= 20);
    assert.ok(throwFallback.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)));

    // 7c. 轨迹长度上限裁剪（如 200 点 -> 裁剪至 <= 36 点且终点精确对齐）
    const dense = buildSafeHumanPath(
        { x: 0, y: 0 },
        { x: 1000, y: 600 },
        {
            viewport: { width: 1280, height: 720 },
            maxPoints: 30,
            pathGenerator: () => Array.from({ length: 200 }, (_, i) => ({ x: i * 5, y: i * 3 }))
        }
    );
    assert.equal(dense.length, 30);
    assert.deepEqual(dense[dense.length - 1], { x: 1000, y: 600 });

    // 7d. 目标坐标本身为 NaN 时拒绝执行
    assert.throws(
        () => buildSafeHumanPath({ x: 10, y: 10 }, { x: NaN, y: 50 }),
        /TARGET_INVALID_POINT/
    );

    // 7e. 连续点击完全相同 4x4 极小目标（复现反复回点同一按钮）+ 初始损坏 cursor.getLocation() 均无 NaN 且正常触发点击
    const page = createMockClickPage({ humanizeCursorMode: true });
    page.cursor.getLocation = () => ({ x: NaN, y: Infinity });
    const tinyBtn = createMockElement({ box: { x: 100, y: 100, width: 4, height: 4 } });
    await safeClick(page, tinyBtn, { bias: 'center', waitStable: false, timeout: 2000, cursorSpeed: 55 });
    await safeClick(page, tinyBtn, { bias: 'center', waitStable: false, timeout: 2000, cursorSpeed: 55 });
    await safeClick(page, tinyBtn, { bias: 'center', waitStable: false, timeout: 2000, cursorSpeed: 55 });

    const m = page.getMetrics();
    assert.equal(m.mouseClicks.length, 3, '连续三次点击同一微小按钮均应成功');
    assert.ok(m.moves.length >= 6, '每次点击前应产生真实有限鼠标移动');
    assert.ok(m.moves.every(mv => Number.isFinite(mv.x) && Number.isFinite(mv.y)), '所有 mousemove 必须为有限坐标');
    assert.ok(m.mouseClicks.every(ck => Number.isFinite(ck.x) && Number.isFinite(ck.y)), '所有 mouse.click 必须为有限坐标');
});

test('8. resetPageInteractionState 取消滞留轨迹并支持 Qwen -> ChatGLM -> Qwen 连续切换后恢复完整拟人轨迹', async () => {
    // 8a. 慢速移动途中调用 resetPageInteractionState() -> generation 变更立即中止旧轨迹且不发出迟到点击
    const slowPage = createMockClickPage({ humanizeCursorMode: true, moveDelayMs: 25 });
    const target = createMockElement({ box: { x: 700, y: 400, width: 100, height: 32 } });
    const clickPromise = safeClick(slowPage, target, { waitStable: false, cursorSpeed: 55, timeout: 3000 });
    await new Promise((r) => setTimeout(r, 60));
    const resetInfo = resetPageInteractionState(slowPage);
    assert.ok(resetInfo.generation >= 1);
    await assert.rejects(() => clickPromise, /CLICK_TIMEOUT/);
    assert.equal(slowPage.getMetrics().mouseClicks.length, 0, 'generation 取消后不得发出迟到点击');
    const snapAfterCancel = getPageInteractionSnapshot(slowPage);
    assert.equal(snapAfterCancel.hasActiveOperation, false, '结束后 activeOperation 必须清空');

    // 8b. 模拟 Qwen -> ChatGLM -> Qwen 连续切换模型/导航：每次 reset 后下一次点击仍产出多步有限拟人移动 + 精准点击
    const multiPage = createMockClickPage({ humanizeCursorMode: true });
    const rounds = [
        { name: 'qwen_1', box: { x: 180, y: 90, width: 140, height: 32 } },
        { name: 'chatglm_1', box: { x: 340, y: 540, width: 160, height: 36 } },
        { name: 'qwen_2', box: { x: 220, y: 580, width: 260, height: 40 } }
    ];
    for (let i = 0; i < rounds.length; i++) {
        resetPageInteractionState(multiPage);
        const movesBefore = multiPage.getMetrics().moves.length;
        const clicksBefore = multiPage.getMetrics().mouseClicks.length;
        const el = createMockElement({ box: rounds[i].box });
        await safeClick(multiPage, el, { bias: 'button', waitStable: false, cursorSpeed: 55, timeout: 2500 });
        const movesAfter = multiPage.getMetrics().moves.length;
        const clicksAfter = multiPage.getMetrics().mouseClicks.length;
        assert.ok(movesAfter - movesBefore >= 6, `${rounds[i].name} 必须产生完整多步鼠标移动，实际 ${movesAfter - movesBefore}`);
        assert.equal(clicksAfter - clicksBefore, 1, `${rounds[i].name} 必须精确点击 1 次`);
        assert.ok(
            multiPage.getMetrics().moves.slice(movesBefore).every(p => Number.isFinite(p.x) && Number.isFinite(p.y)),
            `${rounds[i].name} 移动坐标必须全部有限`
        );
    }
    assert.equal(multiPage.getMetrics().cdpCalled, false);
    assert.equal(multiPage.getMetrics().cursorClickCalled, false);
});

test('9. 悬停二级菜单走廊拟人轨迹（向右/向左展开、垂直错位、热区不越界、无走廊拒绝与移动后目标消失阻断点击）', async () => {
    const inRect = (pt, r, tol = 2) =>
        pt.x >= r.x - tol && pt.x <= r.x + r.width + tol &&
        pt.y >= r.y - tol && pt.y <= r.y + r.height + tol;

    // 9a. 向右展开（ChatGLM 联网搜索 -> 关闭）：所有移动点必须严格位于父项或子菜单热区内，无 NaN 且 <= 36 步
    const parentRight = { x: 71, y: 412, width: 160, height: 40 };
    const popupRight = { x: 234, y: 413, width: 240, height: 142 };
    const destRight = { x: 354, y: 515 };
    const rightPts = buildSafeHumanPath(
        { x: 151, y: 432 },
        destRight,
        {
            pathStyle: 'submenu',
            corridor: { parentRect: parentRight, popupRect: popupRight },
            viewport: { width: 1100, height: 640 },
            maxPoints: 36
        }
    );
    assert.ok(rightPts.length >= 6 && rightPts.length <= 36, `走廊步数应在 [6,36]，实际 ${rightPts.length}`);
    assert.ok(rightPts.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)), '走廊坐标必须全部有限');
    assert.ok(
        rightPts.every(p => inRect(p, parentRight) || inRect(p, popupRight)),
        `向右走廊所有点必须留在父项或子菜单热区内: ${JSON.stringify(rightPts.filter(p => !inRect(p, parentRight) && !inRect(p, popupRight)))}`
    );
    assert.deepEqual(rightPts[rightPts.length - 1], destRight);

    // 9b. 向左展开（右侧贴边自动翻转的思考强度子菜单）：全程留在热区内且先向左跨越间隙
    const parentLeft = { x: 720, y: 420, width: 210, height: 40 };
    const popupLeft = { x: 540, y: 390, width: 170, height: 150 };
    const destLeft = { x: 620, y: 500 };
    const leftPts = buildSubmenuHumanPath(
        { x: 825, y: 440 },
        destLeft,
        {
            corridor: { parentRect: parentLeft, popupRect: popupLeft },
            viewport: { width: 1100, height: 640 },
            maxPoints: 36
        }
    );
    assert.ok(leftPts.length >= 6 && leftPts.length <= 36);
    assert.ok(leftPts.every(p => inRect(p, parentLeft) || inRect(p, popupLeft)), '向左走廊所有点必须留在父项或子菜单热区内');
    assert.deepEqual(leftPts[leftPts.length - 1], destLeft);

    // 9c. 垂直轻微错位（父项与子菜单无直接 Y 重叠但在允许阈值内）：单步直跨间隙后进入子菜单内部
    const parentOffset = { x: 100, y: 360, width: 150, height: 34 };
    const popupOffset = { x: 256, y: 406, width: 200, height: 110 };
    const destOffset = { x: 340, y: 480 };
    const offsetPts = buildSubmenuHumanPath(
        { x: 175, y: 377 },
        destOffset,
        {
            corridor: { parentRect: parentOffset, popupRect: popupOffset },
            viewport: { width: 1100, height: 640 }
        }
    );
    assert.ok(offsetPts.every(p => inRect(p, parentOffset) || inRect(p, popupOffset)), '轻微垂直错位走廊点也应全部落在父项或子菜单内');
    assert.deepEqual(offsetPts[offsetPts.length - 1], destOffset);

    // 9d. 无安全走廊（缺失矩形 / 间距过大 / 目标不在子菜单内）：拒绝执行，绝不回退随机大弧线
    assert.throws(
        () => buildSafeHumanPath({ x: 10, y: 10 }, { x: 300, y: 300 }, { pathStyle: 'submenu', corridor: { parentRect: null, popupRect: popupRight } }),
        /SUBMENU_CORRIDOR_UNAVAILABLE/
    );
    assert.throws(
        () => buildSubmenuHumanPath({ x: 150, y: 430 }, { x: 600, y: 430 }, {
            corridor: { parentRect: parentRight, popupRect: { x: 500, y: 410, width: 180, height: 100 } }
        }),
        /SUBMENU_CORRIDOR_UNAVAILABLE/
    );
    assert.throws(
        () => buildSubmenuHumanPath({ x: 150, y: 430 }, { x: 900, y: 100 }, {
            corridor: { parentRect: parentRight, popupRect: popupRight }
        }),
        /SUBMENU_CORRIDOR_UNAVAILABLE/
    );

    // 9e. 移动结束后、点击前目标突然消失/被遮挡 -> safeClick 必须阻断，严禁发出 mouse.click
    let movedSteps = 0;
    const vanishPage = createMockClickPage({ humanizeCursorMode: true, viewport: { width: 1100, height: 640 } });
    const origMove = vanishPage.mouse.move.bind(vanishPage.mouse);
    vanishPage.mouse.move = async (x, y) => {
        movedSteps += 1;
        return await origMove(x, y);
    };
    const vanishingEl = {
        asElement: () => vanishingEl,
        async boundingBox() {
            // 移动开始后子菜单收起 -> boundingBox 变为 null
            return movedSteps > 0 ? null : { x: 250, y: 490, width: 200, height: 40 };
        },
        async evaluate(fn, arg) {
            const box = movedSteps > 0 ? { x: 0, y: 0, width: 0, height: 0 } : { x: 250, y: 490, width: 200, height: 40 };
            const fakeNode = {
                tagName: 'BUTTON',
                className: 'submenu-item',
                parentElement: null,
                getBoundingClientRect: () => ({ ...box, left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height }),
                contains: (o) => o === fakeNode
            };
            const prevW = globalThis.window;
            const prevD = globalThis.document;
            const prevCS = globalThis.getComputedStyle;
            globalThis.window = { innerWidth: 1100, height: 640, innerHeight: 640 };
            globalThis.getComputedStyle = () => ({ overflow: 'visible', overflowX: 'visible', overflowY: 'visible' });
            globalThis.document = {
                body: {},
                documentElement: {},
                elementFromPoint: () => movedSteps > 0
                    ? { tagName: 'DIV', className: 'underlying-page' }
                    : fakeNode
            };
            try {
                return await fn(fakeNode, arg);
            } finally {
                if (prevW === undefined) delete globalThis.window; else globalThis.window = prevW;
                if (prevD === undefined) delete globalThis.document; else globalThis.document = prevD;
                if (prevCS === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = prevCS;
            }
        }
    };
    await assert.rejects(
        () => safeClick(vanishPage, vanishingEl, {
            bias: 'center',
            waitStable: false,
            verifyHit: true,
            pathStyle: 'submenu',
            corridor: { parentRect: parentRight, popupRect: popupRight },
            timeout: 2000
        }),
        /TARGET_NOT_VISIBLE|TARGET_OCCLUDED/
    );
    assert.ok(vanishPage.getMetrics().moves.length >= 4, '移动过程应已执行拟人轨迹');
    assert.equal(vanishPage.getMetrics().mouseClicks.length, 0, '移动后目标消失绝不得发出 mouse.click');

    // 9f. 走廊模式下移动后命中检测 evaluate() 抛错或超时 -> 严格拒绝，绝不跳过校验放行点击（零 mouse.click）
    for (const failMode of ['throw', 'timeout']) {
        let postMoves = 0;
        const hitFailPage = createMockClickPage({ humanizeCursorMode: true, viewport: { width: 1100, height: 640 } });
        const origHitMove = hitFailPage.mouse.move.bind(hitFailPage.mouse);
        hitFailPage.mouse.move = async (x, y) => {
            postMoves += 1;
            return await origHitMove(x, y);
        };
        const hitFailEl = {
            asElement: () => hitFailEl,
            async boundingBox() {
                return { x: 250, y: 490, width: 200, height: 40 };
            },
            async evaluate(fn, arg) {
                if (postMoves > 0) {
                    if (failMode === 'throw') {
                        throw new Error('Execution context was destroyed');
                    }
                    return await new Promise(() => { });
                }
                const box = { x: 250, y: 490, width: 200, height: 40 };
                const fakeNode = {
                    tagName: 'BUTTON',
                    className: 'submenu-item',
                    parentElement: null,
                    getBoundingClientRect: () => ({ ...box, left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height }),
                    contains: (o) => o === fakeNode
                };
                const prevW = globalThis.window;
                const prevD = globalThis.document;
                const prevCS = globalThis.getComputedStyle;
                globalThis.window = { innerWidth: 1100, innerHeight: 640 };
                globalThis.getComputedStyle = () => ({ overflow: 'visible', overflowX: 'visible', overflowY: 'visible' });
                globalThis.document = { body: {}, documentElement: {}, elementFromPoint: () => fakeNode };
                try {
                    return await fn(fakeNode, arg);
                } finally {
                    if (prevW === undefined) delete globalThis.window; else globalThis.window = prevW;
                    if (prevD === undefined) delete globalThis.document; else globalThis.document = prevD;
                    if (prevCS === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = prevCS;
                }
            }
        };
        await assert.rejects(
            () => safeClick(hitFailPage, hitFailEl, {
                bias: 'center',
                waitStable: false,
                verifyHit: true,
                pathStyle: 'submenu',
                corridor: { parentRect: parentRight, popupRect: popupRight },
                timeout: 2200
            }),
            /TARGET_OCCLUDED.*无法确认子菜单目标命中/
        );
        assert.ok(hitFailPage.getMetrics().moves.length >= 4, `failMode=${failMode}: 移动过程应已完成`);
        assert.equal(hitFailPage.getMetrics().mouseClicks.length, 0, `failMode=${failMode}: 命中检测失败时绝不得发出 mouse.click`);
    }

    // 9g. 移动后命中复验期间调用 resetPageInteractionState() 重置 generation -> 旧点击立即取消，零 mouse.click
    let genMoves = 0;
    const genPage = createMockClickPage({ humanizeCursorMode: true, viewport: { width: 1100, height: 640 } });
    const origGenMove = genPage.mouse.move.bind(genPage.mouse);
    genPage.mouse.move = async (x, y) => {
        genMoves += 1;
        return await origGenMove(x, y);
    };
    let generationResetDuringPostHit = false;
    const genEl = {
        asElement: () => genEl,
        async boundingBox() {
            return { x: 250, y: 490, width: 200, height: 40 };
        },
        async evaluate(fn, arg) {
            if (genMoves > 0 && !generationResetDuringPostHit) {
                generationResetDuringPostHit = true;
                resetPageInteractionState(genPage);
            }
            const box = { x: 250, y: 490, width: 200, height: 40 };
            const fakeNode = {
                tagName: 'BUTTON',
                className: 'submenu-item',
                parentElement: null,
                getBoundingClientRect: () => ({ ...box, left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height }),
                contains: (o) => o === fakeNode
            };
            const prevW = globalThis.window;
            const prevD = globalThis.document;
            const prevCS = globalThis.getComputedStyle;
            globalThis.window = { innerWidth: 1100, innerHeight: 640 };
            globalThis.getComputedStyle = () => ({ overflow: 'visible', overflowX: 'visible', overflowY: 'visible' });
            globalThis.document = { body: {}, documentElement: {}, elementFromPoint: () => fakeNode };
            try {
                return await fn(fakeNode, arg);
            } finally {
                if (prevW === undefined) delete globalThis.window; else globalThis.window = prevW;
                if (prevD === undefined) delete globalThis.document; else globalThis.document = prevD;
                if (prevCS === undefined) delete globalThis.getComputedStyle; else globalThis.getComputedStyle = prevCS;
            }
        }
    };
    await assert.rejects(
        () => safeClick(genPage, genEl, {
            bias: 'center',
            waitStable: false,
            verifyHit: true,
            pathStyle: 'submenu',
            corridor: { parentRect: parentRight, popupRect: popupRight },
            timeout: 2200
        }),
        /CLICK_TIMEOUT/
    );
    assert.equal(generationResetDuringPostHit, true, '应在移动后命中复验阶段触发 generation 重置');
    assert.equal(genPage.getMetrics().mouseClicks.length, 0, 'generation 重置后旧操作绝不得继续执行 mouse.click');
});

test('10. 客户端 signal 在 safeClick 鼠标移动途中与 humanType 输入途中取消：立即中断且后续零误点/零按键', async () => {
    // 10a. safeClick 移动第 3 步时触发客户端取消 -> 立刻抛 CLIENT_ABORTED，绝不触发 mouse.click，且无残留后台 move
    const clickPage = createMockClickPage({ humanizeCursorMode: true, moveDelayMs: 12 });
    const acClick = new AbortController();
    const origMove = clickPage.mouse.move.bind(clickPage.mouse);
    let moveSteps = 0;
    clickPage.mouse.move = async (x, y) => {
        moveSteps += 1;
        await origMove(x, y);
        if (moveSteps === 3) {
            acClick.abort(createClientAbortError());
        }
    };

    const btn = createMockElement({ box: { x: 850, y: 480, width: 110, height: 36 } });
    await assert.rejects(
        () => safeClick(clickPage, btn, {
            bias: 'button',
            waitStable: false,
            timeout: 4000,
            cursorSpeed: 100,
            signal: acClick.signal
        }),
        (err) => err?.code === CLIENT_ABORTED_CODE
    );

    const movesAtAbort = clickPage.getMetrics().moves.length;
    assert.equal(clickPage.getMetrics().mouseClicks.length, 0, '移动途中取消绝不得触发 mouse.click');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(clickPage.getMetrics().mouseClicks.length, 0, '取消等待后依然绝不得出现迟到点击');
    assert.equal(clickPage.getMetrics().moves.length, movesAtAbort, '取消后绝不得残留后台鼠标移动');

    // 10b. humanType 逐字输入第 3 个字符时触发客户端取消 -> 立刻抛 CLIENT_ABORTED 且停止后续按键
    const typedChars = [];
    const acType = new AbortController();
    const typePage = {
        _humanizeCursorMode: false,
        keyboard: {
            async down() { },
            async up() { },
            async press() { },
            async type(ch) {
                typedChars.push(ch);
                if (typedChars.length === 3) {
                    acType.abort(createClientAbortError());
                }
            }
        }
    };
    const fakeInput = { async focus() { } };
    await assert.rejects(
        () => humanType(typePage, fakeInput, 'abcdefghijklmnopqrstuvwx', {
            skipFocus: true,
            signal: acType.signal
        }),
        (err) => err?.code === CLIENT_ABORTED_CODE
    );
    const countAtAbort = typedChars.length;
    assert.ok(countAtAbort <= 4, `取消后应立即停止逐字输入，实际输入 ${countAtAbort} 字符`);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(typedChars.length, countAtAbort, '取消后不得继续追加按键');
});

test('11. verifyHit 命中检测超时或异常时必须 fail-closed（严禁伪报 ok:true 绕过遮挡校验）', async () => {
    // 11a. 移动前命中检测 evaluate 抛错 -> 必须以 TARGET_OCCLUDED 阻断点击且零 mouse.click
    {
        const page = createMockClickPage({ humanizeCursorMode: true });
        const el = {
            asElement() { return this; },
            async boundingBox() { return { x: 200, y: 200, width: 100, height: 36 }; },
            async evaluate(_fn, arg) {
                if (arg && typeof arg === 'object' && 'x' in arg) {
                    throw new Error('Execution context was destroyed during hit test');
                }
                return { x: 200, y: 200, width: 100, height: 36 };
            }
        };
        await assert.rejects(
            () => safeClick(page, el, { bias: 'button', waitStable: false, verifyHit: true, timeout: 1500 }),
            /TARGET_OCCLUDED.*hit_test_error/
        );
        assert.equal(page.getMetrics().mouseClicks.length, 0, '命中检测抛错时严禁执行 mouse.click');
    }

    // 11b. 移动后命中复验 evaluate 超时 -> 必须以 TARGET_OCCLUDED 阻断点击且零 mouse.click
    {
        const page = createMockClickPage({ humanizeCursorMode: true });
        let hitCallCount = 0;
        const el = {
            asElement() { return this; },
            async boundingBox() { return { x: 200, y: 200, width: 100, height: 36 }; },
            async evaluate(_fn, arg) {
                if (arg && typeof arg === 'object' && 'x' in arg) {
                    hitCallCount += 1;
                    if (hitCallCount === 1) {
                        return { ok: true, reason: 'ok', hitTag: 'BUTTON', hitClass: 'ok-btn' };
                    }
                    // 第二次（移动完成后复验）模拟挂死超时
                    await new Promise((r) => setTimeout(r, 2500));
                    return { ok: true, reason: 'ok' };
                }
                return { x: 200, y: 200, width: 100, height: 36 };
            }
        };
        await assert.rejects(
            () => safeClick(page, el, { bias: 'button', waitStable: false, verifyHit: true, timeout: 3000 }),
            /TARGET_OCCLUDED.*hit_test_timeout/
        );
        assert.equal(page.getMetrics().mouseClicks.length, 0, '移动后命中复验超时严禁继续执行 mouse.click');
    }
});

test('12. 页面操作有界超时与交互队列毒化防死锁：viewport/queue/mouse.move/humanType 卡死均在预算内退出且不并发复用脏页', async () => {
    // 12a. getRealViewport() 遇挂死 page.evaluate -> 有界超时后回退 viewportSize()，绝不永久阻塞
    {
        const hangVpPage = {
            viewportSize: () => ({ width: 1100, height: 640 }),
            evaluate: () => new Promise(() => { })
        };
        const t0 = Date.now();
        const vp = await getRealViewport(hangVpPage, { timeoutMs: 120 });
        const elapsed = Date.now() - t0;
        assert.ok(elapsed < 800, `getRealViewport 应在超时预算内返回，实际 ${elapsed}ms`);
        assert.equal(vp.width, 1100);
        assert.equal(vp.height, 640);
    }

    // 12b. 前序交互操作永不返回 + mouse.move 挂死 -> 后续点击有界退出并标记页面毒化，resetPageInteractionState 绝不放行并发踩踏，换新页后正常恢复
    {
        let moveCallCount = 0;
        const stuckPage = createMockClickPage({ humanizeCursorMode: true });
        stuckPage.mouse.move = async () => {
            moveCallCount += 1;
            // 模拟底层 Camoufox/Playwright IPC 永不返回
            return await new Promise(() => { });
        };
        const btn = createMockElement({ box: { x: 300, y: 260, width: 100, height: 36 } });

        const p1 = safeClick(stuckPage, btn, { waitStable: false, timeout: 140, cursorSpeed: 1000 });
        await assert.rejects(() => p1, /CLICK_TIMEOUT/);
        assert.equal(stuckPage.getMetrics().mouseClicks.length, 0, 'mouse.move 挂死后绝不得发出迟到点击');

        // 重置交互状态绝不可盲目清空 state.queue 允许与未落地旧操作并发
        resetPageInteractionState(stuckPage);
        const drainRes = await drainAndResetPageInteractionState(stuckPage, { timeoutMs: 120 });
        assert.equal(drainRes.drained, false, '仍有挂死在途操作时 drain 必须报告未排空');
        assert.equal(drainRes.poisoned, true, '排空失败必须标记页面交互已毒化');
        assert.equal(isPageInteractionPoisoned(stuckPage), true);
        assert.equal(getPageInteractionSnapshot(stuckPage)?.poisoned, true);

        const movesBeforeSecond = moveCallCount;
        await assert.rejects(
            () => safeClick(stuckPage, btn, { waitStable: false, timeout: 200, cursorSpeed: 1000 }),
            /PAGE_INTERACTION_POISONED/
        );
        assert.equal(moveCallCount, movesBeforeSecond, '毒化页面绝不得再次下发并发鼠标移动');

        // 切至干净新页面后，拟人点击完全恢复正常（且 TARGET_OCCLUDED 仍 fail-closed）
        const freshPage = createMockClickPage({ humanizeCursorMode: true });
        await safeClick(freshPage, btn, { waitStable: false, timeout: 1500, cursorSpeed: 100, verifyHit: true });
        assert.equal(freshPage.getMetrics().mouseClicks.length, 1);
        assert.ok(freshPage.getMetrics().moves.length >= 4);

        const occludedBtn = createMockElement({
            box: { x: 300, y: 260, width: 100, height: 36 },
            occludedBy: { tagName: 'DIV', className: 'modal-mask' }
        });
        await assert.rejects(
            () => safeClick(freshPage, occludedBtn, { waitStable: false, timeout: 1000, verifyHit: true }),
            /TARGET_OCCLUDED/
        );
        assert.equal(freshPage.getMetrics().mouseClicks.length, 1, 'TARGET_OCCLUDED 必须继续 fail-closed');
    }

    // 12c. serialized queue 并发场景：操作 A 挂死 -> 排队中的操作 B 在预算内报 CLICK_TIMEOUT(interaction_queue) 并标记毒化
    {
        let releaseFirstOp = null;
        const slowPage = createMockClickPage({ humanizeCursorMode: true });
        slowPage.mouse.move = async () => {
            await new Promise((r) => { releaseFirstOp = r; });
        };
        const btnA = createMockElement({ box: { x: 200, y: 200, width: 80, height: 32 } });
        const btnB = createMockElement({ box: { x: 400, y: 300, width: 80, height: 32 } });

        const pA = safeClick(slowPage, btnA, { waitStable: false, timeout: 2000, cursorSpeed: 1000 });
        await new Promise((r) => setTimeout(r, 40));
        const t0 = Date.now();
        await assert.rejects(
            () => safeClick(slowPage, btnB, { waitStable: false, timeout: 120, cursorSpeed: 1000 }),
            /CLICK_TIMEOUT\(interaction_queue\)/
        );
        assert.ok(Date.now() - t0 < 1000);
        assert.equal(isPageInteractionPoisoned(slowPage), true);
        // 清理首任务释放定时器
        releaseFirstOp?.();
        await pA.catch(() => { });
    }

    // 12d. humanType 遇挂死 keyboard.type -> 在 opTimeoutMs 预算内退出、标记页面毒化且无后续按键
    {
        const typed = [];
        const hungTypePage = {
            _humanizeCursorMode: false,
            keyboard: {
                async down() { },
                async up() { },
                async press() { },
                async type(ch) {
                    typed.push(ch);
                    if (typed.length === 2) {
                        return await new Promise(() => { });
                    }
                }
            }
        };
        const t0 = Date.now();
        await assert.rejects(
            () => humanType(hungTypePage, null, 'abcdef', { skipFocus: true, opTimeoutMs: 120 }),
            /CLICK_TIMEOUT\(keyboard_type\)/
        );
        assert.ok(Date.now() - t0 < 1200, 'humanType 遇挂死按键必须在预算内退出');
        assert.equal(isPageInteractionPoisoned(hungTypePage), true, '挂死按键后必须标记页面毒化');
        const countAfterTimeout = typed.length;
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(typed.length, countAfterTimeout, '超时后绝不得继续触发后续按键');
    }
});
