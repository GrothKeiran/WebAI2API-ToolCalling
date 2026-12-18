/**
 * @fileoverview 客户端请求取消（AbortSignal）统一错误模型与异步等待辅助工具
 * @description 提供跨 HTTP / 队列 / 工具调用流水线 / Worker / 浏览器适配器的统一取消语义，
 * 严格区分「客户端取消（CLIENT_ABORTED）」与「小模型超时」及「流式防抢答截断」。
 */

export const CLIENT_ABORTED_CODE = 'CLIENT_ABORTED';
export const CLIENT_ABORTED_MESSAGE = '客户端已取消请求或断开连接';

/**
 * 构造标准的客户端取消异常对象
 * @param {string} [message]
 * @returns {Error & { code: string, retryable: boolean, isClientAbort: boolean }}
 */
export function createClientAbortError(message = CLIENT_ABORTED_MESSAGE) {
    const err = new Error(message || CLIENT_ABORTED_MESSAGE);
    err.name = 'AbortError';
    err.code = CLIENT_ABORTED_CODE;
    err.retryable = false;
    err.isClientAbort = true;
    return err;
}

/**
 * 构造标准的客户端取消返回对象（供适配器/工作池/队列一致识别且严禁重试）
 * @param {string} [message]
 * @returns {{ error: string, code: string, retryable: boolean, aborted: boolean }}
 */
export function createClientAbortResult(message = CLIENT_ABORTED_MESSAGE) {
    return {
        error: `${CLIENT_ABORTED_CODE}: ${message || CLIENT_ABORTED_MESSAGE}`,
        code: CLIENT_ABORTED_CODE,
        retryable: false,
        aborted: true
    };
}

/**
 * 判断异常或当前 signal 状态是否属于客户端取消
 * @param {any} error
 * @param {AbortSignal|null|undefined} [signal]
 * @returns {boolean}
 */
export function isClientAbortError(error, signal = null) {
    if (error && (error.code === CLIENT_ABORTED_CODE || error.isClientAbort === true)) {
        return true;
    }
    const msg = typeof error === 'string'
        ? error
        : (typeof error?.message === 'string' ? error.message : '');
    if (msg.includes(CLIENT_ABORTED_CODE)) {
        return true;
    }
    if (signal?.aborted) {
        if (!error) return true;
        if (error.name === 'AbortError') return true;
        if (error === signal.reason) return true;
    }
    return false;
}

/**
 * 判断适配器/流水线结果对象是否表示客户端已取消
 * @param {any} result
 * @param {AbortSignal|null|undefined} [signal]
 * @returns {boolean}
 */
export function isClientAbortResult(result, signal = null) {
    if (!result || typeof result !== 'object') {
        return Boolean(signal?.aborted);
    }
    if (result.code === CLIENT_ABORTED_CODE || result.aborted === true) {
        return true;
    }
    if (typeof result.error === 'string' && result.error.includes(CLIENT_ABORTED_CODE)) {
        return true;
    }
    return false;
}

/**
 * 若 signal 已中止则立即抛出 CLIENT_ABORTED 异常
 * @param {AbortSignal|null|undefined} signal
 */
export function throwIfAborted(signal) {
    if (signal?.aborted) {
        const reason = signal.reason;
        if (isClientAbortError(reason, signal)) {
            throw reason instanceof Error ? reason : createClientAbortError();
        }
        throw createClientAbortError();
    }
}

/**
 * 可响应 AbortSignal 的休眠函数（正常结束与中止均自动清理定时器与事件监听）
 * @param {number} ms
 * @param {AbortSignal|null|undefined} [signal]
 * @returns {Promise<void>}
 */
export function abortableSleep(ms, signal = null) {
    throwIfAborted(signal);
    const delay = Math.max(0, Number.isFinite(ms) ? ms : 0);
    if (delay === 0) {
        return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(createClientAbortError());
        };
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve();
        }, delay);

        if (signal) {
            if (signal.aborted) {
                onAbort();
                return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

/**
 * 在不泄露事件监听且不产生未捕获 rejection 的前提下，将任意 Promise 与 AbortSignal 关联等待。
 * 注意：中止等待仅停止当前等待点，调用方仍须执行底层清理（如停止网页生成、解绑路由与监听）后再释放资源。
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal|null|undefined} [signal]
 * @returns {Promise<T>}
 */
export function waitWithSignal(promise, signal = null) {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        Promise.resolve(promise).catch(() => { });
        return Promise.reject(createClientAbortError());
    }

    return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
            signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            // 抑制底层 Promise 后续可能发生的迟到 rejection
            Promise.resolve(promise).catch(() => { });
            reject(createClientAbortError());
        };

        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(promise).then(
            (value) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            },
            (err) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(err);
            }
        );
    });
}
