/**
 * @fileoverview 页面交互工具
 * @description 页面认证锁、输入框等待、表单提交等页面级操作
 */

import { sleep, safeClick, isPageValid, createPageCloseWatcher, getRealViewport, clamp, random, resetPageInteractionState, trackInFlightPageOperation } from '../engine/utils.js';
import { TIMEOUTS } from '../../utils/constants.js';
import { logger } from '../../utils/logger.js';
import {
    createClientAbortError,
    isClientAbortError,
    throwIfAborted,
    waitWithSignal
} from '../../utils/abort.js';

// ==========================================
// 页面认证锁
// ==========================================

/**
 * 等待页面认证完成
 * @param {import('playwright-core').Page} page - 页面对象
 */
export async function waitForPageAuth(page, signal = null) {
    while (page.authState?.isHandlingAuth) {
        throwIfAborted(signal);
        await sleep(500, 1000, signal);
    }
}

/**
 * 设置页面认证锁（加锁）
 * @param {import('playwright-core').Page} page - 页面对象
 */
export function lockPageAuth(page) {
    if (page.authState) page.authState.isHandlingAuth = true;
}

/**
 * 释放页面认证锁（解锁）
 * @param {import('playwright-core').Page} page - 页面对象
 */
export function unlockPageAuth(page) {
    if (page.authState) page.authState.isHandlingAuth = false;
}

/**
 * 检查页面是否正在处理认证
 * @param {import('playwright-core').Page} page - 页面对象
 * @returns {boolean}
 */
export function isPageAuthLocked(page) {
    return page.authState?.isHandlingAuth === true;
}

// ==========================================
// 输入框与表单
// ==========================================

/**
 * 等待输入框出现（自动等待认证完成）
 * @param {import('playwright-core').Page} page - 页面对象
 * @param {string|import('playwright-core').Locator} selectorOrLocator - 输入框选择器或 Locator 对象
 * @param {object} [options={}] - 选项
 * @param {number} [options.timeout=60000] - 超时时间（毫秒）
 * @param {boolean} [options.click=true] - 找到后是否点击输入框
 * @returns {Promise<void>}
 */
export async function waitForInput(page, selectorOrLocator, options = {}) {
    const { timeout = TIMEOUTS.INPUT_WAIT, click = true, signal = null } = options;
    throwIfAborted(signal);

    const isLocator = typeof selectorOrLocator !== 'string';
    const displayName = isLocator ? 'Locator' : selectorOrLocator;
    const startTime = Date.now();

    // 等待认证完成
    while (isPageAuthLocked(page)) {
        throwIfAborted(signal);
        if (Date.now() - startTime >= timeout) break;
        await sleep(500, 1000, signal);
    }

    throwIfAborted(signal);

    // 计算剩余超时时间
    const elapsed = Date.now() - startTime;
    const remainingTimeout = Math.max(timeout - elapsed, 5000);

    // 等待输入框出现
    if (isLocator) {
        await waitWithSignal(
            selectorOrLocator.first().waitFor({ state: 'visible', timeout: remainingTimeout }),
            signal
        ).catch((err) => {
            if (isClientAbortError(err, signal)) throw createClientAbortError();
            throw new Error(`未找到输入框 (${displayName})`);
        });
    } else {
        await waitWithSignal(
            page.waitForSelector(selectorOrLocator, { timeout: remainingTimeout }),
            signal
        ).catch((err) => {
            if (isClientAbortError(err, signal)) throw createClientAbortError();
            throw new Error(`未找到输入框 (${displayName})`);
        });
    }

    if (click) {
        await safeClick(page, selectorOrLocator, { bias: 'input', signal });
        await sleep(500, 1000, signal);
    }
}

// ==========================================
// 导航与鼠标
// ==========================================

/**
 * 导航到指定 URL 并检测 HTTP 错误（支持 AbortSignal 立即中止等待）
 * @param {import('playwright-core').Page} page - 页面对象
 * @param {string} url - 目标 URL
 * @param {object} [options={}] - 选项
 * @param {number} [options.timeout=30000] - 超时时间（毫秒）
 * @param {AbortSignal|null} [options.signal=null] - 客户端取消信号
 * @throws {Error} 导航失败时抛出错误
 */
export async function gotoWithCheck(page, url, options = {}) {
    const { timeout = TIMEOUTS.NAVIGATION, signal = null } = options;
    throwIfAborted(signal);
    try {
        const gotoPromise = trackInFlightPageOperation(
            page,
            Promise.resolve(page.goto(url, {
                waitUntil: 'load',
                timeout
            }))
        );
        const response = await waitWithSignal(gotoPromise, signal);
        throwIfAborted(signal);
        if (!response) {
            throw new Error('页面加载失败: 无响应');
        }
        const status = response.status();
        if (status >= 400) {
            throw new Error(`网站无法访问 (HTTP ${status})`);
        }
        // 页面导航完成后重置 cursor 状态与 generation，避免跨会话/切模型后坐标状态污染
        resetPageInteractionState(page);
    } catch (e) {
        if (isClientAbortError(e, signal) || signal?.aborted) {
            throw createClientAbortError();
        }
        if (e.message.includes('Timeout')) {
            throw new Error('页面加载超时');
        }
        // 如果是我们自己抛出的错误，直接 re-throw
        if (e.message.startsWith('页面') || e.message.startsWith('网站')) {
            throw e;
        }
        throw new Error(`页面加载失败: ${e.message}`);
    }
}

/**
 * 尝试导航到 URL（不抛异常版本，用于需要收集错误的场景）
 * @param {import('playwright-core').Page} page - 页面对象
 * @param {string} url - 目标 URL
 * @param {object} [options={}] - 选项
 * @returns {Promise<{success?: boolean, error?: string}>}
 */
export async function tryGotoWithCheck(page, url, options = {}) {
    try {
        await gotoWithCheck(page, url, options);
        return { success: true };
    } catch (e) {
        return { error: e.message };
    }
}

/**
 * 等待元素出现并滚动到可视范围
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @param {string|import('playwright-core').Locator} selectorOrLocator - CSS 选择器或 Locator 对象
 * @param {object} [options={}] - 选项
 * @param {number} [options.timeout=30000] - 超时时间（毫秒）
 * @returns {Promise<import('playwright-core').ElementHandle|null>} 元素句柄，失败返回 null
 */
export async function scrollToElement(page, selectorOrLocator, options = {}) {
    const { timeout = TIMEOUTS.ELEMENT_SCROLL } = options;
    try {
        const isLocator = typeof selectorOrLocator !== 'string';
        let element;

        if (isLocator) {
            // Locator 对象 (getByRole, getByText 等)
            await selectorOrLocator.first().waitFor({ timeout, state: 'attached' });
            element = await selectorOrLocator.first().elementHandle();
        } else {
            // CSS 选择器字符串
            element = await page.waitForSelector(selectorOrLocator, { timeout, state: 'attached' });
        }

        if (element) {
            await element.scrollIntoViewIfNeeded();
            return element;
        }
    } catch {
        // 元素未找到或超时
    }
    return null;
}


/**
 * 等待 API 响应 (带页面关闭监听和错误关键词检测)
 * 匹配到响应后会等待请求完成（requestfinished），使用 60 秒空闲超时保护
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @param {object} options - 等待选项
 * @param {string} options.urlMatch - URL 匹配字符串
 * @param {string|string[]} [options.urlContains] - URL 必须额外包含的字符串（可选，可以是数组）
 * @param {string} [options.method='POST'] - HTTP 方法
 * @param {number} [options.timeout=120000] - 等待响应出现的超时时间（毫秒）
 * @param {string|string[]} [options.errorText] - 错误关键词，页面 UI 或 API 响应体中出现时立即停止并返回错误
 * @param {object} [options.meta={}] - 日志元数据
 * @returns {Promise<import('playwright-core').Response>} 响应对象
 */
export function waitApiResponse(page, options = {}) {
    const promise = (async () => {
    const {
        urlMatch,
        urlContains,
        method = 'POST',
        timeout = TIMEOUTS.API_RESPONSE,
        errorText,
        meta = {}
    } = options;

    if (!isPageValid(page)) {
        throw new Error('PAGE_INVALID');
    }

    const pageWatcher = createPageCloseWatcher(page);
    const patterns = errorText ? (Array.isArray(errorText) ? errorText : [errorText]) : [];

    // 页面 UI 错误关键词检测
    let uiErrorPromise = null;
    if (patterns.length > 0) {
        let combinedLocator = null;
        for (const pattern of patterns) {
            const loc = page.getByText(pattern);
            combinedLocator = combinedLocator ? combinedLocator.or(loc) : loc;
        }
        if (combinedLocator) {
            uiErrorPromise = combinedLocator.first().waitFor({ timeout, state: 'attached' })
                .then(async () => {
                    const matchedText = await combinedLocator.first().textContent().catch(() => '未知错误');
                    throw new Error(`PAGE_ERROR_DETECTED: ${matchedText}`);
                });
        }
    }

    // 超时控制
    let timerId = null;
    let responseHandler = null;

    const cleanup = () => {
        if (timerId) clearTimeout(timerId);
        if (responseHandler) page.off('response', responseHandler);
        pageWatcher.cleanup();
    };

    try {
        const responsePromise = new Promise((resolve, reject) => {
            // 超时计时器（流式响应收到数据时会重置）
            const resetTimer = () => {
                if (timerId) clearTimeout(timerId);
                timerId = setTimeout(() => {
                    reject(new Error(`API_TIMEOUT: 等待响应超时 (${Math.round(timeout / 1000)}秒)`));
                }, timeout);
            };

            // 启动初始超时
            resetTimer();

            // 监听响应
            responseHandler = async (res) => {
                const url = res.url();

                // 基础匹配
                if (!url.includes(urlMatch)) return;

                // 额外的 URL 包含检查
                if (urlContains) {
                    const containsArray = Array.isArray(urlContains) ? urlContains : [urlContains];
                    if (!containsArray.every(str => url.includes(str))) return;
                }

                // 方法和状态检查
                const reqMethod = res.request().method();
                const status = res.status();
                if (reqMethod !== method || (status !== 200 && status < 400)) return;

                // 匹配成功，移除监听器（只处理第一个匹配的响应）
                page.off('response', responseHandler);
                responseHandler = null;

                // 统一等待请求完成（无论流式还是非流式）
                // 使用 timeout 作为空闲超时，防止连接卡住无限等待
                let idleTimerId = null;

                // 取消初始超时，启动空闲超时
                if (timerId) {
                    clearTimeout(timerId);
                    timerId = null;
                }

                idleTimerId = setTimeout(() => {
                    page.off('requestfinished', finishedHandler);
                    page.off('requestfailed', failedHandler);
                    reject(new Error(`API_TIMEOUT: 响应传输超时 (${Math.round(timeout / 1000)}秒未完成)`));
                }, timeout);

                const request = res.request();

                const finishedHandler = (req) => {
                    if (req === request) {
                        if (idleTimerId) clearTimeout(idleTimerId);
                        page.off('requestfinished', finishedHandler);
                        page.off('requestfailed', failedHandler);
                        resolve(res);
                    }
                };

                const failedHandler = (req) => {
                    if (req === request) {
                        if (idleTimerId) clearTimeout(idleTimerId);
                        page.off('requestfinished', finishedHandler);
                        page.off('requestfailed', failedHandler);
                        reject(new Error('NETWORK_FAILED: 请求失败'));
                    }
                };

                page.on('requestfinished', finishedHandler);
                page.on('requestfailed', failedHandler);
            };

            page.on('response', responseHandler);
        });

        const promises = [responsePromise, pageWatcher.promise];
        if (uiErrorPromise) promises.push(uiErrorPromise);

        const response = await Promise.race(promises);

        // API 响应体错误关键词检测 (在返回前同步检查)
        if (patterns.length > 0) {
            try {
                const bodyBuffer = await response.body();
                const body = bodyBuffer.toString('utf-8');
                for (const pattern of patterns) {
                    const keyword = typeof pattern === 'string' ? pattern : pattern.source;
                    if (body.includes(keyword)) {
                        throw new Error(`API_ERROR_DETECTED: ${keyword}`);
                    }
                }
                // 返回代理对象，缓存 body 以支持调用方重复读取
                const cachedResponse = Object.create(response);
                cachedResponse.text = async () => body;
                cachedResponse.json = async () => JSON.parse(body);
                cachedResponse.body = async () => bodyBuffer;
                return cachedResponse;
            } catch (e) {
                if (e.message.startsWith('API_ERROR_DETECTED')) throw e;
            }
        }

        return response;
    } catch (e) {
        // 检测超时错误，转换为标准错误类型
        if (e.name === 'TimeoutError' || e.message?.includes('TIMEOUT')) {
            throw new Error(`API_TIMEOUT: ${e.message}`);
        }
        throw e;
    } finally {
        cleanup();
    }
    })();

    // 关键修复：挂载一个空的 catch 处理器
    // 因为适配器通常是先调用 waitApiResponse 拿到 Promise，然后执行 safeClick，最后再 await
    // 如果在 safeClick 期间页面关闭/崩溃，此 Promise 会被 reject，触发 Node.js 未捕获异常崩溃
    promise.catch(() => {});

    return promise;
}

/**
 * 强制关闭网页端已激活的内置工具按钮（如联网搜索 / Search / 深度研究 / 画布等）
 * 仅在工具调用模式且 meta.disableWebTools === true 时由文本适配器调用。
 * 容错设计：若页面未启用任何内置工具或元素结构变更，静默跳过绝不阻断正常发送。
 *
 * @param {import('playwright-core').Page} page - Playwright 页面对象
 * @param {object} [options={}]
 * @param {string} [options.containerSelector='body'] - 限定扫描区域选择器
 * @param {RegExp} [options.labelPattern] - 匹配需要关闭的内置工具名称正则
 * @param {RegExp} [options.deselectPattern] - 匹配可取消/移除已选工具芯片的按钮正则
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<number>} 成功关闭的工具数量
 */
export async function disableWebToolToggles(page, options = {}, meta = {}) {
    if (!page || !isPageValid(page)) return 0;

    const {
        containerSelector = 'body',
        labelPattern = /\b(search|web\s*search|deep\s*research|canvas|create\s*image|code\s*interpreter)\b|联网搜索|联网|网络搜索|深度研究|画布|AI\s*搜索|代码解释器/i,
        deselectPattern = /(?:deselect|remove|close|clear|取消|关闭).*(?:search|research|canvas|image|联网|搜索|研究|画布)/i
    } = options;

    let disabledCount = 0;

    try {
        // 1. 先检查带“取消/移除已选工具”语义的独立芯片关闭按钮
        const deselectBtns = page.locator(containerSelector).locator('button[aria-label], [role="button"][aria-label]');
        const deselectTotal = await deselectBtns.count().catch(() => 0);
        for (let i = 0; i < Math.min(deselectTotal, 40); i++) {
            const btn = deselectBtns.nth(i);
            const ariaLabel = await btn.getAttribute('aria-label').catch(() => '') || '';
            if (!deselectPattern.test(ariaLabel)) continue;
            const visible = await btn.isVisible().catch(() => false);
            if (!visible) continue;
            try {
                logger.info('适配器', `工具调用模式: 取消网页内置工具芯片 "${ariaLabel}"`, meta);
                await safeClick(page, btn, { bias: 'button', timeout: 3000, waitStable: false });
                await sleep(200, 350);
                disabledCount++;
            } catch (e) {
                logger.debug('适配器', `取消内置工具芯片失败 (${ariaLabel}): ${e.message}`, meta);
            }
        }

        // 2. 检查处于激活/选中状态的切换按钮（aria-pressed / aria-checked / data-state / active class）
        const toggleButtons = page.locator(containerSelector).locator('button, [role="button"], [role="switch"]');
        const toggleTotal = await toggleButtons.count().catch(() => 0);
        for (let i = 0; i < Math.min(toggleTotal, 60); i++) {
            const btn = toggleButtons.nth(i);
            const info = await btn.evaluate((el) => {
                const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.innerText || el.textContent || ''}`.trim();
                const ariaPressed = el.getAttribute('aria-pressed');
                const ariaChecked = el.getAttribute('aria-checked');
                const dataState = (el.getAttribute('data-state') || '').toLowerCase();
                const dataSelected = el.getAttribute('data-selected');
                const cls = typeof el.className === 'string' ? el.className : '';
                const isActive =
                    ariaPressed === 'true' ||
                    ariaChecked === 'true' ||
                    dataSelected === 'true' ||
                    dataState === 'on' ||
                    dataState === 'checked' ||
                    dataState === 'active' ||
                    /(?:^|[\s_-])(selected|active|checked|pressed|toggled|enabled)(?:$|[\s_-])/i.test(cls);
                return { label, isActive };
            }).catch(() => null);

            if (!info || !info.isActive || !info.label) continue;
            if (!labelPattern.test(info.label)) continue;

            const visible = await btn.isVisible().catch(() => false);
            if (!visible) continue;

            try {
                logger.info('适配器', `工具调用模式: 强制关闭网页内置工具 "${info.label.slice(0, 40)}"`, meta);
                await safeClick(page, btn, { bias: 'button', timeout: 3000, waitStable: false });
                await sleep(200, 350);
                disabledCount++;
            } catch (e) {
                logger.debug('适配器', `关闭内置工具失败 (${info.label}): ${e.message}`, meta);
            }
        }
    } catch (err) {
        logger.debug('适配器', `扫描网页内置工具按钮异常（已忽略）: ${err.message}`, meta);
    }

    return disabledCount;
}

