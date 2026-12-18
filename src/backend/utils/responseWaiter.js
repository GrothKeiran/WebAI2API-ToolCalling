/**
 * @fileoverview 可精确解绑、支持 AbortSignal 与 operationToken 隔离的 Playwright 响应等待器
 * @description 替代无法在取消时立即中止且可能残留挂起的 `page.waitForResponse()`：
 * - 基于 `page.on('response')` / `page.off('response')` 与 `page.once('close')` / `page.off('close')`；
 * - 统一处理完成、客户端取消（CLIENT_ABORTED）、超时与页面关闭；
 * - 通过 operationToken 严格丢弃取消或超时后才迟到返回的 `response.text()` 结果，绝不污染后续请求或产生未捕获异常；
 * - 兼容仅实现了 `waitForResponse()` 而未提供 `on/off` 的轻量单测 mock 页面。
 */

import {
    createClientAbortError,
    isClientAbortError,
    waitWithSignal
} from '../../utils/abort.js';

/**
 * 创建可取消、可精确解绑的响应等待器
 * @param {import('playwright-core').Page} page
 * @param {object} options
 * @param {(response: import('playwright-core').Response) => boolean} options.match - 同步匹配目标响应（URL/方法等）
 * @param {(response: import('playwright-core').Response, ctx: { signal: AbortSignal|null, isCurrent: () => boolean }) => Promise<{ done: boolean, value?: any }>} options.handle - 读取并解析匹配的响应
 * @param {number} [options.timeout=120000] - 超时时间（毫秒）
 * @param {AbortSignal|null} [options.signal=null] - 客户端取消信号
 * @param {(response: import('playwright-core').Response) => void} [options.onMatch] - 命中目标响应时的即时通知（如标记请求已发出）
 * @returns {{ promise: Promise<any>, dispose: () => void, isSettled: () => boolean }}
 */
export function createAbortableResponseWaiter(page, options = {}) {
    const {
        match,
        handle,
        timeout = 120000,
        signal = null,
        onMatch = null
    } = options;

    const operationToken = Symbol('response-waiter');
    let activeToken = operationToken;
    let settled = false;
    let timer = null;
    let onResponse = null;
    let onClose = null;
    let onAbort = null;
    let resolveFn = null;
    let rejectFn = null;

    const isCurrent = () => !settled && activeToken === operationToken;

    const cleanup = () => {
        activeToken = null;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (onResponse && typeof page?.off === 'function') {
            page.off('response', onResponse);
        } else if (onResponse && typeof page?.removeListener === 'function') {
            page.removeListener('response', onResponse);
        }
        onResponse = null;

        if (onClose && typeof page?.off === 'function') {
            page.off('close', onClose);
        } else if (onClose && typeof page?.removeListener === 'function') {
            page.removeListener('close', onClose);
        }
        onClose = null;

        if (onAbort && signal) {
            signal.removeEventListener('abort', onAbort);
        }
        onAbort = null;
    };

    const finishResolve = (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveFn?.(val);
    };

    const finishReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectFn?.(err);
    };

    // 兼容仅实现 waitForResponse 而未实现 on/off 的轻量单测 mock
    const supportsEventApi = typeof page?.on === 'function'
        && (typeof page?.off === 'function' || typeof page?.removeListener === 'function');

    if (!supportsEventApi && typeof page?.waitForResponse === 'function') {
        let resolvedValue;
        const inner = page.waitForResponse(async (response) => {
            if (!isCurrent()) return false;
            let matched = false;
            try {
                matched = Boolean(match(response));
            } catch {
                return false;
            }
            if (!matched) return false;
            if (typeof onMatch === 'function') {
                try { onMatch(response); } catch { /* ignore */ }
            }
            try {
                const res = await handle(response, { signal, isCurrent });
                if (!isCurrent()) return false;
                if (res && res.done) {
                    resolvedValue = res.value;
                    return true;
                }
                return false;
            } catch (err) {
                if (isClientAbortError(err, signal) || signal?.aborted) {
                    return false;
                }
                return false;
            }
        }, { timeout });

        const wrapped = waitWithSignal(inner, signal).then(() => {
            settled = true;
            return resolvedValue;
        });
        wrapped.catch(() => { });

        return {
            promise: wrapped,
            dispose: () => {
                settled = true;
                activeToken = null;
            },
            isSettled: () => settled
        };
    }

    const promise = new Promise((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;

        if (signal?.aborted) {
            finishReject(createClientAbortError());
            return;
        }
        if (typeof page?.isClosed === 'function' && page.isClosed()) {
            finishReject(new Error('Target page, context or browser has been closed'));
            return;
        }

        if (Number.isFinite(timeout) && timeout > 0) {
            timer = setTimeout(() => {
                finishReject(new Error(`Timeout ${timeout}ms exceeded while waiting for response`));
            }, timeout);
        }

        if (signal) {
            onAbort = () => {
                finishReject(createClientAbortError());
            };
            signal.addEventListener('abort', onAbort, { once: true });
        }

        onClose = () => {
            finishReject(new Error('Target page, context or browser has been closed'));
        };
        if (typeof page?.once === 'function') {
            page.once('close', onClose);
        } else if (typeof page?.on === 'function') {
            page.on('close', onClose);
        }

        onResponse = (response) => {
            if (!isCurrent()) return;
            let matched = false;
            try {
                matched = Boolean(match(response));
            } catch {
                return;
            }
            if (!matched) return;

            if (typeof onMatch === 'function') {
                try { onMatch(response); } catch { /* ignore */ }
            }

            Promise.resolve()
                .then(() => handle(response, { signal, isCurrent }))
                .then((res) => {
                    if (!isCurrent()) return;
                    if (res && res.done) {
                        finishResolve(res.value);
                    }
                })
                .catch((err) => {
                    if (!isCurrent()) return;
                    if (isClientAbortError(err, signal) || signal?.aborted) {
                        finishReject(createClientAbortError());
                    }
                });
        };

        page.on('response', onResponse);
    });

    // 防止在调用方尚未 await 前因即时取消或关闭触发未捕获 rejection
    promise.catch(() => { });

    return {
        promise,
        dispose: () => {
            if (!settled) {
                settled = true;
                cleanup();
            } else {
                cleanup();
            }
        },
        isSettled: () => settled
    };
}
