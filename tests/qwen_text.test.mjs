import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseQwenSseBody,
    createQwenSseState,
    feedQwenSseLine,
    materializeQwenResponse
} from '../src/backend/catalog/qwenSseParser.js';
import {
    manifest,
    rewriteQwenRequestPayload,
    verifyQwenRequestSafeForSend,
    verifyQwenToolsUpdatePayload,
    isQwenChatCompletionUrl,
    normalizeModelLabel,
    waitForVisibleQwenModelTrigger,
    isQwenModelTriggerMatched,
    clickQwenControl,
    closeQwenModelMenus,
    resolveQwenMessageInput,
    focusQwenMessageInput,
    resolveQwenSendButton,
    configureQwenWebTools,
    expandQwenAdapterModels,
    selectQwenModel,
    configureQwenThinkingMode,
    ensureQwenToolsDisabled,
    captureQwenDomBaseline,
    extractQwenReplyFromDom,
    QWEN_KNOWN_NATIVE_TOOL_KEYS
} from '../src/backend/adapter/qwen_text.js';
import { registry } from '../src/backend/registry.js';
import { logger } from '../src/utils/logger.js';

function makeSse(lines) {
    return lines.join('\n') + '\n';
}

class FakeElement {
    constructor(tagName, { id = '', className = '', attrs = {}, text = '', children = [] } = {}) {
        this.tagName = tagName.toUpperCase();
        this.id = id;
        this.className = className;
        this._attrs = { ...attrs };
        if (id) this._attrs.id = id;
        this._ownText = text;
        this.parentElement = null;
        this.children = [];
        for (const c of children) this.appendChild(c);
    }

    appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
    }

    getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
    }

    get innerText() {
        const parts = [];
        if (this._ownText) parts.push(this._ownText);
        for (const c of this.children) {
            const t = c.innerText;
            if (t) parts.push(t);
        }
        return parts.join('\n');
    }

    get textContent() {
        return this.innerText;
    }

    contains(other) {
        let cur = other;
        while (cur) {
            if (cur === this) return true;
            cur = cur.parentElement;
        }
        return false;
    }

    matchesCompound(sel) {
        const s = sel.trim();
        if (s === '[role="dialog"]') return this.getAttribute('role') === 'dialog';
        if (s === '.age-confirmation-mobile-wheel') return this.className.split(/\s+/).includes('age-confirmation-mobile-wheel');
        if (s === '.qwen-chat-message-assistant') return this.className.split(/\s+/).includes('qwen-chat-message-assistant');
        if (s === '[id^="chat-response-message-"]') return typeof this.id === 'string' && this.id.startsWith('chat-response-message-');
        if (s === '.response-message-content.phase-answer') {
            const classes = this.className.split(/\s+/);
            return classes.includes('response-message-content') && classes.includes('phase-answer');
        }
        if (s === '.qwen-markdown') return this.className.split(/\s+/).includes('qwen-markdown');
        return false;
    }

    hasAncestorMatching(sel) {
        let cur = this.parentElement;
        while (cur) {
            if (cur.matchesCompound(sel)) return true;
            cur = cur.parentElement;
        }
        return false;
    }

    matchesSelector(sel) {
        const parts = sel.trim().split(/\s+/);
        if (parts.length === 1) return this.matchesCompound(parts[0]);
        if (parts.length === 2) {
            return this.matchesCompound(parts[1]) && this.hasAncestorMatching(parts[0]);
        }
        return false;
    }

    querySelectorAll(selectorList) {
        const selectors = selectorList.split(',').map(s => s.trim()).filter(Boolean);
        const results = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (selectors.some(sel => child.matchesSelector(sel))) {
                    results.push(child);
                }
                walk(child);
            }
        };
        walk(this);
        return results;
    }

    querySelector(selectorList) {
        return this.querySelectorAll(selectorList)[0] || null;
    }
}

function createFakeDocument(bodyChildren) {
    const html = new FakeElement('html');
    const body = new FakeElement('body', { children: bodyChildren });
    html.appendChild(body);
    return {
        documentElement: html,
        body,
        querySelectorAll(sel) { return html.querySelectorAll(sel); },
        querySelector(sel) { return html.querySelector(sel); }
    };
}

function createMockQwenPage({
    preSendDomNodes = [],
    postSendDomNodes = [],
    sseResponses = [],
    currentModelLabel = 'Qwen3.7-Plus',
    availableModels = ['Qwen3.7-Plus', 'Qwen3.8-Max'],
    currentThinkingMode = 'Fast'
} = {}) {
    let currentDoc = createFakeDocument(preSendDomNodes);
    let pendingWaiter = null;
    const routeCalls = [];
    const unrouteCalls = [];

    const fakeEl = {
        async scrollIntoViewIfNeeded() {},
        async boundingBox() { return { x: 100, y: 100, width: 200, height: 40 }; },
        async click() {},
        async focus() {},
        asElement() { return fakeEl; }
    };

    const page = {
        _humanizeCursorMode: false,
        authState: { isHandlingAuth: false },
        routeCalls,
        unrouteCalls,
        async goto() { return { status: () => 200 }; },
        async waitForSelector() { return fakeEl; },
        async $() { return fakeEl; },
        async route(matcher, handler) {
            routeCalls.push({ matcher, handler });
        },
        async unroute(matcher, handler) {
            unrouteCalls.push({ matcher, handler });
        },
        locator(selector) {
            if (selector.includes('wms-trigger')) {
                return {
                    first() {
                        return {
                            async count() { return 1; },
                            async innerText() { return currentModelLabel; },
                            async elementHandle() { return fakeEl; }
                        };
                    }
                };
            }
            if (selector.includes('wms-list__item')) {
                return {
                    async count() { return availableModels.length; },
                    nth(idx) {
                        return {
                            async innerText() { return availableModels[idx] || ''; },
                            async elementHandle() { return fakeEl; }
                        };
                    }
                };
            }
            if (selector.includes('qwen-thinking-selector')) {
                return {
                    first() {
                        return {
                            async count() { return 1; },
                            async getAttribute(name) { return name === 'data-mode' ? currentThinkingMode : null; },
                            locator() {
                                return {
                                    first() {
                                        return {
                                            async count() { return 1; },
                                            async elementHandle() { return fakeEl; }
                                        };
                                    }
                                };
                            }
                        };
                    }
                };
            }
            if (selector.includes('qwen-chat-v2-dropdown-menu-item')) {
                return {
                    filter() {
                        return {
                            first() {
                                return {
                                    async count() { return 1; },
                                    async elementHandle() { return fakeEl; }
                                };
                            }
                        };
                    }
                };
            }
            if (selector.includes('send-button')) {
                return {
                    first() {
                        return {
                            async count() { return 1; },
                            async elementHandle() {
                                return {
                                    ...fakeEl,
                                    async click() {
                                        currentDoc = createFakeDocument(postSendDomNodes);
                                        if (pendingWaiter) pendingWaiter.trigger();
                                    }
                                };
                            }
                        };
                    }
                };
            }
            return {
                async count() { return 0; },
                first() { return { async count() { return 0; } }; }
            };
        },
        getByRole() {
            return { first() { return { async count() { return 0; } }; } };
        },
        keyboard: {
            async type() {},
            async down() {},
            async up() {},
            async press(key) {
                if (key === 'Enter') {
                    currentDoc = createFakeDocument(postSendDomNodes);
                    if (pendingWaiter) pendingWaiter.trigger();
                }
            }
        },
        async evaluate(fn, arg) {
            const prevDocument = globalThis.document;
            globalThis.document = currentDoc;
            try {
                return fn(arg);
            } finally {
                if (prevDocument === undefined) delete globalThis.document;
                else globalThis.document = prevDocument;
            }
        },
        waitForResponse(predicate, { timeout = 5000 } = {}) {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    reject(new Error(`Timeout ${timeout}ms exceeded`));
                }, Math.min(timeout, 1500));

                pendingWaiter = {
                    async trigger() {
                        try {
                            for (const respDef of sseResponses) {
                                const mockResp = {
                                    url: () => respDef.url || 'https://chat.qwen.ai/api/v2/chat/completions?chat_id=c1',
                                    status: () => respDef.status ?? 200,
                                    request: () => ({ method: () => respDef.method || 'POST' }),
                                    text: async () => respDef.body
                                };
                                const matched = await predicate(mockResp);
                                if (matched) {
                                    clearTimeout(timer);
                                    resolve(mockResp);
                                    return;
                                }
                            }
                        } catch (err) {
                            clearTimeout(timer);
                            reject(err);
                        }
                    }
                };
            });
        }
    };

    return page;
}

// ==================== SSE 解析测试 ====================

test('1. SSE 实测快速模式样本（无 [DONE]，以 phase=answer + status=finished 判完成）', () => {
    const body = makeSse([
        'data: {"response.created":{"chat_id":"c1","parent_id":"p1","response_id":"resp-001","response_index":"0"}}',
        '',
        'data: {"choices":[{"delta":{"role":"assistant","content":"OK","phase":"answer","status":"typing"}}],"response_id":"resp-001"}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"typing"}}],"response_id":"resp-001"}',
        'data: {"choices":[{"delta":{"content":"","role":"assistant","status":"finished","phase":"answer"}}],"response_id":"resp-001"}'
    ]);
    const res = parseQwenSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.isTerminalError, false);
    assert.equal(res.finishStatus, 'FINISHED');
    assert.equal(res.responseId, 'resp-001');
    assert.equal(res.text, 'OK');
    assert.equal(res.reasoning, '');
    assert.equal(res.diagnostics.answerChunks, 1);
    assert.equal(res.diagnostics.answerFinished, true);
});

test('2. SSE 实测思考模式样本（thinking_summary extra.summary_thought -> answer 严格分离）', () => {
    const body = makeSse([
        'data: {"response.created":{"chat_id":"c2","parent_id":"p2","response_id":"resp-002","response_index":"0"}}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","extra":{"summary_title":{"content":["Analyze arithmetic"]},"summary_thought":{"content":["2 plus 3 equals 5."]}},"status":"typing"}}],"response_id":"resp-002"}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","status":"finished"}}],"response_id":"resp-002"}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"5","phase":"answer","status":"typing"}}],"response_id":"resp-002"}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}],"response_id":"resp-002"}'
    ]);
    const res = parseQwenSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.reasoning, '2 plus 3 equals 5.');
    assert.equal(res.text, '5');
    assert.equal(res.diagnostics.thinkFinished, true);
    assert.equal(res.diagnostics.answerFinished, true);
});

test('3. SSE 仅思考结束（thinking_summary finished）而 answer 未完成时绝不误判完成', () => {
    const body = makeSse([
        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","extra":{"summary_thought":{"content":["thinking..."]}},"status":"typing"}}]}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"thinking_summary","status":"finished"}}]}'
    ]);
    const res = parseQwenSseBody(body);
    assert.equal(res.isComplete, false);
    assert.equal(res.diagnostics.thinkFinished, true);
    assert.equal(res.diagnostics.answerFinished, false);
    assert.equal(res.text, '');
    assert.equal(res.reasoning, 'thinking...');
});

test('4. SSE 未知 phase、非文本 phase（web_search/mcp）绝不进入正文，且诊断完全脱敏', () => {
    const body = makeSse([
        'data: {"choices":[{"delta":{"role":"assistant","content":"SEARCH_INTERNAL","phase":"web_search","status":"typing"}}]}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"SECRET_EXPERIMENTAL_TEXT","phase":"experimental_internal_v9","status":"typing"}}]}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"正式回复","phase":"answer","status":"typing"}}]}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}]}'
    ]);
    const res = parseQwenSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.text, '正式回复');
    assert.equal(res.diagnostics.unknownPhaseChunks, 1);
    assert.equal(res.diagnostics.nonTextPhaseChunks, 1);
    assert.equal(res.diagnostics.phaseCounts.UNKNOWN, 1);

    const diagJson = JSON.stringify(res.diagnostics);
    assert.ok(!diagJson.includes('experimental_internal_v9'));
    assert.ok(!diagJson.includes('SECRET_EXPERIMENTAL_TEXT'));
    assert.ok(!diagJson.includes('正式回复'));
});

test('5. SSE 终态错误（FAILED/ERROR/CONTENT_FILTER/INCOMPLETE/event: error/success:false）严格拒绝', () => {
    for (const status of ['failed', 'error', 'content_filter', 'incomplete']) {
        const res = parseQwenSseBody(makeSse([
            'data: {"choices":[{"delta":{"role":"assistant","content":"半截","phase":"answer","status":"typing"}}]}',
            `data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"${status}"}}]}`
        ]));
        assert.equal(res.isComplete, false, `status=${status} 不得判完成`);
        assert.equal(res.isTerminalError, true);
    }

    const errEvt = parseQwenSseBody(makeSse([
        'event: error',
        'data: {"message":"rate limited"}'
    ]));
    assert.equal(errEvt.isComplete, false);
    assert.equal(errEvt.isTerminalError, true);

    const apiFail = parseQwenSseBody(makeSse([
        'data: {"success":false,"code":"FAIL_SYS_USER_VALIDATE"}'
    ]));
    assert.equal(apiFail.isComplete, false);
    assert.equal(apiFail.isTerminalError, true);
});

test('6. SSE [DONE]、单行坏 JSON 容错、CRLF 与 XML Tool Calling 标签原样保真且思考内 XML 严格隔离', () => {
    const state = createQwenSseState();
    const raw = [
        'data: {broken json line',
        'data: {"choices":[{"delta":{"role":"assistant","content":"<tool_call><name>draft</name></tool_call>","phase":"think","status":"typing"}}]}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"<tool_call>\\n<name>read_file</name>\\n","phase":"answer","status":"typing"}}]}',
        'data: {"choices":[{"delta":{"role":"assistant","content":"<param name=\\"path\\">a\\\\b.js</param>\\n</tool_call>","phase":"answer","status":"typing"}}]}',
        'data: [DONE]'
    ].join('\r\n') + '\r\n';
    for (const line of raw.split(/\r?\n/)) {
        feedQwenSseLine(state, line);
    }
    const res = materializeQwenResponse(state);
    assert.equal(res.isComplete, true);
    assert.equal(res.reasoning, '<tool_call><name>draft</name></tool_call>');
    assert.equal(res.text, '<tool_call>\n<name>read_file</name>\n<param name="path">a\\b.js</param>\n</tool_call>');
    assert.equal(res.diagnostics.doneEvents, 1);
    assert.ok(res.diagnostics.ignoredLines >= 1);
});

// ==================== 请求 Payload 改写测试 ====================

test('7. rewriteQwenRequestPayload：不可变改写、仅修改已存在字段、保护 messages.content 并安全放行非对象', () => {
    const original = {
        stream: true,
        model: 'qwen3.7-plus',
        chat_type: 'search',
        mcp: ['fire-crawl'],
        messages: [
            {
                role: 'user',
                content: '请输出 <tool_call><name>ping</name></tool_call>',
                models: ['qwen3.7-plus'],
                chat_type: 'search',
                sub_chat_type: 'deep_research',
                feature_config: {
                    thinking_enabled: true,
                    auto_search: true,
                    output_schema: 'phase'
                },
                extra: { mcp: ['code-interpreter'] }
            }
        ]
    };
    const snapshotBefore = JSON.stringify(original);

    const { modified, payload } = rewriteQwenRequestPayload(original, {
        codeName: 'qwen3.8-max',
        thinking: false,
        disableWebTools: true
    });

    assert.equal(modified, true);
    // 原对象未被修改
    assert.equal(JSON.stringify(original), snapshotBefore);
    // 模型与开关改写准确
    assert.equal(payload.model, 'qwen3.8-max');
    assert.equal(payload.chat_type, 't2t');
    assert.deepEqual(payload.mcp, []);
    assert.deepEqual(payload.messages[0].models, ['qwen3.8-max']);
    assert.equal(payload.messages[0].chat_type, 't2t');
    assert.equal(payload.messages[0].sub_chat_type, 't2t');
    assert.equal(payload.messages[0].feature_config.thinking_enabled, false);
    assert.equal(payload.messages[0].feature_config.auto_search, false);
    // 不凭空注入原本不存在的字段
    assert.equal('web_search' in payload.messages[0].feature_config, false);
    assert.deepEqual(payload.messages[0].extra.mcp, []);
    // 消息正文和 XML 提示词完全未改写
    assert.equal(payload.messages[0].content, original.messages[0].content);

    // 非 JSON / null 安全放行
    assert.deepEqual(rewriteQwenRequestPayload(null, { codeName: 'qwen3.8-max' }), { modified: false, payload: null });
    assert.deepEqual(rewriteQwenRequestPayload('raw-string', { codeName: 'qwen3.8-max' }), { modified: false, payload: 'raw-string' });
});

// ==================== DOM 兜底、弹窗拒绝、精准 unroute 与注册集成测试 ====================

test('8. DOM 兜底成功与严格隔离：仅取本次新助手 phase-answer，排除右侧思考面板/历史/用户/弹窗，且精准 unroute', async () => {
    const historicalAssistant = new FakeElement('div', {
        className: 'qwen-chat-message qwen-chat-message-assistant',
        children: [
            new FakeElement('div', {
                id: 'chat-response-message-old-1',
                className: 'chat-response-message',
                children: [
                    new FakeElement('div', {
                        className: 'response-message-content t2t phase-answer',
                        children: [new FakeElement('div', { className: 'qwen-markdown', text: 'OLD_HISTORY_REPLY' })]
                    })
                ]
            })
        ]
    });

    const thinkingPanel = new FakeElement('div', {
        className: 'qwen-chat-thinking-and-sources',
        children: [
            new FakeElement('div', { className: 'qwen-markdown', text: 'RIGHT_PANEL_THINKING_DO_NOT_LEAK' })
        ]
    });

    const newUserTurn = new FakeElement('div', {
        className: 'qwen-chat-message qwen-chat-message-user',
        children: [new FakeElement('p', { className: 'user-message-content', text: 'hi' })]
    });

    const newAssistantTurn = new FakeElement('div', {
        className: 'qwen-chat-message qwen-chat-message-assistant',
        children: [
            new FakeElement('div', {
                id: 'chat-response-message-resp-dom-1',
                className: 'chat-response-message',
                children: [
                    new FakeElement('div', {
                        className: 'qwen-chat-thinking-tool-status-card-wraper',
                        children: [new FakeElement('div', { className: 'qwen-markdown', text: 'INLINE_THINK_CARD' })]
                    }),
                    new FakeElement('div', {
                        className: 'response-message-content t2t phase-answer',
                        children: [new FakeElement('div', { className: 'qwen-markdown', text: 'NEW_QWEN_ANSWER' })]
                    })
                ]
            })
        ]
    });

    const page = createMockQwenPage({
        preSendDomNodes: [historicalAssistant],
        postSendDomNodes: [historicalAssistant, newUserTurn, newAssistantTurn, thinkingPanel],
        sseResponses: [
            {
                // 正常完成但正文为空，触发 DOM 兜底
                body: makeSse([
                    'data: {"response.created":{"chat_id":"c1","response_id":"resp-dom-1"}}',
                    'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}],"response_id":"resp-dom-1"}'
                ])
            }
        ]
    });

    const res = await manifest.generate({ page, config: {} }, 'hi', [], 'qwen3.7-plus', { skipDomFallbackDelay: true });
    assert.equal(res.error, undefined);
    assert.equal(res.text, 'NEW_QWEN_ANSWER');

    // 验证精准 unroute，严禁调用 page.unroute('**/*')
    assert.equal(page.routeCalls.length, 1);
    assert.equal(page.unrouteCalls.length, 1);
    assert.equal(page.unrouteCalls[0].matcher, page.routeCalls[0].matcher);
    assert.equal(page.unrouteCalls[0].handler, page.routeCalls[0].handler);
    assert.notEqual(page.unrouteCalls[0].matcher, '**/*');
});

test('9. DOM 兜底失败路径：仅思考面板/仅历史消息时返回空，未完成 SSE 不调用 DOM 兜底，年龄弹窗直接拒绝', async () => {
    // 9a. 仅右侧思考面板存在 .qwen-markdown，无 phase-answer -> 返回空
    const thinkingOnlyPage = createMockQwenPage({
        preSendDomNodes: [],
        postSendDomNodes: [
            new FakeElement('div', {
                className: 'qwen-chat-thinking-and-sources',
                children: [new FakeElement('div', { className: 'qwen-markdown', text: 'ONLY_THINK_PANEL' })]
            })
        ]
    });
    const baseline0 = await captureQwenDomBaseline(thinkingOnlyPage);
    await thinkingOnlyPage.keyboard.press('Enter');
    assert.equal(await extractQwenReplyFromDom(thinkingOnlyPage, { baseline: baseline0, prompt: 'hi', skipDelay: true }), '');

    // 9b. 未完成/报错 SSE 严禁触发 DOM 兜底
    const validDomTurn = new FakeElement('div', {
        className: 'qwen-chat-message qwen-chat-message-assistant',
        children: [
            new FakeElement('div', {
                className: 'response-message-content t2t phase-answer',
                children: [new FakeElement('div', { className: 'qwen-markdown', text: 'SHOULD_NOT_BE_USED' })]
            })
        ]
    });
    const incompletePage = createMockQwenPage({
        preSendDomNodes: [],
        postSendDomNodes: [validDomTurn],
        sseResponses: [
            {
                body: makeSse([
                    'data: {"choices":[{"delta":{"role":"assistant","content":"半截","phase":"answer","status":"typing"}}]}',
                    'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"incomplete"}}]}'
                ])
            }
        ]
    });
    const warnLogs = [];
    const origWarn = logger.warn.bind(logger);
    logger.warn = (t, m) => warnLogs.push(`${t}:${m}`);
    try {
        const incRes = await manifest.generate({ page: incompletePage, config: {} }, 'hi', [], 'qwen3.7-plus', { skipDomFallbackDelay: true });
        assert.equal(incRes.text, undefined);
        assert.ok(incRes.error.includes('INCOMPLETE'));
        assert.ok(warnLogs.some(l => l.includes('"domAttempted":false')));
    } finally {
        logger.warn = origWarn;
    }

    // 9c. 年龄验证弹窗 -> 绝不绕过，也不把弹窗文案当回复
    const ageDialogPage = createMockQwenPage({
        preSendDomNodes: [],
        postSendDomNodes: [
            new FakeElement('div', {
                attrs: { role: 'dialog' },
                text: '请确认你的年龄以继续 你出生于哪一年？ 2000 继续'
            })
        ],
        sseResponses: []
    });
    const ageRes = await manifest.generate(
        { page: ageDialogPage, config: { backend: { pool: { waitTimeout: 300 } } } },
        'hi',
        [],
        'qwen3.7-plus',
        { skipDomFallbackDelay: true }
    );
    assert.equal(ageRes.text, undefined);
    assert.equal(ageRes.retryable, false);
    assert.ok(ageRes.error.includes('年龄确认'));

    // 9d. 图片输入显式拒绝，绝不静默丢失
    const imgRes = await manifest.generate({ page: ageDialogPage, config: {} }, 'hi', ['/tmp/a.png'], 'qwen3.7-plus', {});
    assert.equal(imgRes.retryable, false);
    assert.ok(imgRes.error.includes('不支持图片'));
});

test('10. registry 自动发现 qwen_text 与思考变体自动派生', async () => {
    await registry.loadAll();
    const adapter = registry.getAdapter('qwen_text');
    assert.ok(adapter, 'registry 应自动发现 qwen_text');
    assert.equal(adapter.id, 'qwen_text');
    assert.equal(typeof adapter.syncModels, 'function');

    const ids = adapter.models.map(m => m.id);
    assert.deepEqual(ids, ['qwen3.7-plus', 'qwen3.7-plus-thinking', 'qwen3.8-max', 'qwen3.8-max-thinking']);

    const expanded = expandQwenAdapterModels([
        { id: 'qwen3.9-fast', displayName: 'Qwen3.9-Fast', thinking: false },
        { id: 'qwen3.9-pro', displayName: 'Qwen3.9-Pro', thinking: true }
    ]);
    assert.deepEqual(expanded.map(m => m.id), ['qwen3.9-fast', 'qwen3.9-pro', 'qwen3.9-pro-thinking']);
    assert.equal(expanded.find(m => m.id === 'qwen3.9-pro').thinking, false);
    assert.equal(expanded.find(m => m.id === 'qwen3.9-pro-thinking').thinking, true);
});

// ==================== 新增：六模型思考派生、二级菜单选模、账号级关工具与 fail-closed 禁搜测试 ====================

test('11. expandQwenAdapterModels：显式 capabilities.thinking=false 优先级高于 autoThinking（不错误派生 qwen3.5-omni-plus-thinking）', () => {
    const expanded = expandQwenAdapterModels([
        { id: 'qwen3.7-plus', displayName: 'Qwen3.7-Plus', thinking: true, autoThinking: true, capabilities: { thinking: true } },
        { id: 'qwen4-max', displayName: 'Qwen4-Max', thinking: true, autoThinking: true, isVisitorActive: false, capabilities: { thinking: true } },
        { id: 'qwen3.8-max', displayName: 'Qwen3.8-Max', thinking: true, autoThinking: true, capabilities: { thinking: true } },
        { id: 'qwen3.8-omni-flash', displayName: 'Qwen3.8-Omni-Flash', thinking: true, autoThinking: false, isVisitorActive: false, capabilities: { thinking: true } },
        { id: 'qwen3.7-max', displayName: 'Qwen3.7-Max', thinking: true, autoThinking: false, capabilities: { thinking: true } },
        { id: 'qwen3.5-omni-plus', displayName: 'Qwen3.5-Omni-Plus', thinking: false, autoThinking: true, isVisitorActive: false, capabilities: { thinking: false } }
    ]);

    const ids = expanded.map(m => m.id);
    assert.deepEqual(ids, [
        'qwen3.7-plus', 'qwen3.7-plus-thinking',
        'qwen4-max', 'qwen4-max-thinking',
        'qwen3.8-max', 'qwen3.8-max-thinking',
        'qwen3.8-omni-flash', 'qwen3.8-omni-flash-thinking',
        'qwen3.7-max', 'qwen3.7-max-thinking',
        'qwen3.5-omni-plus'
    ]);
    assert.equal(ids.includes('qwen3.5-omni-plus-thinking'), false);
    assert.equal(expanded.find(m => m.id === 'qwen4-max').isVisitorActive, false);
    assert.equal(expanded.find(m => m.id === 'qwen4-max-thinking').codeName, 'qwen4-max');
    assert.equal(expanded.find(m => m.id === 'qwen4-max-thinking').displayName, 'Qwen4-Max');
});

/**
 * 构造支持主菜单 + 二级菜单（hover/click 展开）+ 精确 title 读取的选模 mock page
 */
function createModelMenuMockPage({
    initialLabel = 'Qwen3.7-Plus',
    primaryItems = ['Qwen3.7-Plus', 'Qwen4-Max', 'Qwen3.8-Max'],
    secondaryItems = ['Qwen3.8-Omni-Flash', 'Qwen3.7-Max', 'Qwen3.5-Omni-Plus'],
    expandOnHover = true,
    updateLabelOnSelect = true
} = {}) {
    let currentLabel = initialLabel;
    let menuOpen = false;
    let secondaryOpen = false;
    let moreHoverCount = 0;
    let moreClickCount = 0;
    let escapeCount = 0;

    const makeClickableEl = (onClick) => ({
        async scrollIntoViewIfNeeded() {},
        async boundingBox() { return { x: 100, y: 100, width: 160, height: 32 }; },
        async click() { if (onClick) onClick(); },
        asElement() { return this; }
    });

    const makeOptionLocator = (itemsRef, isVisibleFn) => ({
        async count() { return isVisibleFn() ? itemsRef.length : 0; },
        nth(idx) {
            const name = itemsRef[idx] || '';
            return {
                async isVisible() { return isVisibleFn(); },
                locator(subSel) {
                    if (subSel === '.wms-list__name-text') {
                        return {
                            first() {
                                return {
                                    async count() { return 1; },
                                    async innerText() { return name; }
                                };
                            }
                        };
                    }
                    return { first() { return { async count() { return 0; } }; } };
                },
                async innerText() { return `${name}\n说明文案`; },
                async elementHandle() {
                    return makeClickableEl(() => {
                        if (updateLabelOnSelect) currentLabel = name;
                        menuOpen = false;
                        secondaryOpen = false;
                    });
                }
            };
        }
    });

    return {
        _humanizeCursorMode: false,
        getStats: () => ({ currentLabel, moreHoverCount, moreClickCount, escapeCount }),
        keyboard: {
            async press(key) {
                if (key === 'Escape') {
                    escapeCount += 1;
                    menuOpen = false;
                    secondaryOpen = false;
                }
            }
        },
        locator(sel) {
            if (sel.includes('wms-trigger')) {
                return {
                    first() {
                        return {
                            async count() { return 1; },
                            async innerText() { return currentLabel; },
                            async elementHandle() {
                                return makeClickableEl(() => { menuOpen = !menuOpen; secondaryOpen = false; });
                            }
                        };
                    }
                };
            }
            if (sel === '.wms-more-entry') {
                return {
                    first() {
                        return {
                            async count() { return menuOpen && secondaryItems.length > 0 ? 1 : 0; },
                            async isVisible() { return menuOpen && secondaryItems.length > 0; },
                            async hover() {
                                moreHoverCount += 1;
                                if (expandOnHover) secondaryOpen = true;
                            },
                            async elementHandle() {
                                return makeClickableEl(() => {
                                    moreClickCount += 1;
                                    secondaryOpen = !secondaryOpen;
                                });
                            }
                        };
                    }
                };
            }
            if (sel === '.wms-popup--secondary') {
                return {
                    first() {
                        return {
                            async count() { return secondaryOpen ? 1 : 0; },
                            async isVisible() { return secondaryOpen; },
                            async waitFor() {}
                        };
                    }
                };
            }
            if (sel.includes('.wms-popup--secondary') && sel.includes('wms-list__item')) {
                return makeOptionLocator(secondaryItems, () => secondaryOpen);
            }
            if (sel.includes('wms-list__item')) {
                return makeOptionLocator(primaryItems, () => menuOpen);
            }
            return { async count() { return 0; }, first() { return { async count() { return 0; } }; } };
        }
    };
}

test('12. selectQwenModel：主菜单精确选模、二级菜单 hover/click 展开防二次点击收起、-thinking 变体与选模失败报错', async () => {
    // 12a. 主菜单选择 Qwen4-Max（不误选 Qwen3.8-Max，且不触碰二级菜单）
    const pPrimary = createModelMenuMockPage({ initialLabel: 'Qwen3.8-Max' });
    const rPrimary = await selectQwenModel(pPrimary, { id: 'qwen4-max-thinking', codeName: 'qwen4-max', displayName: 'Qwen4-Max', thinking: true });
    assert.equal(rPrimary.ok, true);
    assert.equal(pPrimary.getStats().currentLabel, 'Qwen4-Max');
    assert.equal(pPrimary.getStats().moreHoverCount, 0);

    // 12b. 二级菜单 hover 已展开时绝不再 click .wms-more-entry（防止收起）
    const pHover = createModelMenuMockPage({ expandOnHover: true });
    const rHover = await selectQwenModel(pHover, { id: 'qwen3.8-omni-flash', codeName: 'qwen3.8-omni-flash', displayName: 'Qwen3.8-Omni-Flash' });
    assert.equal(rHover.ok, true);
    assert.equal(pHover.getStats().currentLabel, 'Qwen3.8-Omni-Flash');
    assert.equal(pHover.getStats().moreHoverCount, 1);
    assert.equal(pHover.getStats().moreClickCount, 0, 'hover 已展开二级菜单时不得再次点击导致收起');

    // 12c. 二级菜单 hover 未展开时自动回退 click 展开并选中 Qwen3.7-Max
    const pClick = createModelMenuMockPage({ expandOnHover: false });
    const rClick = await selectQwenModel(pClick, { id: 'qwen3.7-max', codeName: 'qwen3.7-max', displayName: 'Qwen3.7-Max' });
    assert.equal(rClick.ok, true);
    assert.equal(pClick.getStats().currentLabel, 'Qwen3.7-Max');
    assert.equal(pClick.getStats().moreHoverCount, 1);
    assert.equal(pClick.getStats().moreClickCount, 1);

    // 12d. 不存在的模型明确报错，绝不静默退回默认模型
    const pMissing = createModelMenuMockPage({ initialLabel: 'Qwen3.7-Plus' });
    const rMissing = await selectQwenModel(pMissing, { id: 'qwen9-nonexistent', codeName: 'qwen9-nonexistent', displayName: 'Qwen9-Nonexistent' });
    assert.equal(rMissing.ok, false);
    assert.ok(rMissing.error.includes('未找到目标模型'));

    // 12e. 点击后重读 trigger 仍不匹配 -> 明确报错
    const pMismatch = createModelMenuMockPage({ initialLabel: 'Qwen3.7-Plus', updateLabelOnSelect: false });
    const rMismatch = await selectQwenModel(pMismatch, { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max' });
    assert.equal(rMismatch.ok, false);
    assert.ok(rMismatch.error.includes('校验不匹配'));
});

/**
 * 构造测试账号级内置「工具」开关的 mock page
 */
function createToolsSwitchMockPage({
    initialChecked = 'true',
    disabled = false,
    updateStatus = 200,
    updateBody = null,
    updateRespJson = { success: true },
    flipCheckedOnClick = true,
    triggerSettingsResponse = true
} = {}) {
    let ariaChecked = initialChecked;
    let menuOpen = false;
    let switchClickCount = 0;
    let escapeCount = 0;
    let pendingRespResolve = null;

    const allNineDisabled = Object.fromEntries(QWEN_KNOWN_NATIVE_TOOL_KEYS.map(k => [k, false]));
    const effectiveUpdateBody = updateBody || { tools_enabled: allNineDisabled };

    const makeEl = (onClick) => ({
        async scrollIntoViewIfNeeded() {},
        async boundingBox() { return { x: 100, y: 200, width: 40, height: 22 }; },
        async click() { if (onClick) onClick(); },
        asElement() { return this; }
    });

    return {
        _humanizeCursorMode: false,
        getStats: () => ({ ariaChecked, menuOpen, switchClickCount, escapeCount }),
        url: () => 'https://chat.qwen.ai/',
        isClosed: () => false,
        keyboard: {
            async press(key) {
                if (key === 'Escape') {
                    escapeCount += 1;
                    menuOpen = false;
                }
            }
        },
        async evaluate() {
            return null;
        },
        waitForResponse(predicate, { timeout = 1000 } = {}) {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`Timeout ${timeout}ms`)), Math.min(timeout, 300));
                pendingRespResolve = async () => {
                    if (!triggerSettingsResponse) return;
                    const mockResp = {
                        url: () => 'https://chat.qwen.ai/api/v2/users/user/settings/update',
                        status: () => updateStatus,
                        request: () => ({
                            method: () => 'POST',
                            postDataJSON: () => effectiveUpdateBody
                        }),
                        json: async () => updateRespJson
                    };
                    if (await predicate(mockResp)) {
                        clearTimeout(timer);
                        resolve(mockResp);
                    }
                };
            });
        },
        locator(sel) {
            if (sel.includes('mode-select-open')) {
                return {
                    first() {
                        return {
                            async count() { return 1; },
                            async elementHandle() { return makeEl(() => { menuOpen = true; }); }
                        };
                    }
                };
            }
            if (sel.includes('role="switch"')) {
                return {
                    first() {
                        return {
                            async count() { return menuOpen ? 1 : 0; },
                            async getAttribute(attr) {
                                if (attr === 'aria-checked') return ariaChecked;
                                if (attr === 'aria-disabled') return disabled ? 'true' : null;
                                if (attr === 'disabled') return disabled ? '' : null;
                                return null;
                            },
                            async isDisabled() { return disabled; },
                            async elementHandle() {
                                return makeEl(() => {
                                    switchClickCount += 1;
                                    if (flipCheckedOnClick && updateStatus >= 200 && updateStatus < 300) {
                                        ariaChecked = ariaChecked === 'true' ? 'false' : 'true';
                                    }
                                    if (pendingRespResolve) {
                                        setTimeout(() => pendingRespResolve(), 10);
                                    }
                                });
                            }
                        };
                    }
                };
            }
            return { async count() { return 0; }, first() { return { async count() { return 0; } }; } };
        }
    };
}

test('13. ensureQwenToolsDisabled：已关闭幂等、开启态点击关闭并校验 9 项全 false、设置失败/部分未关闭 fail-closed 阻断', async () => {
    // 13a. 幂等：aria-checked="false" 时不点击开关、不发设置请求
    const pAlreadyOff = createToolsSwitchMockPage({ initialChecked: 'false' });
    const rOff = await ensureQwenToolsDisabled(pAlreadyOff, { settingsTimeoutMs: 200 });
    assert.equal(rOff.ok, true);
    assert.equal(rOff.alreadyDisabled, true);
    assert.equal(pAlreadyOff.getStats().switchClickCount, 0);
    assert.equal(pAlreadyOff.getStats().menuOpen, false);

    // 13b. 开启态：点击关闭 -> 校验 settings/update 200 且 9 项全 false -> 校验 aria-checked="false" -> 收起菜单
    const pOn = createToolsSwitchMockPage({ initialChecked: 'true' });
    const rOn = await ensureQwenToolsDisabled(pOn, { settingsTimeoutMs: 500 });
    assert.equal(rOn.ok, true);
    assert.equal(rOn.updated, true);
    assert.equal(pOn.getStats().switchClickCount, 1);
    assert.equal(pOn.getStats().ariaChecked, 'false');
    assert.equal(pOn.getStats().menuOpen, false);

    // 13c. 访客禁用态（disabled=true）安全放行，不点击
    const pGuest = createToolsSwitchMockPage({ initialChecked: 'true', disabled: true });
    const rGuest = await ensureQwenToolsDisabled(pGuest, { settingsTimeoutMs: 200 });
    assert.equal(rGuest.ok, true);
    assert.equal(rGuest.guestDisabled, true);
    assert.equal(pGuest.getStats().switchClickCount, 0);

    // 13d. 设置更新返回 HTTP 500 -> 阻断失败
    const p500 = createToolsSwitchMockPage({ initialChecked: 'true', updateStatus: 500 });
    const r500 = await ensureQwenToolsDisabled(p500, { settingsTimeoutMs: 400 });
    assert.equal(r500.ok, false);
    assert.ok(r500.error.includes('500'));

    // 13e. 页面提交的 tools_enabled 仍有 web_search=true -> 阻断失败
    const partialBody = {
        tools_enabled: {
            ...Object.fromEntries(QWEN_KNOWN_NATIVE_TOOL_KEYS.map(k => [k, false])),
            web_search: true
        }
    };
    const pPartial = createToolsSwitchMockPage({ initialChecked: 'true', updateBody: partialBody });
    const rPartial = await ensureQwenToolsDisabled(pPartial, { settingsTimeoutMs: 400 });
    assert.equal(rPartial.ok, false);
    assert.ok(rPartial.error.includes('web_search'));

    // 13f. 超时未收到 settings/update 响应 -> 阻断失败
    const pTimeout = createToolsSwitchMockPage({ initialChecked: 'true', triggerSettingsResponse: false });
    const rTimeout = await ensureQwenToolsDisabled(pTimeout, { settingsTimeoutMs: 150 });
    assert.equal(rTimeout.ok, false);
    assert.ok(rTimeout.error.includes('未收到设置更新确认'));

    // 直接测试 verifyQwenToolsUpdatePayload 边界
    assert.equal(verifyQwenToolsUpdatePayload(partialBody).ok, false);
    assert.equal(
        verifyQwenToolsUpdatePayload({ tools_enabled: Object.fromEntries(QWEN_KNOWN_NATIVE_TOOL_KEYS.map(k => [k, false])) }).ok,
        true
    );
});

test('14. 真实脱敏 Fast/Thinking Payload 强制禁搜（即使 UI 关工具仍带 auto_search:true）、普通文本请求强制禁搜与 route fail-closed', async () => {
    // 14a. 精确 URL 匹配（仅官方 origin + 聊天 pathname，允许 query）
    assert.equal(isQwenChatCompletionUrl('https://chat.qwen.ai/api/v2/chat/completions?chat_id=abc'), true);
    assert.equal(isQwenChatCompletionUrl('https://chat.qwen.ai/api/chat/completions'), true);
    assert.equal(isQwenChatCompletionUrl('https://evil.example/api/v2/chat/completions?chat_id=abc'), false);
    assert.equal(isQwenChatCompletionUrl('https://chat.qwen.ai/api/v2/models'), false);

    // 14b. 真实脱敏 fixture：UI 已关「工具」开关，前端原始请求体仍带 auto_search: true
    const realThinkingFixture = {
        stream: true,
        version: '2.1',
        incremental_output: true,
        chat_id: 'dry-run-chat-id',
        chat_mode: 'normal',
        model: 'qwen3.7-plus',
        messages: [
            {
                role: 'user',
                content: '=== 系统指令 ===\n<tool_call>\n<name>get_news</name>\n</tool_call>',
                models: ['qwen3.7-plus'],
                chat_type: 't2t',
                sub_chat_type: 't2t',
                feature_config: {
                    thinking_enabled: true,
                    output_schema: 'phase',
                    research_mode: 'normal',
                    auto_thinking: true,
                    thinking_mode: 'Thinking',
                    thinking_format: 'summary',
                    auto_search: true
                },
                extra: { meta: { subChatType: 'search' } }
            }
        ]
    };

    // 不传 disableWebTools（模拟普通文本请求/客户端把工具写在 system prompt 中），依然默认强制禁搜并同步 Fast 模式！
    const fastOut = rewriteQwenRequestPayload(realThinkingFixture, {
        codeName: 'qwen4-max',
        thinking: false
    });
    assert.equal(fastOut.modified, true);
    assert.equal(fastOut.payload.model, 'qwen4-max');
    assert.deepEqual(fastOut.payload.messages[0].models, ['qwen4-max']);
    assert.equal(fastOut.payload.messages[0].feature_config.thinking_enabled, false);
    assert.equal(fastOut.payload.messages[0].feature_config.thinking_mode, 'Fast');
    assert.equal(fastOut.payload.messages[0].feature_config.auto_thinking, false);
    assert.equal(fastOut.payload.messages[0].feature_config.auto_search, false);
    assert.equal(fastOut.payload.messages[0].feature_config.output_schema, 'phase');
    assert.equal(fastOut.payload.messages[0].extra.meta.subChatType, 't2t');
    assert.equal(fastOut.payload.messages[0].content, realThinkingFixture.messages[0].content);
    assert.equal(verifyQwenRequestSafeForSend(fastOut.payload).ok, true);

    // 同步 Thinking 模式（即使前端原先为 Fast + auto_search: true）
    const realFastFixture = structuredClone(realThinkingFixture);
    realFastFixture.messages[0].feature_config.thinking_enabled = false;
    realFastFixture.messages[0].feature_config.thinking_mode = 'Fast';
    const thinkOut = rewriteQwenRequestPayload(realFastFixture, {
        codeName: 'qwen4-max',
        thinking: true
    });
    assert.equal(thinkOut.payload.messages[0].feature_config.thinking_enabled, true);
    assert.equal(thinkOut.payload.messages[0].feature_config.thinking_mode, 'Thinking');
    assert.equal(thinkOut.payload.messages[0].feature_config.auto_thinking, false);
    assert.equal(thinkOut.payload.messages[0].feature_config.auto_search, false);

    // 14c. generate() 路由拦截 fail-closed 验证：匹配到的 POST 聊天请求 JSON 损坏时必须 route.abort，绝不放行原始 auto_search:true
    const page = createMockQwenPage({
        sseResponses: []
    });
    let continuedPostData = null;
    let abortedReason = null;
    const origSend = page.locator.bind(page);
    page.locator = (sel) => {
        if (sel.includes('send-button')) {
            return {
                first() {
                    return {
                        async count() { return 1; },
                        async elementHandle() {
                            return {
                                async scrollIntoViewIfNeeded() {},
                                async boundingBox() { return { x: 100, y: 100, width: 40, height: 40 }; },
                                asElement() { return this; },
                                async click() {
                                    // 触发刚注册的 routeHandler，模拟一个无法解析为 JSON 的 POST 请求
                                    const reg = page.routeCalls[0];
                                    assert.ok(reg && reg.matcher('https://chat.qwen.ai/api/v2/chat/completions?chat_id=bad'));
                                    await reg.handler({
                                        request: () => ({
                                            method: () => 'POST',
                                            postDataJSON: () => { throw new SyntaxError('Unexpected token'); }
                                        }),
                                        continue: async (opts) => { continuedPostData = opts || 'RAW'; },
                                        abort: async (code) => { abortedReason = code || 'failed'; }
                                    });
                                }
                            };
                        }
                    };
                }
            };
        }
        return origSend(sel);
    };

    const abortRes = await manifest.generate(
        { page, config: { backend: { pool: { waitTimeout: 500 } } } },
        '普通提问（未带 meta.disableWebTools）',
        [],
        'qwen3.7-plus',
        { skipDomFallbackDelay: true }
    );
    assert.equal(continuedPostData, null, '损坏的聊天请求不得 fail-open 放行');
    assert.equal(abortedReason, 'failed');
    assert.equal(abortRes.retryable, false);
    assert.ok(abortRes.error.includes('强制禁搜拦截阶段已安全中止'));
    assert.equal(page.unrouteCalls.length, 1);
    assert.equal(page.unrouteCalls[0].handler, page.routeCalls[0].handler);
});

// ==================== 新增：可见触发器轮询、短超时点击回退与阶段错误测试 ====================

test('15. 模型触发器延迟挂载、跳过隐藏候选、兼容中文窄屏按钮、主名归一化防误匹配与已选中免点击', async () => {
    // 15a. normalizeModelLabel：支持前缀、换行、角标，且严防 Qwen3.8-Max 误命中 Qwen4-Max
    assert.equal(normalizeModelLabel('Qwen4-Max'), 'qwen4-max');
    assert.equal(normalizeModelLabel('模型 Qwen4-Max'), 'qwen4-max');
    assert.equal(normalizeModelLabel('模型\nQwen4-Max'), 'qwen4-max');
    assert.equal(normalizeModelLabel('Select Model: Qwen4-Max'), 'qwen4-max');
    assert.equal(normalizeModelLabel('Qwen4-Max\nNew'), 'qwen4-max');
    assert.equal(normalizeModelLabel('Qwen4-Max Beta ▾'), 'qwen4-max');
    assert.equal(normalizeModelLabel('Qwen3.8-Max'), 'qwen3.8-max');
    assert.notEqual(normalizeModelLabel('Qwen3.8-Max'), normalizeModelLabel('Qwen4-Max'));

    // 15b. 第 1 个 .wms-trigger 隐藏（0x0），第 2 个延迟 2 轮后出现为中文窄屏 button[aria-label*="模型"]
    let pollRound = 0;
    let triggerClicked = 0;
    const delayedPage = {
        _humanizeCursorMode: false,
        keyboard: { async press() {} },
        locator(sel) {
            if (sel.includes('wms-trigger')) {
                // 始终返回 2 个候选：第 0 个隐藏，第 1 个 0x0 不可点
                const hiddenNodes = [
                    {
                        async isVisible() { return false; },
                        async boundingBox() { return null; },
                        async innerText() { return 'Hidden-Model'; }
                    },
                    {
                        async isVisible() { return true; },
                        async boundingBox() { return { x: 0, y: 0, width: 0, height: 0 }; },
                        async innerText() { return 'ZeroBox-Model'; }
                    }
                ];
                return {
                    async count() { return hiddenNodes.length; },
                    nth(i) { return hiddenNodes[i]; }
                };
            }
            if (sel === 'button[aria-label*="模型"]') {
                pollRound += 1;
                const ready = pollRound >= 2;
                return {
                    async count() { return ready ? 1 : 0; },
                    nth() {
                        return {
                            async isVisible() { return ready; },
                            async boundingBox() { return ready ? { x: 20, y: 12, width: 140, height: 32 } : null; },
                            async innerText() { return '模型 Qwen4-Max\nNew'; },
                            async getAttribute(name) { return name === 'aria-label' ? '模型 Qwen4-Max' : null; },
                            async click() { triggerClicked += 1; }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; } };
        }
    };

    const foundTrigger = await waitForVisibleQwenModelTrigger(delayedPage, 1200);
    assert.ok(foundTrigger, '应在轮询窗口内跳过隐藏节点并命中延迟出现的中文窄屏触发器');
    assert.equal(await isQwenModelTriggerMatched(foundTrigger, ['Qwen4-Max', 'qwen4-max']), true);
    assert.equal(await isQwenModelTriggerMatched(foundTrigger, ['Qwen3.8-Max', 'qwen3.8-max']), false);

    // 15c. selectQwenModel 识别到当前已选中（含"模型"前缀与角标）时直接成功，绝不重复点击
    const resAlready = await selectQwenModel(
        delayedPage,
        { id: 'qwen4-max-thinking', codeName: 'qwen4-max', displayName: 'Qwen4-Max', thinking: true },
        { modelTriggerTimeoutMs: 1000, controlClickTimeoutMs: 500 }
    );
    assert.equal(resAlready.ok, true);
    assert.equal(triggerClicked, 0);

    // 15d. 超时仍无可见触发器 -> 返回明确阶段错误，不卡死 25s
    const emptyPage = {
        keyboard: { async press() {} },
        locator() { return { async count() { return 0; }, nth() { return null; } }; }
    };
    const resMissingTrigger = await selectQwenModel(
        emptyPage,
        { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max' },
        { modelTriggerTimeoutMs: 120, controlClickTimeoutMs: 200 }
    );
    assert.equal(resMissingTrigger.ok, false);
    assert.ok(resMissingTrigger.error.includes('定位模型选择器'));
});

test('16. clickQwenControl 在 safeClick CLICK_TIMEOUT 时自动回退原生 click / 可见 DOM click，且选模阶段报错清晰', async () => {
    // 16a. safeClick 抛出 CLICK_TIMEOUT -> 回退 Playwright 原生 locator.click({ force: true }) 并成功切换模型
    let currentLabel = 'Qwen3.7-Plus';
    let menuOpen = false;
    let nativeTriggerClickCount = 0;
    let nativeOptionClickCount = 0;

    const fallbackPage = {
        _humanizeCursorMode: false,
        keyboard: { async press() { menuOpen = false; } },
        locator(sel) {
            if (sel === 'div.wms-trigger[role="button"]') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 100, y: 16, width: 120, height: 32 }; },
                            async innerText() { return currentLabel; },
                            // 模拟 safeClick 调用 elementHandle().click() 抛出 CLICK_TIMEOUT
                            async elementHandle() {
                                return {
                                    async scrollIntoViewIfNeeded() {},
                                    async boundingBox() { return { x: 100, y: 16, width: 120, height: 32 }; },
                                    async click() { throw new Error('CLICK_TIMEOUT'); },
                                    asElement() { return this; }
                                };
                            },
                            // 原生 locator.click({ force: true }) 成功展开菜单
                            async click(opts) {
                                assert.equal(opts.force, true);
                                nativeTriggerClickCount += 1;
                                menuOpen = true;
                            }
                        };
                    }
                };
            }
            if (sel.includes('wms-list__item')) {
                const items = menuOpen ? ['Qwen3.7-Plus', 'Qwen4-Max', 'Qwen3.8-Max'] : [];
                return {
                    async count() { return items.length; },
                    nth(idx) {
                        const name = items[idx];
                        return {
                            async isVisible() { return menuOpen; },
                            async boundingBox() { return menuOpen ? { x: 100, y: 80 + idx * 40, width: 200, height: 36 } : null; },
                            async innerText() { return name; },
                            async elementHandle() {
                                return {
                                    async scrollIntoViewIfNeeded() {},
                                    async boundingBox() { return { x: 100, y: 80, width: 200, height: 36 }; },
                                    async click() { throw new Error('CLICK_TIMEOUT'); },
                                    asElement() { return this; }
                                };
                            },
                            async click(opts) {
                                assert.equal(opts.force, true);
                                nativeOptionClickCount += 1;
                                currentLabel = name;
                                menuOpen = false;
                            }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
        }
    };

    const resFallback = await selectQwenModel(
        fallbackPage,
        { id: 'qwen4-max-thinking', codeName: 'qwen4-max', displayName: 'Qwen4-Max', thinking: true },
        { modelTriggerTimeoutMs: 500, controlClickTimeoutMs: 400 }
    );
    assert.equal(resFallback.ok, true);
    assert.equal(currentLabel, 'Qwen4-Max');
    assert.equal(nativeTriggerClickCount, 1);
    assert.equal(nativeOptionClickCount, 1);

    // 16b. safeClick 与原生 click 均失败 -> 对确认可见元素执行 DOM click() 回退
    let domClicked = false;
    const domFallbackLoc = {
        async isVisible() { return true; },
        async boundingBox() { return { x: 10, y: 10, width: 50, height: 24 }; },
        async elementHandle() { throw new Error('CLICK_TIMEOUT'); },
        async click() { throw new Error('intercepted'); },
        async evaluate(fn) {
            fn({ click() { domClicked = true; } });
        }
    };
    const domRes = await clickQwenControl(fallbackPage, domFallbackLoc, { stage: '点击测试控件', timeout: 200 });
    assert.equal(domRes.method, 'domClick');
    assert.equal(domClicked, true);

    // 16c. 隐藏元素绝不执行盲目 DOM click，且报错必须包含阶段名
    const hiddenFailLoc = {
        async isVisible() { return false; },
        async boundingBox() { return null; },
        async elementHandle() { throw new Error('detached'); },
        async click() { throw new Error('not visible'); }
    };
    await assert.rejects(
        () => clickQwenControl(fallbackPage, hiddenFailLoc, { stage: '打开模型下拉菜单', timeout: 200 }),
        (err) => err.message.includes('[打开模型下拉菜单]') && err.message.includes('element_not_visible')
    );

    // 16d. 二级菜单已展开时不二次点击 .wms-more-entry（直接从二级菜单选中 qwen3.5-omni-plus 并自动收起弹窗）
    let secLabel = 'Qwen3.7-Plus';
    let secOpen = true;
    let moreClickCount = 0;
    const alreadyExpandedSecPage = {
        _humanizeCursorMode: false,
        keyboard: { async press(key) { if (key === 'Escape') secOpen = false; } },
        locator(sel) {
            if (sel === 'div.wms-trigger[role="button"]') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 10, y: 10, width: 100, height: 30 }; },
                            async innerText() { return secLabel; },
                            async click() {}
                        };
                    }
                };
            }
            if (sel === '.wms-more-entry') {
                return {
                    first() {
                        return {
                            async count() { return secOpen ? 1 : 0; },
                            async isVisible() { return secOpen; },
                            async click() { moreClickCount += 1; }
                        };
                    }
                };
            }
            if (sel === '.wms-popup--secondary') {
                return {
                    async count() { return secOpen ? 1 : 0; },
                    nth() {
                        return {
                            async isVisible() { return secOpen; },
                            async boundingBox() { return secOpen ? { x: 430, y: 50, width: 320, height: 220 } : null; }
                        };
                    },
                    first() {
                        return {
                            async count() { return secOpen ? 1 : 0; },
                            async isVisible() { return secOpen; }
                        };
                    }
                };
            }
            if (sel.includes('.wms-popup--secondary') && sel.includes('wms-list__item')) {
                return {
                    async count() { return secOpen ? 1 : 0; },
                    nth() {
                        return {
                            async isVisible() { return secOpen; },
                            async innerText() { return 'Qwen3.5-Omni-Plus'; },
                            async click() {
                                secLabel = 'Qwen3.5-Omni-Plus';
                                secOpen = false;
                            }
                        };
                    }
                };
            }
            if (sel.includes('wms-list__item')) {
                return {
                    async count() { return secOpen ? 1 : 0; },
                    nth() {
                        return {
                            async isVisible() { return secOpen; },
                            async innerText() { return 'Qwen3.7-Plus'; }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
        }
    };
    const resSec = await selectQwenModel(
        alreadyExpandedSecPage,
        { id: 'qwen3.5-omni-plus', codeName: 'qwen3.5-omni-plus', displayName: 'Qwen3.5-Omni-Plus', thinking: false },
        { modelTriggerTimeoutMs: 400, controlClickTimeoutMs: 300 }
    );
    assert.equal(resSec.ok, true);
    assert.equal(secLabel, 'Qwen3.5-Omni-Plus');
    assert.equal(secOpen, false);
    assert.equal(moreClickCount, 0, '二级菜单已可见时不得再次点击 .wms-more-entry 导致收起');
});

test('17. 思考模式与工具总开关均采用短超时原生点击回退，且开关点击/校验失败时严禁发送聊天请求', async () => {
    // 17a. 思考模式：跳过隐藏 selector，safeClick 失败后回退原生 click 完成 Fast -> Thinking 切换
    let thinkingMode = 'Fast';
    let menuOpened = false;
    let nativeItemClicks = 0;
    const thinkingPage = {
        _humanizeCursorMode: false,
        keyboard: { async press() { menuOpened = false; } },
        locator(sel) {
            if (sel === '.qwen-thinking-selector') {
                const items = [
                    {
                        async isVisible() { return false; },
                        async boundingBox() { return null; }
                    },
                    {
                        async isVisible() { return true; },
                        async boundingBox() { return { x: 400, y: 500, width: 80, height: 32 }; },
                        async getAttribute(k) { return k === 'data-mode' ? thinkingMode : null; },
                        locator() {
                            return {
                                first() {
                                    return {
                                        async count() { return 1; },
                                        async elementHandle() { throw new Error('CLICK_TIMEOUT'); },
                                        async click(opts) {
                                            assert.equal(opts.force, true);
                                            menuOpened = true;
                                        }
                                    };
                                }
                            };
                        }
                    }
                ];
                return {
                    async count() { return items.length; },
                    nth(i) { return items[i]; }
                };
            }
            if (sel.includes('qwen-chat-v2-dropdown-menu-item')) {
                return {
                    filter() {
                        return {
                            first() {
                                return {
                                    async count() { return menuOpened ? 1 : 0; },
                                    async isVisible() { return menuOpened; },
                                    async elementHandle() { throw new Error('CLICK_TIMEOUT'); },
                                    async click() {
                                        nativeItemClicks += 1;
                                        thinkingMode = 'Thinking';
                                        menuOpened = false;
                                    }
                                };
                            }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; } };
        }
    };
    await configureQwenThinkingMode(thinkingPage, true, { controlClickTimeoutMs: 300 });
    assert.equal(thinkingMode, 'Thinking');
    assert.equal(nativeItemClicks, 1);

    // 17b. 工具总开关：safeClick 失败 -> 原生 click 回退成功触发 settings/update 且 aria-checked 变为 false
    let ariaChecked = 'true';
    let modeOpen = false;
    let pendingResp = null;
    const allDisabled = Object.fromEntries(QWEN_KNOWN_NATIVE_TOOL_KEYS.map(k => [k, false]));
    const toolsFallbackPage = {
        _humanizeCursorMode: false,
        url: () => 'https://chat.qwen.ai/',
        isClosed: () => false,
        keyboard: { async press() { modeOpen = false; } },
        async evaluate() { return null; },
        waitForResponse(predicate, { timeout = 500 } = {}) {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`Timeout ${timeout}ms`)), Math.min(timeout, 300));
                pendingResp = async () => {
                    const resp = {
                        url: () => 'https://chat.qwen.ai/api/v2/users/user/settings/update',
                        status: () => 200,
                        request: () => ({ method: () => 'POST', postDataJSON: () => ({ tools_enabled: allDisabled }) }),
                        json: async () => ({ success: true })
                    };
                    if (await predicate(resp)) {
                        clearTimeout(timer);
                        resolve(resp);
                    }
                };
            });
        },
        locator(sel) {
            if (sel === '.mode-select-open') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 20, y: 500, width: 32, height: 32 }; },
                            async elementHandle() { throw new Error('CLICK_TIMEOUT'); },
                            async click() { modeOpen = true; }
                        };
                    }
                };
            }
            if (sel.includes('role="switch"')) {
                return {
                    first() {
                        return {
                            async count() { return modeOpen ? 1 : 0; },
                            async getAttribute(k) { return k === 'aria-checked' ? ariaChecked : null; },
                            async isDisabled() { return false; },
                            async elementHandle() { throw new Error('CLICK_TIMEOUT'); },
                            async click() {
                                ariaChecked = 'false';
                                if (pendingResp) setTimeout(() => pendingResp(), 10);
                            }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
        }
    };
    const rTools = await ensureQwenToolsDisabled(toolsFallbackPage, { controlClickTimeoutMs: 300, settingsTimeoutMs: 400 });
    assert.equal(rTools.ok, true);
    assert.equal(rTools.updated, true);
    assert.equal(ariaChecked, 'false');

    // 17c. 工具开关无法关闭（点击和校验失败）时，generate() 必须直接中止，绝不点击发送按钮
    let sendClicked = false;
    const blockedSendPage = createMockQwenPage({ sseResponses: [] });
    const baseLocator = blockedSendPage.locator.bind(blockedSendPage);
    blockedSendPage.locator = (sel) => {
        if (sel === '.mode-select-open') {
            return {
                async count() { return 1; },
                nth() {
                    return {
                        async isVisible() { return true; },
                        async boundingBox() { return { x: 20, y: 500, width: 32, height: 32 }; },
                        async click() {}
                    };
                }
            };
        }
        if (sel.includes('role="switch"')) {
            return {
                first() {
                    return {
                        async count() { return 1; },
                        async getAttribute(k) { return k === 'aria-checked' ? 'true' : null; },
                        async isDisabled() { return false; },
                        async isVisible() { return false; },
                        async boundingBox() { return null; },
                        async elementHandle() { throw new Error('CLICK_TIMEOUT'); },
                        async click() { throw new Error('not interactable'); }
                    };
                }
            };
        }
        if (sel.includes('send-button')) {
            return {
                first() {
                    return {
                        async count() { return 1; },
                        async elementHandle() {
                            return {
                                async scrollIntoViewIfNeeded() {},
                                async boundingBox() { return { x: 1, y: 1, width: 20, height: 20 }; },
                                async click() { sendClicked = true; },
                                asElement() { return this; }
                            };
                        }
                    };
                }
            };
        }
        return baseLocator(sel);
    };
    const blockedRes = await manifest.generate(
        { page: blockedSendPage, config: {} },
        '不应被发出的消息',
        [],
        'qwen3.7-plus',
        { controlClickTimeoutMs: 200, settingsTimeoutMs: 200 }
    );
    assert.equal(sendClicked, false, '关闭工具总开关失败时绝不得发送聊天请求');
    assert.equal(blockedRes.retryable, false);
    assert.ok(blockedRes.error.includes('关闭 Qwen 工具总开关'));
});

// ==================== 新增：响应式移动选模、弹窗关闭验收、滚动容器工具开关、不扫侧边栏与精准输入发送测试 ====================

test('18. 窄屏移动端 .mms-trigger / .mms-list__item 选模、Models 复数归一化与隐藏桌面触发器跳过', async () => {
    assert.equal(normalizeModelLabel('Models Qwen4-Max'), 'qwen4-max');
    assert.equal(normalizeModelLabel('Model Qwen4-Max'), 'qwen4-max');
    assert.equal(normalizeModelLabel('Models\nQwen4-Max'), 'qwen4-max');

    let currentModel = 'Qwen3.7-Plus';
    let mmsPopupOpen = false;
    const mobilePage = {
        _humanizeCursorMode: false,
        keyboard: { async press(k) { if (k === 'Escape') mmsPopupOpen = false; } },
        locator(sel) {
            // 隐藏的桌面触发器存在但不可见
            if (sel.includes('wms-trigger')) {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return false; },
                            async boundingBox() { return null; },
                            async innerText() { return 'Hidden-Desktop'; }
                        };
                    }
                };
            }
            if (sel === 'div.mms-trigger[role="button"]') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 16, y: 84, width: 125, height: 24 }; },
                            async innerText() { return currentModel; },
                            async getAttribute(k) { return k === 'aria-label' ? `Models ${currentModel}` : null; },
                            async elementHandle() {
                                return {
                                    asElement() { return this; },
                                    async boundingBox() { return { x: 16, y: 84, width: 125, height: 24 }; },
                                    async click() { mmsPopupOpen = !mmsPopupOpen; }
                                };
                            }
                        };
                    }
                };
            }
            if (sel === '.mms-popup') {
                return {
                    async count() { return mmsPopupOpen ? 1 : 0; },
                    nth() {
                        return {
                            async isVisible() { return mmsPopupOpen; },
                            async boundingBox() { return mmsPopupOpen ? { x: 0, y: 310, width: 760, height: 290 } : null; }
                        };
                    }
                };
            }
            if (sel === 'div.mms-list__item[role="option"]') {
                const items = mmsPopupOpen ? ['Qwen3.7-Plus', 'Qwen4-Max', 'Qwen3.8-Max'] : [];
                return {
                    async count() { return items.length; },
                    nth(idx) {
                        const name = items[idx];
                        return {
                            async isVisible() { return mmsPopupOpen; },
                            locator(subSel) {
                                if (subSel === '.mms-list__name-text') {
                                    return {
                                        first() {
                                            return {
                                                async count() { return 1; },
                                                async innerText() { return name; }
                                            };
                                        }
                                    };
                                }
                                return { first() { return { async count() { return 0; } }; } };
                            },
                            async innerText() { return `${name}\ndesc`; },
                            async elementHandle() {
                                return {
                                    asElement() { return this; },
                                    async boundingBox() { return { x: 20, y: 390 + idx * 60, width: 690, height: 48 }; },
                                    async click() {
                                        currentModel = name;
                                        mmsPopupOpen = false;
                                    }
                                };
                            }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
        }
    };

    const res = await selectQwenModel(
        mobilePage,
        { id: 'qwen4-max-thinking', codeName: 'qwen4-max', displayName: 'Qwen4-Max', thinking: true },
        { modelTriggerTimeoutMs: 500, controlClickTimeoutMs: 600 }
    );
    assert.equal(res.ok, true);
    assert.equal(currentModel, 'Qwen4-Max');
    assert.equal(mmsPopupOpen, false);

    // 移动布局缺少 .qwen-thinking-selector 时 configureQwenThinkingMode 安全跳过不报错
    await configureQwenThinkingMode(mobilePage, true, { controlClickTimeoutMs: 300 });
});

test('19. 已选中目标但残留模型弹窗仍打开时主动收起，无法关闭时 fail-closed 阻断继续操作', async () => {
    // 19a. 残留弹窗可通过 Escape 收起 -> 放行
    let popupOpen = true;
    let escCount = 0;
    const closablePage = {
        _humanizeCursorMode: false,
        keyboard: { async press(k) { if (k === 'Escape') { escCount += 1; popupOpen = false; } } },
        locator(sel) {
            if (sel === 'div.wms-trigger[role="button"]') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 46, y: 14, width: 145, height: 32 }; },
                            async innerText() { return 'Qwen4-Max'; }
                        };
                    }
                };
            }
            if (sel === '.wms-popup') {
                return {
                    async count() { return popupOpen ? 1 : 0; },
                    nth() {
                        return {
                            async isVisible() { return popupOpen; },
                            async boundingBox() { return popupOpen ? { x: 46, y: 50, width: 380, height: 320 } : null; }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
        }
    };
    const rClosed = await selectQwenModel(closablePage, { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max' });
    assert.equal(rClosed.ok, true);
    assert.equal(popupOpen, false);
    assert.ok(escCount >= 1);

    // 19b. 残留弹窗拒绝关闭（Escape 和点触发器均无效） -> fail-closed 报错
    const stuckPage = {
        _humanizeCursorMode: false,
        keyboard: { async press() {} },
        locator(sel) {
            if (sel === 'div.wms-trigger[role="button"]') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 46, y: 14, width: 145, height: 32 }; },
                            async innerText() { return 'Qwen4-Max'; },
                            async elementHandle() {
                                return {
                                    asElement() { return this; },
                                    async boundingBox() { return { x: 46, y: 14, width: 145, height: 32 }; },
                                    async click() {}
                                };
                            }
                        };
                    }
                };
            }
            if (sel === '.wms-popup') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 46, y: 50, width: 380, height: 320 }; }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
        }
    };
    const rStuck = await selectQwenModel(stuckPage, { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max' });
    assert.equal(rStuck.ok, false);
    assert.ok(rStuck.error.includes('关闭模型下拉菜单'));
    assert.equal((await closeQwenModelMenus(stuckPage)).closed, false);
});

test('20. configureQwenWebTools 兼容英文 Select Mode、绝不调用整页 disableWebToolToggles 误点侧边栏', async () => {
    let sidebarSearchClicked = false;
    let modeMenuOpen = false;

    const page = {
        _humanizeCursorMode: false,
        url: () => 'https://chat.qwen.ai/',
        isClosed: () => false,
        keyboard: { async press(k) { if (k === 'Escape') modeMenuOpen = false; } },
        locator(sel) {
            if (sel === 'body') {
                sidebarSearchClicked = true; // 绝不应扫描 body 执行通用 disableWebToolToggles
                return { locator() { return { async count() { return 0; } }; } };
            }
            if (sel === '[aria-label="Select Mode" i]') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 183, y: 262, width: 32, height: 32 }; },
                            async elementHandle() {
                                return {
                                    asElement() { return this; },
                                    async boundingBox() { return { x: 183, y: 262, width: 32, height: 32 }; },
                                    async click() { modeMenuOpen = true; }
                                };
                            }
                        };
                    }
                };
            }
            if (sel.includes('role="switch"')) {
                return {
                    first() {
                        return {
                            async count() { return modeMenuOpen ? 1 : 0; },
                            async isVisible() { return modeMenuOpen; },
                            async getAttribute(k) { return k === 'aria-checked' ? 'false' : null; },
                            async isDisabled() { return false; }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
        }
    };

    const res = await configureQwenWebTools(page, { disableWebTools: true }, { controlClickTimeoutMs: 500 });
    assert.equal(res.ok, true);
    assert.equal(sidebarSearchClicked, false, 'Qwen 不得扫描整页 body 执行通用 disableWebToolToggles');
    assert.equal(modeMenuOpen, false);
});

test('21. 输入框排除隐藏/侧边栏搜索框、弹窗遮挡禁止发送、发送按钮先禁用后启用且至多发送一次', async () => {
    // 21a. resolveQwenMessageInput 跳过隐藏与侧边栏 textarea，精确命中可见聊天输入框
    const hiddenTextarea = {
        async isVisible() { return false; },
        async boundingBox() { return null; }
    };
    const sidebarTextarea = {
        async isVisible() { return true; },
        async boundingBox() { return { x: 10, y: 80, width: 200, height: 30 }; },
        async evaluate() { return { valid: false }; }
    };
    const realChatTextarea = {
        _id: 'real-chat-ta',
        async isVisible() { return true; },
        async boundingBox() { return { x: 311, y: 302, width: 570, height: 32 }; },
        async evaluate() { return { valid: true }; }
    };

    const inputFilterPage = {
        authState: { isHandlingAuth: false },
        locator(sel) {
            if (sel === 'textarea.message-input-textarea') {
                const list = [hiddenTextarea, sidebarTextarea, realChatTextarea];
                return { async count() { return list.length; }, nth(i) { return list[i]; } };
            }
            return { async count() { return 0; }, nth() { return null; } };
        }
    };
    const resolved = await resolveQwenMessageInput(inputFilterPage, { timeout: 300 });
    assert.equal(resolved._id, 'real-chat-ta');

    // 21b. 弹窗遮挡输入框时 focusQwenMessageInput 直接拒绝，不写入内容
    const occludedInputPage = {
        _humanizeCursorMode: false,
        authState: { isHandlingAuth: false },
        keyboard: { async press() {} },
        locator(sel) {
            if (sel === '.wms-popup') {
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 46, y: 50, width: 380, height: 350 }; }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; } };
        }
    };
    const focusRes = await focusQwenMessageInput(occludedInputPage, 'hello', { inputTimeoutMs: 200 });
    assert.equal(focusRes.ok, false);
    assert.ok(focusRes.error.includes('遮挡输入框'));

    // 21c. resolveQwenSendButton 等待初始 disabled 发送按钮变为可用后才返回
    let polls = 0;
    const delayedSendPage = {
        locator(sel) {
            if (sel === 'button.send-button') {
                polls += 1;
                const enabled = polls >= 3;
                return {
                    async count() { return 1; },
                    nth() {
                        return {
                            _enabled: enabled,
                            async isVisible() { return true; },
                            async boundingBox() { return { x: 885, y: 336, width: 32, height: 32 }; },
                            async isDisabled() { return !enabled; },
                            async getAttribute(k) { return k === 'disabled' && !enabled ? '' : null; }
                        };
                    }
                };
            }
            return { async count() { return 0; }, nth() { return null; } };
        }
    };
    const sendBtn = await resolveQwenSendButton(delayedSendPage, { timeout: 1200 });
    assert.ok(sendBtn && sendBtn._enabled === true);
    assert.ok(polls >= 3);
});

test('22. Qwen 连续切模后自动重置 cursor 状态并保持第二轮完整拟人鼠标轨迹与无 NaN', async () => {
    const { getPageInteractionSnapshot } = await import('../src/backend/engine/utils.js');
    let currentModel = 'Qwen3.7-Plus';
    let menuOpen = false;
    const moves = [];
    const clicks = [];

    const makeBox = (x, y, width = 140, height = 34) => ({ x, y, width, height });
    const makeLoc = ({ visible = () => true, text = () => '', box = () => makeBox(200, 100), onClick = () => {} }) => {
        const loc = {
            count: async () => (visible() ? 1 : 0),
            nth: () => loc,
            first: () => loc,
            isVisible: async () => Boolean(visible()),
            boundingBox: async () => (visible() ? box() : null),
            innerText: async () => text(),
            getAttribute: async () => null,
            elementHandle: async () => {
                const b = box();
                return {
                    boundingBox: async () => (visible() ? b : null),
                    evaluate: async () => ({ x: b.x, y: b.y, width: b.width, height: b.height, ok: true })
                };
            },
            locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }), nth: () => ({ count: async () => 0 }) }),
            evaluate: async () => ({ inView: true, occluded: false }),
            click: async () => onClick()
        };
        return loc;
    };

    const page = {
        _humanizeCursorMode: true,
        isClosed: () => false,
        viewportSize: () => ({ width: 1280, height: 720 }),
        cursor: { getLocation: () => ({ x: NaN, y: Infinity }) },
        mouse: {
            async move(x, y) { moves.push({ x, y }); },
            async click(x, y) {
                clicks.push({ x, y });
                if (y < 140) {
                    menuOpen = !menuOpen;
                } else if (menuOpen && y < 230) {
                    currentModel = 'Qwen4-Max';
                    menuOpen = false;
                } else if (menuOpen) {
                    currentModel = 'Qwen3.8-Max';
                    menuOpen = false;
                }
            }
        },
        keyboard: { press: async (k) => { if (k === 'Escape') menuOpen = false; } },
        evaluate: async () => ({ width: 1280, height: 720, safeWidth: 1260, safeHeight: 720 }),
        locator: (sel) => {
            if (sel.includes('wms-trigger')) {
                return makeLoc({ text: () => currentModel, box: () => makeBox(120, 80) });
            }
            if (sel === '.wms-popup') {
                return makeLoc({ visible: () => menuOpen, box: () => makeBox(120, 130, 240, 200) });
            }
            if (sel === 'div.wms-list__item[role="option"]') {
                const items = menuOpen ? [
                    makeLoc({ text: () => 'Qwen4-Max', box: () => makeBox(130, 160, 200, 40) }),
                    makeLoc({ text: () => 'Qwen3.8-Max', box: () => makeBox(130, 250, 200, 40) })
                ] : [];
                return { count: async () => items.length, nth: (i) => items[i], first: () => items[0] };
            }
            return { count: async () => 0, nth: () => makeLoc({ visible: () => false }), first: () => makeLoc({ visible: () => false }) };
        }
    };

    const r1 = await selectQwenModel(page, { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max' }, { controlClickTimeoutMs: 4000 });
    assert.equal(r1.ok, true, `第一轮切模应成功: ${r1.error}`);
    const snap1 = getPageInteractionSnapshot(page);
    assert.ok(snap1 && snap1.generation >= 1, '切模后必须递增 generation 重置 cursor 状态');
    const movesAfterR1 = moves.length;

    const r2 = await selectQwenModel(page, { id: 'qwen3.8-max', codeName: 'qwen3.8-max', displayName: 'Qwen3.8-Max' }, { controlClickTimeoutMs: 4000 });
    assert.equal(r2.ok, true, `第二轮切模应成功: ${r2.error}`);
    const snap2 = getPageInteractionSnapshot(page);
    assert.ok(snap2 && snap2.generation > snap1.generation, '第二轮切模后 generation 必须再次递增');
    assert.ok(moves.length - movesAfterR1 >= 10, `第二轮切模必须继续产生完整拟人轨迹，实际 ${moves.length - movesAfterR1}`);
    assert.ok(moves.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)), '两轮切模全过程不得出现 NaN 鼠标坐标');
    assert.ok(clicks.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)), '两轮点击坐标必须全部有限');
});

test('23. Qwen 响应超时自动停止生成、unroute 清理超时有界保护与 Worker 脏页自动隔离', async () => {
    const { EventEmitter } = await import('node:events');
    const { isPageInteractionPoisoned } = await import('../src/backend/engine/utils.js');
    const { Worker } = await import('../src/backend/pool/Worker.js');

    const createTimeoutQwenPage = ({ hangUnroute = false, stopSucceeds = true } = {}) => {
        const emitter = new EventEmitter();
        const routes = [];
        let inputVal = '';
        let inputFocused = false;
        let generating = false;
        let modeMenuOpen = false;
        let stopClicks = 0;
        let closed = false;
        let ctrlDown = false;
        let selectAll = false;

        const makeLoc = ({ visible = () => true, text = () => '', attrs = () => ({}), box = () => ({ x: 200, y: 260, width: 100, height: 34 }), onClick = () => { } }) => {
            const loc = {
                count: async () => (visible() ? 1 : 0),
                nth: () => loc,
                first: () => loc,
                isVisible: async () => Boolean(visible()),
                isDisabled: async () => false,
                getAttribute: async (k) => (k in attrs() ? attrs()[k] : null),
                innerText: async () => text(),
                boundingBox: async () => (visible() ? box() : null),
                focus: async () => { inputFocused = true; },
                click: async () => { onClick(); },
                elementHandle: async () => {
                    const b = box();
                    return {
                        asElement() { return this; },
                        boundingBox: async () => (visible() ? b : null),
                        click: async () => { onClick(); },
                        focus: async () => { inputFocused = true; },
                        evaluate: async () => ({ x: b.x, y: b.y, width: b.width, height: b.height, valid: true, inView: true, occluded: false, ok: true })
                    };
                },
                evaluate: async (fn) => {
                    const src = String(fn);
                    if (src.includes('document.activeElement')) return inputFocused;
                    if (src.includes('el.value')) return inputVal;
                    if (src.includes('stop-button') && src.includes('icon-stop') && src.includes('hasStopMarker')) return generating;
                    if (src.includes('stop-button')) return !generating && inputVal.length > 0;
                    return { valid: true };
                }
            };
            return loc;
        };

        const page = {
            name: 'qwen-timeout-page',
            _humanizeCursorMode: false,
            url: () => 'https://chat.qwen.ai/',
            isClosed: () => closed,
            on: (ev, fn) => emitter.on(ev, fn),
            once: (ev, fn) => emitter.once(ev, fn),
            off: (ev, fn) => emitter.off(ev, fn),
            goto: async () => ({ status: () => 200 }),
            close: async () => { closed = true; emitter.emit('close'); },
            route: async (matcher, handler) => { routes.push({ matcher, handler }); },
            unroute: async (matcher, handler) => {
                if (hangUnroute) {
                    return await new Promise(() => { });
                }
                const idx = routes.findIndex(r => r.matcher === matcher && r.handler === handler);
                if (idx >= 0) routes.splice(idx, 1);
            },
            keyboard: {
                down: async (k) => { if (k === 'Control' || k === 'Meta') ctrlDown = true; },
                up: async (k) => { if (k === 'Control' || k === 'Meta') ctrlDown = false; },
                press: async (k) => {
                    if (k === 'Escape') { modeMenuOpen = false; return; }
                    if (ctrlDown && (k === 'A' || k === 'a')) selectAll = true;
                    else if (k === 'Backspace') { inputVal = selectAll ? '' : inputVal.slice(0, -1); selectAll = false; }
                },
                type: async (ch) => {
                    if (selectAll) { inputVal = ''; selectAll = false; }
                    inputVal += ch;
                }
            },
            evaluate: async (fn, arg) => {
                const src = String(fn);
                if (src.includes('insertText')) { inputVal = String(arg || ''); return true; }
                if (src.includes('window.innerWidth')) return { width: 1280, height: 720, safeWidth: 1260, safeHeight: 720 };
                if (src.includes('qwen-chat-message-assistant')) return { assistantTurns: [] };
                return null;
            },
            locator: (sel) => {
                if (sel.includes('mode-select-open') || sel.includes('Select Mode') || sel.includes('选择模式')) {
                    return makeLoc({
                        visible: () => true,
                        onClick: () => { modeMenuOpen = !modeMenuOpen; }
                    });
                }
                if (sel === '.qwen-chat-v2-dropdown-menu-popup') {
                    return makeLoc({ visible: () => modeMenuOpen });
                }
                if (sel.includes('ant-switch') || sel.includes('role="switch"')) {
                    return makeLoc({
                        visible: () => modeMenuOpen,
                        attrs: () => ({ 'aria-checked': 'false', role: 'switch' })
                    });
                }
                if (sel.includes('message-input-textarea') || sel === 'textarea') {
                    return makeLoc({ visible: () => true, onClick: () => { inputFocused = true; } });
                }
                if (sel.includes('button.stop-button') || sel.includes('.icon-stop')) {
                    return makeLoc({
                        visible: () => generating,
                        attrs: () => ({ class: generating ? 'stop-button' : 'send-button', 'aria-label': generating ? '停止生成' : '发送' }),
                        onClick: () => {
                            stopClicks += 1;
                            if (stopSucceeds) generating = false;
                        }
                    });
                }
                if (sel.includes('send-button') || sel.includes('aria-label="Send"') || sel.includes('aria-label="发送"')) {
                    return makeLoc({
                        visible: () => !generating,
                        attrs: () => ({ class: 'send-button', 'aria-label': '发送' }),
                        onClick: () => { generating = true; }
                    });
                }
                return makeLoc({ visible: () => false });
            },
            getStats: () => ({ stopClicks, generating, remainingRoutes: routes.length, closed })
        };
        return page;
    };

    // 23a. responseWaiter 超时 -> 自动点击 Qwen 停止按钮停止生成，并精准解绑 route
    {
        const page = createTimeoutQwenPage({ hangUnroute: false, stopSucceeds: true });
        const res = await manifest.generate(
            { page, config: { backend: { pool: { waitTimeout: 160 } } } },
            '测试超时停止',
            [],
            'unknown-fast-skip-ui-model',
            { skipDomFallbackDelay: true, disableWebTools: false, stopBudgetMs: 900 }
        );
        assert.ok(res.error, '响应超时必须返回错误');
        assert.equal(page.getStats().stopClicks, 1, 'Qwen 响应超时必须自动点击一次停止按钮');
        assert.equal(res.pageCleanupConfirmed, true);
        assert.equal(page.getStats().remainingRoutes, 0);
    }

    // 23b. unroute 清理挂死 -> 有界超时退出、标记毒化与 pageCleanupConfirmed=false，经 Worker 执行后自动隔离换页而不阻塞下一请求
    {
        let browserClosed = false;
        const page = createTimeoutQwenPage({ hangUnroute: true, stopSucceeds: true });
        const freshPage = new EventEmitter();
        freshPage.name = 'qwen-fresh-clean-page';
        freshPage.isClosed = () => false;
        freshPage.url = () => 'about:blank';

        const worker = new Worker({ backend: { pool: { waitTimeout: 160 } } }, {
            name: 'qwen-unroute-hang-worker',
            type: 'qwen_text',
            userDataDir: '/tmp/unused'
        });
        worker.initialized = true;
        worker.page = page;
        worker.browser = {
            isClosed: () => browserClosed,
            close: async () => { browserClosed = true; },
            newPage: async () => freshPage
        };

        const t0 = Date.now();
        const res = await worker._executeAdapter({}, 'qwen_text', 'unknown-fast-skip-ui-model', '测试 unroute 挂死', [], {
            skipDomFallbackDelay: true,
            disableWebTools: false,
            stopBudgetMs: 900,
            unrouteTimeoutMs: 120
        });
        const elapsed = Date.now() - t0;

        assert.ok(elapsed < 5000, `unroute 挂死时必须在有界时间内完成隔离，实际 ${elapsed}ms`);
        assert.ok(res.error);
        assert.equal(isPageInteractionPoisoned(page), true, 'unroute 超时必须标记旧页毒化');
        assert.equal(page.getStats().closed, true, 'Worker 必须关闭毒化旧页并换上干净新页');
        assert.equal(worker.page, freshPage, 'Worker 必须切换至全新干净页面供后续任务使用');
        assert.equal(browserClosed, false, '绝不得关闭共享 Browser');
        assert.equal(worker.busyCount, 0);
        assert.equal(worker._activePageOwner, null);
    }
});
