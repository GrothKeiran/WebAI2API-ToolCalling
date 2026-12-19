/**
 * @fileoverview Tool Calling 快慢双通道 + 静默纠错重试编排器
 * @description
 * - 快通道：本地 XML 块解析 + 类型转换/jsonrepair + ajv 严格 Schema 校验，通过则零额外开销直接放行；
 * - 慢通道：仅快通道失败时调用外部小模型受限解码清洗（fallbackCleaner），且仅当 status==="ok"、
 *   再次通过本地 ajv 校验、并且通过“原文工具名与参数来源一致性校验（防幻觉补全/改写）”时才允许采纳；
 * - 静默重试闭环：快通道失败且慢通道不可用/返回 missing_params/校验或来源检查不通过/tool_choice 要求调用却返回 plain_text 时，
 *   构造精准纠错提示静默重发（不暴露给客户端），超限后安全降级透传主模型原始正文。
 */

import { logger } from '../../utils/logger.js';
import {
    CLIENT_ABORTED_CODE,
    CLIENT_ABORTED_MESSAGE,
    isClientAbortError,
    isClientAbortResult
} from '../../utils/abort.js';
import { validateToolCalls } from './schema.js';
import { parseXmlToolCalls, stripThinkingBlocks, truncateFabricatedToolOutput } from './xmlParser.js';
import { ANY_CALL_OPEN_RE, BRIDGE_CALL_TAG, createParamBlockRegex } from './xmlProtocol.js';
import { buildSilentRetryPrompt } from './prompt.js';
import { cleanToolCallsWithSmallModel } from './fallbackCleaner.js';

/**
 * 反转义常见 JSON/代码字符串转义序列，便于比对主模型原始 JSON 字符串与清洗后的解析值
 * @param {string} str
 * @returns {string}
 */
function decodeCommonEscapes(str) {
    return String(str || '')
        .replace(/\\r\\n/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\'/g, "'")
        .replace(/\\\//g, '/')
        .replace(/\\\\/g, '\\');
}

/**
 * 归一化换行与空白以便宽松比对多行文本
 * @param {string} str
 * @returns {string}
 */
function normalizeWhitespace(str) {
    return String(str || '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

/**
 * 从原文中提取所有独立数值字面量（避免把 "1" 误匹配进 "120"）
 * @param {string} rawText
 * @returns {number[]}
 */
function extractNumericLiterals(rawText) {
    const nums = [];
    const regex = /(?<![\w.])[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?(?![\w.])/g;
    let match;
    while ((match = regex.exec(rawText)) !== null) {
        const n = Number(match[0]);
        if (Number.isFinite(n)) {
            nums.push(n);
        }
    }
    return nums;
}

/**
 * 检查标识符（工具名或参数键名）是否明确出现在主模型原文中
 * @param {string} rawText
 * @param {string} identifier
 * @returns {boolean}
 */
function containsIdentifier(rawText, identifier) {
    if (!identifier || typeof identifier !== 'string') return false;
    if (/^[A-Za-z0-9_$-]+$/.test(identifier)) {
        const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(rawText);
    }
    return rawText.includes(identifier);
}

/**
 * 剥离 XML `<param>` 原始值首尾单次换行（与 schema.js 逻辑对齐）
 * @param {string} raw
 * @returns {string}
 */
function unwrapXmlParam(raw) {
    let v = String(raw ?? '');
    const cdata = v.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
    if (cdata) return cdata[1];
    if (v.startsWith('\r\n')) v = v.slice(2);
    else if (v.startsWith('\n')) v = v.slice(1);
    if (v.endsWith('\r\n')) v = v.slice(0, -2);
    else if (v.endsWith('\n')) v = v.slice(0, -1);
    return v;
}

/**
 * 从原文中提取所有显式出现的 `<name>...</name>` 与 `<bridge_param name="...">` / `<param name="...">`
 * （即使外层闭合标签缺失，仍可用于防止小模型替换工具名或改写已有参数值）
 * @param {string} rawText
 * @returns {{explicitNames: string[], explicitParams: Map<string, string[]>}}
 */
function extractExplicitXmlFragments(rawText) {
    const explicitNames = [];
    const nameRegex = /<name\s*>([\s\S]*?)<\/name\s*>/gi;
    let m;
    while ((m = nameRegex.exec(rawText)) !== null) {
        const n = m[1].trim();
        if (n) explicitNames.push(n);
    }

    const explicitParams = new Map();
    const paramRegex = createParamBlockRegex();
    while ((m = paramRegex.exec(rawText)) !== null) {
        const key = (m[2] ?? m[3] ?? '').trim();
        if (!key) continue;
        const val = unwrapXmlParam(m[4]);
        if (!explicitParams.has(key)) {
            explicitParams.set(key, []);
        }
        explicitParams.get(key).push(val);
    }

    return { explicitNames, explicitParams };
}

/**
 * 【原文一致性与防幻觉来源校验】
 * 在采纳外部小模型清洗结果前，严格校验：
 * 1. 工具名必须真实存在于主模型原文（且若原文已有显式 `<name>` 标签，严禁替换为其他工具名）；
 * 2. 每个顶层与嵌套参数键名必须出现在主模型原文，严禁凭空补齐缺失必填参数；
 * 3. 每个参数值必须可在主模型原文中溯源（数值按独立字面量比对、布尔/null 需有对应字面量、URL 严禁改写为 Markdown 链接）；
 * 4. 若原文已给出显式 `<param name="k">rawVal</param>`，清洗后的标量值不得篡改原始业务值。
 *
 * @param {Array<{id?: string, type?: string, function?: {name: string, arguments: string}, name?: string, arguments?: object}>} cleanedCalls
 * @param {string} rawOutput - 主模型原始正文（已剥离思考块）
 * @returns {{valid: boolean, errors: string[]}}
 */
export function verifyCleanedCallsAgainstRawOutput(cleanedCalls, rawOutput) {
    const errors = [];
    const fullRawStr = String(rawOutput || '');
    // 若原文已包含 <bridge_call / <tool_call 块，则将溯源范围收紧到调用块区域内，防止前置闲聊中的偶然词（如 true/false/path）为幻觉补参背书
    const firstToolCallIdx = fullRawStr.search(ANY_CALL_OPEN_RE);
    const rawStr = firstToolCallIdx !== -1 ? fullRawStr.slice(firstToolCallIdx) : fullRawStr;
    const unescapedRaw = decodeCommonEscapes(rawStr);
    const normalizedRaw = normalizeWhitespace(rawStr);
    const normalizedUnescaped = normalizeWhitespace(unescapedRaw);
    const rawNumbers = extractNumericLiterals(rawStr);
    const { explicitNames, explicitParams } = extractExplicitXmlFragments(rawStr);

    if (!Array.isArray(cleanedCalls) || cleanedCalls.length === 0) {
        return { valid: false, errors: ['清洗结果为空'] };
    }

    const isStringGrounded = (val) => {
        // 严禁把纯文本 URL 改写为 Markdown 链接
        const mdLinks = val.match(/\[[^\]]*\]\(https?:\/\/[^)]+\)/g);
        if (mdLinks && mdLinks.some(link => !rawStr.includes(link))) {
            return { ok: false, reason: 'URL 被改写为 Markdown 链接格式' };
        }

        if (val === '') {
            return { ok: true };
        }

        // 包含 URL 的字符串要求精确原文子串匹配
        if (/https?:\/\//i.test(val)) {
            if (rawStr.includes(val) || unescapedRaw.includes(val)) {
                return { ok: true };
            }
            return { ok: false, reason: 'URL 或含链接的参数值与主模型原文不一致' };
        }

        if (rawStr.includes(val) || unescapedRaw.includes(val)) {
            return { ok: true };
        }

        const normVal = normalizeWhitespace(val);
        if (normVal && (normalizedRaw.includes(normVal) || normalizedUnescaped.includes(normVal))) {
            return { ok: true };
        }

        return { ok: false, reason: '参数值在主模型原文中不存在，疑似幻觉补全或改写' };
    };

    const verifyValueGrounded = (val, pathLabel) => {
        if (typeof val === 'string') {
            const check = isStringGrounded(val);
            if (!check.ok) {
                errors.push(`清洗参数 "${pathLabel}" 来源校验失败: ${check.reason}`);
            }
            return;
        }

        if (typeof val === 'number') {
            if (!Number.isFinite(val) || !rawNumbers.some(n => n === val)) {
                errors.push(`清洗参数 "${pathLabel}" 数值 (${val}) 在主模型原文中不存在，疑似幻觉补全`);
            }
            return;
        }

        if (typeof val === 'boolean') {
            const pattern = val ? /\btrue\b/i : /\bfalse\b/i;
            if (!pattern.test(rawStr)) {
                errors.push(`清洗参数 "${pathLabel}" 布尔值 (${val}) 在主模型原文中不存在，疑似幻觉补全`);
            }
            return;
        }

        if (val === null) {
            if (!/\bnull\b/i.test(rawStr)) {
                errors.push(`清洗参数 "${pathLabel}" 的 null 值在主模型原文中不存在`);
            }
            return;
        }

        if (Array.isArray(val)) {
            if (val.length === 0) {
                if (!rawStr.includes('[')) {
                    errors.push(`清洗参数 "${pathLabel}" 的空数组在主模型原文中不存在`);
                }
                return;
            }
            for (let idx = 0; idx < val.length; idx++) {
                verifyValueGrounded(val[idx], `${pathLabel}[${idx}]`);
            }
            return;
        }

        if (typeof val === 'object') {
            const entries = Object.entries(val);
            if (entries.length === 0) {
                if (!rawStr.includes('{')) {
                    errors.push(`清洗参数 "${pathLabel}" 的空对象在主模型原文中不存在`);
                }
                return;
            }
            for (const [subKey, subVal] of entries) {
                if (!containsIdentifier(rawStr, subKey)) {
                    errors.push(`清洗参数 "${pathLabel}.${subKey}" 键名在主模型原文中不存在，疑似凭空新增字段`);
                    continue;
                }
                verifyValueGrounded(subVal, `${pathLabel}.${subKey}`);
            }
        }
    };

    for (let i = 0; i < cleanedCalls.length; i++) {
        const call = cleanedCalls[i];
        const name = call?.function?.name ?? call?.name ?? '';
        let argsObj = call?.arguments;

        if (argsObj === undefined && typeof call?.function?.arguments === 'string') {
            try {
                argsObj = JSON.parse(call.function.arguments);
            } catch {
                errors.push(`清洗结果第 ${i + 1} 个工具调用参数 JSON 无法解析`);
                continue;
            }
        }

        // 1. 工具名一致性校验
        if (!name || !containsIdentifier(rawStr, name)) {
            errors.push(`清洗结果工具名 "${name}" 在主模型原文中不存在，疑似替换工具名`);
            continue;
        }
        if (explicitNames.length > 0 && !explicitNames.includes(name)) {
            errors.push(`清洗结果将原文工具名 [${explicitNames.join(', ')}] 替换为 "${name}"，已拒绝`);
            continue;
        }

        if (!argsObj || typeof argsObj !== 'object' || Array.isArray(argsObj)) {
            errors.push(`清洗结果工具 "${name}" 参数不是对象`);
            continue;
        }

        // 2. 逐参数执行键名溯源、值溯源与显式 XML 原始值不可篡改校验
        for (const [paramKey, paramVal] of Object.entries(argsObj)) {
            if (!containsIdentifier(rawStr, paramKey)) {
                errors.push(`清洗结果工具 "${name}" 参数 "${paramKey}" 在主模型原文中不存在，疑似幻觉补全`);
                continue;
            }

            // 若原文已存在完整 <param name="...">...</param>，禁止小模型篡改其业务值
            if (explicitParams.has(paramKey)) {
                const rawCandidates = explicitParams.get(paramKey);
                if (typeof paramVal === 'string') {
                    const matchedExplicit = rawCandidates.some(rawVal =>
                        rawVal === paramVal ||
                        rawVal.trim() === paramVal ||
                        normalizeWhitespace(rawVal) === normalizeWhitespace(paramVal)
                    );
                    if (!matchedExplicit) {
                        errors.push(`清洗结果篡改了原文显式参数 "${paramKey}" 的业务值，已拒绝`);
                        continue;
                    }
                } else if (typeof paramVal === 'boolean') {
                    const matchedExplicit = rawCandidates.some(rawVal => {
                        const lower = rawVal.trim().toLowerCase();
                        return (lower === 'true' && paramVal === true) || (lower === 'false' && paramVal === false);
                    });
                    if (!matchedExplicit && rawCandidates.some(r => /^(true|false)$/i.test(r.trim()))) {
                        errors.push(`清洗结果篡改了原文显式布尔参数 "${paramKey}" 的值，已拒绝`);
                        continue;
                    }
                } else if (typeof paramVal === 'number') {
                    const numericCandidates = rawCandidates
                        .map(r => Number(r.trim()))
                        .filter(n => Number.isFinite(n));
                    if (numericCandidates.length > 0 && !numericCandidates.includes(paramVal)) {
                        errors.push(`清洗结果篡改了原文显式数值参数 "${paramKey}" 的值，已拒绝`);
                        continue;
                    }
                }
            }

            verifyValueGrounded(paramVal, `${name}.${paramKey}`);
        }
    }

    return {
        valid: errors.length === 0,
        errors
    };
}

/**
 * 评估单轮主模型输出（执行快通道 + 必要时慢通道 + 原文来源一致性校验）
 * @param {object} params
 * @returns {Promise<{
 *   resolved: boolean,
 *   mode?: 'tool_calls'|'plain_text',
 *   toolCalls?: Array<object>,
 *   content?: string|null,
 *   reasoning?: string|null,
 *   path?: string,
 *   failureReasons?: string[],
 *   cleanedText: string
 * }>}
 */
async function evaluateSingleAttempt({
    result,
    attempt,
    toolContext,
    toolConfig,
    meta,
    fetchImpl,
    signal = null
}) {
    if (signal?.aborted) {
        return { resolved: true, aborted: true, mode: 'aborted', path: 'client_aborted', cleanedText: '' };
    }
    const { tools, toolChoice, parallelToolCalls } = toolContext;
    const knownToolNames = tools.map(t => t.name);
    const rawText = typeof result?.text === 'string' ? result.text : '';
    const reasoning = result?.reasoning || null;
    const nativeToolAttempted = result?.nativeToolAttempted === true;
    const nativeToolLoopAborted = result?.nativeToolLoopAborted === true;

    // tool_choice === "none"：明确禁止调用工具，仅剥离思考块并安全返回纯文本
    if (toolChoice?.mode === 'none') {
        const plain = truncateFabricatedToolOutput(stripThinkingBlocks(rawText)).text.trim();
        logger.info('工具调用', '[ToolCall] tool_choice_none_plain_text', { ...meta, attempt });
        return {
            resolved: true,
            mode: 'plain_text',
            content: plain,
            reasoning,
            path: 'tool_choice_none_plain_text',
            cleanedText: plain
        };
    }

    // 1. 思考块隔离 + 防抢答截断 + 纯 XML 块级解析
    const parsed = parseXmlToolCalls(rawText, knownToolNames);
    const toolRequired = toolChoice?.mode === 'required' || toolChoice?.mode === 'specific';

    // 2. 快通道判定
    let failureReasons = [];

    if (!parsed.malformed && parsed.rawCalls.length > 0) {
        const validation = validateToolCalls(parsed.rawCalls, tools, {
            toolChoice,
            parallelToolCalls,
            fromXml: true
        });

        if (validation.valid) {
            const pathTag = attempt === 0 ? 'fast_path_ok' : `silent_retry_${attempt}_ok`;
            logger.info('工具调用', `[ToolCall] ${pathTag}`, {
                ...meta,
                attempt,
                toolCount: validation.toolCalls.length,
                tools: validation.toolCalls.map(c => c.function.name),
                repairedParams: validation.repairedCount,
                truncatedFabrication: parsed.truncatedFabrication
            });

            return {
                resolved: true,
                mode: 'tool_calls',
                toolCalls: validation.toolCalls,
                content: parsed.leadingText || null,
                reasoning,
                path: pathTag,
                cleanedText: parsed.cleanedText
            };
        }

        failureReasons = validation.errors;
    } else if (!nativeToolAttempted && !parsed.hasToolCallTags && !parsed.hasSuspectedUnformattedCall && !toolRequired) {
        // 合法纯文本回答（非工具调用、未检测到平台原生工具误调、且 tool_choice 为 auto）
        const pathTag = attempt === 0 ? 'fast_path_plain_text' : `silent_retry_${attempt}_plain_text`;
        logger.info('工具调用', `[ToolCall] ${pathTag}`, {
            ...meta,
            attempt,
            textLength: parsed.cleanedText.length
        });

        return {
            resolved: true,
            mode: 'plain_text',
            content: parsed.cleanedText,
            reasoning,
            path: pathTag,
            cleanedText: parsed.cleanedText
        };
    } else {
        // 汇总快通道失败原因（供慢通道与静默纠错提示使用）
        if (parsed.malformed && parsed.malformedReasons.length > 0) {
            failureReasons.push(...parsed.malformedReasons);
        }
        // 若存在部分闭合块，也顺带检查其 Schema 错误以便纠错更精准
        if (parsed.rawCalls.length > 0) {
            const partialValidation = validateToolCalls(parsed.rawCalls, tools, {
                toolChoice,
                parallelToolCalls,
                fromXml: true
            });
            if (!partialValidation.valid) {
                failureReasons.push(...partialValidation.errors);
            }
        }
        if (failureReasons.length === 0) {
            if (nativeToolAttempted) {
                failureReasons.push(`检测到模型误调用网页平台原生工具/MCP，且回复正文中未输出合法的 <${BRIDGE_CALL_TAG}> XML 标签`);
            } else if (parsed.hasSuspectedUnformattedCall) {
                failureReasons.push(`检测到疑似裸 JSON 或非标准格式的工具调用，未按 <${BRIDGE_CALL_TAG}> XML 标签输出`);
            } else if (toolChoice?.mode === 'specific' && toolChoice.name) {
                failureReasons.push(`当前要求必须调用工具 "${toolChoice.name}"，但回复中未检测到合法的 <${BRIDGE_CALL_TAG}> 标签`);
            } else if (toolChoice?.mode === 'required') {
                failureReasons.push(`当前 tool_choice 为 required，必须调用至少一个工具，但回复中未检测到 <${BRIDGE_CALL_TAG}> 标签`);
            } else {
                failureReasons.push('工具调用格式不合法');
            }
        }
    }

    // 平台原生工具/MCP 误调且未能产出合法 XML：直接交由主模型静默纠错，
    // 禁止通过 fast_path_plain_text 或 fallback_cleaner 误放行或由小模型凭空推测参数
    if (nativeToolAttempted) {
        const nativeFailureReasons = Array.from(new Set([
            ...(nativeToolLoopAborted ? ['native_tool_loop_aborted'] : []),
            'native_tool_attempt_without_valid_xml',
            ...failureReasons
        ]));
        logger.warn('工具调用', '[ToolCall] native_tool_attempt_detected', {
            ...meta,
            attempt,
            nativeToolLoopAborted,
            reasons: nativeFailureReasons
        });
        return {
            resolved: false,
            nativeToolAttempted: true,
            nativeToolLoopAborted,
            failureReasons: nativeFailureReasons,
            cleanedText: parsed.cleanedText
        };
    }

    logger.warn('工具调用', '[ToolCall] fast_path_failed', {
        ...meta,
        attempt,
        reasons: failureReasons
    });

    if (signal?.aborted) {
        return { resolved: true, aborted: true, mode: 'aborted', path: 'client_aborted', cleanedText: parsed.cleanedText };
    }

    // 3. 慢通道：外部小模型受限解码清洗
    const cleanerResult = await cleanToolCallsWithSmallModel({
        rawOutput: parsed.cleanedText,
        tools,
        toolChoice,
        failureReasons,
        config: toolConfig?.fallback_cleaner,
        meta,
        fetchImpl,
        signal
    });

    if (signal?.aborted || cleanerResult?.aborted) {
        return { resolved: true, aborted: true, mode: 'aborted', path: 'client_aborted', cleanedText: parsed.cleanedText };
    }

    if (cleanerResult.attempted) {
        if (cleanerResult.error) {
            logger.warn('工具调用', '[ToolCall] fallback_cleaner_failed', {
                ...meta,
                attempt,
                error: cleanerResult.error
            });
        } else if (cleanerResult.status === 'ok') {
            // 严苛兜底 1：清洗结果必须再次通过本地 ajv Schema 校验
            const revalidation = validateToolCalls(cleanerResult.toolCalls, tools, {
                toolChoice,
                parallelToolCalls,
                fromXml: false
            });

            if (!revalidation.valid) {
                logger.warn('工具调用', '[ToolCall] fallback_cleaner_rejected', {
                    ...meta,
                    attempt,
                    reason: 'ajv_revalidation_failed',
                    errors: revalidation.errors
                });
                failureReasons = Array.from(new Set([...failureReasons, ...revalidation.errors]));
            } else {
                // 严苛兜底 2：原文工具名与参数来源一致性校验（拦截小模型凭空补齐必填参数、替换工具名或篡改业务值）
                const provenance = verifyCleanedCallsAgainstRawOutput(revalidation.toolCalls, parsed.cleanedText);
                if (provenance.valid) {
                    const pathTag = attempt === 0 ? 'fallback_cleaner_ok' : `silent_retry_${attempt}_fallback_cleaner_ok`;
                    logger.info('工具调用', `[ToolCall] ${pathTag}`, {
                        ...meta,
                        attempt,
                        toolCount: revalidation.toolCalls.length,
                        tools: revalidation.toolCalls.map(c => c.function.name),
                        usedJsonObjectFallback: !!cleanerResult.usedJsonObjectFallback
                    });

                    return {
                        resolved: true,
                        mode: 'tool_calls',
                        toolCalls: revalidation.toolCalls,
                        content: parsed.leadingText || null,
                        reasoning,
                        path: pathTag,
                        cleanedText: parsed.cleanedText
                    };
                }

                logger.warn('工具调用', '[ToolCall] fallback_cleaner_rejected', {
                    ...meta,
                    attempt,
                    reason: 'provenance_check_failed',
                    errors: provenance.errors
                });
            }
        } else if (cleanerResult.status === 'plain_text') {
            if (!toolRequired) {
                const pathTag = attempt === 0 ? 'fallback_cleaner_plain_text' : `silent_retry_${attempt}_fallback_cleaner_plain_text`;
                logger.info('工具调用', `[ToolCall] ${pathTag}`, { ...meta, attempt });
                return {
                    resolved: true,
                    mode: 'plain_text',
                    content: parsed.cleanedText,
                    reasoning,
                    path: pathTag,
                    cleanedText: parsed.cleanedText
                };
            }
            logger.warn('工具调用', '[ToolCall] fallback_cleaner_rejected', {
                ...meta,
                attempt,
                reason: 'plain_text_when_tool_required'
            });
        } else if (cleanerResult.status === 'missing_params') {
            logger.warn('工具调用', '[ToolCall] fallback_cleaner_rejected', {
                ...meta,
                attempt,
                reason: 'missing_params'
            });
        }
    }

    return {
        resolved: false,
        failureReasons,
        cleanedText: parsed.cleanedText
    };
}

/**
 * 运行完整的工具调用校验、慢通道清洗与静默纠错重试闭环
 * @param {object} params
 * @param {{text?: string, reasoning?: string}} params.initialResult - 主模型首次返回结果
 * @param {object} params.toolContext - parse.js 生成的 toolContext
 * @param {object} [params.toolConfig] - config.tool_calling 配置
 * @param {(retryPrompt: string, attempt: number) => Promise<{text?: string, reasoning?: string, error?: string}>} [params.retryGenerate] - 静默重试生成回调
 * @param {object} [params.meta={}] - 日志元数据
 * @param {Function} [params.fetchImpl] - 供测试注入的 fetch
 * @returns {Promise<{
 *   mode: 'tool_calls'|'plain_text',
 *   toolCalls?: Array<object>,
 *   content: string|null,
 *   reasoning: string|null,
 *   path: string,
 *   degraded?: boolean
 * }>}
 */
export async function runToolCallingPipeline({
    initialResult,
    toolContext,
    toolConfig,
    retryGenerate,
    meta = {},
    fetchImpl,
    signal = null
}) {
    const abortedReturn = () => ({
        mode: 'aborted',
        code: CLIENT_ABORTED_CODE,
        error: CLIENT_ABORTED_MESSAGE,
        content: null,
        reasoning: null,
        path: 'client_aborted',
        degraded: false
    });

    if (signal?.aborted) {
        return abortedReturn();
    }

    const silentRetryCfg = toolConfig?.silent_retry || { enabled: true, max_retries: 1 };
    const silentRetryEnabled = silentRetryCfg.enabled !== false;
    const maxRetries = silentRetryEnabled && Number.isInteger(silentRetryCfg.max_retries) && silentRetryCfg.max_retries > 0
        ? silentRetryCfg.max_retries
        : 0;

    // 保留首次主模型安全正文（剥离思考块与伪造桥接结果），确保重试彻底失败时安全降级、不被临时纠错污染
    const initialRawText = typeof initialResult?.text === 'string' ? initialResult.text : '';
    const initialCleanText = truncateFabricatedToolOutput(stripThinkingBlocks(initialRawText)).text;
    const initialReasoning = initialResult?.reasoning || null;

    let currentResult = initialResult;
    let lastFailureReasons = [];

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        if (signal?.aborted) {
            return abortedReturn();
        }

        const evalRes = await evaluateSingleAttempt({
            result: currentResult,
            attempt,
            toolContext,
            toolConfig,
            meta,
            fetchImpl,
            signal
        });

        if (signal?.aborted || evalRes.aborted || evalRes.mode === 'aborted') {
            return abortedReturn();
        }

        if (evalRes.resolved) {
            return {
                mode: evalRes.mode,
                toolCalls: evalRes.toolCalls,
                content: evalRes.content ?? null,
                reasoning: evalRes.reasoning ?? null,
                path: evalRes.path,
                degraded: false
            };
        }

        lastFailureReasons = evalRes.failureReasons || ['工具调用校验未通过'];

        // 若已达到最大重试次数或未开启/无回调，跳出并安全降级
        if (attempt >= maxRetries || typeof retryGenerate !== 'function') {
            break;
        }

        if (signal?.aborted) {
            return abortedReturn();
        }

        const nextAttempt = attempt + 1;
        const currentNativeAttempted = evalRes.nativeToolAttempted === true || currentResult?.nativeToolAttempted === true;
        const currentNativeLoopAborted = evalRes.nativeToolLoopAborted === true || currentResult?.nativeToolLoopAborted === true;
        const retryPrompt = buildSilentRetryPrompt({
            basePrompt: toolContext.prompt,
            previousOutput: evalRes.cleanedText,
            failureReasons: lastFailureReasons,
            toolChoice: toolContext.toolChoice,
            sameSession: false,
            nativeToolAttempted: currentNativeAttempted,
            nativeToolLoopAborted: currentNativeLoopAborted
        });

        logger.info('工具调用', `[ToolCall] silent_retry_${nextAttempt}_start`, {
            ...meta,
            attempt: nextAttempt,
            maxRetries,
            nativeToolAttempted: currentNativeAttempted,
            nativeToolLoopAborted: currentNativeLoopAborted,
            reasons: lastFailureReasons
        });

        try {
            const retryResult = await retryGenerate(retryPrompt, nextAttempt);
            if (signal?.aborted || isClientAbortResult(retryResult, signal)) {
                return abortedReturn();
            }
            const hasRetryText = typeof retryResult?.text === 'string' && retryResult.text.trim().length > 0;
            const allowEmptyNativeRecovery = retryResult?.nativeToolAttempted === true && !retryResult?.error;
            if (!retryResult || retryResult.error || (!hasRetryText && !allowEmptyNativeRecovery)) {
                logger.warn('工具调用', `[ToolCall] silent_retry_${nextAttempt}_failed`, {
                    ...meta,
                    attempt: nextAttempt,
                    error: retryResult?.error || '重试回复为空'
                });
                break;
            }
            currentResult = retryResult;
        } catch (err) {
            if (signal?.aborted || isClientAbortError(err, signal)) {
                return abortedReturn();
            }
            logger.warn('工具调用', `[ToolCall] silent_retry_${nextAttempt}_error`, {
                ...meta,
                attempt: nextAttempt,
                error: err?.message || String(err)
            });
            break;
        }
    }

    if (signal?.aborted) {
        return abortedReturn();
    }

    // 达到上限仍失败：仅在剥离思考块与伪造桥接结果后的首次安全正文非空时降级透传（绝不回退未清洗原文，也不让临时纠错污染客户端响应）；
    // 若清洗后无有效正文（如纯原生误调、仅有思考块或伪造桥接结果），明确返回错误避免向客户端吐出空成功或泄漏内部草稿。
    const fallbackContent = (initialCleanText || '').trim();
    if (!fallbackContent) {
        logger.warn('工具调用', '[ToolCall] degraded_empty_failed', {
            ...meta,
            maxRetries,
            reasons: lastFailureReasons
        });
        return {
            mode: 'error',
            error: '模型反复误调平台原生工具且未输出有效正文或合法 XML 工具调用',
            content: null,
            reasoning: initialReasoning,
            path: 'degraded_empty_failed',
            degraded: true
        };
    }

    logger.warn('工具调用', '[ToolCall] degraded_plain_text', {
        ...meta,
        maxRetries,
        reasons: lastFailureReasons
    });

    return {
        mode: 'plain_text',
        content: initialCleanText,
        reasoning: initialReasoning,
        path: 'degraded_plain_text',
        degraded: true
    };
}
