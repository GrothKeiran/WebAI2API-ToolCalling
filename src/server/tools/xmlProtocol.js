/**
 * @fileoverview Bridge XML 工具调用协议常量、正则工厂与旧协议标签规范化工具
 * @description
 * - 发射端统一使用非冲突自定义标签 `<bridge_call>` / `<bridge_param>` / `<bridge_result>`，
 *   彻底避开 GLM-5 / Qwen 原生 `<tool_call>` 服务端解析器劫持以及 HTML `<param>` DOM 净化器吞标签问题；
 * - 解析端与流式状态机同时向后兼容 `<tool_call>` / `<param>` / `<tool_result>`，并严格禁止跨协议错配闭合。
 */

export const BRIDGE_CALL_TAG = 'bridge_call';
export const BRIDGE_RESULT_TAG = 'bridge_result';
export const BRIDGE_PARAM_TAG = 'bridge_param';

export const LEGACY_CALL_TAG = 'tool_call';
export const LEGACY_RESULT_TAG = 'tool_result';
export const LEGACY_PARAM_TAG = 'param';

export const CALL_TAG_NAMES = Object.freeze([BRIDGE_CALL_TAG, LEGACY_CALL_TAG]);
export const RESULT_TAG_NAMES = Object.freeze([BRIDGE_RESULT_TAG, LEGACY_RESULT_TAG]);
export const PARAM_TAG_NAMES = Object.freeze([BRIDGE_PARAM_TAG, LEGACY_PARAM_TAG]);

export const BRIDGE_CALL_OPEN_PREFIX = `<${BRIDGE_CALL_TAG}`;
export const LEGACY_CALL_OPEN_PREFIX = `<${LEGACY_CALL_TAG}`;
export const BRIDGE_RESULT_OPEN_PREFIX = `<${BRIDGE_RESULT_TAG}`;
export const LEGACY_RESULT_OPEN_PREFIX = `<${LEGACY_RESULT_TAG}`;
export const THINK_OPEN_TAG = '<think>';
export const DETAILS_REASONING_PREFIX = '<details';

export const STREAM_TRIGGER_PREFIXES = Object.freeze([
    BRIDGE_CALL_OPEN_PREFIX,
    LEGACY_CALL_OPEN_PREFIX,
    BRIDGE_RESULT_OPEN_PREFIX,
    LEGACY_RESULT_OPEN_PREFIX,
    THINK_OPEN_TAG,
    DETAILS_REASONING_PREFIX
]);

export const MAX_STREAM_TRIGGER_PREFIX_LENGTH = Math.max(
    ...STREAM_TRIGGER_PREFIXES.map((p) => p.length)
);

export const ANY_CALL_OPEN_RE = /<(?:bridge_call|tool_call)\b/i;
export const ANY_RESULT_OPEN_RE = /<(?:bridge_result|tool_result)\b/i;
export const ANY_PARAM_OPEN_RE = /<(?:bridge_param|param)\b/i;
export const ANY_PARAM_CLOSE_RE = /<\/(?:bridge_param|param)\s*>/i;

/**
 * 匹配全部调用块的开/闭标签词法单元（用于严格栈匹配，拒绝跨标签错配或交错嵌套）
 */
export function createCallTagTokenRegex() {
    return /<(\/)?(bridge_call|tool_call)(?:\b[^>]*|\s*)>/gi;
}

/**
 * 匹配任意调用闭合标签（`</bridge_call>` 或 `</tool_call>`）
 */
export function createCallCloseTagRegex() {
    return /<\/(?:bridge_call|tool_call)\s*>/gi;
}

/**
 * 匹配单个同名闭合的 `<bridge_param name="...">...</bridge_param>` 或 `<param name="...">...</param>`
 */
export function createParamBlockRegex() {
    return /<(bridge_param|param)\s+name\s*=\s*(?:"([^"]+)"|'([^']+)')\s*>([\s\S]*?)<\/\1\s*>/gi;
}

/**
 * 规范化仅用于内部纠错重发（`previousOutput` / `failureReasons`）中的旧协议标签片段，
 * 避免向智谱/千问上游重新注入 `<tool_call>` / `<tool_result>` 字面量触发原生工具解析器。
 * 注意：绝不对用户原始消息、代码内容或工具参数值调用此函数。
 * @param {string} text
 * @returns {string}
 */
export function normalizeLegacyProtocolText(text) {
    if (typeof text !== 'string' || !text) return '';
    return text
        .replace(/<tool_call(\b[^>]*)>/gi, `<${BRIDGE_CALL_TAG}$1>`)
        .replace(/<\/tool_call\s*>/gi, `</${BRIDGE_CALL_TAG}>`)
        .replace(/<tool_result(\b[^>]*)>/gi, `<${BRIDGE_RESULT_TAG}$1>`)
        .replace(/<\/tool_result\s*>/gi, `</${BRIDGE_RESULT_TAG}>`)
        .replace(/<param(\s+name\s*=\s*(?:"[^"]+"|'[^']+'))\s*>/gi, `<${BRIDGE_PARAM_TAG}$1>`)
        .replace(/<\/param\s*>/gi, `</${BRIDGE_PARAM_TAG}>`);
}
