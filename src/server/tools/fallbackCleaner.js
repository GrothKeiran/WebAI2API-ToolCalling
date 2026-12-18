/**
 * @fileoverview 外部兼容 OpenAI 的小模型受限解码清洗与工具定义纠错模块
 * @description 提供两种严格隔离的模式：
 * 1. 工具定义与 JSON Schema 纠错模式 (`repairToolDefinitionsWithSmallModel`)：
 *    完整采用用户指定的 Tool Definition & JSON Schema 纠错提示词，保留原有协议外层结构、键名/类型别名/required 修复及纯文本 URL。
 * 2. 运行时工具调用清洗模式 (`cleanToolCallsWithSmallModel`)：
 *    仅在本地快通道（XML 解析 + ajv 校验）失败时触发，强制输出 `{"status":"ok"|"plain_text"|"missing_params","tool_calls":[...]}`
 *    并提供防幻觉拒答出口。
 *
 * 两种模式均支持 `enable_thinking` 思考开关（默认 false），并严格限定 HTTP 400/422 兼容降级条件：
 * 仅当上游明确报错不支持 `enable_thinking` 或 `json_schema`/`response_format` 时才做对应降级，其余错误直接交还失败处理流程。
 */

import { logger } from '../../utils/logger.js';
import {
    CLIENT_ABORTED_CODE,
    CLIENT_ABORTED_MESSAGE,
    createClientAbortError,
    isClientAbortError,
    throwIfAborted
} from '../../utils/abort.js';
import {
    formatToolsAsTypeScript,
    parseJsonWithRepair,
    normalizeSchemaTypeValue,
    normalizeRequiredArray
} from './schema.js';
import { stripThinkingBlocks } from './xmlParser.js';
import {
    normalizeLegacyProtocolText,
    normalizeLegacyProtocolStructureOnly
} from './xmlProtocol.js';

const VALID_STATUSES = new Set(['ok', 'plain_text', 'missing_params']);

/**
 * 用户指定的「工具定义（Tool Definition）与 JSON Schema 通用语法纠错器」完整提示词
 */
export const TOOL_DEFINITION_REPAIR_SYSTEM_PROMPT = [
    '你是工具调用定义（Tool Definition）与 JSON Schema 的通用语法纠错器。请修复用户输入中的语法和规范错误，直接输出合法的纯 JSON。',
    '',
    '必须严格遵守以下规则：',
    '1. 锁定原有协议框架：严格保留输入原本的顶层结构和协议格式（兼容 OpenAI、Anthropic、MCP、Gemini 及自定义格式）。严禁篡改外层结构，严禁把原有的工具名称（name）、描述（description）等元数据改写成 `properties` 里的字段类型定义。',
    '2. 修复工具定义与 Schema 规范：',
    '   - 优先修正所有键名拼写错误：`paramters`→`parameters`、`propeties`→`properties`、`requried`→`required`。',
    '   - 只要遇到表示参数字段类型的 `"type"` 值，一律修正为标准 JSON Schema 类型：`str`→`string`、`int`→`integer`、`float`→`number`、`bool`→`boolean`、`list`→`array`、`dict`→`object`（注意：不要改动最外层的 `"type": "function"`）。',
    '   - `required` 的值必须是字符串数组。',
    '3. 修复基础 JSON 语法：单引号改双引号、补全缺失的逗号与括号、删除尾随逗号。',
    '4. 最小改动原则：只修复错误，不得修改或删除原有的业务内容（如函数名、描述文本），不要凭空新增字段（如擅自添加 `minimum`/`maximum`）。',
    '5. 纯净输出：仅输出最终合法的纯 JSON 文本，严禁包裹 Markdown 代码块（不要输出 ```json 或 ```），严禁将字符串中的 URL 改写为 Markdown 链接格式（必须保持纯文本网址），严禁输出任何解释或多余文字。'
].join('\n');

/**
 * 外部运行时清洗模型强制输出 JSON Schema
 */
const CLEANER_JSON_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'tool_calls'],
    properties: {
        status: {
            type: 'string',
            enum: ['ok', 'plain_text', 'missing_params']
        },
        tool_calls: {
            type: 'array',
            items: {
                type: 'object',
                additionalProperties: false,
                required: ['name', 'arguments'],
                properties: {
                    name: { type: 'string' },
                    arguments: { type: 'object' }
                }
            }
        }
    }
};

/**
 * 构造外部清洗模型的 OpenAI 兼容端点 URL
 * @param {string} baseUrl
 * @returns {string}
 */
function buildChatCompletionsUrl(baseUrl) {
    const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(trimmed)) {
        return trimmed;
    }
    return `${trimmed}/chat/completions`;
}

/**
 * 构造运行时工具调用清洗器（status/tool_calls 协议）系统提示词
 * @param {Array<{name: string, description: string, parameters: object}>} tools
 * @param {{mode: string, name?: string}} toolChoice
 * @param {string} [customRuntimePrompt]
 * @returns {string}
 */
function buildRuntimeCleanerSystemPrompt(tools, toolChoice, customRuntimePrompt) {
    if (customRuntimePrompt) {
        return customRuntimePrompt;
    }

    const tsSignatures = formatToolsAsTypeScript(tools);
    const schemaSummary = JSON.stringify(
        tools.map(t => ({ name: t.name, parameters: t.parameters }))
    );

    const choiceNote = toolChoice?.mode === 'specific' && toolChoice.name
        ? `当前 tool_choice 要求调用工具 "${toolChoice.name}"。`
        : (toolChoice?.mode === 'required' ? '当前 tool_choice 为 required（要求调用工具）。' : '当前 tool_choice 为 auto。');

    return [
        '你是运行时工具调用（Tool Call）的受限解码清洗器。请仅从主模型的原始输出中修复 XML/JSON 语法错误并提取合法的纯 JSON。',
        '',
        '必须严格遵守以下规则：',
        '1. 锁定输出协议框架：必须仅输出顶层对象 {"status":"ok"|"plain_text"|"missing_params","tool_calls":[{"name":"工具名","arguments":{}}]}，严禁篡改外层结构。',
        '2. 严厉防幻觉与拒答出口：',
        '   - 严禁编造、猜测、补全主模型原文中不存在的任何参数值！',
        '   - 严禁替换工具名或改写主模型原文中已给出的业务参数值！',
        '   - 仅当主模型明确表达了工具调用意图，且所有必填参数值均已在原文中明确给出（仅标签未闭合或 JSON 语法有误）时，返回 status="ok" 及修复后的 tool_calls。',
        '   - 若主模型试图调用工具，但缺少必填参数、参数是占位符/省略号或原文未提供对应值，必须返回 {"status":"missing_params","tool_calls":[]}。',
        '   - 若主模型仅在做普通自然语言回复、无调用工具意图，必须返回 {"status":"plain_text","tool_calls":[]}。',
        '3. 修复基础 JSON 语法：单引号改双引号、补全缺失逗号与括号、删除尾随逗号，并将原文中已明确出现的参数值按工具 JSON Schema 转为合法 JSON 类型。',
        '4. 最小改动原则：只修复格式与语法错误，不得修改或删除原有的业务内容，不要凭空新增原文不存在的字段。',
        '5. 纯净输出：仅输出最终合法的纯 JSON 文本，严禁包裹 Markdown 代码块（不要输出 ```json 或 ```），严禁将字符串中的 URL 改写为 Markdown 链接格式（必须保持纯文本网址），严禁输出任何解释或多余文字。',
        '',
        choiceNote,
        '',
        '可用工具签名：',
        tsSignatures,
        '',
        '完整 JSON Schema 参考：',
        schemaSummary
    ].join('\n');
}

/**
 * 构造发给运行时清洗小模型的用户输入消息
 * @param {string} rawOutput
 * @param {string[]} failureReasons
 * @returns {string}
 */
function buildRuntimeCleanerUserPrompt(rawOutput, failureReasons) {
    // 仅规范化协议结构标签（<tool_call>/<tool_result>/<param> -> <bridge_*>），完整保留参数内部业务值与用户原始代码
    const normalizedOutput = normalizeLegacyProtocolStructureOnly(String(rawOutput || ''));
    const clipped = normalizedOutput.length > 12000
        ? normalizedOutput.slice(0, 12000) + '\n...[已截断]'
        : normalizedOutput;

    const reasons = Array.isArray(failureReasons) && failureReasons.length > 0
        ? failureReasons.map((r) => normalizeLegacyProtocolText(String(r))).join('; ')
        : '本地 XML/Schema 解析未通过';

    return [
        `本地校验失败原因：${reasons}`,
        '',
        '以下是主模型的原始输出，请严格按规则提取/修复为纯 JSON（严禁编造原文不存在的参数或改写业务值）：',
        '<<<RAW_OUTPUT>>>',
        clipped,
        '<<<END_RAW_OUTPUT>>>'
    ].join('\n');
}

/**
 * 执行单次带超时控制且响应父级客户端取消信号的 HTTP 请求
 * - 严格区分客户端取消（抛出 CLIENT_ABORTED）与小模型自身超时（保留原有超时失败语义）。
 */
async function postCleanerRequest(url, apiKey, payload, timeoutMs, fetchImpl, signal = null) {
    throwIfAborted(signal);
    const controller = new AbortController();
    let timedOut = false;

    const onParentAbort = () => {
        if (!controller.signal.aborted) {
            controller.abort(createClientAbortError());
        }
    };
    if (signal) {
        if (signal.aborted) {
            throw createClientAbortError();
        }
        signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const timer = setTimeout(() => {
        timedOut = true;
        if (!controller.signal.aborted) {
            controller.abort(new Error('CLEANER_TIMEOUT'));
        }
    }, Math.max(100, timeoutMs));

    try {
        const response = await fetchImpl(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify(payload),
            signal: controller.signal
        });

        const text = await response.text();
        throwIfAborted(signal);
        return { ok: response.ok, status: response.status, text };
    } catch (err) {
        if (signal?.aborted || isClientAbortError(err, signal)) {
            throw createClientAbortError();
        }
        if (timedOut) {
            const timeoutErr = new Error('CLEANER_TIMEOUT');
            timeoutErr.name = 'AbortError';
            throw timeoutErr;
        }
        throw err;
    } finally {
        clearTimeout(timer);
        if (signal) {
            signal.removeEventListener('abort', onParentAbort);
        }
    }
}

/**
 * 严格判断 HTTP 400/422 错误是否“明确不支持 enable_thinking 参数”
 * 避免模型不存在、参数校验失败等无关 400/422 误关用户配置的思考开关。
 * @param {string} responseText
 * @returns {boolean}
 */
export function isUnsupportedThinkingParamError(responseText) {
    if (!responseText || typeof responseText !== 'string') return false;
    return /\benable_thinking\b/i.test(responseText) &&
        /(unsupported|not\s+support|does\s+not\s+support|unrecognized|unknown|unexpected|extra[_\s-]?forbidden|extra\s+inputs?|not\s+permitted|not\s+allowed|additional\s+propert|invalid\s+(?:param|field|argument|parameter)|forbid)/i.test(responseText);
}

/**
 * 严格判断 HTTP 400/422 错误是否“明确不支持 json_schema / response_format”
 * 避免模型名错误、上下文超限、鉴权失败等无关 400/422 错误触发降级重试。
 * @param {string} responseText
 * @returns {boolean}
 */
export function isUnsupportedJsonSchemaError(responseText) {
    if (!responseText || typeof responseText !== 'string') return false;
    return /\b(json_schema|response_format)\b/i.test(responseText) &&
        /(unsupported|not\s+support|does\s+not\s+support|unrecognized|unavailable|not\s+allowed|invalid|only\s+support|must\s+be)/i.test(responseText);
}

/**
 * 解析运行时清洗器配置
 * @param {object} config
 */
function resolveCleanerConnectionConfig(config) {
    if (!config || config.enabled !== true) {
        return { ready: false, reason: 'disabled' };
    }

    const baseUrl = typeof config.base_url === 'string' ? config.base_url.trim() : '';
    const apiKey = typeof config.api_key === 'string' ? config.api_key.trim() : '';
    const model = typeof config.model === 'string' ? config.model.trim() : '';
    const timeoutMs = Number.isInteger(config.timeout_ms) && config.timeout_ms > 0 ? config.timeout_ms : 8000;
    const initialThinking = config.enable_thinking === null
        ? null
        : (typeof config.enable_thinking === 'boolean' ? config.enable_thinking : false);

    if (!baseUrl || !apiKey || !model) {
        return { ready: false, reason: 'incomplete_config' };
    }

    return {
        ready: true,
        endpoint: buildChatCompletionsUrl(baseUrl),
        apiKey,
        model,
        timeoutMs,
        initialThinking,
        systemPrompt: typeof config.system_prompt === 'string' ? config.system_prompt.trim() : '',
        runtimeSystemPrompt: typeof config.runtime_system_prompt === 'string' ? config.runtime_system_prompt.trim() : ''
    };
}

/**
 * 构造运行时清洗请求载荷
 */
function buildRuntimeCleanerPayload({ model, messages, responseFormatMode, enableThinking }) {
    const payload = {
        model,
        temperature: 0,
        messages
    };

    if (responseFormatMode === 'json_schema') {
        payload.response_format = {
            type: 'json_schema',
            json_schema: {
                name: 'tool_call_cleaner',
                schema: CLEANER_JSON_SCHEMA
            }
        };
    } else if (responseFormatMode === 'json_object') {
        payload.response_format = { type: 'json_object' };
    }

    if (typeof enableThinking === 'boolean') {
        payload.enable_thinking = enableThinking;
    }

    return payload;
}

/**
 * 解析并归一化运行时小模型返回的受限解码 JSON
 * @param {string} content
 * @returns {{valid: boolean, status?: 'ok'|'plain_text'|'missing_params', toolCalls?: Array<{name: string, arguments: object}>, error?: string}}
 */
function parseCleanerEnvelope(content) {
    // 兜底剥离可能残留的内联 <think>...</think> 块
    const cleanedContent = stripThinkingBlocks(content);
    const parsed = parseJsonWithRepair(cleanedContent);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
        return { valid: false, error: `清洗模型输出无法解析为 JSON 对象: ${parsed.error || '格式异常'}` };
    }

    const envelope = parsed.value;
    if (!VALID_STATUSES.has(envelope.status)) {
        return { valid: false, error: `清洗模型返回非法 status: ${String(envelope.status)}` };
    }

    if (!Array.isArray(envelope.tool_calls)) {
        return { valid: false, error: '清洗模型返回的 tool_calls 不是数组' };
    }

    const normalizedCalls = [];
    for (const item of envelope.tool_calls) {
        if (!item || typeof item !== 'object') continue;
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        let args = item.arguments;

        // 兼容部分模型把 arguments 序列化成 JSON 字符串的情况
        if (typeof args === 'string') {
            const parsedArgs = parseJsonWithRepair(args);
            args = (parsedArgs.ok && parsedArgs.value && typeof parsedArgs.value === 'object' && !Array.isArray(parsedArgs.value))
                ? parsedArgs.value
                : null;
        }

        if (!name || !args || typeof args !== 'object' || Array.isArray(args)) {
            if (envelope.status === 'ok') {
                return { valid: false, error: `清洗模型返回的 tool_call 项结构无效 (${name || 'unnamed'})` };
            }
            continue;
        }

        normalizedCalls.push({ name, arguments: args });
    }

    return {
        valid: true,
        status: envelope.status,
        toolCalls: normalizedCalls
    };
}

/**
 * 从 OpenAI 兼容响应体中提取助手文本内容（严格忽略 reasoning_content）
 * @param {string} responseText
 * @returns {string|null}
 */
function extractAssistantContent(responseText) {
    try {
        const json = JSON.parse(responseText);
        const message = json?.choices?.[0]?.message;
        if (!message) return null;
        if (typeof message.content === 'string') return message.content;
        if (Array.isArray(message.content)) {
            return message.content
                .filter(part => part?.type === 'text' && typeof part.text === 'string')
                .map(part => part.text)
                .join('');
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * 递归检查输出 JSON 中是否出现了原输入不存在的 Markdown URL 链接改写
 * @param {any} value
 * @param {string} rawInputStr
 * @returns {boolean}
 */
function hasFabricatedMarkdownUrl(value, rawInputStr) {
    if (typeof value === 'string') {
        const mdLinks = value.match(/\[[^\]]*\]\(https?:\/\/[^)]+\)/g);
        if (mdLinks) {
            for (const link of mdLinks) {
                if (!rawInputStr.includes(link)) {
                    return true;
                }
            }
        }
        return false;
    }
    if (Array.isArray(value)) {
        return value.some(item => hasFabricatedMarkdownUrl(item, rawInputStr));
    }
    if (value && typeof value === 'object') {
        return Object.values(value).some(v => hasFabricatedMarkdownUrl(v, rawInputStr));
    }
    return false;
}

function isPlainObject(val) {
    return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * 严苛校验「工具定义与 JSON Schema 纠错结果」是否遵守协议锁定与最小改动原则：
 * 1. 锁定顶层结构（数组/对象类型一致、数组元素数量一致、外层协议框架不被替换）；
 * 2. 锁定业务内容（函数名、描述、纯文本 URL、外层 type: "function"、自定义业务字段严格一致）；
 * 3. 仅允许规定的语法修复与 Schema 规范修正（paramters→parameters、propeties→properties、requried→required、
 *    6 种 Schema 类型别名、required 字符串数组化），禁止凭空新增 minimum/maximum 等无依据约束或删减函数/属性。
 *
 * @param {string|object|Array} rawInput - 原始输入
 * @param {any} repaired - 小模型返回的解析后 JSON
 * @returns {{valid: boolean, errors: string[]}}
 */
export function validateRepairedToolDefinitions(rawInput, repaired) {
    const errors = [];
    const rawInputStr = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
    const trimmedRaw = rawInputStr.trim();

    if (repaired === null || typeof repaired !== 'object') {
        return { valid: false, errors: ['修复结果必须是 JSON 对象或数组'] };
    }

    // 1. URL 纯净度检查（严禁将纯文本 URL 改写为 Markdown 链接）
    if (hasFabricatedMarkdownUrl(repaired, rawInputStr)) {
        errors.push('工具定义纠错结果疑似将 URL 改写为 Markdown 链接');
    }

    // 2. 尝试获取原始结构基线（若原输入为含单引号/尾逗号等语法错误的 JSON 字符串，先用 jsonrepair 还原结构做严格比对）
    let baseline = null;
    if (typeof rawInput === 'object' && rawInput !== null) {
        baseline = rawInput;
    } else if (typeof rawInput === 'string') {
        const parsedBaseline = parseJsonWithRepair(rawInput);
        if (parsedBaseline.ok && parsedBaseline.value !== null && typeof parsedBaseline.value === 'object') {
            baseline = parsedBaseline.value;
        }
    }

    // 3. 无法建立可信原始基线时一律拒绝采纳：仅凭子串/黑名单无法保证工具数量、描述、参数与业务字段未被增删改写
    if (!baseline) {
        errors.push('无法还原可信的原始工具定义基线，无法验证最小改动，拒绝采纳纠错结果');
        return { valid: false, errors };
    }

    // 4. 有完整基线时，执行逐节点最小改动 + 协议锁定严格比对
    const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

    const compareBusinessExact = (orig, rep, p) => {
        if (Array.isArray(orig)) {
            if (!Array.isArray(rep) || orig.length !== rep.length) {
                errors.push(`${p}: 数组结构或长度发生未授权变更`);
                return;
            }
            for (let i = 0; i < orig.length; i++) {
                compareBusinessExact(orig[i], rep[i], `${p}[${i}]`);
            }
            return;
        }
        if (isPlainObject(orig)) {
            if (!isPlainObject(rep)) {
                errors.push(`${p}: 期望对象类型，实际被改写`);
                return;
            }
            const origKeys = Object.keys(orig).sort();
            const repKeys = Object.keys(rep).sort();
            if (origKeys.length !== repKeys.length || origKeys.some((k, idx) => k !== repKeys[idx])) {
                errors.push(`${p}: 业务对象键集合发生未授权变更`);
                return;
            }
            for (const k of origKeys) {
                compareBusinessExact(orig[k], rep[k], `${p}.${k}`);
            }
            return;
        }
        if (!Object.is(orig, rep)) {
            errors.push(`${p}: 业务内容被篡改 (${JSON.stringify(orig)} -> ${JSON.stringify(rep)})`);
        }
    };

    const compareSchemaNode = (orig, rep, p) => {
        if (!isPlainObject(orig) || !isPlainObject(rep)) {
            if (!isPlainObject(rep)) {
                errors.push(`${p}: Schema 节点必须是对象`);
            }
            return;
        }

        // 构建允许的键名映射：仅允许 propeties->properties、requried->required、paramters->parameters
        const keyMap = new Map();
        for (const origKey of Object.keys(orig)) {
            if (origKey === 'propeties') {
                if (hasOwn(orig, 'properties')) continue;
                keyMap.set('properties', origKey);
            } else if (origKey === 'requried') {
                if (hasOwn(orig, 'required')) continue;
                keyMap.set('required', origKey);
            } else if (origKey === 'paramters') {
                if (hasOwn(orig, 'parameters')) continue;
                keyMap.set('parameters', origKey);
            } else {
                keyMap.set(origKey, origKey);
            }
        }

        const repKeys = Object.keys(rep);
        for (const rk of repKeys) {
            if (!keyMap.has(rk)) {
                errors.push(`${p}: 凭空新增了未授权字段 "${rk}"`);
            }
        }
        for (const expectedKey of keyMap.keys()) {
            if (!hasOwn(rep, expectedKey)) {
                errors.push(`${p}: 删除了原有字段 "${expectedKey}"`);
            }
        }

        for (const [expectedKey, origKey] of keyMap.entries()) {
            if (!hasOwn(rep, expectedKey)) continue;
            const origVal = orig[origKey];
            const repVal = rep[expectedKey];
            const childPath = `${p}.${expectedKey}`;

            if (expectedKey === 'type') {
                const expectedType = normalizeSchemaTypeValue(origVal);
                compareBusinessExact(expectedType, repVal, childPath);
            } else if (expectedKey === 'required') {
                if (!Array.isArray(repVal) || !repVal.every(item => typeof item === 'string')) {
                    errors.push(`${childPath}: required 必须是字符串数组`);
                } else {
                    const expectedReq = normalizeRequiredArray(origVal);
                    if (expectedReq.length !== repVal.length || expectedReq.some((v, idx) => v !== repVal[idx])) {
                        errors.push(`${childPath}: required 字段列表与原输入不一致`);
                    }
                }
            } else if (expectedKey === 'properties') {
                if (!isPlainObject(origVal) || !isPlainObject(repVal)) {
                    errors.push(`${childPath}: properties 必须是对象`);
                } else {
                    const origPropKeys = Object.keys(origVal).sort();
                    const repPropKeys = Object.keys(repVal).sort();
                    if (origPropKeys.length !== repPropKeys.length || origPropKeys.some((k, idx) => k !== repPropKeys[idx])) {
                        errors.push(`${childPath}: 参数属性集合发生增删或改名`);
                    } else {
                        for (const pk of origPropKeys) {
                            compareSchemaNode(origVal[pk], repVal[pk], `${childPath}.${pk}`);
                        }
                    }
                }
            } else if (expectedKey === 'items') {
                if (Array.isArray(origVal)) {
                    if (!Array.isArray(repVal) || origVal.length !== repVal.length) {
                        errors.push(`${childPath}: items 数组长度被篡改`);
                    } else {
                        for (let i = 0; i < origVal.length; i++) {
                            compareSchemaNode(origVal[i], repVal[i], `${childPath}[${i}]`);
                        }
                    }
                } else {
                    compareSchemaNode(origVal, repVal, childPath);
                }
            } else if (expectedKey === 'additionalProperties' && isPlainObject(origVal)) {
                compareSchemaNode(origVal, repVal, childPath);
            } else if ((expectedKey === 'anyOf' || expectedKey === 'oneOf' || expectedKey === 'allOf') && Array.isArray(origVal)) {
                if (!Array.isArray(repVal) || origVal.length !== repVal.length) {
                    errors.push(`${childPath}: 联合 Schema 数量发生变更`);
                } else {
                    for (let i = 0; i < origVal.length; i++) {
                        compareSchemaNode(origVal[i], repVal[i], `${childPath}[${i}]`);
                    }
                }
            } else if (expectedKey === 'not' && isPlainObject(origVal)) {
                compareSchemaNode(origVal, repVal, childPath);
            } else if ((expectedKey === '$defs' || expectedKey === 'definitions') && isPlainObject(origVal)) {
                if (!isPlainObject(repVal)) {
                    errors.push(`${childPath}: 必须是对象`);
                } else {
                    const oKeys = Object.keys(origVal).sort();
                    const rKeys = Object.keys(repVal).sort();
                    if (oKeys.length !== rKeys.length || oKeys.some((k, idx) => k !== rKeys[idx])) {
                        errors.push(`${childPath}: definitions 键集合发生变更`);
                    } else {
                        for (const dk of oKeys) {
                            compareSchemaNode(origVal[dk], repVal[dk], `${childPath}.${dk}`);
                        }
                    }
                }
            } else {
                compareBusinessExact(origVal, repVal, childPath);
            }
        }
    };

    const compareToolDefNode = (orig, rep, p) => {
        if (Array.isArray(orig)) {
            if (!Array.isArray(rep)) {
                errors.push(`${p}: 顶层/列表结构被替换（期望数组）`);
                return;
            }
            if (orig.length !== rep.length) {
                errors.push(`${p}: 工具数量发生变更（原始 ${orig.length} 个，修复后 ${rep.length} 个）`);
                return;
            }
            for (let i = 0; i < orig.length; i++) {
                const origItem = typeof orig[i] === 'string'
                    ? (() => {
                        const parsedItem = parseJsonWithRepair(orig[i]);
                        return parsedItem.ok ? parsedItem.value : orig[i];
                    })()
                    : orig[i];
                compareToolDefNode(origItem, rep[i], `${p}[${i}]`);
            }
            return;
        }

        if (!isPlainObject(orig) || !isPlainObject(rep)) {
            if (isPlainObject(orig) !== isPlainObject(rep)) {
                errors.push(`${p}: 顶层协议结构被替换（期望对象）`);
            } else {
                compareBusinessExact(orig, rep, p);
            }
            return;
        }

        // 构建工具定义级键映射：仅允许 paramters -> parameters
        const keyMap = new Map();
        for (const origKey of Object.keys(orig)) {
            if (origKey === 'paramters') {
                if (hasOwn(orig, 'parameters')) continue;
                keyMap.set('parameters', origKey);
            } else {
                keyMap.set(origKey, origKey);
            }
        }

        for (const rk of Object.keys(rep)) {
            if (!keyMap.has(rk)) {
                errors.push(`${p}: 外层结构新增了未授权字段 "${rk}"`);
            }
        }
        for (const expectedKey of keyMap.keys()) {
            if (!hasOwn(rep, expectedKey)) {
                errors.push(`${p}: 外层结构丢失了原有字段 "${expectedKey}"`);
            }
        }

        for (const [expectedKey, origKey] of keyMap.entries()) {
            if (!hasOwn(rep, expectedKey)) continue;
            const origVal = orig[origKey];
            const repVal = rep[expectedKey];
            const childPath = `${p}.${expectedKey}`;

            if (expectedKey === 'function' && isPlainObject(origVal)) {
                compareToolDefNode(origVal, repVal, childPath);
            } else if ((expectedKey === 'tools' || expectedKey === 'functions' || expectedKey === 'functionDeclarations') && Array.isArray(origVal)) {
                compareToolDefNode(origVal, repVal, childPath);
            } else if (expectedKey === 'parameters' || expectedKey === 'input_schema' || expectedKey === 'inputSchema') {
                if (typeof origVal === 'string') {
                    const parsedSchema = parseJsonWithRepair(origVal);
                    if (parsedSchema.ok && isPlainObject(parsedSchema.value)) {
                        compareSchemaNode(parsedSchema.value, repVal, childPath);
                    } else if (!isPlainObject(repVal)) {
                        errors.push(`${childPath}: 修复后的 Schema 必须是对象`);
                    }
                } else {
                    compareSchemaNode(origVal, repVal, childPath);
                }
            } else {
                // 外层 type: "function"、name、description、URL、普通业务字段均要求严格一致
                compareBusinessExact(origVal, repVal, childPath);
            }
        }
    };

    compareToolDefNode(baseline, repaired, 'root');

    return {
        valid: errors.length === 0,
        errors
    };
}

/**
 * 【模式一】工具定义（Tool Definition）与 JSON Schema 通用语法纠错模式
 * - 完整使用用户指定的 `TOOL_DEFINITION_REPAIR_SYSTEM_PROMPT`（或原样使用 `config.system_prompt`，绝不强行拼接 status/tool_calls 协议）；
 * - 严格保留原输入协议外层结构（对象/数组、OpenAI/Anthropic/MCP/Gemini/自定义）与纯文本 URL；
 * - 仅在明确不支持 `enable_thinking` 或 `response_format` 时做兼容重试，无关 400/422 直接返回失败。
 *
 * @param {object} params
 * @param {string|object|Array} params.rawInput - 待修复的工具定义或 JSON Schema（原始文本或对象/数组）
 * @param {object} [params.config] - tool_calling.fallback_cleaner 配置
 * @param {object} [params.meta={}] - 日志元数据
 * @param {Function} [params.fetchImpl=globalThis.fetch] - 可注入 fetch
 * @returns {Promise<{
 *   attempted: boolean,
 *   skipped?: boolean,
 *   reason?: string,
 *   ok?: boolean,
 *   repaired?: any,
 *   rawJsonText?: string,
 *   enableThinkingSent?: boolean|null,
 *   error?: string
 * }>}
 */
export async function repairToolDefinitionsWithSmallModel({
    rawInput,
    config,
    meta = {},
    fetchImpl = globalThis.fetch,
    signal = null
}) {
    if (signal?.aborted) {
        return { attempted: false, aborted: true, ok: false, code: CLIENT_ABORTED_CODE, error: CLIENT_ABORTED_MESSAGE };
    }
    const conn = resolveCleanerConnectionConfig(config);
    if (!conn.ready) {
        if (conn.reason === 'incomplete_config') {
            logger.warn('工具调用', '[ToolCall] definition_repair_skipped: 缺少 base_url / api_key / model', meta);
        }
        return { attempted: false, skipped: true, reason: conn.reason };
    }

    if (typeof fetchImpl !== 'function') {
        return { attempted: false, skipped: true, reason: 'no_fetch' };
    }

    const inputText = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput);
    const trimmedInput = inputText.trim();
    const isRootArray = trimmedInput.startsWith('[');

    // 严格原样使用自定义 system_prompt 或用户指定的 TOOL_DEFINITION_REPAIR_SYSTEM_PROMPT，不拼接任何冲突协议
    const systemPrompt = conn.systemPrompt || TOOL_DEFINITION_REPAIR_SYSTEM_PROMPT;
    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: inputText }
    ];

    const deadline = Date.now() + conn.timeoutMs;
    let currentThinking = conn.initialThinking;
    // 仅当顶层是对象时才尝试 json_object；顶层数组时不加 response_format 避免破坏数组外层框架
    let responseFormatMode = isRootArray ? 'none' : 'json_object';

    try {
        throwIfAborted(signal);
        let resp = await postCleanerRequest(
            conn.endpoint,
            conn.apiKey,
            buildRuntimeCleanerPayload({ model: conn.model, messages, responseFormatMode, enableThinking: currentThinking }),
            deadline - Date.now(),
            fetchImpl,
            signal
        );

        for (let step = 0; step < 2 && !resp.ok && (resp.status === 400 || resp.status === 422); step++) {
            throwIfAborted(signal);
            const remaining = deadline - Date.now();
            if (remaining <= 300) break;

            if (currentThinking !== null && isUnsupportedThinkingParamError(resp.text)) {
                logger.debug('工具调用', '[ToolCall] definition_repair 上游明确不支持 enable_thinking，移除该参数重试', meta);
                currentThinking = null;
            } else if (responseFormatMode !== 'none' && isUnsupportedJsonSchemaError(resp.text)) {
                logger.debug('工具调用', '[ToolCall] definition_repair 上游明确不支持 response_format，移除该参数重试', meta);
                responseFormatMode = 'none';
            } else {
                // 无关 HTTP 400/422 错误（如模型名无效、鉴权错误等），直接返回失败，绝不静默降级
                break;
            }

            resp = await postCleanerRequest(
                conn.endpoint,
                conn.apiKey,
                buildRuntimeCleanerPayload({ model: conn.model, messages, responseFormatMode, enableThinking: currentThinking }),
                remaining,
                fetchImpl,
                signal
            );
        }

        if (!resp.ok) {
            return {
                attempted: true,
                ok: false,
                enableThinkingSent: currentThinking,
                error: `工具定义纠错请求失败 (HTTP ${resp.status})`
            };
        }

        const content = extractAssistantContent(resp.text);
        if (!content) {
            return {
                attempted: true,
                ok: false,
                enableThinkingSent: currentThinking,
                error: '工具定义纠错模型返回内容为空'
            };
        }

        const stripped = stripThinkingBlocks(content).trim();
        let parsed;
        try {
            parsed = JSON.parse(stripped);
        } catch (parseErr) {
            return {
                attempted: true,
                ok: false,
                enableThinkingSent: currentThinking,
                error: `工具定义纠错输出非合法纯 JSON: ${parseErr.message}`
            };
        }

        // 严苛结构与最小改动校验（锁定外层协议、工具数量、函数名/描述/URL/业务字段，禁止凭空新增约束）
        const fidelity = validateRepairedToolDefinitions(rawInput, parsed);
        if (!fidelity.valid) {
            return {
                attempted: true,
                ok: false,
                enableThinkingSent: currentThinking,
                validationErrors: fidelity.errors,
                error: `工具定义纠错结果未通过结构与最小改动校验: ${fidelity.errors.join('; ')}`
            };
        }

        return {
            attempted: true,
            ok: true,
            repaired: parsed,
            rawJsonText: stripped,
            enableThinkingSent: currentThinking
        };
    } catch (err) {
        if (signal?.aborted || isClientAbortError(err, signal)) {
            return {
                attempted: true,
                aborted: true,
                ok: false,
                code: CLIENT_ABORTED_CODE,
                enableThinkingSent: currentThinking,
                error: CLIENT_ABORTED_MESSAGE
            };
        }
        const isAbort = err?.name === 'AbortError' || /abort|CLEANER_TIMEOUT/i.test(err?.message || '');
        return {
            attempted: true,
            ok: false,
            enableThinkingSent: currentThinking,
            error: isAbort ? `工具定义纠错超时 (${conn.timeoutMs}ms)` : (err?.message || '工具定义纠错调用异常')
        };
    }
}

/**
 * 【模式二】运行时工具调用受限解码清洗模式（慢通道）
 * - 强制要求返回 `{"status":"ok"|"plain_text"|"missing_params","tool_calls":[{"name":"...","arguments":{}}]}`；
 * - 与模式一完全隔离：不使用/篡改 `config.system_prompt`，仅支持可选 `config.runtime_system_prompt`；
 * - 严格 HTTP 400/422 兼容条件：仅当明确报错不支持 `enable_thinking` 时移除思考参数，仅当明确报错不支持 `json_schema`/`response_format` 时降级 `json_object`。
 *
 * @param {object} params
 * @param {string} params.rawOutput - 主模型原始输出（已剥离思考块）
 * @param {Array<{name: string, description: string, parameters: object}>} params.tools - 工具定义列表
 * @param {{mode: string, name?: string}} params.toolChoice - 工具选择策略
 * @param {string[]} [params.failureReasons=[]] - 快通道失败原因
 * @param {object} [params.config] - tool_calling.fallback_cleaner 配置
 * @param {object} [params.meta={}] - 日志元数据
 * @param {Function} [params.fetchImpl=globalThis.fetch] - 可注入 fetch（便于单测）
 * @returns {Promise<{
 *   attempted: boolean,
 *   skipped?: boolean,
 *   reason?: string,
 *   status?: 'ok'|'plain_text'|'missing_params',
 *   toolCalls?: Array<{name: string, arguments: object}>,
 *   usedJsonObjectFallback?: boolean,
 *   enableThinkingSent?: boolean|null,
 *   error?: string
 * }>}
 */
export async function cleanToolCallsWithSmallModel({
    rawOutput,
    tools,
    toolChoice,
    failureReasons = [],
    config,
    meta = {},
    fetchImpl = globalThis.fetch,
    signal = null
}) {
    if (signal?.aborted) {
        return { attempted: false, aborted: true, code: CLIENT_ABORTED_CODE, error: CLIENT_ABORTED_MESSAGE };
    }
    const conn = resolveCleanerConnectionConfig(config);
    if (!conn.ready) {
        if (conn.reason === 'incomplete_config') {
            logger.warn('工具调用', '[ToolCall] fallback_cleaner_skipped: 缺少 base_url / api_key / model', meta);
        }
        return { attempted: false, skipped: true, reason: conn.reason };
    }

    if (typeof fetchImpl !== 'function') {
        return { attempted: false, skipped: true, reason: 'no_fetch' };
    }

    const messages = [
        { role: 'system', content: buildRuntimeCleanerSystemPrompt(tools, toolChoice, conn.runtimeSystemPrompt) },
        { role: 'user', content: buildRuntimeCleanerUserPrompt(rawOutput, failureReasons) }
    ];

    const deadline = Date.now() + conn.timeoutMs;
    let responseFormatMode = 'json_schema';
    let currentThinking = conn.initialThinking;
    let usedJsonObjectFallback = false;

    try {
        throwIfAborted(signal);
        let resp = await postCleanerRequest(
            conn.endpoint,
            conn.apiKey,
            buildRuntimeCleanerPayload({ model: conn.model, messages, responseFormatMode, enableThinking: currentThinking }),
            deadline - Date.now(),
            fetchImpl,
            signal
        );

        // 严格受控兼容降级：只对明确不支持 enable_thinking 或明确不支持 json_schema/response_format 的 400/422 做定向调整
        for (let fallbackStep = 0; fallbackStep < 2 && !resp.ok && (resp.status === 400 || resp.status === 422); fallbackStep++) {
            throwIfAborted(signal);
            const remaining = deadline - Date.now();
            if (remaining <= 300) break;

            if (currentThinking !== null && isUnsupportedThinkingParamError(resp.text)) {
                logger.debug('工具调用', '[ToolCall] fallback_cleaner 上游明确不支持 enable_thinking，移除该参数重试', meta);
                currentThinking = null;
            } else if (responseFormatMode === 'json_schema' && isUnsupportedJsonSchemaError(resp.text)) {
                logger.debug('工具调用', `[ToolCall] fallback_cleaner 上游明确不支持 json_schema (HTTP ${resp.status})，降级使用 json_object`, meta);
                responseFormatMode = 'json_object';
                usedJsonObjectFallback = true;
            } else {
                // 其他无关 HTTP 400/422（如模型名错误、参数超限等），严禁乱降级或关闭思考开关，直接交还失败流程
                break;
            }

            resp = await postCleanerRequest(
                conn.endpoint,
                conn.apiKey,
                buildRuntimeCleanerPayload({ model: conn.model, messages, responseFormatMode, enableThinking: currentThinking }),
                remaining,
                fetchImpl,
                signal
            );
        }

        if (!resp.ok) {
            return {
                attempted: true,
                usedJsonObjectFallback,
                enableThinkingSent: currentThinking,
                error: `外部清洗模型请求失败 (HTTP ${resp.status})`
            };
        }

        const content = extractAssistantContent(resp.text);
        if (!content) {
            return {
                attempted: true,
                usedJsonObjectFallback,
                enableThinkingSent: currentThinking,
                error: '外部清洗模型返回内容为空'
            };
        }

        const envelope = parseCleanerEnvelope(content);
        if (!envelope.valid) {
            return {
                attempted: true,
                usedJsonObjectFallback,
                enableThinkingSent: currentThinking,
                error: envelope.error
            };
        }

        return {
            attempted: true,
            status: envelope.status,
            toolCalls: envelope.toolCalls,
            usedJsonObjectFallback,
            enableThinkingSent: currentThinking
        };
    } catch (err) {
        if (signal?.aborted || isClientAbortError(err, signal)) {
            return {
                attempted: true,
                aborted: true,
                code: CLIENT_ABORTED_CODE,
                usedJsonObjectFallback,
                enableThinkingSent: currentThinking,
                error: CLIENT_ABORTED_MESSAGE
            };
        }
        const isAbort = err?.name === 'AbortError' || /abort|CLEANER_TIMEOUT/i.test(err?.message || '');
        return {
            attempted: true,
            usedJsonObjectFallback,
            enableThinkingSent: currentThinking,
            error: isAbort ? `外部清洗模型超时 (${conn.timeoutMs}ms)` : (err?.message || '外部清洗模型调用异常')
        };
    }
}
