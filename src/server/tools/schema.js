/**
 * @fileoverview Tool Calling Schema 归一化、TypeScript 签名压缩、类型转换与 ajv 严格校验模块
 */

import crypto from 'crypto';
import Ajv from 'ajv';
import { jsonrepair } from 'jsonrepair';

// 全局复用 Ajv 实例：关闭 strict 模式以兼容现实 MCP/OpenAI 工具 Schema 中的 title/examples/default 等注解，
// 同时严格执行 type / required / enum / properties / items / additionalProperties 等结构约束。
const ajv = new Ajv({
    allErrors: true,
    strict: false,
    validateFormats: false,
    coerceTypes: false
});

/**
 * 判断请求是否携带了工具定义（兼容标准 tools[]、旧版 functions[]，以及待纠错的原始 JSON 字符串形式）
 * @param {object} data - 请求体
 * @returns {boolean}
 */
export function hasToolDefinitions(data) {
    if (!data || typeof data !== 'object') return false;
    const hasTools = (Array.isArray(data.tools) && data.tools.length > 0) ||
        (typeof data.tools === 'string' && data.tools.trim().length > 0);
    const hasFunctions = (Array.isArray(data.functions) && data.functions.length > 0) ||
        (typeof data.functions === 'string' && data.functions.trim().length > 0);
    return hasTools || hasFunctions;
}

// 常见非标准 JSON Schema 类型别名映射（仅用于 Schema 位置，绝不改动外层 "type": "function" 或普通业务字段）
const SCHEMA_TYPE_ALIAS_MAP = {
    str: 'string',
    int: 'integer',
    float: 'number',
    bool: 'boolean',
    list: 'array',
    dict: 'object'
};

/**
 * 修复单个 JSON Schema type 字符串别名
 * @param {any} typeVal
 * @returns {any}
 */
export function normalizeSchemaTypeValue(typeVal) {
    if (typeof typeVal === 'string') {
        const lower = typeVal.trim().toLowerCase();
        return SCHEMA_TYPE_ALIAS_MAP[lower] || typeVal;
    }
    if (Array.isArray(typeVal)) {
        return typeVal.map(item => normalizeSchemaTypeValue(item));
    }
    return typeVal;
}

/**
 * 规范化 JSON Schema 的 required 字段为字符串数组
 * @param {any} rawRequired
 * @returns {string[]}
 */
export function normalizeRequiredArray(rawRequired) {
    if (Array.isArray(rawRequired)) {
        const seen = new Set();
        const result = [];
        for (const item of rawRequired) {
            if (typeof item === 'string') {
                const trimmed = item.trim();
                if (trimmed && !seen.has(trimmed)) {
                    seen.add(trimmed);
                    result.push(trimmed);
                }
            }
        }
        return result;
    }
    if (typeof rawRequired === 'string') {
        const parts = rawRequired
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        return Array.from(new Set(parts));
    }
    return [];
}

/**
 * 递归规范化 JSON Schema 节点：
 * - 优先修正键名拼写错误：propeties -> properties、requried -> required、paramters -> parameters
 * - 仅在 Schema 节点的 "type" 字段位置修正 6 种类型别名（str/int/float/bool/list/dict）
 * - 规范化 required 为字符串数组
 * - 遵循最小改动原则：保留原有描述、业务字段、纯文本 URL 等元数据，不凭空新增字段
 * @param {any} node
 * @returns {any}
 */
export function sanitizeJsonSchemaNode(node) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
        return node;
    }

    const out = {};
    const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);

    for (const [rawKey, rawVal] of Object.entries(node)) {
        let key = rawKey;

        // 优先修正 Schema 键名拼写错误（若标准键名已存在则以标准键名为准，不覆盖）
        if (rawKey === 'propeties') {
            if (hasOwn(node, 'properties')) continue;
            key = 'properties';
        } else if (rawKey === 'requried') {
            if (hasOwn(node, 'required')) continue;
            key = 'required';
        } else if (rawKey === 'paramters') {
            if (hasOwn(node, 'parameters')) continue;
            key = 'parameters';
        }

        if (key === 'type') {
            out.type = normalizeSchemaTypeValue(rawVal);
        } else if (key === 'required') {
            out.required = normalizeRequiredArray(rawVal);
        } else if (key === 'properties' && rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
            // properties 的键是参数名（即使参数名恰好叫 type/properties/required 也绝不篡改），仅对其值递归做 Schema 纠错
            const cleanProps = {};
            for (const [propName, propSchema] of Object.entries(rawVal)) {
                cleanProps[propName] = sanitizeJsonSchemaNode(propSchema);
            }
            out.properties = cleanProps;
        } else if (key === 'items') {
            if (Array.isArray(rawVal)) {
                out.items = rawVal.map(item => sanitizeJsonSchemaNode(item));
            } else {
                out.items = sanitizeJsonSchemaNode(rawVal);
            }
        } else if (key === 'additionalProperties' && rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
            out.additionalProperties = sanitizeJsonSchemaNode(rawVal);
        } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(rawVal)) {
            out[key] = rawVal.map(variant => sanitizeJsonSchemaNode(variant));
        } else if (key === 'not' && rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
            out.not = sanitizeJsonSchemaNode(rawVal);
        } else if ((key === '$defs' || key === 'definitions') && rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
            const cleanDefs = {};
            for (const [defName, defSchema] of Object.entries(rawVal)) {
                cleanDefs[defName] = sanitizeJsonSchemaNode(defSchema);
            }
            out[key] = cleanDefs;
        } else {
            // 原样保留 description / enum / default / 纯文本 URL 及其他普通业务字段
            out[key] = rawVal;
        }
    }

    return out;
}

/**
 * 规范化单条工具定义对象（保留 OpenAI / Anthropic / MCP / Gemini 及自定义原协议外层结构）：
 * - 修正 paramters -> parameters，以及嵌套 Schema 内的 propeties / requried / 类型别名 / required 数组
 * - 严禁改动外层 "type": "function"，严禁改写 name / description 等元数据或纯文本 URL
 * @param {any} rawDef
 * @returns {any}
 */
export function sanitizeToolDefinition(rawDef) {
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) {
        return rawDef;
    }

    const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
    const out = {};

    for (const [rawKey, rawVal] of Object.entries(rawDef)) {
        let key = rawKey;
        if (rawKey === 'paramters') {
            if (hasOwn(rawDef, 'parameters')) continue;
            key = 'parameters';
        }

        if (key === 'function' && rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)) {
            // OpenAI 协议: { type: "function", function: { name, description, parameters } }
            out.function = sanitizeToolDefinition(rawVal);
        } else if (key === 'functionDeclarations' && Array.isArray(rawVal)) {
            // Gemini 协议: { functionDeclarations: [...] }
            out.functionDeclarations = rawVal.map(d => sanitizeToolDefinition(d));
        } else if (key === 'parameters' || key === 'input_schema' || key === 'inputSchema') {
            // 仅在 Schema 位置递归修复，外层 type: "function" / name / description 均保持原样
            out[key] = sanitizeJsonSchemaNode(rawVal);
        } else {
            out[key] = rawVal;
        }
    }

    return out;
}

/**
 * 校验所有已归一化工具的 parameters 是否可被 Ajv 正常编译为合法 JSON Schema
 * @param {Array<{name: string, parameters: object}>} tools
 * @returns {{valid: boolean, error?: string}}
 */
export function validateCompiledToolSchemas(tools) {
    for (const tool of tools) {
        try {
            ajv.compile(tool.parameters || { type: 'object', properties: {} });
        } catch (err) {
            return {
                valid: false,
                error: `工具 "${tool.name}" 的 JSON Schema 非法: ${err.message}`
            };
        }
    }
    return { valid: true };
}

/**
 * 归一化请求中的 tools / functions、tool_choice / function_call、parallel_tool_calls
 * @param {object} data - OpenAI 请求体
 * @returns {{
 *   valid: boolean,
 *   needsExternalRepair?: boolean,
 *   error?: string,
 *   tools?: Array<{name: string, description: string, parameters: object}>,
 *   toolChoice?: {mode: 'auto'|'none'|'required'|'specific', name?: string},
 *   parallelToolCalls?: boolean,
 *   isLegacyFunctions?: boolean
 * }}
 */
export function normalizeToolDefinitions(data) {
    // 若客户端传入的是原始未解析 JSON 字符串（如含单引号、尾逗号等语法错误），标记需要外部纠错
    if (typeof data?.tools === 'string') {
        return { valid: false, needsExternalRepair: true, error: 'tools 为原始字符串，需要语法与结构纠错' };
    }
    if (data?.tools === undefined && typeof data?.functions === 'string') {
        return { valid: false, needsExternalRepair: true, error: 'functions 为原始字符串，需要语法与结构纠错' };
    }

    const rawTools = Array.isArray(data?.tools) ? data.tools : [];
    const rawFunctions = Array.isArray(data?.functions) ? data.functions : [];
    const isLegacyFunctions = rawTools.length === 0 && rawFunctions.length > 0;

    const normalizedTools = [];
    const seenNames = new Set();

    // 1. 解析标准 tools[]（先做键名/类型别名/required 规范化，兼容 OpenAI/Anthropic/MCP/Gemini）
    for (let i = 0; i < rawTools.length; i++) {
        const rawItem = rawTools[i];
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
            return { valid: false, needsExternalRepair: true, error: `tools[${i}] 必须是对象` };
        }
        const item = sanitizeToolDefinition(rawItem);

        // 兼容 Gemini { functionDeclarations: [...] }
        if (Array.isArray(item.functionDeclarations)) {
            for (const decl of item.functionDeclarations) {
                if (!decl || typeof decl !== 'object' || typeof decl.name !== 'string' || !decl.name.trim()) {
                    return { valid: false, needsExternalRepair: true, error: `tools[${i}].functionDeclarations 存在无效定义` };
                }
                const name = decl.name.trim();
                if (seenNames.has(name)) continue;
                seenNames.add(name);
                const rawParams = decl.parameters ?? decl.input_schema ?? decl.inputSchema;
                if (rawParams !== undefined && rawParams !== null && (typeof rawParams !== 'object' || Array.isArray(rawParams))) {
                    return { valid: false, needsExternalRepair: true, error: `工具 "${name}" 的 parameters 不是合法对象` };
                }
                normalizedTools.push({
                    name,
                    description: typeof decl.description === 'string' ? decl.description.trim() : '',
                    parameters: normalizeParametersSchema(rawParams)
                });
            }
            continue;
        }

        // 仅支持 function 类型工具（保留原有外层 type: "function"；跳过非 function 类型）
        if (item.type && item.type !== 'function') {
            continue;
        }
        const fn = (item.function && typeof item.function === 'object') ? item.function : item;
        if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) {
            return { valid: false, needsExternalRepair: true, error: `tools[${i}] 缺少有效的 function.name` };
        }
        const name = fn.name.trim();
        if (seenNames.has(name)) {
            continue;
        }
        seenNames.add(name);

        const rawParams = fn.parameters ?? fn.input_schema ?? fn.inputSchema;
        if (rawParams !== undefined && rawParams !== null && (typeof rawParams !== 'object' || Array.isArray(rawParams))) {
            return { valid: false, needsExternalRepair: true, error: `工具 "${name}" 的 parameters 不是合法对象` };
        }
        const parameters = normalizeParametersSchema(rawParams);
        normalizedTools.push({
            name,
            description: typeof fn.description === 'string' ? fn.description.trim() : '',
            parameters
        });
    }

    // 2. 兼容旧版 functions[]
    if (normalizedTools.length === 0 && rawFunctions.length > 0) {
        for (let i = 0; i < rawFunctions.length; i++) {
            const rawFn = rawFunctions[i];
            if (!rawFn || typeof rawFn !== 'object' || Array.isArray(rawFn)) {
                return { valid: false, needsExternalRepair: true, error: `functions[${i}] 缺少有效的 name` };
            }
            const fn = sanitizeToolDefinition(rawFn);
            if (typeof fn.name !== 'string' || !fn.name.trim()) {
                return { valid: false, needsExternalRepair: true, error: `functions[${i}] 缺少有效的 name` };
            }
            const name = fn.name.trim();
            if (seenNames.has(name)) continue;
            seenNames.add(name);

            const rawParams = fn.parameters ?? fn.input_schema ?? fn.inputSchema;
            if (rawParams !== undefined && rawParams !== null && (typeof rawParams !== 'object' || Array.isArray(rawParams))) {
                return { valid: false, needsExternalRepair: true, error: `工具 "${name}" 的 parameters 不是合法对象` };
            }
            normalizedTools.push({
                name,
                description: typeof fn.description === 'string' ? fn.description.trim() : '',
                parameters: normalizeParametersSchema(rawParams)
            });
        }
    }

    if (normalizedTools.length === 0) {
        return { valid: false, needsExternalRepair: true, error: '未解析到有效的 function 工具定义' };
    }

    // 2.5 校验所有工具 Schema 可被 Ajv 编译，不可编译时标记需要外部纠错
    const compileCheck = validateCompiledToolSchemas(normalizedTools);
    if (!compileCheck.valid) {
        return { valid: false, needsExternalRepair: true, error: compileCheck.error };
    }

    // 3. 解析 tool_choice（兼容旧版 function_call）
    const rawChoice = data.tool_choice !== undefined ? data.tool_choice : data.function_call;
    let toolChoice = { mode: 'auto' };

    if (rawChoice !== undefined && rawChoice !== null) {
        if (typeof rawChoice === 'string') {
            const lowered = rawChoice.toLowerCase();
            if (lowered === 'auto' || lowered === 'none' || lowered === 'required') {
                toolChoice = { mode: lowered };
            } else {
                return { valid: false, error: `无效的 tool_choice: ${rawChoice}` };
            }
        } else if (typeof rawChoice === 'object') {
            const targetName = rawChoice.type === 'function'
                ? rawChoice.function?.name
                : rawChoice.name;
            if (typeof targetName !== 'string' || !targetName.trim()) {
                return { valid: false, error: 'tool_choice 对象缺少有效的 function.name' };
            }
            const cleanName = targetName.trim();
            if (!seenNames.has(cleanName)) {
                return { valid: false, error: `tool_choice 指定的工具 "${cleanName}" 不在 tools 列表中` };
            }
            toolChoice = { mode: 'specific', name: cleanName };
        } else {
            return { valid: false, error: 'tool_choice 必须是字符串或对象' };
        }
    }

    // 4. 解析 parallel_tool_calls（默认 true；旧版 functions 默认 false）
    let parallelToolCalls = !isLegacyFunctions;
    if (typeof data.parallel_tool_calls === 'boolean') {
        parallelToolCalls = data.parallel_tool_calls;
    }

    return {
        valid: true,
        tools: normalizedTools,
        toolChoice,
        parallelToolCalls,
        isLegacyFunctions
    };
}

/**
 * 归一化工具 parameters JSON Schema（包含键名拼写、类型别名与 required 数组纠错）
 * @param {object|undefined} rawParams
 * @returns {object}
 */
function normalizeParametersSchema(rawParams) {
    if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
        return { type: 'object', properties: {}, required: [] };
    }
    const schema = sanitizeJsonSchemaNode(rawParams);
    if (!schema.type) {
        schema.type = 'object';
    }
    if (schema.type === 'object' && !schema.properties) {
        schema.properties = {};
    }
    return schema;
}

/**
 * 压缩描述文本（合并多余空白并截断过长说明）
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function compactDesc(text, maxLen = 100) {
    if (!text || typeof text !== 'string') return '';
    const singleLine = text.replace(/\s+/g, ' ').trim();
    if (singleLine.length <= maxLen) return singleLine;
    return singleLine.slice(0, maxLen - 1) + '…';
}

/**
 * 将 JSON Schema 片段转换为紧凑 TypeScript 类型表达式
 * @param {object} schema
 * @param {number} depth
 * @returns {string}
 */
function jsonSchemaToTsType(schema, depth = 0) {
    if (!schema || typeof schema !== 'object') return 'any';
    if (depth > 3) return 'any';

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum.map(v => JSON.stringify(v)).join(' | ');
    }

    if (schema.const !== undefined) {
        return JSON.stringify(schema.const);
    }

    const variants = schema.anyOf || schema.oneOf;
    if (Array.isArray(variants) && variants.length > 0) {
        return variants.map(v => jsonSchemaToTsType(v, depth + 1)).join(' | ');
    }

    if (Array.isArray(schema.type)) {
        return schema.type.map(t => jsonSchemaToTsType({ ...schema, type: t }, depth + 1)).join(' | ');
    }

    switch (schema.type) {
        case 'string':
            return 'string';
        case 'integer':
        case 'number':
            return 'number';
        case 'boolean':
            return 'boolean';
        case 'null':
            return 'null';
        case 'array': {
            const itemType = schema.items ? jsonSchemaToTsType(schema.items, depth + 1) : 'any';
            return itemType.includes('|') ? `(${itemType})[]` : `${itemType}[]`;
        }
        case 'object': {
            const props = schema.properties;
            if (!props || typeof props !== 'object' || Object.keys(props).length === 0) {
                return 'Record<string, any>';
            }
            const reqSet = new Set(Array.isArray(schema.required) ? schema.required : []);
            const parts = Object.entries(props).map(([k, v]) => {
                const opt = reqSet.has(k) ? '' : '?';
                return `${k}${opt}: ${jsonSchemaToTsType(v, depth + 1)}`;
            });
            return `{ ${parts.join('; ')} }`;
        }
        default:
            if (schema.properties) {
                return jsonSchemaToTsType({ ...schema, type: 'object' }, depth);
            }
            return 'any';
    }
}

/**
 * 【提示词减法】将 tools[] 压缩为紧凑的 TypeScript 函数签名 + 极简参数说明
 * @param {Array<{name: string, description: string, parameters: object}>} tools
 * @returns {string}
 */
export function formatToolsAsTypeScript(tools) {
    const blocks = [];

    for (const tool of tools) {
        const lines = [];
        const desc = compactDesc(tool.description, 140);
        if (desc) {
            lines.push(`// ${desc}`);
        }

        const props = tool.parameters?.properties || {};
        const propEntries = Object.entries(props);
        const reqSet = new Set(Array.isArray(tool.parameters?.required) ? tool.parameters.required : []);

        if (propEntries.length === 0) {
            lines.push(`declare function ${tool.name}(): void;`);
        } else {
            lines.push(`declare function ${tool.name}(args: {`);
            for (const [paramName, propSchema] of propEntries) {
                const optionalMark = reqSet.has(paramName) ? '' : '?';
                const tsType = jsonSchemaToTsType(propSchema, 0);
                const paramDesc = compactDesc(propSchema?.description, 80);
                const comment = paramDesc ? ` // ${paramDesc}` : '';
                lines.push(`  ${paramName}${optionalMark}: ${tsType};${comment}`);
            }
            lines.push(`}): void;`);
        }

        blocks.push(lines.join('\n'));
    }

    return blocks.join('\n\n');
}

/**
 * 清理 XML `<param>` 内部的原始文本值（保留代码引号、反斜杠与内部缩进/换行）
 * 仅剥离紧跟 `<param ...>` 后的单个换行与紧邻 `</param>` 前的单个换行。
 * @param {string} raw
 * @returns {string}
 */
function unwrapRawParamString(raw) {
    if (typeof raw !== 'string') return '';
    let value = raw;
    // 兼容模型偶尔使用 CDATA 包裹代码
    const cdataMatch = value.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
    if (cdataMatch) {
        return cdataMatch[1];
    }
    // 仅剥离外层单行格式化换行（如 <param name="x">\n...\n</param>），绝不破坏代码内部缩进与转义
    if (value.startsWith('\r\n')) {
        value = value.slice(2);
    } else if (value.startsWith('\n')) {
        value = value.slice(1);
    }
    if (value.endsWith('\r\n')) {
        value = value.slice(0, -2);
    } else if (value.endsWith('\n')) {
        value = value.slice(0, -1);
    }
    return value;
}

/**
 * 去除可能包裹 JSON 的 Markdown 代码块围栏
 * @param {string} text
 * @returns {string}
 */
function stripCodeFence(text) {
    const trimmed = text.trim();
    const fenceMatch = trimmed.match(/^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/);
    return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

/**
 * 解析 JSON（优先原生 JSON.parse，失败时使用 jsonrepair 容错修复）
 * @param {string} rawText
 * @returns {{ok: boolean, value?: any, repaired?: boolean, error?: string}}
 */
export function parseJsonWithRepair(rawText) {
    const cleaned = stripCodeFence(String(rawText ?? ''));
    if (!cleaned) {
        return { ok: false, error: '空 JSON 内容' };
    }

    try {
        return { ok: true, value: JSON.parse(cleaned), repaired: false };
    } catch (firstErr) {
        try {
            const repairedText = jsonrepair(cleaned);
            return { ok: true, value: JSON.parse(repairedText), repaired: true };
        } catch (secondErr) {
            return { ok: false, error: secondErr?.message || firstErr?.message || 'JSON 解析失败' };
        }
    }
}

/**
 * 收集某个参数 Schema 允许的所有基础类型
 * @param {object|undefined} propSchema
 * @returns {string[]}
 */
function collectAllowedTypes(propSchema) {
    if (!propSchema || typeof propSchema !== 'object') return [];
    const types = new Set();

    if (typeof propSchema.type === 'string') {
        types.add(propSchema.type);
    } else if (Array.isArray(propSchema.type)) {
        for (const t of propSchema.type) {
            if (typeof t === 'string') types.add(t);
        }
    }

    const variants = propSchema.anyOf || propSchema.oneOf;
    if (Array.isArray(variants)) {
        for (const v of variants) {
            for (const t of collectAllowedTypes(v)) {
                types.add(t);
            }
        }
    }

    if (types.size === 0 && propSchema.properties) {
        types.add('object');
    }

    return Array.from(types);
}

/**
 * 依据 JSON Schema 对单个参数值执行类型转换与 jsonrepair 容错修复
 * @param {any} rawValue - XML 提取出的字符串（或外部清洗器返回的任意值）
 * @param {object|undefined} propSchema - 该参数对应的 JSON Schema
 * @param {{fromXml?: boolean}} [options]
 * @returns {{value: any, parseError?: string, repaired?: boolean}}
 */
export function coerceParamValue(rawValue, propSchema, options = {}) {
    const fromXml = options.fromXml !== false;
    const allowedTypes = collectAllowedTypes(propSchema);

    // 如果已经是非字符串（例如来自 fallbackCleaner 的 JSON），仅做温和的二次字符串兼容
    if (typeof rawValue !== 'string') {
        return { value: rawValue };
    }

    const unwrapped = fromXml ? unwrapRawParamString(rawValue) : rawValue;
    const trimmed = unwrapped.trim();

    // 无 Schema 定义时原样返回字符串
    if (allowedTypes.length === 0) {
        return { value: unwrapped };
    }

    const allowsString = allowedTypes.includes('string');

    // 1. null
    if (allowedTypes.includes('null') && trimmed.toLowerCase() === 'null') {
        return { value: null };
    }

    // 2. boolean
    if (allowedTypes.includes('boolean')) {
        const lower = trimmed.toLowerCase();
        if (lower === 'true') return { value: true };
        if (lower === 'false') return { value: false };
    }

    // 3. integer
    if (allowedTypes.includes('integer')) {
        if (/^[+-]?\d+$/.test(trimmed)) {
            const num = Number(trimmed);
            if (Number.isSafeInteger(num)) {
                return { value: num };
            }
        }
    }

    // 4. number
    if (allowedTypes.includes('number')) {
        if (trimmed !== '' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
            const num = Number(trimmed);
            if (Number.isFinite(num)) {
                return { value: num };
            }
        }
    }

    // 5. object / array（优先 JSON.parse，失败用 jsonrepair 容错修复）
    const expectsObject = allowedTypes.includes('object');
    const expectsArray = allowedTypes.includes('array');
    if (expectsObject || expectsArray) {
        const looksLikeJson = !allowsString || trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('```');
        if (looksLikeJson) {
            const parsed = parseJsonWithRepair(unwrapped);
            if (parsed.ok) {
                const isArr = Array.isArray(parsed.value);
                const isObj = parsed.value !== null && typeof parsed.value === 'object' && !isArr;
                if ((expectsArray && isArr) || (expectsObject && isObj)) {
                    return { value: parsed.value, repaired: parsed.repaired };
                }
            }
            if (!allowsString) {
                return {
                    value: unwrapped,
                    parseError: `无法解析为合法 JSON (${allowedTypes.join('/')})`
                };
            }
        }
    }

    // 6. string（支持 enum 空白容错）
    if (allowsString) {
        if (Array.isArray(propSchema?.enum) && !propSchema.enum.includes(unwrapped) && propSchema.enum.includes(trimmed)) {
            return { value: trimmed };
        }
        return { value: unwrapped };
    }

    // 类型转换未命中（如期望 integer 却收到 "abc"），保留原始字符串交给 ajv 产出精确类型报错
    return { value: trimmed };
}

/**
 * 对单个工具调用的参数对象执行 Schema 驱动的类型转换
 * @param {object} rawParams
 * @param {object} toolSchema
 * @param {{fromXml?: boolean}} [options]
 * @returns {{argumentsObj: object, coercionErrors: string[], repairedParams: string[]}}
 */
export function coerceArguments(rawParams, toolSchema, options = {}) {
    const props = toolSchema?.properties || {};
    const argumentsObj = {};
    const coercionErrors = [];
    const repairedParams = [];

    if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
        return {
            argumentsObj: {},
            coercionErrors: ['工具参数必须是键值对象'],
            repairedParams
        };
    }

    for (const [key, rawVal] of Object.entries(rawParams)) {
        const propSchema = props[key];
        const result = coerceParamValue(rawVal, propSchema, options);
        argumentsObj[key] = result.value;
        if (result.repaired) {
            repairedParams.push(key);
        }
        if (result.parseError) {
            coercionErrors.push(`参数 "${key}" ${result.parseError}`);
        }
    }

    return { argumentsObj, coercionErrors, repairedParams };
}

/**
 * 将 Ajv 错误格式化为精准中文提示（供日志与静默纠错提示复用）
 * @param {string} toolName
 * @param {import('ajv').ErrorObject[]} ajvErrors
 * @returns {string[]}
 */
function formatAjvErrors(toolName, ajvErrors) {
    if (!Array.isArray(ajvErrors) || ajvErrors.length === 0) return [];
    return ajvErrors.map(err => {
        const pathStr = err.instancePath ? err.instancePath.replace(/^\//, '').replace(/\//g, '.') : '';
        if (err.keyword === 'required' && err.params?.missingProperty) {
            const fullPath = pathStr ? `${pathStr}.${err.params.missingProperty}` : err.params.missingProperty;
            return `工具 "${toolName}" 缺少必填参数 "${fullPath}"`;
        }
        if (err.keyword === 'type') {
            return `工具 "${toolName}" 参数 "${pathStr || '(root)'}" 类型错误，期望 ${err.params?.type}`;
        }
        if (err.keyword === 'enum') {
            const allowed = Array.isArray(err.params?.allowedValues) ? err.params.allowedValues.join(', ') : '';
            return `工具 "${toolName}" 参数 "${pathStr}" 取值非法，允许值: [${allowed}]`;
        }
        if (err.keyword === 'additionalProperties' && err.params?.additionalProperty) {
            return `工具 "${toolName}" 包含未定义的额外参数 "${err.params.additionalProperty}"`;
        }
        return `工具 "${toolName}" 参数校验失败 (${pathStr || 'root'}): ${err.message || err.keyword}`;
    });
}

/**
 * 生成标准 OpenAI tool_call ID
 * @returns {string}
 */
export function generateToolCallId() {
    return `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

/**
 * 对解析出的工具调用列表执行严格 Schema 校验并构造标准 OpenAI tool_calls 数组
 * @param {Array<{name: string, rawParams?: object, arguments?: object}>} calls
 * @param {Array<{name: string, description: string, parameters: object}>} tools
 * @param {{toolChoice?: {mode: string, name?: string}, parallelToolCalls?: boolean, fromXml?: boolean}} [options]
 * @returns {{
 *   valid: boolean,
 *   toolCalls: Array<{id: string, type: 'function', function: {name: string, arguments: string}}>,
 *   errors: string[],
 *   repairedCount: number
 * }}
 */
export function validateToolCalls(calls, tools, options = {}) {
    const {
        toolChoice = { mode: 'auto' },
        parallelToolCalls = true,
        fromXml = true
    } = options;

    const toolMap = new Map(tools.map(t => [t.name, t]));
    const availableNames = tools.map(t => t.name);
    const errors = [];
    const validatedCalls = [];
    let repairedCount = 0;

    if (!Array.isArray(calls) || calls.length === 0) {
        return {
            valid: false,
            toolCalls: [],
            errors: ['未解析到任何工具调用'],
            repairedCount: 0
        };
    }

    const effectiveCalls = parallelToolCalls === false ? calls.slice(0, 1) : calls;

    for (let i = 0; i < effectiveCalls.length; i++) {
        const call = effectiveCalls[i];
        const name = typeof call?.name === 'string' ? call.name.trim() : '';

        if (!name) {
            errors.push(`第 ${i + 1} 个工具调用缺少工具名称`);
            continue;
        }

        const toolDef = toolMap.get(name);
        if (!toolDef) {
            errors.push(`工具 "${name}" 不存在（可用工具: ${availableNames.join(', ')}）`);
            continue;
        }

        if (toolChoice?.mode === 'specific' && toolChoice.name && name !== toolChoice.name) {
            errors.push(`当前要求必须调用工具 "${toolChoice.name}"，但输出了 "${name}"`);
            continue;
        }

        const rawParams = call.rawParams !== undefined ? call.rawParams : (call.arguments ?? {});
        const { argumentsObj, coercionErrors, repairedParams } = coerceArguments(
            rawParams,
            toolDef.parameters,
            { fromXml }
        );
        repairedCount += repairedParams.length;

        if (coercionErrors.length > 0) {
            for (const ce of coercionErrors) {
                errors.push(`工具 "${name}" ${ce}`);
            }
            continue;
        }

        // 编译并执行 ajv 严格校验
        let validate;
        try {
            validate = ajv.compile(toolDef.parameters || { type: 'object', properties: {} });
        } catch (compileErr) {
            errors.push(`工具 "${name}" Schema 编译失败: ${compileErr.message}`);
            continue;
        }

        const ok = validate(argumentsObj);
        if (!ok) {
            errors.push(...formatAjvErrors(name, validate.errors));
            continue;
        }

        validatedCalls.push({
            id: generateToolCallId(),
            type: 'function',
            function: {
                name,
                arguments: JSON.stringify(argumentsObj)
            }
        });
    }

    return {
        valid: errors.length === 0 && validatedCalls.length > 0,
        toolCalls: errors.length === 0 ? validatedCalls : [],
        errors,
        repairedCount
    };
}
