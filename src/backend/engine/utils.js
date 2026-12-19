/**
 * @fileoverview 浏览器自动化工具函数
 * @description 封装 Playwright 页面常用操作，供后端适配器复用。
 *
 * 职责边界：
 * - 浏览器原子操作（点击、输入、上传等）
 * - 页面状态检测（isPageValid、createPageCloseWatcher）
 * - 拟人化交互（humanType、safeClick、safeScroll）
 * - 工具函数（random、sleep、getMimeType）
 *
 * 注意：业务逻辑应放在 backend/utils.js
 *
 * 主要函数：
 * - `random` / `sleep`：随机与延迟工具
 * - `getMimeType`：根据文件扩展名推断 MIME
 * - `getRealViewport` / `clamp`：视口与坐标工具（防止越界）
 * - `queryDeep`：深层查询（包含 Shadow DOM / iframe）
 * - `safeClick` / `humanType`：拟人化点击与输入
 * - `pasteImages` / `uploadFilesViaChooser`：图片粘贴/上传辅助
 * - `isPageValid` / `createPageCloseWatcher`：页面有效性与关闭/崩溃监听
 */

import path from 'path';
import { path as generateGhostPath } from 'ghost-cursor-playwright-port';
import { logger } from '../../utils/logger.js';
import { TIMEOUTS } from '../../utils/constants.js';
import {
    abortableSleep,
    createClientAbortError,
    isClientAbortError,
    throwIfAborted
} from '../../utils/abort.js';

/**
 * 页面级鼠标交互状态（WeakMap 防止跨页面串扰与内存泄漏）
 * - queue: 串行化同一页面上的鼠标移动/点击，杜绝并发轨迹碰撞
 * - activeOperation: 当前活跃交互 Promise（结束后置空）
 * - cursorPos: 记录最近一次真实移动的有限鼠标坐标，使连续点击轨迹自然衔接
 * - generation: 状态代际计数（导航、模型切换、弹窗关闭重置时递增，立即中止滞留轨迹）
 */
const pageInteractionState = new WeakMap();

/**
 * 校验并归一化鼠标坐标（发现 NaN / Infinity 立即复位为有限默认值）
 * @param {any} pos
 * @param {{ x: number, y: number }} [fallback={ x: 0, y: 0 }]
 * @returns {{ x: number, y: number }}
 */
function sanitizeCursorPos(pos, fallback = { x: 0, y: 0 }) {
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
        return { x: pos.x, y: pos.y };
    }
    return { x: fallback.x, y: fallback.y };
}

/**
 * 获取页面交互状态
 * @param {object} page
 * @returns {{ queue: Promise<void>, activeOperation: Promise<void>|null, cursorPos: { x: number, y: number }, generation: number }}
 */
function getPageInteractionState(page) {
    let state = pageInteractionState.get(page);
    if (!state) {
        const initLoc = typeof page?.cursor?.getLocation === 'function'
            ? page.cursor.getLocation()
            : null;
        state = {
            queue: Promise.resolve(),
            activeOperation: null,
            cursorPos: sanitizeCursorPos(initLoc, { x: 0, y: 0 }),
            generation: 0,
            inFlightOps: new Set(),
            poisoned: false,
            poisonReason: null
        };
        pageInteractionState.set(page, state);
    } else {
        state.cursorPos = sanitizeCursorPos(state.cursorPos, { x: 0, y: 0 });
        if (!state.inFlightOps) {
            state.inFlightOps = new Set();
        }
        if (typeof state.poisoned !== 'boolean') {
            state.poisoned = false;
            state.poisonReason = null;
        }
    }
    return state;
}

/**
 * 查询当前页面交互状态是否已被标记为毒化/隔离（禁止继续复用并发操作）
 * @param {object} page
 * @returns {boolean}
 */
export function isPageInteractionPoisoned(page) {
    if (!page || typeof page !== 'object') return false;
    return Boolean(pageInteractionState.get(page)?.poisoned);
}

/**
 * 读取页面交互毒化原因（无毒化返回 null）
 * @param {object} page
 * @returns {string|null}
 */
export function getPageInteractionPoisonReason(page) {
    if (!page || typeof page !== 'object') return null;
    const state = pageInteractionState.get(page);
    return state?.poisoned ? (state.poisonReason || 'interaction_stuck') : null;
}

/**
 * 将页面交互状态标记为毒化（同时递增 generation 阻止旧轨迹继续，交由 Worker 强制隔离或重建新页）
 * @param {object} page
 * @param {string} [reason='interaction_stuck']
 * @returns {boolean}
 */
export function markPageInteractionPoisoned(page, reason = 'interaction_stuck') {
    if (!page || typeof page !== 'object') return false;
    const state = getPageInteractionState(page);
    state.poisoned = true;
    state.poisonReason = String(reason || 'interaction_stuck');
    state.generation += 1;
    return true;
}

/**
 * 登记已提交至底层浏览器的异步页面操作（如 mouse.move / mouse.click / el.click / keyboard / page.goto），
 * 以便取消时等待其真实落地或判定超时后执行页面安全隔离，防止迟到操作污染下一请求。
 * @template T
 * @param {object} page
 * @param {Promise<T>} promise
 * @returns {Promise<T>}
 */
export function trackInFlightPageOperation(page, promise) {
    if (!promise || typeof promise.then !== 'function') {
        return promise;
    }
    if (!page || typeof page !== 'object') {
        promise.catch(() => { });
        return promise;
    }
    const state = getPageInteractionState(page);
    state.inFlightOps.add(promise);
    const cleanup = () => {
        state.inFlightOps.delete(promise);
    };
    // 双分支 then(cleanup, cleanup)：无论 resolve/reject 均释放登记且衍生 Promise 恒为 fulfilled，杜绝 unhandledRejection
    promise.then(cleanup, cleanup);
    return promise;
}

/**
 * 在有界预算内等待当前页面上所有已提交的底层浏览器操作实际结束
 * @param {object} page
 * @param {number} [timeoutMs=1500]
 * @returns {Promise<{ drained: boolean, remaining: number }>}
 */
export async function waitForInFlightPageOperations(page, timeoutMs = 1500) {
    if (!page || typeof page !== 'object') {
        return { drained: true, remaining: 0 };
    }
    const state = pageInteractionState.get(page);
    if (!state || !state.inFlightOps || state.inFlightOps.size === 0) {
        return { drained: true, remaining: 0 };
    }

    const budget = Math.max(50, Number.isFinite(timeoutMs) ? timeoutMs : 1500);
    const deadline = Date.now() + budget;

    while (state.inFlightOps.size > 0) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
            break;
        }
        const batch = Array.from(state.inFlightOps);
        let timerId = null;
        try {
            await Promise.race([
                Promise.allSettled(batch),
                new Promise((resolve) => {
                    timerId = setTimeout(resolve, remainingMs);
                })
            ]);
        } finally {
            if (timerId) clearTimeout(timerId);
        }
    }

    return {
        drained: state.inFlightOps.size === 0,
        remaining: state.inFlightOps.size
    };
}

/**
 * 重置页面级鼠标交互状态（用于页面导航、模型切换、弹窗关闭后的状态清理）
 * - 递增 generation 立即取消任何滞留中的旧鼠标轨迹；
 * - 清除潜在的 NaN/Infinity 坐标污染，并将 cursorPos 复位至安全有限坐标，确保下一轮拟人移动完整可见。
 * @param {object} page
 * @param {{ cursorPos?: { x: number, y: number }, keepCursorPos?: boolean }} [options={}]
 * @returns {{ generation: number, cursorPos: { x: number, y: number } }|null}
 */
export function resetPageInteractionState(page, options = {}) {
    if (!page || typeof page !== 'object') return null;
    const state = getPageInteractionState(page);
    state.generation += 1;
    // 绝不盲目覆盖 state.queue = Promise.resolve()，防止滞留中的旧操作与后续新操作并发踩踏同一页面
    if (options.cursorPos) {
        state.cursorPos = sanitizeCursorPos(options.cursorPos, { x: 0, y: 0 });
    } else if (options.keepCursorPos === true) {
        state.cursorPos = sanitizeCursorPos(state.cursorPos, { x: 0, y: 0 });
    } else {
        state.cursorPos = { x: 0, y: 0 };
    }
    return {
        generation: state.generation,
        cursorPos: { ...state.cursorPos },
        poisoned: Boolean(state.poisoned)
    };
}

/**
 * 异步有界排空并重置页面交互状态：
 * - 先递增 generation 立即中止旧轨迹；
 * - 在有界时间内等待 activeOperation 与全部 inFlightOps 真正结束；
 * - 排空失败时将页面标记为 poisoned（严禁跳过队列并发复用该页），交由 Worker 隔离或重建干净标签页。
 * @param {object} page
 * @param {{ timeoutMs?: number, keepCursorPos?: boolean, cursorPos?: { x: number, y: number }, reason?: string }} [options={}]
 * @returns {Promise<{ drained: boolean, poisoned: boolean, remaining: number, generation: number }>}
 */
export async function drainAndResetPageInteractionState(page, options = {}) {
    if (!page || typeof page !== 'object') {
        return { drained: true, poisoned: false, remaining: 0, generation: 0 };
    }
    const state = getPageInteractionState(page);
    state.generation += 1;
    const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(50, options.timeoutMs) : 1200;
    const deadline = Date.now() + timeoutMs;

    if (state.activeOperation) {
        const rem = Math.max(1, deadline - Date.now());
        let timerId = null;
        try {
            await Promise.race([
                Promise.resolve(state.activeOperation).catch(() => { }),
                new Promise((resolve) => { timerId = setTimeout(resolve, rem); })
            ]);
        } finally {
            if (timerId) clearTimeout(timerId);
        }
    }

    const drainRem = Math.max(50, deadline - Date.now());
    const drain = await waitForInFlightPageOperations(page, drainRem);
    const activeStillRunning = state.activeOperation !== null;

    if (!drain.drained || activeStillRunning || state.poisoned) {
        const poisonReason = state.poisonReason || options.reason || (activeStillRunning ? 'active_op_drain_timeout' : 'in_flight_ops_drain_timeout');
        markPageInteractionPoisoned(page, poisonReason);
        return {
            drained: false,
            poisoned: true,
            remaining: drain.remaining + (activeStillRunning ? 1 : 0),
            generation: state.generation
        };
    }

    if (options.cursorPos) {
        state.cursorPos = sanitizeCursorPos(options.cursorPos, { x: 0, y: 0 });
    } else if (options.keepCursorPos === true) {
        state.cursorPos = sanitizeCursorPos(state.cursorPos, { x: 0, y: 0 });
    } else {
        state.cursorPos = { x: 0, y: 0 };
    }
    return {
        drained: true,
        poisoned: false,
        remaining: 0,
        generation: state.generation
    };
}

/**
 * 读取页面当前交互状态快照（只读，供测试与诊断使用）
 * @param {object} page
 * @returns {{ cursorPos: { x: number, y: number }, generation: number, hasActiveOperation: boolean, poisoned: boolean, poisonReason: string|null, inFlightCount: number }|null}
 */
export function getPageInteractionSnapshot(page) {
    if (!page || typeof page !== 'object') return null;
    const state = pageInteractionState.get(page);
    if (!state) return null;
    return {
        cursorPos: { ...sanitizeCursorPos(state.cursorPos, { x: 0, y: 0 }) },
        generation: state.generation,
        hasActiveOperation: state.activeOperation !== null,
        poisoned: Boolean(state.poisoned),
        poisonReason: state.poisonReason || null,
        inFlightCount: state.inFlightOps ? state.inFlightOps.size : 0
    };
}

/**
 * 带超时保护的 Promise 执行器（防止超时后底层 Promise 迟到 reject 触发未捕获异常）
 * @template T
 * @param {Promise<T>|(() => Promise<T>)} promiseOrFactory
 * @param {number} ms
 * @param {string} [errorMessage='CLICK_TIMEOUT']
 * @param {AbortSignal|null} [signal=null]
 * @returns {Promise<T>}
 */
export async function runWithTimeout(promiseOrFactory, ms, errorMessage = 'CLICK_TIMEOUT', signal = null) {
    throwIfAborted(signal);
    const budget = Math.max(1, Math.floor(ms));
    const promise = typeof promiseOrFactory === 'function' ? promiseOrFactory() : promiseOrFactory;
    if (promise && typeof promise.catch === 'function') {
        promise.catch(() => { });
    }
    let timerId;
    let onAbort = null;
    try {
        const racers = [
            promise,
            new Promise((_, reject) => {
                timerId = setTimeout(() => reject(new Error(errorMessage)), budget);
            })
        ];
        if (signal) {
            racers.push(new Promise((_, reject) => {
                if (signal.aborted) {
                    reject(createClientAbortError());
                    return;
                }
                onAbort = () => reject(createClientAbortError());
                signal.addEventListener('abort', onAbort, { once: true });
            }));
        }
        return await Promise.race(racers);
    } finally {
        clearTimeout(timerId);
        if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
        }
    }
}

/**
 * 串行化同一页面上的交互动作，确保前一次鼠标移动彻底停止后才开始下一次动作
 * @template T
 * @param {object} page
 * @param {number} deadline
 * @param {(state: { queue: Promise<void>, activeOperation: Promise<void>|null, cursorPos: { x: number, y: number }, generation: number }, isStale: () => boolean) => Promise<T>} taskFn
 * @param {AbortSignal|null} [signal=null]
 * @returns {Promise<T>}
 */
async function runSerializedPageInteraction(page, deadline, taskFn, signal = null) {
    throwIfAborted(signal);
    if (!page || typeof page !== 'object') {
        return await taskFn(
            { queue: Promise.resolve(), activeOperation: null, cursorPos: { x: 0, y: 0 }, generation: 0 },
            () => false
        );
    }
    const state = getPageInteractionState(page);
    if (state.poisoned) {
        throw new Error(`PAGE_INTERACTION_POISONED: ${state.poisonReason || 'interaction_stuck'}`);
    }
    const prev = state.queue;
    let release;
    const current = new Promise((resolve) => {
        release = resolve;
    });
    state.queue = prev.catch(() => { }).then(() => current);

    try {
        const waitRemaining = deadline - Date.now();
        if (waitRemaining <= 0) {
            throw new Error('CLICK_TIMEOUT(interaction_queue)');
        }
        try {
            await runWithTimeout(() => prev.catch(() => { }), waitRemaining, 'CLICK_TIMEOUT(interaction_queue)', signal);
        } catch (waitErr) {
            if (!isClientAbortError(waitErr, signal) && !signal?.aborted) {
                if (state.activeOperation !== null || state.inFlightOps.size > 0) {
                    markPageInteractionPoisoned(page, 'interaction_queue_timeout');
                }
            }
            throw waitErr;
        }
        throwIfAborted(signal);
        if (state.poisoned) {
            throw new Error(`PAGE_INTERACTION_POISONED: ${state.poisonReason || 'interaction_stuck'}`);
        }
        if (state.inFlightOps.size > 0) {
            const drainBudget = Math.min(Math.max(50, deadline - Date.now()), 600);
            const drain = await waitForInFlightPageOperations(page, drainBudget);
            if (!drain.drained) {
                markPageInteractionPoisoned(page, 'in_flight_ops_stuck');
                throw new Error('PAGE_INTERACTION_POISONED: in_flight_ops_stuck');
            }
        }
        if (Date.now() >= deadline) {
            throw new Error('CLICK_TIMEOUT(interaction_queue)');
        }
        state.activeOperation = current;
        state.cursorPos = sanitizeCursorPos(state.cursorPos, { x: 0, y: 0 });
        const myGeneration = state.generation;
        return await taskFn(state, () => state.generation !== myGeneration || state.poisoned);
    } finally {
        if (state.activeOperation === current) {
            state.activeOperation = null;
        }
        state.cursorPos = sanitizeCursorPos(state.cursorPos, { x: 0, y: 0 });
        release();
    }
}

/**
 * 生成指定范围内的随机数
 * @param {number} min - 最小值
 * @param {number} max - 最大值
 * @returns {number} 随机数
 */
export function random(min, max) {
    return Math.random() * (max - min) + min;
}

/**
 * 随机休眠一段时间（可选响应 AbortSignal 立即中断）
 * @param {number} min - 最小毫秒数
 * @param {number} max - 最大毫秒数
 * @param {AbortSignal|null} [signal=null] - 可选取消信号
 * @returns {Promise<void>}
 */
export function sleep(min, max, signal = null) {
    const ms = Math.floor(random(min, max));
    if (signal) {
        return abortableSleep(ms, signal);
    }
    return new Promise(r => setTimeout(r, ms));
}

/**
 * 根据文件扩展名获取 MIME 类型
 * @param {string} filePath - 文件路径
 * @returns {string} MIME 类型
 */
export function getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const map = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp'
    };
    return map[ext] || 'application/octet-stream';
}

/**
 * 无痕获取当前页面实时视口
 * 使用纯净的匿名函数执行，不污染 Global Scope
 * @param {import('playwright-core').Page} page - Playwright 页面实例
 * @returns {Promise<{width: number, height: number, safeWidth: number, safeHeight: number}>} 视口尺寸及安全区域
 */
export async function getRealViewport(page, options = {}) {
    const signal = options?.signal || null;
    const timeoutMs = Number.isFinite(options?.timeoutMs)
        ? Math.max(50, Math.min(options.timeoutMs, 3000))
        : 2000;
    try {
        if (page && typeof page.evaluate === 'function') {
            const res = await runWithTimeout(
                () => page.evaluate(() => {
                    if (typeof window === 'undefined') return null;
                    // 仅读取标准属性，不进行任何写入操作
                    const w = window.innerWidth;
                    const h = window.innerHeight;
                    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
                        return null;
                    }
                    return {
                        width: w,
                        height: h,
                        // 预留 20px 缓冲，防止鼠标移到滚动条上或贴边触发浏览器原生手势
                        safeWidth: Math.max(1, w - 20),
                        safeHeight: h
                    };
                }),
                timeoutMs,
                'CLICK_TIMEOUT(viewport)',
                signal
            );
            if (res) return res;
        }
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        // Fallback below
    }
    try {
        if (typeof page?.viewportSize === 'function') {
            const vp = page.viewportSize();
            if (vp && Number.isFinite(vp.width) && Number.isFinite(vp.height) && vp.width > 0 && vp.height > 0) {
                return {
                    width: vp.width,
                    height: vp.height,
                    safeWidth: Math.max(1, vp.width - 20),
                    safeHeight: vp.height
                };
            }
        }
    } catch (e) {
        // Fallback below
    }
    // Fallback: 如果上下文丢失，返回安全保守值
    return { width: 1280, height: 720, safeWidth: 1260, safeHeight: 720 };
}

/**
 * 坐标钳位函数
 * 强制将坐标限制在合法视口范围内，防止 "Node is not visible" 报错
 * @param {number} value - 原始坐标值
 * @param {number} min - 最小值
 * @param {number} max - 最大值
 * @returns {number} 修正后的坐标值
 */
export function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}

/**
 * 深度查找 Shadow DOM 中的元素
 * @param {import('playwright-core').Page} page - Playwright 页面实例
 * @param {string} selector - CSS 选择器
 * @param {import('playwright-core').ElementHandle} [rootHandle=null] - 可选的根节点句柄
 * @returns {Promise<import('playwright-core').ElementHandle|null>} 找到的元素句柄或 null
 */
export async function queryDeep(page, selector, rootHandle = null) {
    // Playwright evaluateHandle 只接受一个参数，包装成数组传递
    return await page.evaluateHandle(([sel, root]) => {
        function find(node, s) {
            if (!node) return null;
            if (node instanceof Element && node.matches(s)) return node;
            let found = node.querySelector(s);
            if (found) return found;
            if (node.shadowRoot) {
                found = find(node.shadowRoot, s);
                if (found) return found;
            }
            const walker = document.createTreeWalker(node, NodeFilter.SHOW_ELEMENT, null, false);
            while (walker.nextNode()) {
                const child = walker.currentNode;
                if (child.shadowRoot) {
                    found = find(child.shadowRoot, s);
                    if (found) return found;
                }
            }
            return null;
        }
        return find(root || document.body, sel);
    }, [selector, rootHandle]);
}

/**
 * 计算拟人化的随机点击坐标
 * @param {object} box - 元素边界框 {x, y, width, height}
 * @param {string} [type='random'] - 点击类型:
 *   - 'input': 偏左偏底部 (5%-40% x, 60%-90% y)
 *   - 'center': 中心区域 (40%-60% x, 40%-60% y)
 *   - 'top-left': 偏左偏上 (10%-30% x, 10%-30% y)
 *   - 'top-right': 偏右偏上 (70%-90% x, 10%-30% y)
 *   - 'bottom-right': 偏右偏下 (70%-90% x, 70%-90% y)
 *   - 'random'/'button': 中心附近随机 (20%-80% x, 20%-80% y)
 * @returns {{x: number, y: number}} 计算出的坐标
 */
export function getHumanClickPoint(box, type = 'random') {
    // 确保 box 有有效的尺寸
    if (!box || box.width <= 0 || box.height <= 0) {
        return { x: box?.x || 0, y: box?.y || 0 };
    }

    let xRatio, yRatio;
    switch (type) {
        case 'input':
            // 输入框: 偏左 (5% - 40% 宽度), 偏底部 (60% - 90% 高度)
            xRatio = random(0.05, 0.4);
            yRatio = random(0.60, 0.90);
            break;
        case 'center':
            // 中心区域
            xRatio = random(0.4, 0.6);
            yRatio = random(0.4, 0.6);
            break;
        case 'top-left':
            // 偏左偏上
            xRatio = random(0.1, 0.3);
            yRatio = random(0.1, 0.3);
            break;
        case 'top-right':
            // 偏右偏上
            xRatio = random(0.7, 0.9);
            yRatio = random(0.1, 0.3);
            break;
        case 'bottom-right':
            // 偏右偏下
            xRatio = random(0.7, 0.9);
            yRatio = random(0.7, 0.9);
            break;
        default:
            // 按钮/其他: 中心附近随机 (20% - 80% 宽度/高度)
            xRatio = random(0.2, 0.8);
            yRatio = random(0.2, 0.8);
    }

    // 边界检查：确保点击位置在元素范围内（留 1px 边距）
    let x = box.x + box.width * xRatio;
    let y = box.y + box.height * yRatio;

    // 限制在元素边界内（左右各留 1px）
    x = Math.max(box.x + 1, Math.min(box.x + box.width - 1, x));
    // 限制在元素边界内（上下各留 1px）
    y = Math.max(box.y + 1, Math.min(box.y + box.height - 1, y));

    return { x, y };
}

/**
 * 等待元素布局稳定（基于 requestAnimationFrame）
 * @param {import('playwright-core').ElementHandle} element - 元素句柄
 * @param {number} stableFrames - 需要连续稳定的帧数，建议提高到 10 (约160ms)
 * @param {number} timeout - 总超时时间 (ms)
 */
async function waitForElementStable(element, stableFrames = 12, timeout = 1500) {
    if (!element || typeof element.evaluate !== 'function') return;

    try {
        await runWithTimeout(
            () => element.evaluate((targetEl, { stableFrames, timeout }) => {
                if (typeof requestAnimationFrame !== 'function' || typeof performance === 'undefined') {
                    return;
                }
                return new Promise((resolve) => {
                    let lastRect = targetEl.getBoundingClientRect();
                    let consecutiveStable = 0;
                    const startTime = performance.now();

                    function check() {
                        // 1. 超时检查：如果超过总时间，不再等待直接返回，防止死循环
                        if (performance.now() - startTime > timeout) {
                            resolve();
                            return;
                        }

                        const rect = targetEl.getBoundingClientRect();

                        // 检查位置和大小是否变化 (容差 1px)
                        const isSame =
                            Math.abs(rect.x - lastRect.x) < 1 &&
                            Math.abs(rect.y - lastRect.y) < 1 &&
                            Math.abs(rect.width - lastRect.width) < 1 &&
                            Math.abs(rect.height - lastRect.height) < 1;

                        if (isSame) {
                            consecutiveStable++;
                            // 2. 只有连续 N 帧都不动才确定
                            if (consecutiveStable >= stableFrames) {
                                resolve();
                                return;
                            }
                        } else {
                            // 只要动了一次，计数器归零，重新开始计数
                            consecutiveStable = 0;
                            lastRect = rect;
                        }

                        requestAnimationFrame(check);
                    }

                    // 3. 稍微延迟启动检测，给响应式框架留启动时间
                    setTimeout(() => {
                        requestAnimationFrame(check);
                    }, 40);
                });
            }, { stableFrames, timeout }),
            timeout + 250,
            'STABLE_TIMEOUT'
        );
    } catch (e) {
        // 忽略错误，继续执行
    }
}

/**
 * 计算元素盒模型与真实视口的有效交集矩形（无交集时返回 null，绝不将视口外元素强行钳位到边缘）
 * @param {{ x: number, y: number, width: number, height: number }|null} box
 * @param {{ width: number, height: number, safeWidth?: number, safeHeight?: number }} viewport
 * @returns {{ x: number, y: number, width: number, height: number }|null}
 */
export function getVisibleClickRect(box, viewport) {
    if (!box || !(box.width > 0 && box.height > 0)) return null;
    const vw = Number.isFinite(viewport?.width) && viewport.width > 0 ? viewport.width : 1280;
    const vh = Number.isFinite(viewport?.height) && viewport.height > 0 ? viewport.height : 720;
    const left = Math.max(0, box.x);
    const top = Math.max(0, box.y);
    const right = Math.min(vw, box.x + box.width);
    const bottom = Math.min(vh, box.y + box.height);
    const width = right - left;
    const height = bottom - top;
    if (width < 2 || height < 2) return null;
    return { x: left, y: top, width, height };
}

/**
 * 计算元素在考虑真实视口及祖先 overflow 滚动容器裁切后的实际可见矩形
 * @param {import('playwright-core').ElementHandle} el
 * @param {{ x: number, y: number, width: number, height: number }|null} box
 * @param {{ width: number, height: number }} viewport
 * @param {number} [timeoutMs=1000]
 * @returns {Promise<{ x: number, y: number, width: number, height: number }|null>}
 */
async function getClippedVisibleClickRect(el, box, viewport, timeoutMs = 1000) {
    const baseVisible = getVisibleClickRect(box, viewport);
    if (!baseVisible) return null;
    if (!el || typeof el.evaluate !== 'function') return baseVisible;

    try {
        const clipped = await runWithTimeout(
            () => el.evaluate((node) => {
                if (typeof window === 'undefined' || typeof getComputedStyle !== 'function') {
                    return null;
                }
                const r = node.getBoundingClientRect();
                if (!(r.width > 0 && r.height > 0)) return { empty: true };
                let left = Math.max(0, r.left);
                let top = Math.max(0, r.top);
                let right = Math.min(window.innerWidth, r.right);
                let bottom = Math.min(window.innerHeight, r.bottom);

                let cur = node.parentElement;
                while (cur && cur !== document.body && cur !== document.documentElement) {
                    const cs = getComputedStyle(cur);
                    const clipX = /(hidden|scroll|auto|clip)/.test(cs.overflowX || cs.overflow || '');
                    const clipY = /(hidden|scroll|auto|clip)/.test(cs.overflowY || cs.overflow || '');
                    if (clipX || clipY) {
                        const cr = cur.getBoundingClientRect();
                        if (clipX) {
                            left = Math.max(left, cr.left);
                            right = Math.min(right, cr.right);
                        }
                        if (clipY) {
                            top = Math.max(top, cr.top);
                            bottom = Math.min(bottom, cr.bottom);
                        }
                    }
                    cur = cur.parentElement;
                }

                const width = right - left;
                const height = bottom - top;
                if (width < 2 || height < 2) return { empty: true };
                return { x: left, y: top, width, height };
            }),
            Math.max(100, Math.min(timeoutMs, 1000)),
            'CLIP_RECT_TIMEOUT'
        );
        if (!clipped) return baseVisible;
        if (clipped.empty) return null;
        return getVisibleClickRect(clipped, viewport);
    } catch {
        return baseVisible;
    }
}

/**
 * 判断元素是否已足够完整地位于视口与滚动容器可见区域内（无需触发 scrollIntoViewIfNeeded）
 * @param {{ x: number, y: number, width: number, height: number }|null} box
 * @param {{ x: number, y: number, width: number, height: number }|null} visibleRect
 * @param {{ width: number, height: number }} viewport
 * @returns {boolean}
 */
function isTargetSufficientlyInView(box, visibleRect, viewport) {
    if (!box || !visibleRect) return false;
    const minW = Math.min(box.width, 8);
    const minH = Math.min(box.height, 8);
    if (visibleRect.width < minW || visibleRect.height < minH) return false;
    const widthRatioOk = visibleRect.width >= box.width * 0.6 || visibleRect.width >= 24;
    const heightRatioOk = visibleRect.height >= box.height * 0.6 || visibleRect.height >= 24;
    const withinVertical = box.y >= 0 && (box.y + box.height) <= viewport.height;
    return widthRatioOk && heightRatioOk && withinVertical;
}

/**
 * 有界解析点击目标为 ElementHandle
 * @param {import('playwright-core').Page} page
 * @param {string|import('playwright-core').ElementHandle|import('playwright-core').Locator} target
 * @param {number} remainingMs
 * @returns {Promise<import('playwright-core').ElementHandle>}
 */
async function resolveClickElement(page, target, remainingMs, options = {}) {
    const maxBudgetMs = Number.isFinite(options?.maxBudgetMs) ? options.maxBudgetMs : 4500;
    const budget = Math.max(1, Math.min(remainingMs, maxBudgetMs));
    if (typeof target === 'string') {
        const el = await runWithTimeout(() => page.$(target), budget, 'CLICK_TIMEOUT(resolve_element)');
        if (!el) throw new Error(`未找到: ${target}`);
        return el;
    }
    if (target && typeof target.elementHandle === 'function') {
        const el = await runWithTimeout(
            () => target.elementHandle({ timeout: budget }),
            budget,
            'CLICK_TIMEOUT(resolve_element)'
        );
        if (!el) throw new Error('Locator 未匹配到元素');
        return el;
    }
    if (!target || (typeof target.asElement === 'function' && !target.asElement())) {
        throw new Error('Element handle invalid');
    }
    return target;
}

/**
 * 校验页面在指定坐标处的最上层元素是否为目标本身或其子元素
 * - 仅在无 evaluate / 非 DOM 环境下返回 skipped=true；
 * - 真实命中检测超时或执行抛错时返回明确未知态 `{ ok: false, skipped: false, unknown: true, reason }`，
 *   严禁伪报 `ok: true` 掩盖遮挡状态。
 * @param {import('playwright-core').ElementHandle} el
 * @param {number} x
 * @param {number} y
 * @param {number} [timeoutMs=1500]
 * @returns {Promise<{ ok: boolean, skipped?: boolean, unknown?: boolean, reason?: string, hitTag?: string|null, hitClass?: string }>}
 */
async function checkClickPointHit(el, x, y, timeoutMs = 1500) {
    if (!el || typeof el.evaluate !== 'function') {
        return { ok: true, skipped: true };
    }
    try {
        const res = await runWithTimeout(
            () => el.evaluate((targetEl, pt) => {
                if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') {
                    return { ok: true, skipped: true };
                }
                const hit = document.elementFromPoint(pt.x, pt.y);
                if (!hit) {
                    return { ok: false, reason: 'no_hit_element', hitTag: null, hitClass: '' };
                }
                const matched = hit === targetEl || targetEl.contains(hit);
                return {
                    ok: matched,
                    reason: matched ? 'ok' : 'occluded',
                    hitTag: hit.tagName || null,
                    hitClass: typeof hit.className === 'string' ? hit.className.slice(0, 80) : ''
                };
            }, { x, y }),
            Math.max(100, Math.min(timeoutMs, 1500)),
            'HIT_TEST_TIMEOUT'
        );
        if (!res || typeof res !== 'object' || typeof res.ok !== 'boolean') {
            return { ok: false, skipped: false, unknown: true, reason: 'hit_test_invalid_result' };
        }
        return res;
    } catch (err) {
        const msg = String(err?.message || 'hit_test_failed');
        const isTimeout = /HIT_TEST_TIMEOUT|timeout/i.test(msg);
        return {
            ok: false,
            skipped: false,
            unknown: true,
            reason: isTimeout ? 'hit_test_timeout' : 'hit_test_error',
            error: msg.slice(0, 100)
        };
    }
}

/**
 * 有界确保目标进入可视区域，并返回最新元素句柄与有效可见交集矩形
 * - 若元素已在视口及滚动容器可见范围内，则绝不调用 scrollIntoViewIfNeeded()；
 * - 若元素位于视口或滚动容器之外，则优先有界 scrollIntoViewIfNeeded({ timeout })，失败/仍不可见再回退 JS scrollIntoView。
 * @param {import('playwright-core').Page} page
 * @param {string|import('playwright-core').ElementHandle|import('playwright-core').Locator} target
 * @param {import('playwright-core').ElementHandle} initialEl
 * @param {{ width: number, height: number, safeWidth: number, safeHeight: number }} viewport
 * @param {number} deadline
 * @returns {Promise<{ el: import('playwright-core').ElementHandle, box: object|null, visibleRect: object|null, scrolled: boolean }>}
 */
async function ensureClickTargetInView(page, target, initialEl, viewport, deadline) {
    let el = initialEl;
    const measure = async (handle) => {
        const rem = deadline - Date.now();
        if (rem <= 0) throw new Error('CLICK_TIMEOUT');
        if (typeof handle?.boundingBox !== 'function') {
            return { box: null, visibleRect: null, noBoxApi: true };
        }
        const box = await runWithTimeout(() => handle.boundingBox(), Math.min(rem, 3000), 'CLICK_TIMEOUT(measure_box)');
        const visibleRect = box ? await getClippedVisibleClickRect(handle, box, viewport, Math.min(rem, 2000)) : null;
        return { box, visibleRect, noBoxApi: false };
    };

    let measured = await measure(el);
    if (measured.noBoxApi) {
        return { el, box: null, visibleRect: null, scrolled: false, noBoxApi: true };
    }

    if (measured.box && isTargetSufficientlyInView(measured.box, measured.visibleRect, viewport)) {
        return { el, box: measured.box, visibleRect: measured.visibleRect, scrolled: false };
    }

    // 尝试有界滚动到可视区域（严禁让单次 scrollIntoViewIfNeeded 吃光全部剩余预算，必须为 JS 兜底与点击留出余量）
    let scrolled = false;
    const scrollRem = deadline - Date.now();
    if (scrollRem <= 0) throw new Error('CLICK_TIMEOUT');
    const scrollBudget = Math.max(1, Math.min(scrollRem, 1200, Math.max(120, Math.floor(scrollRem * 0.4))));

    if (typeof el.scrollIntoViewIfNeeded === 'function') {
        try {
            await runWithTimeout(
                () => el.scrollIntoViewIfNeeded({ timeout: scrollBudget }),
                scrollBudget,
                'SCROLL_TIMEOUT'
            );
            scrolled = true;
        } catch {
            // Playwright 滚动超时或因非标准容器失败时，改用 DOM 原生 scrollIntoView 兜底
        }
    }

    if (deadline - Date.now() <= 0) throw new Error('CLICK_TIMEOUT');
    measured = await measure(el);
    if (!measured.visibleRect && typeof el.evaluate === 'function') {
        const jsRem = deadline - Date.now();
        if (jsRem > 50) {
            try {
                await runWithTimeout(
                    () => el.evaluate((node) => {
                        if (node && typeof node.scrollIntoView === 'function') {
                            node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                        }
                    }),
                    Math.min(jsRem, 1200),
                    'SCROLL_TIMEOUT'
                );
                scrolled = true;
            } catch {
                // ignore
            }
        }
        // Locator 在滚动后可能触发重渲染，尝试重新获取最新句柄
        if (target && typeof target.elementHandle === 'function') {
            const reRem = deadline - Date.now();
            if (reRem > 50) {
                try {
                    el = await resolveClickElement(page, target, Math.min(reRem, 1200));
                } catch {
                    // keep previous el if re-resolve fails
                }
            }
        }
        if (deadline - Date.now() <= 0) throw new Error('CLICK_TIMEOUT');
        measured = await measure(el);
    }

    return { el, box: measured.box, visibleRect: measured.visibleRect, scrolled };
}

/**
 * 在有效可见交集矩形内解析最终点击点（可选通过 elementFromPoint 校验未被遮挡）
 * @param {import('playwright-core').ElementHandle} el
 * @param {{ x: number, y: number, width: number, height: number }} visibleRect
 * @param {{ width: number, height: number }} viewport
 * @param {{ bias?: string, verifyHit?: boolean, deadline?: number }} options
 * @returns {Promise<{ x: number, y: number }>}
 */
async function resolveClickPoint(el, visibleRect, viewport, options = {}) {
    const bias = options.bias || 'random';
    const verifyHit = options.verifyHit === true;
    const clampToViewport = (pt) => ({
        x: clamp(pt.x, 1, Math.max(1, viewport.width - 1)),
        y: clamp(pt.y, 1, Math.max(1, viewport.height - 1))
    });

    const primary = clampToViewport(getHumanClickPoint(visibleRect, bias));
    if (!verifyHit) {
        return primary;
    }

    const candidates = [
        primary,
        clampToViewport({ x: visibleRect.x + visibleRect.width * 0.5, y: visibleRect.y + visibleRect.height * 0.5 }),
        clampToViewport({ x: visibleRect.x + visibleRect.width * 0.75, y: visibleRect.y + visibleRect.height * 0.5 }),
        clampToViewport({ x: visibleRect.x + visibleRect.width * 0.25, y: visibleRect.y + visibleRect.height * 0.5 }),
        clampToViewport({ x: visibleRect.x + visibleRect.width * 0.5, y: visibleRect.y + visibleRect.height * 0.25 }),
        clampToViewport({ x: visibleRect.x + visibleRect.width * 0.5, y: visibleRect.y + visibleRect.height * 0.75 })
    ];

    let lastHit = null;
    for (const pt of candidates) {
        const rem = options.deadline ? options.deadline - Date.now() : 1500;
        if (rem <= 0) throw new Error('CLICK_TIMEOUT(hit_test)');
        const hit = await checkClickPointHit(el, pt.x, pt.y, Math.min(rem, 1500));
        if (hit.ok) {
            return pt;
        }
        lastHit = hit;
        // 真实命中检测超时或异常时不再反复重试多个候选点，立即 fail-closed
        if (hit.unknown) {
            break;
        }
    }

    if (lastHit?.unknown) {
        throw new Error(`TARGET_OCCLUDED: 无法确认目标命中状态 (${lastHit.reason || 'hit_test_unknown'})`);
    }
    const occluder = lastHit?.hitTag
        ? `${lastHit.hitTag}${lastHit.hitClass ? `.${lastHit.hitClass.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}`
        : (lastHit?.reason || 'unknown');
    throw new Error(`TARGET_OCCLUDED: 目标被遮挡 (${occluder})`);
}

/**
 * 纯函数：生成悬停二级菜单（Submenu）走廊式拟人鼠标移动轨迹
 * - 先在父项有效高度（优先与子菜单垂直重叠区间）内横向缓动进入子菜单，跨越两菜单间隙时单步直跨不停留；
 * - 进入子菜单内部后再纵向缓动滑向最终目标点，允许极小受限微抖动但严禁越出有效热区；
 * - 同时支持向右展开与向左展开（如右侧贴边自动翻转的 popover）及上下错位子菜单；
 * - 若父项或子菜单矩形非法、目标不在子菜单内或无法构建安全走廊，抛出 SUBMENU_CORRIDOR_UNAVAILABLE（绝不回退随机大弧线）。
 * @param {{ x: number, y: number }} start
 * @param {{ x: number, y: number }} destination
 * @param {object} options
 * @param {{ parentRect?: object, popupRect?: object }} options.corridor
 * @param {{ width: number, height: number }} [options.viewport]
 * @param {number} [options.maxPoints=36]
 * @returns {Array<{ x: number, y: number }>}
 */
export function buildSubmenuHumanPath(start, destination, options = {}) {
    const vw = Number.isFinite(options.viewport?.width) && options.viewport.width > 0 ? options.viewport.width : 1280;
    const vh = Number.isFinite(options.viewport?.height) && options.viewport.height > 0 ? options.viewport.height : 720;
    const maxX = Math.max(1, vw - 1);
    const maxY = Math.max(1, vh - 1);
    const maxPoints = Number.isInteger(options.maxPoints) && options.maxPoints >= 6 ? options.maxPoints : 36;

    if (!destination || !Number.isFinite(destination.x) || !Number.isFinite(destination.y)) {
        throw new Error('TARGET_INVALID_POINT: 目标点击坐标非有限数');
    }

    const viewportObj = { width: vw, height: vh };
    const parentRect = getVisibleClickRect(options.corridor?.parentRect, viewportObj);
    const popupRect = getVisibleClickRect(options.corridor?.popupRect, viewportObj);
    if (!parentRect || !popupRect) {
        throw new Error('SUBMENU_CORRIDOR_UNAVAILABLE: 缺少有效的父项或子菜单可见矩形');
    }

    const dest = {
        x: clamp(destination.x, 1, maxX),
        y: clamp(destination.y, 1, maxY)
    };

    const popupLeft = popupRect.x;
    const popupRight = popupRect.x + popupRect.width;
    const popupTop = popupRect.y;
    const popupBottom = popupRect.y + popupRect.height;

    // 校验目标确实落在子菜单矩形内（允许 2px 边界容差）
    if (dest.x < popupLeft - 2 || dest.x > popupRight + 2 || dest.y < popupTop - 2 || dest.y > popupBottom + 2) {
        throw new Error('SUBMENU_CORRIDOR_UNAVAILABLE: 目标坐标不在子菜单可见区域内');
    }

    const parentLeft = parentRect.x;
    const parentRight = parentRect.x + parentRect.width;
    const parentTop = parentRect.y;
    const parentBottom = parentRect.y + parentRect.height;

    const rawStart = sanitizeCursorPos(start, {
        x: parentLeft + parentRect.width * 0.5,
        y: parentTop + parentRect.height * 0.5
    });
    const safeStart = {
        x: clamp(rawStart.x, 0, maxX),
        y: clamp(rawStart.y, 0, maxY)
    };

    // 判断子菜单展开方向（向右 / 向左 / 水平重叠）
    const parentCenterX = parentLeft + parentRect.width / 2;
    const popupCenterX = popupLeft + popupRect.width / 2;
    const opensRight = popupCenterX >= parentCenterX;

    // 计算横向过渡间隙是否过大（> 64px 说明不是相邻悬停二级菜单，拒绝走走廊）
    const horizontalGap = opensRight
        ? Math.max(0, popupLeft - parentRight)
        : Math.max(0, parentLeft - popupRight);
    if (horizontalGap > 64) {
        throw new Error(`SUBMENU_CORRIDOR_UNAVAILABLE: 父项与子菜单水平间距过大 (${horizontalGap.toFixed(0)}px)`);
    }

    const padYParent = Math.min(4, Math.max(1, parentRect.height * 0.15));
    const padYPopup = Math.min(4, Math.max(1, popupRect.height * 0.15));
    const padXPopup = Math.min(8, Math.max(2, popupRect.width * 0.08));

    // 优先使用父项与子菜单垂直重叠区间；若完全无重叠（上下错位），检查垂直间距并沿父项最近边界安全入廊
    const overlapTop = Math.max(parentTop + padYParent, popupTop + padYPopup);
    const overlapBottom = Math.min(parentBottom - padYParent, popupBottom - padYPopup);
    const hasVerticalOverlap = overlapBottom >= overlapTop;

    const verticalGap = Math.max(0, popupTop - parentBottom, parentTop - popupBottom);
    if (!hasVerticalOverlap && verticalGap > 48) {
        throw new Error(`SUBMENU_CORRIDOR_UNAVAILABLE: 父项与子菜单垂直错位过大 (${verticalGap.toFixed(0)}px)`);
    }

    // 计算父项安全离开点与子菜单安全进入点
    const safeParentExitX = opensRight
        ? clamp(parentRight - Math.min(4, parentRect.width * 0.12), parentLeft + 1, parentRight - 1)
        : clamp(parentLeft + Math.min(4, parentRect.width * 0.12), parentLeft + 1, parentRight - 1);

    const safePopupEntryX = opensRight
        ? clamp(Math.min(dest.x, popupLeft + Math.max(padXPopup, Math.min(18, popupRect.width * 0.2))), popupLeft + 1, popupRight - 1)
        : clamp(Math.max(dest.x, popupRight - Math.max(padXPopup, Math.min(18, popupRect.width * 0.2))), popupLeft + 1, popupRight - 1);

    let corridorY;
    let popupEntryY;
    if (hasVerticalOverlap) {
        // 在重叠区间内优先贴近当前 Y 与目标 Y，最小化折返
        const desiredY = (safeStart.y >= overlapTop && safeStart.y <= overlapBottom)
            ? safeStart.y
            : clamp(dest.y, overlapTop, overlapBottom);
        corridorY = clamp(desiredY, overlapTop, overlapBottom);
        popupEntryY = corridorY;
    } else {
        // 垂直轻微错位：先贴父项靠近子菜单的一侧内缘，再直接跨入子菜单靠近父项的内缘
        const popupBelowParent = popupTop >= parentBottom;
        corridorY = popupBelowParent
            ? clamp(parentBottom - padYParent, parentTop + 1, parentBottom - 1)
            : clamp(parentTop + padYParent, parentTop + 1, parentBottom - 1);
        popupEntryY = popupBelowParent
            ? clamp(popupTop + padYPopup, popupTop + 1, popupBottom - 1)
            : clamp(popupBottom - padYPopup, popupTop + 1, popupBottom - 1);
    }

    const easeInOut = (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);

    /**
     * 在给定包围盒内生成平滑缓动子段（带极小受限垂直/水平拟人微抖动，严禁越界）
     */
    const interpolateClamped = (fromPt, toPt, steps, bounds, jitterAxis = 'y') => {
        const seg = [];
        const n = Math.max(1, steps);
        const jitterAmp = Math.min(1.5, jitterAxis === 'y'
            ? Math.max(0, (bounds.bottom - bounds.top) * 0.08)
            : Math.max(0, (bounds.right - bounds.left) * 0.04));

        for (let i = 1; i <= n; i++) {
            const t = i / n;
            const e = easeInOut(t);
            let x = fromPt.x + (toPt.x - fromPt.x) * e;
            let y = fromPt.y + (toPt.y - fromPt.y) * e;
            if (i < n && jitterAmp > 0.2) {
                const wave = Math.sin(Math.PI * t) * (i % 2 === 0 ? 1 : -1) * jitterAmp;
                if (jitterAxis === 'y') y += wave;
                else x += wave;
            }
            seg.push({
                x: clamp(x, Math.max(0, bounds.left), Math.min(maxX, bounds.right)),
                y: clamp(y, Math.max(0, bounds.top), Math.min(maxY, bounds.bottom))
            });
        }
        return seg;
    };

    const points = [];
    const pushPoint = (pt) => {
        const clamped = {
            x: clamp(pt.x, 0, maxX),
            y: clamp(pt.y, 0, maxY)
        };
        const prev = points[points.length - 1];
        if (prev && Math.hypot(clamped.x - prev.x, clamped.y - prev.y) < 0.25) return;
        points.push(clamped);
    };

    const startInsidePopup = safeStart.x >= popupLeft && safeStart.x <= popupRight
        && safeStart.y >= popupTop && safeStart.y <= popupBottom;
    const startInsideParent = safeStart.x >= parentLeft && safeStart.x <= parentRight
        && safeStart.y >= parentTop && safeStart.y <= parentBottom;

    const popupInnerBounds = {
        left: popupLeft + 1,
        right: Math.max(popupLeft + 1, popupRight - 1),
        top: popupTop + 1,
        bottom: Math.max(popupTop + 1, popupBottom - 1)
    };
    const parentInnerBounds = {
        left: parentLeft + 1,
        right: Math.max(parentLeft + 1, parentRight - 1),
        top: parentTop + 1,
        bottom: Math.max(parentTop + 1, parentBottom - 1)
    };

    if (startInsidePopup) {
        // 已在子菜单内部：全程留在子菜单内部平滑滑向目标点
        const d = Math.hypot(dest.x - safeStart.x, dest.y - safeStart.y);
        const steps = Math.max(5, Math.min(18, Math.round(d / 12)));
        for (const p of interpolateClamped(safeStart, dest, steps, popupInnerBounds, 'x')) {
            pushPoint(p);
        }
    } else {
        let cur = safeStart;
        // 1. 若起点尚未在父项内，先直接对齐到父项走廊安全点（仅 2 步快切，避免在外部悬停触发关闭）
        if (!startInsideParent) {
            const alignPt = {
                x: clamp(parentCenterX, parentInnerBounds.left, parentInnerBounds.right),
                y: clamp(corridorY, parentInnerBounds.top, parentInnerBounds.bottom)
            };
            pushPoint(alignPt);
            cur = alignPt;
        }

        // 2. 在父项内部水平缓动滑到靠子菜单一侧内缘（保持在父项高度内，绝不越界）
        const parentExitPt = {
            x: safeParentExitX,
            y: clamp(corridorY, parentInnerBounds.top, parentInnerBounds.bottom)
        };
        const parentDist = Math.hypot(parentExitPt.x - cur.x, parentExitPt.y - cur.y);
        if (parentDist >= 2) {
            const steps1 = Math.max(3, Math.min(9, Math.round(parentDist / 14)));
            for (const p of interpolateClamped(cur, parentExitPt, steps1, parentInnerBounds, 'y')) {
                pushPoint(p);
            }
            cur = parentExitPt;
        }

        // 3. 单步直跨菜单间隙进入子菜单安全入口（绝不在间隙内停顿或产生多余中间点）
        const popupEntryPt = {
            x: safePopupEntryX,
            y: clamp(popupEntryY, popupInnerBounds.top, popupInnerBounds.bottom)
        };
        pushPoint(popupEntryPt);
        cur = popupEntryPt;

        // 4. 在子菜单内部先对齐目标 X 或直接斜向平滑滑到目标点（每一步均严格钳位在子菜单矩形内）
        const innerDist = Math.hypot(dest.x - cur.x, dest.y - cur.y);
        if (innerDist >= 2) {
            const steps2 = Math.max(5, Math.min(18, Math.round(innerDist / 12)));
            for (const p of interpolateClamped(cur, dest, steps2, popupInnerBounds, 'x')) {
                pushPoint(p);
            }
        }
    }

    if (points.length === 0) {
        points.push(dest);
    } else {
        points[points.length - 1] = dest;
    }

    // 保障至少 2 步有限移动并遵守 maxPoints 上限
    if (points.length === 1) {
        const preX = clamp(dest.x + (opensRight ? -1 : 1), popupInnerBounds.left, popupInnerBounds.right);
        const preY = clamp(dest.y, popupInnerBounds.top, popupInnerBounds.bottom);
        points.unshift({ x: preX, y: preY });
    }
    if (points.length > maxPoints) {
        const sampled = [];
        const lastIdx = points.length - 1;
        for (let i = 0; i < maxPoints - 1; i++) {
            const idx = Math.round((i / (maxPoints - 1)) * lastIdx);
            sampled.push(points[idx]);
        }
        sampled.push(dest);
        return sampled;
    }

    return points;
}

/**
 * 生成安全的有限拟人化鼠标移动轨迹（防御 ghost-cursor 同点 NaN 污染、超短距离与过多步数超时）
 * - 起点或终点含 NaN/Infinity 时自动拒绝/复位，绝不输出非有限坐标；
 * - 当 `options.pathStyle === 'submenu'` 时改用悬停二级菜单走廊拟人轨迹（严禁划出热区导致子菜单关闭）；
 * - 起点与终点距离 < 2px 时绕过 ghost-cursor（其在同点输入会产出 99 个 NaN），生成 2 步安全有限微移；
 * - 若 ghost-cursor 抛错或任一轨迹点为非有限数，自动改用有限二次贝塞尔弧线兜底，保留真实弧线轨迹；
 * - 限制最大点数（默认 36 点），避免高延迟 Xvfb/VNC 环境下单次点击因过多 IPC 往返超时退化为无动画点击。
 * @param {{ x: number, y: number }} start
 * @param {{ x: number, y: number }} destination
 * @param {object} [options={}]
 * @param {number} [options.cursorSpeed=40]
 * @param {{ width: number, height: number }} [options.viewport]
 * @param {number} [options.maxPoints=36]
 * @param {'default'|'submenu'} [options.pathStyle='default']
 * @param {{ parentRect?: object, popupRect?: object }} [options.corridor]
 * @param {Function} [options.pathGenerator=generateGhostPath]
 * @returns {Array<{ x: number, y: number }>}
 */
export function buildSafeHumanPath(start, destination, options = {}) {
    if (options.pathStyle === 'submenu') {
        return buildSubmenuHumanPath(start, destination, options);
    }

    const vw = Number.isFinite(options.viewport?.width) && options.viewport.width > 0 ? options.viewport.width : 1280;
    const vh = Number.isFinite(options.viewport?.height) && options.viewport.height > 0 ? options.viewport.height : 720;
    const maxX = Math.max(1, vw - 1);
    const maxY = Math.max(1, vh - 1);
    const cursorSpeed = Number.isFinite(options.cursorSpeed) && options.cursorSpeed > 0 ? options.cursorSpeed : 40;
    const maxPoints = Number.isInteger(options.maxPoints) && options.maxPoints >= 4 ? options.maxPoints : 36;
    const pathGenerator = typeof options.pathGenerator === 'function' ? options.pathGenerator : generateGhostPath;

    if (!destination || !Number.isFinite(destination.x) || !Number.isFinite(destination.y)) {
        throw new Error('TARGET_INVALID_POINT: 目标点击坐标非有限数');
    }

    const rawStart = sanitizeCursorPos(start, { x: 0, y: 0 });
    const safeStart = {
        x: clamp(rawStart.x, 0, maxX),
        y: clamp(rawStart.y, 0, maxY)
    };
    const dest = {
        x: clamp(destination.x, 1, maxX),
        y: clamp(destination.y, 1, maxY)
    };

    const dx = dest.x - safeStart.x;
    const dy = dest.y - safeStart.y;
    const dist = Math.hypot(dx, dy);

    // 同点或极短距离（< 2px）：严禁调用 ghost-cursor path()（同点会返回 99 个 NaN）
    if (dist < 2) {
        const microX = dest.x >= 2 ? dest.x - 1 : Math.min(maxX, dest.x + 1);
        const microY = dest.y >= 2 ? dest.y - 1 : Math.min(maxY, dest.y + 1);
        return [
            { x: clamp(microX, 0, maxX), y: clamp(microY, 0, maxY) },
            dest
        ];
    }

    let rawPoints = null;
    try {
        rawPoints = pathGenerator(safeStart, dest, { moveSpeed: cursorSpeed });
    } catch {
        rawPoints = null;
    }

    const isAllFinite = Array.isArray(rawPoints)
        && rawPoints.length >= 2
        && rawPoints.every(p => p && Number.isFinite(p.x) && Number.isFinite(p.y));

    let points;
    if (isAllFinite) {
        points = rawPoints.map(p => ({
            x: clamp(p.x, 0, maxX),
            y: clamp(p.y, 0, maxY)
        }));
    } else {
        // 有限二次贝塞尔曲线兜底：既有自然弧度又绝对不含 NaN/Infinity
        const steps = Math.max(8, Math.min(maxPoints, Math.round(dist / 22)));
        const midX = (safeStart.x + dest.x) / 2;
        const midY = (safeStart.y + dest.y) / 2;
        const nx = -dy / dist;
        const ny = dx / dist;
        const bend = Math.max(6, Math.min(48, dist * 0.12));
        const ctrlX = clamp(midX + nx * bend, 0, maxX);
        const ctrlY = clamp(midY + ny * bend, 0, maxY);

        points = [];
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const omt = 1 - t;
            const x = omt * omt * safeStart.x + 2 * omt * t * ctrlX + t * t * dest.x;
            const y = omt * omt * safeStart.y + 2 * omt * t * ctrlY + t * t * dest.y;
            points.push({
                x: clamp(x, 0, maxX),
                y: clamp(y, 0, maxY)
            });
        }
    }

    // 步数上限均匀重采样，兼顾丝滑动画与 Xvfb/VNC 下确定性耗时
    if (points.length > maxPoints) {
        const sampled = [];
        const lastIdx = points.length - 1;
        for (let i = 0; i < maxPoints - 1; i++) {
            const idx = Math.round((i / (maxPoints - 1)) * lastIdx);
            sampled.push(points[idx]);
        }
        sampled.push(dest);
        points = sampled;
    } else {
        points[points.length - 1] = dest;
    }

    return points;
}

/**
 * 可取消的拟人化鼠标贝塞尔移动执行器（使用 buildSafeHumanPath 生成安全有限轨迹）
 * - 每一步均检查 deadline / aborted / isStale(generation) / page.isClosed()，超时或状态重置立即停止；
 * - 绝不传入 NaN/Infinity 坐标，绝不调用 Chromium 专属 CDP 接口，完美兼容 Firefox/Camoufox 与 Chromium。
 * @param {import('playwright-core').Page} page
 * @param {{ cursorPos: { x: number, y: number } }} state
 * @param {{ x: number, y: number }} destination
 * @param {{ cursorSpeed?: number, deadline: number, isAborted: () => boolean, isStale?: () => boolean, viewport?: { width: number, height: number }, maxPoints?: number }} options
 */
async function moveCursorHumanized(page, state, destination, {
    cursorSpeed = 40,
    deadline,
    isAborted,
    isStale = () => false,
    viewport,
    maxPoints = 36,
    pathStyle = 'default',
    corridor = null,
    signal = null
}) {
    throwIfAborted(signal);
    const vw = Number.isFinite(viewport?.width) && viewport.width > 0 ? viewport.width : 1280;
    const vh = Number.isFinite(viewport?.height) && viewport.height > 0 ? viewport.height : 720;
    const safeStart = sanitizeCursorPos(state.cursorPos, { x: 0, y: 0 });
    state.cursorPos = safeStart;

    const points = buildSafeHumanPath(safeStart, destination, {
        cursorSpeed,
        viewport: { width: vw, height: vh },
        maxPoints,
        pathStyle,
        corridor
    });
    const dest = points[points.length - 1];

    if (typeof page?.mouse?.move === 'function') {
        for (const pt of points) {
            throwIfAborted(signal);
            if (isAborted() || isStale() || Date.now() >= deadline) {
                throw new Error('CLICK_TIMEOUT');
            }
            if (typeof page.isClosed === 'function' && page.isClosed()) {
                throw new Error('PAGE_CLOSED');
            }
            if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
                throw new Error('TARGET_INVALID_POINT');
            }
            const stepRemaining = deadline - Date.now();
            if (stepRemaining <= 0) {
                throw new Error('CLICK_TIMEOUT');
            }
            await runWithTimeout(
                () => trackInFlightPageOperation(page, Promise.resolve(page.mouse.move(pt.x, pt.y))),
                Math.min(stepRemaining, 4000),
                'CLICK_TIMEOUT(mouse_move)',
                signal
            );
            state.cursorPos = { x: pt.x, y: pt.y };
        }
        return;
    }

    // 兼容未提供 page.mouse.move 的轻量 mock
    if (typeof page?.cursor?.moveTo === 'function') {
        throwIfAborted(signal);
        const remaining = deadline - Date.now();
        if (isAborted() || isStale() || remaining <= 0) {
            throw new Error('CLICK_TIMEOUT');
        }
        await runWithTimeout(
            () => trackInFlightPageOperation(page, Promise.resolve(page.cursor.moveTo(dest, { moveSpeed: cursorSpeed }))),
            remaining,
            'CLICK_TIMEOUT',
            signal
        );
        state.cursorPos = { x: dest.x, y: dest.y };
    }
}

/**
 * 安全点击元素 (包含有界滚动、真实视口交集校验、可取消拟人化贝塞尔移动和点击)
 * 支持 CSS selector、ElementHandle 和 Locator 三种输入
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @param {string|import('playwright-core').ElementHandle|import('playwright-core').Locator} target - CSS 选择器、元素句柄或 Locator
 * @param {object} [options] - 点击选项
 * @param {string} [options.bias='random'] - 偏移偏好: 'input' 或 'random'
 * @param {number} [options.clickCount=1] - 点击次数: 1=单击, 2=双击
 * @param {number} [options.timeout=25000] - 超时时间 (毫秒)
 * @param {boolean} [options.waitStable=true] - 是否等待元素布局稳定后再点击
 * @param {number} [options.cursorSpeed=40] - ghost-cursor 移动速度
 * @param {boolean} [options.verifyHit=false] - 是否在点击前执行 elementFromPoint 遮挡校验
 * @returns {Promise<void>}
 */
export async function safeClick(page, target, options = {}) {
    const signal = options.signal || null;
    throwIfAborted(signal);

    const clickCount = options.clickCount || 1;
    const waitStable = options.waitStable !== false; // 默认 true
    const verifyHit = options.verifyHit === true;
    const selector = typeof target === 'string' ? target : '元素';
    // humanizeCursorMode: false=禁用, true=ghost-cursor, "camou"=Camoufox内置
    // 只有 true 时才使用 ghost-cursor 贝塞尔轨迹，其他情况保留原有原生路径
    const useGhostCursor = page?._humanizeCursorMode === true
        && (Boolean(page?.cursor) || typeof page?.mouse?.move === 'function');
    const cursorSpeed = options.cursorSpeed ?? 40;

    // 动态计算超时时间：使用 ghost-cursor 时，速度越慢超时越长
    const baseTimeout = options.timeout || TIMEOUTS.ELEMENT_CLICK;
    const timeout = useGhostCursor
        ? baseTimeout + Math.ceil(50000 / cursorSpeed)
        : baseTimeout;
    const deadline = Date.now() + timeout;

    let aborted = false;
    const isAborted = () => aborted || Boolean(signal?.aborted) || Date.now() >= deadline;

    try {
        await runSerializedPageInteraction(page, deadline, async (state, isStale) => {
            throwIfAborted(signal);
            if (isAborted() || isStale()) throw new Error('CLICK_TIMEOUT');
            if (typeof page?.isClosed === 'function' && page.isClosed()) {
                throw new Error('PAGE_CLOSED');
            }

            const logKey = `${selector} ${options.bias || 'random'}`;
            logger.debug('浏览器', `[safeClick] 开始查找: ${logKey}`);

            // 1. 有界解析元素句柄
            let el = await resolveClickElement(page, target, deadline - Date.now());
            throwIfAborted(signal);
            if (isAborted()) throw new Error('CLICK_TIMEOUT');
            logger.debug('浏览器', `[safeClick] 已找到 ${logKey}`);

            // 2. 获取真实视口并仅在必要时执行有界滚动
            const viewport = await getRealViewport(page, {
                timeoutMs: Math.min(Math.max(100, deadline - Date.now()), 2000),
                signal
            });
            throwIfAborted(signal);
            if (isAborted()) throw new Error('CLICK_TIMEOUT(viewport)');

            let viewState = await ensureClickTargetInView(page, target, el, viewport, deadline);
            el = viewState.el;
            throwIfAborted(signal);
            if (isAborted()) throw new Error('CLICK_TIMEOUT');

            // 3. 如果开启了布局稳定等待，执行有界等稳并在 Locator 场景下重新解析与测量
            if (waitStable) {
                const stableRem = deadline - Date.now();
                if (stableRem <= 0) throw new Error('CLICK_TIMEOUT');
                logger.debug('浏览器', `[safeClick] 等待元素稳定...`);
                await waitForElementStable(el, 12, Math.min(stableRem, 1400));
                throwIfAborted(signal);
                if (isAborted()) throw new Error('CLICK_TIMEOUT');
                logger.debug('浏览器', `[safeClick] 元素已稳定`);

                if (target && typeof target.elementHandle === 'function') {
                    const reRem = deadline - Date.now();
                    if (reRem <= 0) throw new Error('CLICK_TIMEOUT');
                    logger.debug('浏览器', `[safeClick] 重新获取元素引用...`);
                    el = await resolveClickElement(page, target, Math.min(reRem, 1500));
                }
                viewState = await ensureClickTargetInView(page, target, el, viewport, deadline);
                el = viewState.el;
                throwIfAborted(signal);
                if (isAborted()) throw new Error('CLICK_TIMEOUT');
            }

            // 4. 校验可见矩形（ghost-cursor 与严格命中校验绝不允许对空盒模型或视口外点空，且绝不降级到 CDP cursor.click）
            let visibleRect = viewState.visibleRect;
            if (!visibleRect && !viewState.noBoxApi) {
                if (!viewState.box || !(viewState.box.width > 0 && viewState.box.height > 0)) {
                    throw new Error('TARGET_NOT_VISIBLE: 元素不可见或尺寸为零');
                }
                throw new Error('TARGET_OUT_OF_VIEWPORT: 元素位于视口可视区域之外');
            }

            // 5. 使用可取消的 ghost-cursor 拟人贝塞尔轨迹或悬停子菜单走廊轨迹 (仅当 humanizeCursor=true)
            if (useGhostCursor) {
                if (!visibleRect) {
                    throw new Error('TARGET_NOT_VISIBLE: 无法获取有效元素边界框');
                }
                const pathStyle = options.pathStyle || 'default';
                const corridor = options.corridor || null;
                const pt = await resolveClickPoint(el, visibleRect, viewport, {
                    bias: options.bias || 'random',
                    verifyHit,
                    deadline
                });
                throwIfAborted(signal);
                if (isAborted()) throw new Error('CLICK_TIMEOUT');
                logger.debug('浏览器', `[safeClick] 拟人移动鼠标到 (${pt.x.toFixed(0)}, ${pt.y.toFixed(0)}) [style=${pathStyle}]...`);
                await moveCursorHumanized(page, state, pt, {
                    cursorSpeed,
                    deadline,
                    isAborted,
                    isStale,
                    viewport,
                    pathStyle,
                    corridor,
                    signal
                });
                throwIfAborted(signal);
                if (isAborted() || isStale()) throw new Error('CLICK_TIMEOUT');
                if (typeof page?.isClosed === 'function' && page.isClosed()) {
                    throw new Error('PAGE_CLOSED');
                }

                // 关键保护（特别是悬停二级菜单）：移动完成后、鼠标按下前再次确认目标仍存在且坐标仍命中，
                // 防止移动途中子菜单关闭导致误点底层其他按钮
                if (verifyHit || pathStyle === 'submenu') {
                    throwIfAborted(signal);
                    const postRem = deadline - Date.now();
                    if (postRem <= 0) throw new Error('CLICK_TIMEOUT(post_verify)');
                    let postEl = el;
                    if (target && typeof target.elementHandle === 'function') {
                        try {
                            postEl = await resolveClickElement(page, target, Math.min(postRem, 2500), { maxBudgetMs: 2500 });
                        } catch (postResolveErr) {
                            throwIfAborted(signal);
                            if (pathStyle === 'submenu' || !/CLICK_TIMEOUT/.test(String(postResolveErr?.message || ''))) {
                                throw new Error('TARGET_NOT_VISIBLE: 鼠标移动完成后目标已消失');
                            }
                            throw postResolveErr;
                        }
                    }
                    throwIfAborted(signal);
                    if (typeof postEl?.boundingBox === 'function') {
                        const postBox = await runWithTimeout(
                            () => postEl.boundingBox(),
                            Math.min(Math.max(1, deadline - Date.now()), 2500),
                            'CLICK_TIMEOUT(post_box)',
                            signal
                        );
                        if (!postBox || !(postBox.width > 0 && postBox.height > 0)) {
                            throw new Error('TARGET_NOT_VISIBLE: 鼠标移动完成后目标不可见或尺寸为零');
                        }
                        if (pt.x < postBox.x - 1 || pt.x > postBox.x + postBox.width + 1 ||
                            pt.y < postBox.y - 1 || pt.y > postBox.y + postBox.height + 1) {
                            throw new Error('TARGET_MOVED: 鼠标移动完成后目标位置已变化');
                        }
                    }
                    throwIfAborted(signal);
                    const postHit = await checkClickPointHit(postEl, pt.x, pt.y, Math.min(Math.max(1, deadline - Date.now()), 1500));
                    throwIfAborted(signal);
                    if (!postHit.ok || (pathStyle === 'submenu' && postHit.skipped)) {
                        if (pathStyle === 'submenu' && (postHit.skipped || postHit.unknown)) {
                            throw new Error(`TARGET_OCCLUDED: 无法确认子菜单目标命中 (${postHit.reason || 'skipped'})`);
                        }
                        const occluder = postHit.hitTag
                            ? `${postHit.hitTag}${postHit.hitClass ? `.${postHit.hitClass.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}`
                            : (postHit.reason || 'unknown');
                        throw new Error(`TARGET_OCCLUDED: 鼠标移动完成后目标被遮挡或已收起 (${occluder})`);
                    }
                }

                // 实际点击前再次校验客户端取消、generation 失效、超时与页面关闭，防止异步复验期间状态失效导致旧操作误点
                throwIfAborted(signal);
                if (isAborted() || isStale() || Date.now() >= deadline) {
                    throw new Error('CLICK_TIMEOUT');
                }
                if (typeof page?.isClosed === 'function' && page.isClosed()) {
                    throw new Error('PAGE_CLOSED');
                }

                const clickRem = deadline - Date.now();
                if (clickRem <= 0) throw new Error('CLICK_TIMEOUT');
                logger.debug('浏览器', `[safeClick] 执行拟人鼠标点击...`);
                if (typeof options.onClickSubmitted === 'function') {
                    try { options.onClickSubmitted(); } catch { /* ignore */ }
                }
                await runWithTimeout(
                    () => trackInFlightPageOperation(page, Promise.resolve(page.mouse.click(pt.x, pt.y, { clickCount }))),
                    Math.min(clickRem, 4000),
                    'CLICK_TIMEOUT(mouse_click)',
                    signal
                );
                state.cursorPos = sanitizeCursorPos(pt, state.cursorPos);
                return;
            }

            // 6. 使用原生点击 (humanizeCursor=false 或 "camou")
            if (verifyHit && visibleRect) {
                // 即使在原生/Camoufox 模式下，启用 verifyHit 时也绝不穿透弹窗盲点
                await resolveClickPoint(el, visibleRect, viewport, {
                    bias: options.bias || 'random',
                    verifyHit: true,
                    deadline
                });
            }
            throwIfAborted(signal);
            if (isAborted()) throw new Error('CLICK_TIMEOUT');
            const clickRem = deadline - Date.now();
            if (clickRem <= 0) throw new Error('CLICK_TIMEOUT');
            const mode = page?._humanizeCursorMode;
            logger.debug('浏览器', `[safeClick] humanizeCursor=${mode} 使用原生点击`);
            if (typeof options.onClickSubmitted === 'function') {
                try { options.onClickSubmitted(); } catch { /* ignore */ }
            }
            // force: true 跳过可操作性检查（遮挡检测等），避免在复杂页面卡住；同时受剩余时间预算约束
            await runWithTimeout(
                () => trackInFlightPageOperation(page, Promise.resolve(el.click({ clickCount, force: true, timeout: clickRem }))),
                clickRem,
                'CLICK_TIMEOUT',
                signal
            );
        }, signal);
    } catch (err) {
        aborted = true;
        if (isClientAbortError(err, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        throw new Error(`点击操作失败 (${selector}): ${err.message}`);
    } finally {
        aborted = true;
    }
}

/**
 * 安全悬停元素（拟人模式使用可取消贝塞尔鼠标移动，原生模式使用有界 hover）
 * @param {import('playwright-core').Page} page
 * @param {string|import('playwright-core').ElementHandle|import('playwright-core').Locator} target
 * @param {object} [options={}]
 * @returns {Promise<void>}
 */
export async function safeHover(page, target, options = {}) {
    const signal = options.signal || null;
    throwIfAborted(signal);

    const useGhostCursor = page?._humanizeCursorMode === true
        && (Boolean(page?.cursor) || typeof page?.mouse?.move === 'function');
    const cursorSpeed = options.cursorSpeed ?? 45;
    const baseTimeout = options.timeout || 5000;
    const timeout = useGhostCursor ? baseTimeout + Math.ceil(50000 / cursorSpeed) : baseTimeout;
    const deadline = Date.now() + timeout;
    let aborted = false;
    const isAborted = () => aborted || Boolean(signal?.aborted) || Date.now() >= deadline;

    try {
        await runSerializedPageInteraction(page, deadline, async (state, isStale) => {
            throwIfAborted(signal);
            const el = await resolveClickElement(page, target, deadline - Date.now());
            throwIfAborted(signal);
            const viewport = await getRealViewport(page, {
                timeoutMs: Math.min(Math.max(100, deadline - Date.now()), 2000),
                signal
            });
            if (isAborted()) throw new Error('CLICK_TIMEOUT(viewport)');
            const viewState = await ensureClickTargetInView(page, target, el, viewport, deadline);
            throwIfAborted(signal);
            if (useGhostCursor && viewState.visibleRect) {
                const pt = await resolveClickPoint(viewState.el, viewState.visibleRect, viewport, {
                    bias: options.bias || 'center',
                    verifyHit: options.verifyHit === true,
                    deadline
                });
                throwIfAborted(signal);
                await moveCursorHumanized(page, state, pt, {
                    cursorSpeed,
                    deadline,
                    isAborted,
                    isStale,
                    viewport,
                    signal
                });
                return;
            }
            const rem = Math.max(1, deadline - Date.now());
            if (typeof viewState.el?.hover === 'function') {
                await runWithTimeout(
                    () => trackInFlightPageOperation(page, Promise.resolve(viewState.el.hover({ timeout: rem }))),
                    rem,
                    'CLICK_TIMEOUT(hover)',
                    signal
                );
            } else if (typeof target?.hover === 'function') {
                await runWithTimeout(
                    () => trackInFlightPageOperation(page, Promise.resolve(target.hover({ timeout: rem }))),
                    rem,
                    'CLICK_TIMEOUT(hover)',
                    signal
                );
            }
        }, signal);
    } catch (err) {
        aborted = true;
        if (isClientAbortError(err, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        throw err;
    } finally {
        aborted = true;
    }
}


/**
 * 安全滚动 (包含拟人化移动和滚轮滚动)
 * 支持 CSS selector、ElementHandle 和 Locator 三种输入
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @param {string|import('playwright-core').ElementHandle|import('playwright-core').Locator} target - CSS 选择器、元素句柄或 Locator
 * @param {object} [options] - 滚动选项
 * @param {number} [options.deltaX=0] - 水平滚动距离 (正值向右)
 * @param {number} [options.deltaY=0] - 垂直滚动距离 (正值向下)
 * @param {string} [options.bias='random'] - 偏移偏好: 'input' 或 'random'
 * @param {number} [options.timeout=15000] - 超时时间 (毫秒)
 * @param {AbortSignal|null} [options.signal=null] - 客户端取消信号
 * @returns {Promise<void>}
 */
export async function safeScroll(page, target, options = {}) {
    const signal = options.signal || null;
    throwIfAborted(signal);

    const timeout = options.timeout || 15000;
    const deadline = Date.now() + timeout;
    const deltaX = options.deltaX || 0;
    const deltaY = options.deltaY || 0;
    let aborted = false;
    const isAborted = () => aborted || Boolean(signal?.aborted) || Date.now() >= deadline;

    try {
        await runSerializedPageInteraction(page, deadline, async (state, isStale) => {
            throwIfAborted(signal);
            const el = await resolveClickElement(page, target, deadline - Date.now());
            throwIfAborted(signal);
            const viewport = await getRealViewport(page, {
                timeoutMs: Math.min(Math.max(100, deadline - Date.now()), 2000),
                signal
            });
            if (isAborted()) throw new Error('CLICK_TIMEOUT(viewport)');
            const box = typeof el.boundingBox === 'function'
                ? await runWithTimeout(() => el.boundingBox(), Math.min(deadline - Date.now(), 1500), 'CLICK_TIMEOUT', signal)
                : null;
            const visibleRect = getVisibleClickRect(box, viewport);
            throwIfAborted(signal);

            // 使用可取消拟人鼠标移动后滚轮滚动（严禁调用 CDP 依赖的 page.cursor.move(el)）
            if (page?._humanizeCursorMode === true && (page?.cursor || typeof page?.mouse?.move === 'function') && visibleRect) {
                const pt = await resolveClickPoint(el, visibleRect, viewport, {
                    bias: options.bias || 'random',
                    verifyHit: false,
                    deadline
                });
                await moveCursorHumanized(page, state, pt, {
                    cursorSpeed: options.cursorSpeed ?? 40,
                    deadline,
                    isAborted,
                    isStale,
                    viewport,
                    signal
                });
                throwIfAborted(signal);
                await runWithTimeout(
                    () => page.mouse.wheel(deltaX, deltaY),
                    Math.min(Math.max(1, deadline - Date.now()), 2500),
                    'CLICK_TIMEOUT',
                    signal
                );
                return;
            }

            if (!visibleRect && typeof el.hover !== 'function') {
                throw new Error('TARGET_NOT_VISIBLE: 滚动目标不可见');
            }

            // 降级逻辑: 直接在元素上 hover 并滚动
            if (typeof el.hover === 'function') {
                const rem = Math.max(1, deadline - Date.now());
                await runWithTimeout(() => el.hover({ timeout: rem }), rem + 100, 'CLICK_TIMEOUT', signal);
            }
            throwIfAborted(signal);
            await runWithTimeout(
                () => page.mouse.wheel(deltaX, deltaY),
                Math.min(Math.max(1, deadline - Date.now()), 2500),
                'CLICK_TIMEOUT',
                signal
            );
        }, signal);
    } catch (err) {
        aborted = true;
        if (isClientAbortError(err, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        throw err;
    } finally {
        aborted = true;
    }
}

/**
 * 模拟人类键盘输入（支持 AbortSignal 在任意击键/停顿/粘贴节点立即中止）
 * 支持 CSS selector 和 ElementHandle 两种输入
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @param {string|import('playwright-core').ElementHandle|null} target - CSS 选择器、元素句柄，或 null（需配合 skipFocus 使用）
 * @param {string} text - 要输入的文本
 * @param {object} [options] - 可选配置
 * @param {boolean} [options.skipFocus=false] - 跳过元素定位和 focus，直接输入（适用于已获得焦点的场景）
 * @param {AbortSignal|null} [options.signal=null] - 客户端取消信号
 * @returns {Promise<void>}
 */
export async function humanType(page, target, text, options = {}) {
    const {
        skipFocus = false,
        signal = null,
        opTimeoutMs = 4000,
        insertTimeoutMs = 12000
    } = options;
    throwIfAborted(signal);
    if (isPageInteractionPoisoned(page)) {
        throw new Error(`PAGE_INTERACTION_POISONED: ${getPageInteractionPoisonReason(page) || 'interaction_stuck'}`);
    }

    const keyBudget = Number.isFinite(opTimeoutMs) && opTimeoutMs > 0 ? Math.floor(opTimeoutMs) : 4000;
    const pasteBudget = Number.isFinite(insertTimeoutMs) && insertTimeoutMs > 0 ? Math.floor(insertTimeoutMs) : 12000;

    const runBoundedInputOp = async (fn, stage = 'keyboard_type', timeoutMs = keyBudget) => {
        throwIfAborted(signal);
        if (isPageInteractionPoisoned(page)) {
            throw new Error(`PAGE_INTERACTION_POISONED: ${getPageInteractionPoisonReason(page) || 'interaction_stuck'}`);
        }
        try {
            return await runWithTimeout(
                () => trackInFlightPageOperation(page, Promise.resolve().then(fn)),
                timeoutMs,
                `CLICK_TIMEOUT(${stage})`,
                signal
            );
        } catch (err) {
            if (!isClientAbortError(err, signal) && !signal?.aborted) {
                const st = pageInteractionState.get(page);
                if (st?.inFlightOps?.size > 0 && /CLICK_TIMEOUT/.test(String(err?.message || ''))) {
                    markPageInteractionPoisoned(page, stage);
                }
            }
            throw err;
        }
    };

    const pressWithModifier = async (modifierKey, key) => {
        await runBoundedInputOp(() => page.keyboard.down(modifierKey), 'keyboard_type');
        try {
            await runBoundedInputOp(() => page.keyboard.press(key), 'keyboard_type');
        } finally {
            if (!isPageInteractionPoisoned(page)) {
                await runWithTimeout(
                    () => trackInFlightPageOperation(page, Promise.resolve().then(() => page.keyboard.up(modifierKey))),
                    Math.min(keyBudget, 1500),
                    'CLICK_TIMEOUT(keyboard_type)'
                ).catch(() => { });
            }
        }
    };

    // 如果不跳过 focus，需要定位并聚焦元素
    if (!skipFocus) {
        let el;

        // 判断是 selector 还是 ElementHandle
        if (typeof target === 'string') {
            el = await runBoundedInputOp(() => page.$(target), 'keyboard_focus');
            if (!el) throw new Error(`Element not found: ${target}`);
        } else {
            el = target;
            if (!el) throw new Error(`Element handle invalid`);
        }

        throwIfAborted(signal);
        await runBoundedInputOp(() => el.focus(), 'keyboard_focus');
    }

    throwIfAborted(signal);

    // 智能输入策略
    if (text.length < 50) {
        // 短文本: 保持拟人化逐字输入
        for (let i = 0; i < text.length; i++) {
            throwIfAborted(signal);
            const char = text[i];
            const nextChar = text[i + 1];

            // 处理换行符 (避免触发发送)
            if (char === '\r' && nextChar === '\n') {
                // Windows 换行符 (\r\n)
                await pressWithModifier('Shift', 'Enter');
                i++; // 跳过 \n
                await sleep(30, 100, signal);
                continue;
            } else if (char === '\n' || char === '\r') {
                // Unix/Mac 换行符 (\n 或 \r)
                await pressWithModifier('Shift', 'Enter');
                await sleep(30, 100, signal);
                continue;
            }

            // 模拟错字 (5% 概率)
            if (Math.random() < 0.05) {
                throwIfAborted(signal);
                await runBoundedInputOp(() => page.keyboard.type('x', { delay: random(50, 150) }), 'keyboard_type');
                await sleep(100, 300, signal);
                throwIfAborted(signal);
                await runBoundedInputOp(() => page.keyboard.press('Backspace', { delay: random(50, 100) }), 'keyboard_type');
            }
            throwIfAborted(signal);
            await runBoundedInputOp(() => page.keyboard.type(char, { delay: random(30, 100) }), 'keyboard_type');
            // 随机击键间隔
            await sleep(30, 100, signal);
        }
    } else {
        // 长文本: 假装打字 -> 停顿 -> 粘贴
        const fakeCount = Math.floor(random(3, 8));
        const fakeText = text.substring(0, fakeCount);

        // 1. 假装打字几个字符 (需要处理换行符，避免触发发送)
        for (let i = 0; i < fakeText.length; i++) {
            throwIfAborted(signal);
            const char = fakeText[i];
            const nextChar = fakeText[i + 1];

            // 处理换行符 (避免触发发送)
            if (char === '\r' && nextChar === '\n') {
                await pressWithModifier('Shift', 'Enter');
                i++; // 跳过 \n
                await sleep(30, 100, signal);
                continue;
            } else if (char === '\n' || char === '\r') {
                await pressWithModifier('Shift', 'Enter');
                await sleep(30, 100, signal);
                continue;
            }

            await runBoundedInputOp(() => page.keyboard.type(char, { delay: random(30, 100) }), 'keyboard_type');
        }

        // 2. 停顿思考
        await sleep(500, 1000, signal);
        throwIfAborted(signal);

        // 3. 全选删除 (macOS 使用 Meta/Command, Windows/Linux 使用 Control)
        const modifierKey = process.platform === 'darwin' ? 'Meta' : 'Control';
        await pressWithModifier(modifierKey, 'A');
        await sleep(100, 300, signal);
        throwIfAborted(signal);
        await runBoundedInputOp(() => page.keyboard.press('Backspace'), 'keyboard_type');
        await sleep(100, 300, signal);
        throwIfAborted(signal);

        // 4. 瞬间粘贴全部文本 (始终使用已获取的 ElementHandle，支持 Shadow DOM)
        await runBoundedInputOp(() => page.evaluate((content) => {
            document.execCommand('insertText', false, content);
        }, text), 'keyboard_type', pasteBudget);
    }
}

/**
 * 查找页面上所有的文件输入框 (包括 Shadow DOM)
 * @private
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @returns {Promise<import('playwright-core').ElementHandle[]>} 文件输入框 ElementHandle 数组
 */
async function findAllFileInputs(page) {
    // 使用 Playwright 的 evaluateHandle 在浏览器上下文中深度遍历
    const inputsHandle = await page.evaluateHandle(() => {
        const inputs = [];

        function traverse(root) {
            if (!root) return;

            // 1. 检查当前节点下的 input
            const nodes = root.querySelectorAll('input[type="file"]');
            nodes.forEach(n => inputs.push(n));

            // 2. 遍历 Shadow DOM
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, null, false);
            while (walker.nextNode()) {
                const node = walker.currentNode;
                if (node.shadowRoot) {
                    traverse(node.shadowRoot);
                }
            }
        }

        traverse(document.body);
        return inputs;
    });

    const properties = await inputsHandle.getProperties();
    const handles = [];
    for (const prop of properties.values()) {
        const elementHandle = prop.asElement();
        if (elementHandle) handles.push(elementHandle);
    }
    return handles;
}

/**
 * 统一图片上传入口 (Camoufox/Playwright 专用稳定版)
 * 策略: 深度搜索原生 input[type="file"] -> setInputFiles
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @param {string|import('playwright-core').ElementHandle} target - CSS 选择器或元素句柄 (用于聚焦)
 * @param {string[]} filePaths - 图片文件路径数组
 * @param {Object} [options] - 可选配置
 * @param {Function} [options.uploadValidator] - 自定义上传确认回调函数, 接收 response 参数
 * @param {Object} [meta] - 元数据 (用于日志)
 * @returns {Promise<void>}
 */
export async function pasteImages(page, target, filePaths, options = {}, meta = {}) {
    if (!filePaths || filePaths.length === 0) return;
    const signal = options.signal || meta?.signal || null;
    throwIfAborted(signal);
    logger.info('浏览器', `正在处理 ${filePaths.length} 张图片...`, meta);

    // 1. 拟人化: 先点击一下目标区域 (让后台看起来像是用户聚焦了输入框)
    await safeClick(page, target, { bias: 'input', signal });
    await sleep(300, 500, signal);

    try {
        throwIfAborted(signal);
        logger.debug('浏览器', '正在深度扫描文件上传控件...');
        const fileInputs = await findAllFileInputs(page);
        throwIfAborted(signal);

        if (fileInputs.length === 0) {
            throw new Error('未找到任何 input[type="file"] 控件,无法上传');
        }

        logger.info('浏览器', `找到 ${fileInputs.length} 个文件输入框,尝试上传...`, meta);

        // 优先尝试首个有效文件上传控件
        // 如果有多个，通常最后一个是当前对话框的，或者我们可以尝试全部 (比较暴力但有效)
        let uploaded = false;

        for (const handle of fileInputs) {
            throwIfAborted(signal);
            try {
                // 检查元素是否连接在 DOM 上
                const isConnected = await handle.evaluate(el => el.isConnected);
                if (!isConnected) continue;

                // 使用 Playwright 原生上传 (绕过所有事件拦截)
                await handle.setInputFiles(filePaths);
                uploaded = true;
                logger.debug('浏览器', '已通过原生控件提交图片');
                break; // 只要有一个成功就停止
            } catch (e) {
                if (isClientAbortError(e, signal)) throw e;
                // 忽略不可操作的 input (比如被禁用的)
                logger.debug('浏览器', `跳过不可用的文件输入框: ${e.message}`);
            }
        }

        if (!uploaded) {
            throw new Error('所有文件控件均无法接受输入');
        }

        // 如果提供了自定义的上传确认函数，使用它
        if (options.uploadValidator && typeof options.uploadValidator === 'function') {
            const expectedUploads = filePaths.length;
            let validatedCount = 0;

            const uploadPromise = new Promise((resolve, reject) => {
                let onAbort = null;
                const timeout = setTimeout(() => {
                    cleanup();
                    logger.warn('浏览器', `图片上传等待超时 (已确认: ${validatedCount}/${expectedUploads})`, meta);
                    resolve();
                }, 60000); // 60s 超时

                const onResponse = (response) => {
                    if (options.uploadValidator(response)) {
                        validatedCount++;
                        logger.info('浏览器', `图片上传进度: ${validatedCount}/${expectedUploads}`, meta);
                        if (validatedCount >= expectedUploads) {
                            cleanup();
                            resolve();
                        }
                    }
                };

                const cleanup = () => {
                    clearTimeout(timeout);
                    page.off('response', onResponse);
                    if (signal && onAbort) {
                        signal.removeEventListener('abort', onAbort);
                    }
                };

                if (signal) {
                    if (signal.aborted) {
                        cleanup();
                        reject(createClientAbortError());
                        return;
                    }
                    onAbort = () => {
                        cleanup();
                        reject(createClientAbortError());
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                }

                page.on('response', onResponse);
            });

            logger.info('浏览器', `已提交图片, 正在等待上传确认...`, meta);
            await uploadPromise;
            logger.info('浏览器', `所有图片上传完成`, meta);
        } else {
            // 默认行为: 等待上传预览出现
            logger.info('浏览器', `已提交图片, 等待预览生成...`, meta);
            await sleep(500, 1000, signal);
        }

    } catch (e) {
        if (isClientAbortError(e, signal)) {
            throw createClientAbortError();
        }
        logger.error('浏览器', `上传失败: ${e.message}`);
        throw e;
    }
}

/**
 * 通过 filechooser 事件上传文件 (适用于无 DOM input 元素的场景，如 Firefox)
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @param {string|import('playwright-core').ElementHandle|import('playwright-core').Locator} triggerTarget - 触发文件选择的按钮
 * @param {string[]} filePaths - 文件路径数组
 * @param {Object} [options] - 可选配置
 * @param {Function} [options.uploadValidator] - 自定义上传确认回调函数, 接收 response 参数，返回 true 表示该响应代表一次成功上传
 * @param {number} [options.timeout=60000] - 上传超时时间 (毫秒)
 * @param {string} [options.clickAction='click'] - 点击动作: 'click' 或 'dblclick'
 * @param {AbortSignal|null} [options.signal=null] - 客户端取消信号
 * @param {Object} [meta] - 元数据 (用于日志)
 * @returns {Promise<void>}
 */
export async function uploadFilesViaChooser(page, triggerTarget, filePaths, options = {}, meta = {}) {
    if (!filePaths || filePaths.length === 0) return;

    const signal = options.signal || meta?.signal || null;
    throwIfAborted(signal);

    const timeout = options.timeout || 60000;
    const clickAction = options.clickAction || 'click';
    const expectedUploads = filePaths.length;
    let uploadedCount = 0;

    logger.info('浏览器', `正在处理 ${filePaths.length} 张图片 (filechooser 模式)...`, meta);

    let cleanupUpload = () => { };
    // 设置上传确认监听
    const uploadPromise = new Promise((resolve, reject) => {
        if (!options.uploadValidator) {
            // 无验证器，直接 resolve
            resolve();
            return;
        }

        let onAbort = null;
        const timeoutId = setTimeout(() => {
            cleanup();
            logger.warn('浏览器', `图片上传等待超时 (已确认: ${uploadedCount}/${expectedUploads})`, meta);
            resolve();
        }, timeout);

        const onResponse = (response) => {
            if (options.uploadValidator(response)) {
                uploadedCount++;
                logger.info('浏览器', `图片上传进度: ${uploadedCount}/${expectedUploads}`, meta);
                if (uploadedCount >= expectedUploads) {
                    cleanup();
                    resolve();
                }
            }
        };

        const cleanup = () => {
            clearTimeout(timeoutId);
            page.off('response', onResponse);
            if (signal && onAbort) {
                signal.removeEventListener('abort', onAbort);
            }
        };
        cleanupUpload = cleanup;

        if (signal) {
            if (signal.aborted) {
                cleanup();
                reject(createClientAbortError());
                return;
            }
            onAbort = () => {
                cleanup();
                reject(createClientAbortError());
            };
            signal.addEventListener('abort', onAbort, { once: true });
        }

        page.on('response', onResponse);
    });
    uploadPromise.catch(() => { });

    // 设置等待 filechooser 事件（在点击之前，带超时保护）
    const fileChooserPromise = page.waitForEvent('filechooser', { timeout: 30000 });
    fileChooserPromise.catch(() => { });

    try {
        // 点击触发按钮（支持单击或双击）
        const clickCount = clickAction === 'dblclick' ? 2 : 1;
        await safeClick(page, triggerTarget, { bias: 'button', clickCount, signal });

        // 等待 filechooser 事件并设置文件（带异常与取消保护）
        let fileChooser;
        try {
            fileChooser = await runWithTimeout(() => fileChooserPromise, 30000, 'UPLOAD_FILECHOOSER_TIMEOUT', signal);
        } catch (e) {
            if (isClientAbortError(e, signal)) {
                throw createClientAbortError();
            }
            // filechooser 超时通常意味着点击没有触发文件选择器
            // 抛出可识别的错误让上层决定是否重试
            const error = new Error(`文件选择器等待超时: ${e.message}`);
            error.code = 'UPLOAD_FILECHOOSER_TIMEOUT';
            throw error;
        }

        throwIfAborted(signal);
        await fileChooser.setFiles(filePaths);
        logger.debug('浏览器', '已通过 filechooser 提交文件');

        // 等待上传完成（如果有验证器）
        if (options.uploadValidator) {
            await uploadPromise;
            logger.info('浏览器', '所有图片上传完成', meta);
        }
    } finally {
        cleanupUpload();
    }
}

/**
 * 检查页面是否有效
 * @param {import('playwright-core').Page} page
 * @returns {boolean}
 */
export function isPageValid(page) {
    try {
        return page && !page.isClosed();
    } catch {
        return false;
    }
}

/**
 * 创建页面关闭/崩溃监听Promise
 * @param {import('playwright-core').Page} page
 * @returns {{promise: Promise, cleanup: Function}}
 */
export function createPageCloseWatcher(page) {
    let closeHandler, crashHandler;

    const promise = new Promise((_, reject) => {
        closeHandler = () => reject(new Error('PAGE_CLOSED'));
        crashHandler = () => reject(new Error('PAGE_CRASHED'));

        page.once('close', closeHandler);
        page.once('crash', crashHandler);
    });

    const cleanup = () => {
        if (closeHandler) page.off('close', closeHandler);
        if (crashHandler) page.off('crash', crashHandler);
    };

    return { promise, cleanup };
}

/**
 * 获取当前页面的所有 Cookies (实时从浏览器获取)
 * @param {import('playwright-core').Page} page - Playwright 页面实例
 * @returns {Promise<object[]>} Cookies 数组 (JSON 格式)
 */
export async function getCookies(page) {
    const context = page.context();
    return await context.cookies();
}
