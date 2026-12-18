/**
 * @fileoverview Tool Calling 核心模块统一导出
 */

export {
    hasToolDefinitions,
    sanitizeJsonSchemaNode,
    sanitizeToolDefinition,
    validateCompiledToolSchemas,
    normalizeToolDefinitions,
    formatToolsAsTypeScript,
    parseJsonWithRepair,
    coerceParamValue,
    coerceArguments,
    generateToolCallId,
    validateToolCalls
} from './schema.js';

export {
    BRIDGE_CALL_TAG,
    BRIDGE_RESULT_TAG,
    BRIDGE_PARAM_TAG,
    LEGACY_CALL_TAG,
    LEGACY_RESULT_TAG,
    LEGACY_PARAM_TAG,
    CALL_TAG_NAMES,
    RESULT_TAG_NAMES,
    PARAM_TAG_NAMES,
    STREAM_TRIGGER_PREFIXES,
    normalizeLegacyProtocolText,
    normalizeLegacyProtocolStructureOnly
} from './xmlProtocol.js';

export {
    stripThinkingBlocks,
    isFabricatedTrailingContent,
    truncateFabricatedToolOutput,
    parseXmlToolCalls,
    createToolStreamFilter
} from './xmlParser.js';

export {
    serializeToolCallToXml,
    serializeToolResultToXml,
    hasToolMessageHistory,
    serializeDialogueTurnsWithTools,
    buildTextConversationWithToolHistoryPrompt,
    buildToolSystemPrompt,
    buildTailReminder,
    buildToolConversationPrompt,
    buildSilentRetryPrompt
} from './prompt.js';

export {
    TOOL_DEFINITION_REPAIR_SYSTEM_PROMPT,
    isUnsupportedThinkingParamError,
    isUnsupportedJsonSchemaError,
    validateRepairedToolDefinitions,
    repairToolDefinitionsWithSmallModel,
    cleanToolCallsWithSmallModel
} from './fallbackCleaner.js';

export {
    verifyCleanedCallsAgainstRawOutput,
    runToolCallingPipeline
} from './pipeline.js';
