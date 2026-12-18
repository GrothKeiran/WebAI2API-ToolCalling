/**
 * @fileoverview 配置校验模块
 * @description 对前端提交的配置进行严格校验
 */

import { registry } from '../backend/registry.js';

/**
 * 校验 Server 配置
 * @param {object} data - 服务器配置
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateServerConfig(data) {
    const errors = [];

    // 端口校验
    if (data.port !== undefined) {
        if (typeof data.port !== 'number' || !Number.isInteger(data.port)) {
            errors.push('port 必须是整数');
        } else if (data.port < 1 || data.port > 65535) {
            errors.push('port 必须在 1-65535 范围内');
        }
    }

    // Auth Token 校验：允许留空，但非空时必须至少 10 个字符
    if (data.authToken !== undefined) {
        if (typeof data.authToken !== 'string') {
            errors.push('authToken 必须是字符串');
        } else if (data.authToken.length > 0 && data.authToken.length < 10) {
            errors.push('authToken 如果设置则必须至少 10 个字符，或留空');
        }
    }

    // Keepalive Mode 校验
    if (data.keepaliveMode !== undefined) {
        if (!['comment', 'content'].includes(data.keepaliveMode)) {
            errors.push('keepaliveMode 必须是 comment 或 content');
        }
    }

    // Log Level 校验
    if (data.logLevel !== undefined) {
        if (!['debug', 'info', 'warn', 'error'].includes(data.logLevel)) {
            errors.push('logLevel 必须是 debug、info、warn 或 error');
        }
    }

    // Queue Buffer 校验
    if (data.queueBuffer !== undefined) {
        if (typeof data.queueBuffer !== 'number' || !Number.isInteger(data.queueBuffer)) {
            errors.push('queueBuffer 必须是整数');
        } else if (data.queueBuffer < 0) {
            errors.push('queueBuffer 不能为负数');
        }
    }

    // Image Limit 校验
    if (data.imageLimit !== undefined) {
        if (typeof data.imageLimit !== 'number' || !Number.isInteger(data.imageLimit)) {
            errors.push('imageLimit 必须是整数');
        } else if (data.imageLimit < 1 || data.imageLimit > 10) {
            errors.push('imageLimit 必须在 1-10 范围内');
        }
    }

    // Image Markdown 校验
    if (data.imageMarkdown !== undefined && typeof data.imageMarkdown !== 'boolean') {
        errors.push('imageMarkdown 必须是布尔值');
    }

    // 可选嵌套 tool_calling 校验
    if (data.tool_calling !== undefined) {
        const tcValidation = validateToolCallingConfig(data.tool_calling);
        if (!tcValidation.valid) {
            errors.push(...tcValidation.errors);
        }
    }

    return { valid: errors.length === 0, errors };
}

/**
 * 校验 Browser 配置
 * @param {object} data - 浏览器配置
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateBrowserConfig(data) {
    const errors = [];

    // Path 校验（可选，字符串）
    if (data.path !== undefined && typeof data.path !== 'string') {
        errors.push('path 必须是字符串');
    }

    // Headless 校验
    if (data.headless !== undefined && typeof data.headless !== 'boolean') {
        errors.push('headless 必须是布尔值');
    }

    // Fission 校验
    if (data.fission !== undefined && typeof data.fission !== 'boolean') {
        errors.push('fission 必须是布尔值');
    }

    // Proxy 校验
    if (data.proxy) {
        if (data.proxy.enable !== undefined && typeof data.proxy.enable !== 'boolean') {
            errors.push('proxy.enable 必须是布尔值');
        }
        if (data.proxy.type !== undefined && !['http', 'socks5'].includes(data.proxy.type)) {
            errors.push('proxy.type 必须是 http 或 socks5');
        }
        if (data.proxy.port !== undefined) {
            if (typeof data.proxy.port !== 'number' || !Number.isInteger(data.proxy.port)) {
                errors.push('proxy.port 必须是整数');
            } else if (data.proxy.port < 1 || data.proxy.port > 65535) {
                errors.push('proxy.port 必须在 1-65535 范围内');
            }
        }
    }

    return { valid: errors.length === 0, errors };
}

/**
 * 校验 Instances 配置
 * @param {object[]} data - 实例配置列表
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateInstancesConfig(data) {
    const errors = [];

    if (!Array.isArray(data)) {
        return { valid: false, errors: ['instances 必须是数组'] };
    }

    if (data.length === 0) {
        return { valid: false, errors: ['instances 不能为空'] };
    }

    const instanceNames = new Set();
    const workerNames = new Set();

    // 获取有效的适配器类型列表
    const validAdapterTypes = new Set(registry.getAdapterIds());
    validAdapterTypes.add('merge'); // merge 是特殊类型

    for (let i = 0; i < data.length; i++) {
        const inst = data[i];
        const prefix = `instances[${i}]`;

        // Instance 名称校验
        if (!inst.name || typeof inst.name !== 'string') {
            errors.push(`${prefix}: name 是必填字段且必须是字符串`);
        } else if (inst.name.trim() === '') {
            errors.push(`${prefix}: name 不能为空`);
        } else if (instanceNames.has(inst.name)) {
            errors.push(`${prefix}: Instance 名称 "${inst.name}" 重复`);
        } else {
            instanceNames.add(inst.name);
        }

        // userDataMark 校验（可选，可为空）
        if (inst.userDataMark !== undefined && inst.userDataMark !== null && inst.userDataMark !== '') {
            if (typeof inst.userDataMark !== 'string') {
                errors.push(`${prefix}: userDataMark 必须是字符串`);
            } else if (!/^[a-zA-Z0-9_-]+$/.test(inst.userDataMark)) {
                errors.push(`${prefix}: userDataMark 只能包含字母、数字、下划线和连字符`);
            }
        }

        // Proxy 校验（可选）
        if (inst.proxy) {
            if (inst.proxy.enable !== undefined && typeof inst.proxy.enable !== 'boolean') {
                errors.push(`${prefix}.proxy: enable 必须是布尔值`);
            }
            if (inst.proxy.type !== undefined && !['http', 'socks5'].includes(inst.proxy.type)) {
                errors.push(`${prefix}.proxy: type 必须是 http 或 socks5`);
            }
            if (inst.proxy.port !== undefined) {
                if (typeof inst.proxy.port !== 'number') {
                    errors.push(`${prefix}.proxy: port 必须是数字`);
                } else if (inst.proxy.port < 1 || inst.proxy.port > 65535) {
                    errors.push(`${prefix}.proxy: port 必须在 1-65535 范围内`);
                }
            }
        }

        // Workers 校验
        if (!inst.workers || !Array.isArray(inst.workers)) {
            errors.push(`${prefix}: workers 是必填字段且必须是数组`);
        } else if (inst.workers.length === 0) {
            errors.push(`${prefix}: workers 不能为空`);
        } else {
            for (let j = 0; j < inst.workers.length; j++) {
                const w = inst.workers[j];
                const wPrefix = `${prefix}.workers[${j}]`;

                // Worker 名称校验
                if (!w.name || typeof w.name !== 'string') {
                    errors.push(`${wPrefix}: name 是必填字段`);
                } else if (w.name.trim() === '') {
                    errors.push(`${wPrefix}: name 不能为空`);
                } else if (workerNames.has(w.name)) {
                    errors.push(`${wPrefix}: Worker 名称 "${w.name}" 全局重复（Worker 名称必须全局唯一）`);
                } else {
                    workerNames.add(w.name);
                }

                // Worker type 校验
                if (!w.type || typeof w.type !== 'string') {
                    errors.push(`${wPrefix}: type 是必填字段`);
                } else if (!validAdapterTypes.has(w.type)) {
                    errors.push(`${wPrefix}: type "${w.type}" 不是有效的适配器类型`);
                }

                // merge 类型特殊校验
                if (w.type === 'merge') {
                    if (!w.mergeTypes || !Array.isArray(w.mergeTypes) || w.mergeTypes.length === 0) {
                        errors.push(`${wPrefix}: merge 类型必须指定 mergeTypes 数组`);
                    } else {
                        for (const mt of w.mergeTypes) {
                            if (!validAdapterTypes.has(mt) || mt === 'merge') {
                                errors.push(`${wPrefix}: mergeTypes 中的 "${mt}" 不是有效的适配器类型`);
                            }
                        }
                    }
                    if (w.mergeMonitor && !w.mergeTypes?.includes(w.mergeMonitor)) {
                        errors.push(`${wPrefix}: mergeMonitor "${w.mergeMonitor}" 必须是 mergeTypes 中的一个`);
                    }
                }
            }
        }
    }

    return { valid: errors.length === 0, errors };
}

/**
 * 校验 Pool 配置
 * @param {object} data - Pool 配置
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validatePoolConfig(data) {
    const errors = [];

    // Strategy 校验
    if (data.strategy !== undefined) {
        if (!['least_busy', 'round_robin', 'random'].includes(data.strategy)) {
            errors.push('strategy 必须是 least_busy、round_robin 或 random');
        }
    }

    // Failover 校验
    if (data.failover) {
        if (data.failover.enabled !== undefined && typeof data.failover.enabled !== 'boolean') {
            errors.push('failover.enabled 必须是布尔值');
        }
        if (data.failover.maxRetries !== undefined) {
            if (typeof data.failover.maxRetries !== 'number' || !Number.isInteger(data.failover.maxRetries)) {
                errors.push('failover.maxRetries 必须是整数');
            } else if (data.failover.maxRetries < 0) {
                errors.push('failover.maxRetries 不能为负数');
            }
        }
        if (data.failover.imgDlRetry !== undefined && typeof data.failover.imgDlRetry !== 'boolean') {
            errors.push('failover.imgDlRetry 必须是布尔值');
        }
        if (data.failover.imgDlRetryMaxRetries !== undefined) {
            if (typeof data.failover.imgDlRetryMaxRetries !== 'number' || !Number.isInteger(data.failover.imgDlRetryMaxRetries)) {
                errors.push('failover.imgDlRetryMaxRetries 必须是整数');
            } else if (data.failover.imgDlRetryMaxRetries < 1 || data.failover.imgDlRetryMaxRetries > 10) {
                errors.push('failover.imgDlRetryMaxRetries 必须在 1-10 范围内');
            }
        }
    }

    return { valid: errors.length === 0, errors };
}

/**
 * 校验 Adapters 配置
 * @param {object} data - 适配器配置
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateAdaptersConfig(data) {
    const errors = [];

    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        return { valid: false, errors: ['adapters 配置必须是对象'] };
    }

    for (const [adapterId, adapterCfg] of Object.entries(data)) {
        if (adapterCfg === undefined || adapterCfg === null) continue;
        if (typeof adapterCfg !== 'object' || Array.isArray(adapterCfg)) {
            errors.push(`adapter.${adapterId} 配置必须是对象`);
            continue;
        }
        if (adapterCfg.modelFilter !== undefined) {
            const mf = adapterCfg.modelFilter;
            if (typeof mf !== 'object' || mf === null || Array.isArray(mf)) {
                errors.push(`adapter.${adapterId}.modelFilter 必须是对象`);
            } else {
                if (mf.mode !== undefined && !['whitelist', 'blacklist'].includes(mf.mode)) {
                    errors.push(`adapter.${adapterId}.modelFilter.mode 必须是 whitelist 或 blacklist`);
                }
                if (mf.list !== undefined && !Array.isArray(mf.list)) {
                    errors.push(`adapter.${adapterId}.modelFilter.list 必须是数组`);
                }
            }
        }
    }

    return { valid: errors.length === 0, errors };
}

/**
 * 校验 Tool Calling 配置
 * @param {object} data - tool_calling 配置
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateToolCallingConfig(data) {
    const errors = [];

    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        return { valid: false, errors: ['tool_calling 必须是对象'] };
    }

    if (data.force_disable_web_tools !== undefined && typeof data.force_disable_web_tools !== 'boolean') {
        errors.push('tool_calling.force_disable_web_tools 必须是布尔值');
    }

    if (data.fallback_cleaner !== undefined) {
        const fc = data.fallback_cleaner;
        if (typeof fc !== 'object' || fc === null || Array.isArray(fc)) {
            errors.push('tool_calling.fallback_cleaner 必须是对象');
        } else {
            if (fc.enabled !== undefined && typeof fc.enabled !== 'boolean') {
                errors.push('tool_calling.fallback_cleaner.enabled 必须是布尔值');
            }
            if (fc.base_url !== undefined) {
                if (typeof fc.base_url !== 'string') {
                    errors.push('tool_calling.fallback_cleaner.base_url 必须是字符串');
                } else if (fc.base_url.trim() && !/^https?:\/\//i.test(fc.base_url.trim())) {
                    errors.push('tool_calling.fallback_cleaner.base_url 必须以 http:// 或 https:// 开头');
                }
            }
            if (fc.api_key !== undefined && typeof fc.api_key !== 'string') {
                errors.push('tool_calling.fallback_cleaner.api_key 必须是字符串');
            }
            if (fc.model !== undefined && typeof fc.model !== 'string') {
                errors.push('tool_calling.fallback_cleaner.model 必须是字符串');
            }
            if (fc.enable_thinking !== undefined && fc.enable_thinking !== null && typeof fc.enable_thinking !== 'boolean') {
                errors.push('tool_calling.fallback_cleaner.enable_thinking 必须是布尔值或 null');
            }
            if (fc.system_prompt !== undefined && typeof fc.system_prompt !== 'string') {
                errors.push('tool_calling.fallback_cleaner.system_prompt 必须是字符串');
            }
            if (fc.runtime_system_prompt !== undefined && typeof fc.runtime_system_prompt !== 'string') {
                errors.push('tool_calling.fallback_cleaner.runtime_system_prompt 必须是字符串');
            }
            if (fc.timeout_ms !== undefined) {
                if (typeof fc.timeout_ms !== 'number' || !Number.isInteger(fc.timeout_ms)) {
                    errors.push('tool_calling.fallback_cleaner.timeout_ms 必须是整数');
                } else if (fc.timeout_ms < 500 || fc.timeout_ms > 120000) {
                    errors.push('tool_calling.fallback_cleaner.timeout_ms 必须在 500-120000 范围内');
                }
            }
        }
    }

    if (data.silent_retry !== undefined) {
        const sr = data.silent_retry;
        if (typeof sr !== 'object' || sr === null || Array.isArray(sr)) {
            errors.push('tool_calling.silent_retry 必须是对象');
        } else {
            if (sr.enabled !== undefined && typeof sr.enabled !== 'boolean') {
                errors.push('tool_calling.silent_retry.enabled 必须是布尔值');
            }
            if (sr.max_retries !== undefined) {
                if (typeof sr.max_retries !== 'number' || !Number.isInteger(sr.max_retries)) {
                    errors.push('tool_calling.silent_retry.max_retries 必须是整数');
                } else if (sr.max_retries < 0 || sr.max_retries > 5) {
                    errors.push('tool_calling.silent_retry.max_retries 必须在 0-5 范围内');
                }
            }
        }
    }

    return { valid: errors.length === 0, errors };
}
