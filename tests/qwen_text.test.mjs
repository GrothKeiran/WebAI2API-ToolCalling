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
    expandQwenAdapterModels,
    captureQwenDomBaseline,
    extractQwenReplyFromDom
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
