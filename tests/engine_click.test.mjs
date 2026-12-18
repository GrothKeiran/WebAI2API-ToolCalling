import test from 'node:test';
import assert from 'node:assert/strict';
import {
    safeClick,
    safeScroll,
    safeHover,
    getVisibleClickRect
} from '../src/backend/engine/utils.js';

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
