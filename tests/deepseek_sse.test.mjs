import test from 'node:test';
import assert from 'node:assert/strict';
import {
    parseDeepSeekSseBody,
    captureDomBaseline,
    collectDomSnapshot,
    selectAnswerFromDomSnapshot,
    extractReplyFromDom,
    manifest
} from '../src/backend/adapter/deepseek_text.js';
import { logger } from '../src/utils/logger.js';

function makeSse(lines) {
    return lines.join('\n') + '\n';
}

/**
 * 轻量级内存 DOM 树，用于复现 collectDomSnapshot / extractReplyFromDom 真实选择器与祖先遍历行为
 */
class FakeElement {
    constructor(tagName, { className = '', attrs = {}, text = '', children = [] } = {}) {
        this.tagName = tagName.toUpperCase();
        this.className = className;
        this._attrs = { ...attrs };
        this._ownText = text;
        this.parentElement = null;
        this.children = [];
        for (const child of children) {
            this.appendChild(child);
        }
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

    matchesSimpleSelector(sel) {
        const s = sel.trim();
        if (s === '.ds-markdown') {
            return this.className.split(/\s+/).includes('ds-markdown');
        }
        if (s === '[class*="ds-markdown"]') {
            return this.className.includes('ds-markdown');
        }
        if (s === '[data-testid="chat-message-text"]') {
            return this.getAttribute('data-testid') === 'chat-message-text';
        }
        if (s === '[data-message-author-role="assistant"]') {
            return this.getAttribute('data-message-author-role') === 'assistant';
        }
        if (s === '[data-role="assistant"]') {
            return this.getAttribute('data-role') === 'assistant';
        }
        if (s === '.ds-message') {
            return this.className.split(/\s+/).includes('ds-message');
        }
        if (s === '[class*="ds-message"]') {
            return this.className.includes('ds-message');
        }
        return false;
    }

    querySelectorAll(selectorList) {
        const selectors = selectorList.split(',').map(s => s.trim()).filter(Boolean);
        const results = [];
        const walk = (node) => {
            for (const child of node.children) {
                if (selectors.some(sel => child.matchesSimpleSelector(sel))) {
                    results.push(child);
                }
                walk(child);
            }
        };
        walk(this);
        return results;
    }
}

function createFakeDocument(bodyChildren) {
    const html = new FakeElement('html');
    const body = new FakeElement('body', { children: bodyChildren });
    html.appendChild(body);
    return {
        documentElement: html,
        body,
        querySelectorAll(sel) {
            return html.querySelectorAll(sel);
        }
    };
}

/**
 * 构造可运行 manifest.generate 的模拟 Playwright Page
 */
function createMockDeepSeekPage({ preSendDomNodes = [], postSendDomNodes = [], sseResponses = [], onAfterEnter = null } = {}) {
    let currentDoc = createFakeDocument(preSendDomNodes);
    let pendingWaiter = null;

    const fakeElement = {
        async scrollIntoViewIfNeeded() {},
        async boundingBox() { return { x: 100, y: 100, width: 200, height: 40 }; },
        async click() {},
        async focus() {},
        asElement() { return fakeElement; }
    };

    const page = {
        _humanizeCursorMode: false,
        authState: { isHandlingAuth: false },
        async goto() { return { status: () => 200 }; },
        async waitForSelector() { return fakeElement; },
        async $() { return fakeElement; },
        locator() {
            return {
                first() {
                    return {
                        async count() { return 0; }
                    };
                }
            };
        },
        getByRole() {
            return {
                first() {
                    return {
                        async count() { return 0; }
                    };
                }
            };
        },
        keyboard: {
            async type() {},
            async down() {},
            async up() {},
            async press(key) {
                if (key === 'Enter') {
                    currentDoc = createFakeDocument(postSendDomNodes);
                    if (typeof onAfterEnter === 'function') {
                        onAfterEnter();
                    }
                    if (pendingWaiter) {
                        pendingWaiter.trigger();
                    }
                }
            }
        },
        async evaluate(fn, arg) {
            const prevDocument = globalThis.document;
            globalThis.document = currentDoc;
            try {
                return fn(arg);
            } finally {
                if (prevDocument === undefined) {
                    delete globalThis.document;
                } else {
                    globalThis.document = prevDocument;
                }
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
                                    url: () => respDef.url || 'https://chat.deepseek.com/api/v0/chat/completion',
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

test('1. 经典 APPEND + 粘性裸字符串 + BATCH FINISHED + 诊断计数准确', () => {
    const body = makeSse([
        'event: ready',
        'data: {"request_message_id":1,"response_message_id":2}',
        '',
        'data: {"v":{"response":{"message_id":2,"status":"WIP","fragments":[]}}}',
        'data: {"p":"response/fragments","o":"APPEND","v":[{"id":1,"type":"RESPONSE","content":"你"}]}',
        'data: {"p":"response/fragments/-1/content","o":"APPEND","v":"好"}',
        'data: {"v":"，世界！"}',
        'data: {"o":"BATCH","p":"response","v":[{"p":"status","o":"SET","v":"FINISHED"}]}',
        'event: close',
        'data: {}'
    ]);
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.isTerminalError, false);
    assert.equal(res.finishStatus, 'FINISHED');
    assert.equal(res.text, '你好，世界！');
    assert.equal(res.reasoning, '');
    assert.equal(res.diagnostics.opCounts.APPEND, 2);
    assert.equal(res.diagnostics.opCounts.BATCH, 1);
    assert.equal(res.diagnostics.opCounts.SET, 1);
    assert.equal(res.diagnostics.textLength, 6);
    assert.equal(res.diagnostics.reasoningLength, 0);
    assert.equal(res.diagnostics.domAttempted, false);
    assert.equal(res.diagnostics.domSucceeded, false);
    assert.equal('paths' in res.diagnostics, false);
});

test('2. 新版 SET 全量替换 fragments（THINK -> RESPONSE 切换不重复、不丢正文）', () => {
    const body = makeSse([
        'data: {"v":{"response":{"message_id":2,"status":"WIP","fragments":[{"id":1,"type":"THINK","content":"先思考"}]}}}',
        'data: {"p":"response/fragments/0/content","o":"APPEND","v":"第一步"}',
        'data: {"p":"response/fragments","o":"SET","v":[{"id":1,"type":"THINK","content":""},{"id":2,"type":"RESPONSE","content":"最终"}]}',
        'data: {"p":"response/fragments/1/content","o":"APPEND","v":"答案"}',
        'data: {"v":"！"}',
        'data: {"p":"response/status","o":"SET","v":"FINISHED"}'
    ]);
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.reasoning, '先思考第一步');
    assert.equal(res.text, '最终答案！');
    assert.equal(res.diagnostics.opCounts.SET, 2);
    assert.equal(res.diagnostics.opCounts.APPEND, 2);
    assert.deepEqual(res.diagnostics.fragmentTypeCounts, { THINK: 1, RESPONSE: 1 });
});

test('3. 新版 SET 仅下发新 RESPONSE 段（归档旧 THINK，索引 0 正确路由到 RESPONSE）', () => {
    const body = makeSse([
        'data: {"v":{"response":{"fragments":[{"id":1,"type":"THINK","content":"深度推理"}]}}}',
        'data: {"p":"response/fragments","o":"SET","v":[{"id":2,"type":"RESPONSE","content":"OK"}]}',
        'data: {"p":"response/fragments/0/content","o":"APPEND","v":" done"}',
        'data: {"p":"response/quasi_status","v":"FINISHED"}'
    ]);
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.reasoning, '深度推理');
    assert.equal(res.text, 'OK done');
});

test('4. 省略 o 的 response/fragments 初始化 + 带 o 省略 p 的 APPEND 续传', () => {
    const body = makeSse([
        'data: {"v":{"response":{"fragments":[]}}}',
        'data: {"p":"response/fragments","v":[{"id":1,"type":"RESPONSE","content":"Hello"}]}',
        'data: {"o":"APPEND","v":" world"}',
        'data: {"v":"!"}',
        'data: {"p":"response/status","v":"FINISHED"}'
    ]);
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.text, 'Hello world!');
});

test('5. 无外层 p 的 BATCH + 内嵌 fragments/0/content + elapsed_secs 不污染粘性路径', () => {
    const body = makeSse([
        'data: {"o":"BATCH","v":[{"p":"response/fragments","o":"SET","v":[{"id":1,"type":"RESPONSE","content":"Part1"}]},{"p":"response/elapsed_secs","o":"SET","v":0.4}]}',
        'data: {"v":"-Part2"}',
        'data: {"o":"BATCH","p":"response","v":[{"p":"fragments/0/content","o":"APPEND","v":"-Part3"},{"p":"elapsed_secs","o":"SET","v":0.8}]}',
        'data: {"v":"-Part4"}',
        'data: {"o":"BATCH","v":[{"p":"quasi_status","o":"SET","v":"FINISHED"}]}'
    ]);
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.text, 'Part1-Part2-Part3-Part4');
    assert.equal(res.diagnostics.opCounts.BATCH, 3);
});

test('6. 单索引路径 response/fragments/0 与 response/fragments/1 对象写入 + event: finish', () => {
    const body = makeSse([
        'data: {"p":"response/fragments/0","o":"SET","v":{"id":10,"type":"THINK","content":"分析中"}}',
        'data: {"v":"...完成"}',
        'data: {"p":"response/fragments/1","o":"SET","v":{"id":11,"type":"RESPONSE","content":"结果：42"}}',
        'data: {"p":"response/fragments/1/content","o":"APPEND","v":"。"}',
        'event: finish',
        'data: {}'
    ]);
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.reasoning, '分析中...完成');
    assert.equal(res.text, '结果：42。');
});

test('7. 防状态字符串泄漏、SEARCH 片段隔离与 title 忽略', () => {
    const body = makeSse([
        'data: {"p":"response/fragments","o":"APPEND","v":[{"id":1,"type":"SEARCH","content":"搜索词: weather"}]}',
        'data: {"p":"response/fragments","o":"APPEND","v":[{"id":2,"type":"RESPONSE","content":"今天晴天"}]}',
        'data: {"p":"response/status","o":"SET","v":"WIP"}',
        'data: {"v":"FINISHED"}',
        'event: title',
        'data: {"content":"天气查询"}'
    ]);
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.text, '今天晴天');
    assert.equal(res.reasoning, '');
    assert.ok(!res.text.includes('FINISHED'));
    assert.ok(!res.text.includes('搜索词'));
    assert.ok(!res.text.includes('天气查询'));
});

test('8. XML 工具调用标签在 CRLF 流中完整保真且 THINK 严格隔离', () => {
    const body = [
        'data: {"v":{"response":{"fragments":[{"id":1,"type":"THINK","content":"<tool_call><name>draft</name></tool_call>"}]}}}',
        'data: {"p":"response/fragments","o":"SET","v":[{"id":1,"type":"THINK","content":"<tool_call><name>draft</name></tool_call>"},{"id":2,"type":"RESPONSE","content":"<tool_call>\\n<name>read_file</name>\\n"}]}',
        'data: {"p":"response/fragments/1/content","o":"APPEND","v":"<param name=\\"path\\">src/index.js</param>\\n</tool_call>"}',
        'data: {"p":"response/status","o":"SET","v":"FINISHED"}'
    ].join('\r\n') + '\r\n';
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.reasoning, '<tool_call><name>draft</name></tool_call>');
    assert.equal(res.text, '<tool_call>\n<name>read_file</name>\n<param name="path">src/index.js</param>\n</tool_call>');
});

test('9. 未知 fragment 类型严禁混入正文，仅脱敏计入诊断', () => {
    const body = makeSse([
        'data: {"p":"response/fragments","o":"SET","v":[{"id":1,"type":"INTERNAL_THOUGHT_V2","content":"SECRET_DRAFT_DO_NOT_LEAK"}]}',
        'data: {"p":"response/status","o":"SET","v":"FINISHED"}'
    ]);
    const res = parseDeepSeekSseBody(body);
    assert.equal(res.isComplete, true);
    assert.equal(res.text, '');
    assert.equal(res.reasoning, '');
    assert.equal(res.diagnostics.unknownFragmentCount, 1);
    assert.deepEqual(res.diagnostics.fragmentTypes, ['UNKNOWN']);
    assert.equal(res.diagnostics.fragmentTypeCounts.UNKNOWN, 1);
    // 确保诊断不含未知原始类型名与业务正文
    const diagJson = JSON.stringify(res.diagnostics);
    assert.ok(!diagJson.includes('INTERNAL_THOUGHT_V2'));
    assert.ok(!diagJson.includes('SECRET_DRAFT_DO_NOT_LEAK'));
});

test('10. 未完成/截断/报错响应严格拒绝（不得仅凭正文非空或 dataEventCount 或 WIP+close 判完成）', () => {
    // 10a: 有正文、有 dataEventCount，但状态仍为 WIP 且无 FINISHED
    const truncatedWip = makeSse([
        'data: {"v":{"response":{"status":"WIP","fragments":[{"id":1,"type":"RESPONSE","content":"半截内容"}]}}}',
        'data: {"p":"response/fragments/0/content","o":"APPEND","v":"突然断开"}'
    ]);
    const resWip = parseDeepSeekSseBody(truncatedWip);
    assert.equal(resWip.isComplete, false);
    assert.equal(resWip.isTerminalError, false);
    assert.equal(resWip.finishStatus, 'WIP');
    assert.equal(resWip.diagnostics.dataEventCount, 2);

    // 10b: WIP 期间提前 event: close
    const prematureClose = makeSse([
        'data: {"v":{"response":{"status":"WIP","fragments":[{"id":1,"type":"RESPONSE","content":"中断正文"}]}}}',
        'event: close',
        'data: {}'
    ]);
    const resClose = parseDeepSeekSseBody(prematureClose);
    assert.equal(resClose.isComplete, false);
    assert.equal(resClose.finishStatus, 'WIP');

    // 10c: INCOMPLETE / CONTENT_FILTER / event: error 均视为终态错误且 isComplete=false
    const contentFilter = makeSse([
        'data: {"p":"response/fragments","o":"SET","v":[{"id":1,"type":"RESPONSE","content":"被拦截"}]}',
        'data: {"p":"response/status","o":"SET","v":"CONTENT_FILTER"}'
    ]);
    const resFilter = parseDeepSeekSseBody(contentFilter);
    assert.equal(resFilter.isComplete, false);
    assert.equal(resFilter.isTerminalError, true);
    assert.equal(resFilter.finishStatus, 'CONTENT_FILTER');

    const errorEvent = makeSse([
        'data: {"p":"response/fragments","o":"SET","v":[{"id":1,"type":"RESPONSE","content":"部分内容"}]}',
        'event: error',
        'data: {"message":"rate limited"}'
    ]);
    const resErr = parseDeepSeekSseBody(errorEvent);
    assert.equal(resErr.isComplete, false);
    assert.equal(resErr.isTerminalError, true);
    assert.equal(resErr.finishStatus, 'ERROR_EVENT');
});

test('11. DOM 兜底严格隔离：仅提取本次新助手正文（含嵌套代码块），排除侧边栏/历史/用户/思考/搜索/输入框', async () => {
    const sidebarHistory = new FakeElement('aside', {
        className: 'chat-list sidebar',
        children: [new FakeElement('div', { className: 'ds-markdown', text: 'SIDEBAR_OLD_ITEM' })]
    });
    const historicalAssistant = new FakeElement('div', {
        className: 'ds-message',
        attrs: { 'data-message-author-role': 'assistant' },
        children: [new FakeElement('div', { className: 'ds-markdown', text: 'HISTORICAL_ASSISTANT_REPLY' })]
    });
    const inputBox = new FakeElement('div', {
        className: 'composer-input',
        children: [new FakeElement('textarea', { className: 'ds-markdown', text: 'INPUT_DRAFT_TEXT' })]
    });

    const preSendNodes = [sidebarHistory, historicalAssistant, inputBox];

    const newUserTurn = new FakeElement('div', {
        className: 'ds-message user-message',
        attrs: { 'data-message-author-role': 'user' },
        children: [new FakeElement('div', { className: 'ds-markdown', text: 'hi' })]
    });
    const newAssistantTurn = new FakeElement('div', {
        className: 'ds-message',
        attrs: { 'data-message-author-role': 'assistant' },
        children: [
            new FakeElement('div', {
                className: 'ds-think-content',
                children: [new FakeElement('div', { className: 'ds-markdown', text: 'PRIVATE_THINKING_CHAIN' })]
            }),
            new FakeElement('div', {
                className: 'ds-search-result',
                children: [new FakeElement('div', { className: 'ds-markdown', text: 'WEB_SEARCH_SNIPPET' })]
            }),
            new FakeElement('div', {
                className: 'ds-markdown',
                text: 'NEW_ASSISTANT_ANSWER',
                children: [new FakeElement('div', { className: 'ds-markdown-code', text: 'const x = 1;' })]
            })
        ]
    });

    const page = createMockDeepSeekPage({
        preSendDomNodes: preSendNodes,
        postSendDomNodes: [sidebarHistory, historicalAssistant, newUserTurn, newAssistantTurn, inputBox],
        sseResponses: [
            {
                // 有效 FINISHED 但正文为空（模拟未知协议变动触发 DOM 兜底）
                body: makeSse([
                    'data: {"p":"response/secret_custom_path","o":"SET","v":"SENSITIVE_RAW_VALUE"}',
                    'data: {"p":"response/status","o":"SET","v":"FINISHED"}'
                ])
            }
        ]
    });

    const warnLogs = [];
    const origWarn = logger.warn.bind(logger);
    logger.warn = (tag, msg, meta) => { warnLogs.push(`${tag}: ${msg}`); };

    try {
        const res = await manifest.generate({ page, config: {} }, 'hi', [], 'deepseek', { skipDomFallbackDelay: true });
        assert.equal(res.error, undefined);
        assert.equal(res.text, 'NEW_ASSISTANT_ANSWER\nconst x = 1;');
        assert.ok(!res.text.includes('PRIVATE_THINKING_CHAIN'));
        assert.ok(!res.text.includes('HISTORICAL_ASSISTANT_REPLY'));
        assert.ok(!res.text.includes('WEB_SEARCH_SNIPPET'));
        assert.ok(!res.text.includes('SIDEBAR_OLD_ITEM'));
        assert.ok(!res.text.includes('INPUT_DRAFT_TEXT'));

        const domLog = warnLogs.find(line => line.includes('DOM 兜底提取'));
        assert.ok(domLog, '应输出 DOM 兜底结构化诊断日志');
        assert.ok(domLog.includes('"domAttempted":true'));
        assert.ok(domLog.includes('"domSucceeded":true'));
        assert.ok(domLog.includes('"finishStatus":"FINISHED"'));
        assert.ok(domLog.includes('"opCounts"'));
        // 严禁泄漏任意未规范化路径或业务内容
        assert.ok(!domLog.includes('secret_custom_path'));
        assert.ok(!domLog.includes('SENSITIVE_RAW_VALUE'));
        assert.ok(!domLog.includes('NEW_ASSISTANT_ANSWER'));
        assert.ok(!domLog.includes('"paths"'));
    } finally {
        logger.warn = origWarn;
    }
});

test('12. DOM 兜底失败路径：所有候选均为思考/搜索块时必须返回空字符串，绝不泄漏思考内容', async () => {
    const thinkingOnlyTurn = new FakeElement('div', {
        className: 'ds-message',
        attrs: { 'data-message-author-role': 'assistant' },
        children: [
            new FakeElement('div', {
                className: 'ds-think-content',
                children: [new FakeElement('div', { className: 'ds-markdown', text: 'ONLY_THINKING_NEVER_RETURN' })]
            }),
            new FakeElement('div', {
                className: 'web-search-box',
                children: [new FakeElement('div', { className: 'ds-markdown', text: 'ONLY_SEARCH_NEVER_RETURN' })]
            })
        ]
    });

    const page = createMockDeepSeekPage({
        preSendDomNodes: [],
        postSendDomNodes: [thinkingOnlyTurn],
        sseResponses: [
            {
                body: makeSse([
                    'data: {"p":"response/fragments","o":"SET","v":[{"id":1,"type":"THINK","content":"SSE_THINKING_BODY"}]}',
                    'data: {"p":"response/status","o":"SET","v":"FINISHED"}'
                ])
            }
        ]
    });

    const warnLogs = [];
    const origWarn = logger.warn.bind(logger);
    logger.warn = (tag, msg) => { warnLogs.push(`${tag}: ${msg}`); };

    try {
        const res = await manifest.generate({ page, config: {} }, 'hi', [], 'deepseek-thinking', { skipDomFallbackDelay: true });
        assert.equal(res.text, undefined);
        assert.equal(res.error, '回复内容为空');

        const emptyLog = warnLogs.find(line => line.includes('回复内容为空'));
        assert.ok(emptyLog, '最终空回复日志必须附带完整脱敏诊断信息');
        assert.ok(emptyLog.includes('"domAttempted":true'));
        assert.ok(emptyLog.includes('"domSucceeded":false'));
        assert.ok(emptyLog.includes('"textLength":0'));
        assert.ok(emptyLog.includes('"reasoningLength":17'));
        assert.ok(emptyLog.includes('"finishStatus":"FINISHED"'));
        assert.ok(!emptyLog.includes('ONLY_THINKING_NEVER_RETURN'));
        assert.ok(!emptyLog.includes('SSE_THINKING_BODY'));
    } finally {
        logger.warn = origWarn;
    }
});

test('13. DOM 兜底失败路径：未产生本次新助手消息时，严禁误取历史回复或用户消息', async () => {
    const historicalAssistant = new FakeElement('div', {
        className: 'ds-message',
        attrs: { 'data-message-author-role': 'assistant' },
        children: [new FakeElement('div', { className: 'ds-markdown', text: 'OLD_TURN_ANSWER_DO_NOT_RETURN' })]
    });
    const newUserTurn = new FakeElement('div', {
        className: 'ds-message',
        children: [new FakeElement('div', { className: 'ds-markdown', text: 'hi' })]
    });

    const page = createMockDeepSeekPage({
        preSendDomNodes: [historicalAssistant],
        // 发送后仅出现用户提示词回显，没有新的助手回复
        postSendDomNodes: [historicalAssistant, newUserTurn],
        sseResponses: [
            {
                body: makeSse([
                    'data: {"p":"response/status","o":"SET","v":"FINISHED"}'
                ])
            }
        ]
    });

    // 单独验证纯筛选函数对历史基线的隔离
    const baseline = await captureDomBaseline(page);
    assert.equal(baseline.assistantTurnCount, 1);
    const sameSnapshot = await collectDomSnapshot(page);
    assert.equal(selectAnswerFromDomSnapshot(sameSnapshot, { baseline, prompt: 'hi' }), '');

    const res = await manifest.generate({ page, config: {} }, 'hi', [], 'deepseek', { skipDomFallbackDelay: true });
    assert.equal(res.text, undefined);
    assert.equal(res.error, '回复内容为空');
});

test('14. 未完成或报错 SSE（INCOMPLETE / 截断 WIP）严禁触发 DOM 兜底，也不得误判成功', async () => {
    const validNewAssistant = new FakeElement('div', {
        className: 'ds-message',
        attrs: { 'data-message-author-role': 'assistant' },
        children: [new FakeElement('div', { className: 'ds-markdown', text: 'DOM_PRESENT_BUT_SSE_INCOMPLETE' })]
    });

    // 14a: INCOMPLETE 终态错误 -> 立即拒绝且 domAttempted 必须为 false
    const pageIncomplete = createMockDeepSeekPage({
        preSendDomNodes: [],
        postSendDomNodes: [validNewAssistant],
        sseResponses: [
            {
                body: makeSse([
                    'data: {"p":"response/fragments","o":"SET","v":[{"id":1,"type":"RESPONSE","content":"被截断"}]}',
                    'data: {"p":"response/status","o":"SET","v":"INCOMPLETE"}'
                ])
            }
        ]
    });

    const warnLogs = [];
    const origWarn = logger.warn.bind(logger);
    logger.warn = (tag, msg) => { warnLogs.push(`${tag}: ${msg}`); };

    try {
        const resInc = await manifest.generate({ page: pageIncomplete, config: {} }, 'hi', [], 'deepseek', { skipDomFallbackDelay: true });
        assert.equal(resInc.text, undefined);
        assert.ok(resInc.error && resInc.error.includes('INCOMPLETE'));
        const incLog = warnLogs.find(line => line.includes('未正常完成'));
        assert.ok(incLog && incLog.includes('"domAttempted":false'));
        assert.ok(!incLog.includes('DOM_PRESENT_BUT_SSE_INCOMPLETE'));
    } finally {
        logger.warn = origWarn;
    }

    // 14b: 仅有 dataEventCount 和正文但无 FINISHED -> waitForResponse 拒绝放行并超时失败
    const pageTruncated = createMockDeepSeekPage({
        preSendDomNodes: [],
        postSendDomNodes: [validNewAssistant],
        sseResponses: [
            {
                body: makeSse([
                    'data: {"v":{"response":{"status":"WIP","fragments":[{"id":1,"type":"RESPONSE","content":"半截输出"}]}}}'
                ])
            }
        ]
    });

    const resTrunc = await manifest.generate(
        { page: pageTruncated, config: { backend: { pool: { waitTimeout: 300 } } } },
        'hi',
        [],
        'deepseek',
        { skipDomFallbackDelay: true }
    );
    assert.equal(resTrunc.text, undefined);
    assert.ok(typeof resTrunc.error === 'string' && resTrunc.error.length > 0);
});

test('15. 无 .ds-message 包装时的 flatBlocks 兜底同样严格执行基线与排除规则', async () => {
    const oldMd = new FakeElement('div', { className: 'ds-markdown', text: 'OLD_FLAT_ANSWER' });
    const thinkOnly = new FakeElement('div', {
        className: 'ds-think-content',
        children: [new FakeElement('div', { className: 'ds-markdown', text: 'FLAT_THINKING' })]
    });
    const page = createMockDeepSeekPage({
        preSendDomNodes: [oldMd],
        postSendDomNodes: [oldMd, thinkOnly]
    });
    const baseline = await captureDomBaseline(page);
    assert.equal(baseline.markdownCount, 1);

    // 仅新增思考块时必须返回空字符串
    await page.keyboard.press('Enter');
    const emptyRes = await extractReplyFromDom(page, { baseline, prompt: 'hi', skipDelay: true });
    assert.equal(emptyRes, '');
});
