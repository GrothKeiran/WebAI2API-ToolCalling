import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
    CHATGLM_ORIGIN,
    isChatglmAvailableModelsUrl,
    isChatglmUserInfoUrl,
    parseChatglmModelsPayload,
    expandChatglmAdapterModels,
    attachChatglmPageListener,
    isChatglmPageAuthenticated,
    fetchChatglmModels
} from '../src/backend/catalog/chatglm.js';
import { parseChatglmSseBody } from '../src/backend/catalog/chatglmSseParser.js';
import {
    manifest,
    isChatglmChatStreamUrl,
    isChatglmBlockedTaskStreamUrl,
    rewriteChatglmRequestPayload,
    verifyChatglmRequestSafeForSend,
    selectChatglmAnswerFromDomSnapshot,
    captureChatglmNativeToolBaseline,
    sampleChatglmNativeToolDom,
    watchChatglmNativeToolLoop,
    ensureChatglmWebSearchDisabled,
    closeChatglmPopups,
    syncModels
} from '../src/backend/adapter/chatglm_text.js';
import { registry } from '../src/backend/registry.js';
import { Worker } from '../src/backend/pool/Worker.js';
import { trackInFlightPageOperation, isPageInteractionPoisoned } from '../src/backend/engine/utils.js';
import { parseRequest } from '../src/server/api/openai/parse.js';
import { runToolCallingPipeline } from '../src/server/tools/index.js';
import { normalizeToolCallingConfig } from '../src/config/index.js';

function makeAvailableModelsPayload(models, defaultModel = 'glm-5.3-flash') {
    return {
        status: 0,
        message: 'success',
        result: {
            agent_model: {
                default: {
                    guest: defaultModel,
                    non_vip: defaultModel,
                    vip: defaultModel,
                    svip: defaultModel
                },
                models
            }
        }
    };
}

function makeMockSseResponse(frames, status = 200, url = `${CHATGLM_ORIGIN}/chatglm/agent-api/chat/stream`) {
    const body = frames.map(f => (typeof f === 'string' ? f : `data: ${JSON.stringify(f)}`)).join('\n\n') + '\n\n';
    return {
        url: () => url,
        status: () => status,
        request: () => ({ method: () => 'POST' }),
        text: async () => body
    };
}

function createFakeChatglmPage({
    initialMode = 'chat',
    initialModel = 'GLM-5.3-Flash',
    initialEffort = '快速',
    initialNetworkOff = true,
    streamUrl = `${CHATGLM_ORIGIN}/chatglm/agent-api/chat/stream`,
    rawPostPayload = null,
    sseFrames = null,
    domTurns = [],
    blockingDialog = null,
    sendButtonDisabled = false
} = {}) {
    const emitter = new EventEmitter();
    const routes = [];
    let currentMode = initialMode;
    let currentModel = initialModel;
    let currentEffort = initialEffort;
    let networkOff = initialNetworkOff;
    let thinkMenuOpen = false;
    let thinkSubOpen = false;
    let addMenuOpen = false;
    let netMenuOpen = false;
    let inputVal = '';
    let inputFocused = false;
    let ctrlDown = false;
    let selectAllActive = false;
    let sendCount = 0;
    const forwardedRequests = [];
    const abortedRequests = [];
    const waitResolvers = [];

    const makeBox = (x, y, w = 120, h = 36) => ({ x, y, width: w, height: h });

    const makeLoc = ({
        visible = () => true,
        text = () => '',
        attrs = () => ({}),
        box = () => makeBox(200, 300),
        onClick = () => {},
        onHover = () => {},
        subLocators = () => null
    }) => {
        const loc = {
            count: async () => (visible() ? 1 : 0),
            nth: () => loc,
            first: () => loc,
            isVisible: async () => Boolean(visible()),
            isDisabled: async () => attrs().disabled !== undefined,
            getAttribute: async (k) => (k in attrs() ? attrs()[k] : null),
            innerText: async () => text(),
            boundingBox: async () => (visible() ? box() : null),
            focus: async () => { inputFocused = true; },
            hover: async () => { onHover(); },
            click: async () => { onClick(); },
            elementHandle: async () => {
                const b = box();
                return {
                    boundingBox: async () => (visible() ? b : null),
                    click: async () => { onClick(); },
                    hover: async () => { onHover(); },
                    focus: async () => { inputFocused = true; },
                    evaluate: async () => ({ x: b.x, y: b.y, width: b.width, height: b.height, valid: true, inView: true, occluded: false, ok: true })
                };
            },
            locator: (sub) => {
                const custom = subLocators(sub);
                if (custom) return custom;
                return { count: async () => 0, first: () => ({ count: async () => 0 }), nth: () => ({ count: async () => 0 }) };
            },
            evaluate: async (fn) => {
                // 处理 input value / focus / inView 检查
                const src = String(fn);
                if (src.includes('document.activeElement')) return inputFocused;
                if (src.includes('el.value')) return inputVal;
                if (src.includes('send-button--disabled')) return !sendButtonDisabled && inputVal.length > 0;
                if (src.includes('inView')) return { inView: true, occluded: false };
                return { valid: true };
            }
        };
        return loc;
    };

    const makeListLoc = (itemsFn) => ({
        count: async () => itemsFn().length,
        nth: (idx) => itemsFn()[idx] || makeLoc({ visible: () => false }),
        first: () => itemsFn()[0] || makeLoc({ visible: () => false })
    });

    const triggerSend = async () => {
        sendCount += 1;
        const payload = rawPostPayload || {
            conversation_id: '',
            meta_data: {
                chat_mode: currentMode === 'task' ? 'chat_agent' : 'main_chat',
                selected_model: currentModel.toLowerCase(),
                reasoning_effort: currentEffort === '深度' ? 'high' : (currentEffort === '极致' ? 'max' : 'low'),
                is_networking: !networkOff,
                mcp_list: ['forbidden_mcp']
            },
            messages: [{ role: 'user', content: [{ type: 'text', text: inputVal }] }]
        };
        let aborted = false;
        let forwardedBody = JSON.stringify(payload);

        for (const r of routes) {
            if (r.matcher(streamUrl)) {
                await r.handler({
                    request: () => ({
                        url: () => streamUrl,
                        method: () => 'POST',
                        postDataJSON: () => (typeof rawPostPayload === 'string' ? JSON.parse(rawPostPayload) : payload)
                    }),
                    abort: async (reason) => {
                        aborted = true;
                        abortedRequests.push({ url: streamUrl, reason });
                    },
                    continue: async (overrides = {}) => {
                        if (overrides.postData) forwardedBody = overrides.postData;
                        forwardedRequests.push({ url: streamUrl, body: JSON.parse(forwardedBody) });
                    }
                });
            }
        }

        if (!aborted && sseFrames) {
            const resp = makeMockSseResponse(sseFrames, 200, streamUrl);
            emitter.emit('response', resp);
            for (const w of waitResolvers) {
                if (await w.predicate(resp)) w.resolve(resp);
            }
        }
    };

    const page = {
        _humanizeCursorMode: false,
        url: () => `${CHATGLM_ORIGIN}/`,
        isClosed: () => false,
        on: (ev, fn) => emitter.on(ev, fn),
        off: (ev, fn) => emitter.off(ev, fn),
        emit: (ev, arg) => emitter.emit(ev, arg),
        goto: async () => ({ status: () => 200 }),
        route: async (matcher, handler) => { routes.push({ matcher, handler }); },
        unroute: async (matcher, handler) => {
            const idx = routes.findIndex(r => r.matcher === matcher && r.handler === handler);
            if (idx >= 0) routes.splice(idx, 1);
        },
        waitForResponse: (predicate, { timeout = 3000 } = {}) => new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`Timeout ${timeout}ms exceeded`)), timeout);
            if (typeof timer.unref === 'function') timer.unref();
            waitResolvers.push({
                predicate,
                resolve: (resp) => { clearTimeout(timer); resolve(resp); }
            });
        }),
        keyboard: {
            down: async (key) => {
                if (key === 'Control' || key === 'Meta') ctrlDown = true;
            },
            up: async (key) => {
                if (key === 'Control' || key === 'Meta') ctrlDown = false;
            },
            press: async (key) => {
                if (key === 'Escape') {
                    thinkMenuOpen = false;
                    thinkSubOpen = false;
                    addMenuOpen = false;
                    netMenuOpen = false;
                } else if (ctrlDown && (key === 'A' || key === 'a')) {
                    selectAllActive = true;
                } else if (key === 'Backspace') {
                    if (selectAllActive) {
                        inputVal = '';
                        selectAllActive = false;
                    } else {
                        inputVal = inputVal.slice(0, -1);
                    }
                } else if (key === 'Enter') {
                    await triggerSend();
                }
            },
            type: async (ch) => {
                if (selectAllActive) {
                    inputVal = '';
                    selectAllActive = false;
                }
                inputVal += ch;
            }
        },
        evaluate: async (fn, arg) => {
            const src = String(fn);
            if (src.includes('insertText')) {
                inputVal = String(arg || '');
                return true;
            }
            if (src.includes('CAPTCHA_REQUIRED') || src.includes('LOGIN_REQUIRED')) {
                return blockingDialog;
            }
            if (src.includes('chat-list__message-row')) {
                return { assistantTurns: domTurns };
            }
            if (src.includes('window.innerWidth')) {
                return { width: 1280, height: 720, safeWidth: 1260, safeHeight: 720 };
            }
            return null;
        },
        locator: (sel) => {
            if (sel.includes('mode-switch__item')) {
                return makeListLoc(() => [
                    makeLoc({
                        text: () => '对话',
                        attrs: () => ({ class: currentMode === 'chat' ? 'mode-switch__item mode-switch__item--active' : 'mode-switch__item' }),
                        onClick: () => { currentMode = 'chat'; }
                    }),
                    makeLoc({
                        text: () => '任务',
                        attrs: () => ({ class: currentMode === 'task' ? 'mode-switch__item mode-switch__item--active' : 'mode-switch__item' }),
                        onClick: () => { currentMode = 'task'; }
                    })
                ]);
            }
            if (sel.includes('mode-switch')) {
                return makeLoc({
                    visible: () => true,
                    subLocators: (sub) => page.locator(sub)
                });
            }
            if (sel === 'button.think-mode-button') {
                return makeLoc({
                    text: () => `${currentModel} ${currentEffort}`,
                    onClick: () => { thinkMenuOpen = !thinkMenuOpen; if (!thinkMenuOpen) thinkSubOpen = false; },
                    subLocators: (sub) => sub === '.think-text'
                        ? makeLoc({ text: () => currentEffort })
                        : null
                });
            }
            if (sel.includes('chat-sender-think-popover')) {
                return makeLoc({ visible: () => thinkMenuOpen });
            }
            if (sel.includes('sender-think-sub-popover')) {
                return makeLoc({ visible: () => thinkSubOpen });
            }
            if (sel === 'button.sender-think-menu__row--model') {
                return makeListLoc(() => thinkMenuOpen ? [
                    makeLoc({ text: () => 'GLM-5.4 NEW', onClick: () => { currentModel = 'GLM-5.4'; thinkMenuOpen = false; } }),
                    makeLoc({ text: () => 'GLM-5.3', onClick: () => { currentModel = 'GLM-5.3'; thinkMenuOpen = false; } }),
                    makeLoc({ text: () => 'GLM-5.3-Flash', onClick: () => { currentModel = 'GLM-5.3-Flash'; thinkMenuOpen = false; } })
                ] : []);
            }
            if (sel.includes('sender-think-menu__row--has-submenu') || sel.includes('思考强度')) {
                return makeLoc({
                    visible: () => thinkMenuOpen,
                    text: () => `思考强度 · ${currentEffort}`,
                    onHover: () => { thinkSubOpen = true; },
                    onClick: () => { thinkSubOpen = true; }
                });
            }
            if (sel === 'button.sender-think-sub-menu__row') {
                return makeListLoc(() => thinkSubOpen ? [
                    makeLoc({ text: () => '快速', onClick: () => { currentEffort = '快速'; thinkMenuOpen = false; thinkSubOpen = false; } }),
                    makeLoc({ text: () => '深度', onClick: () => { currentEffort = '深度'; thinkMenuOpen = false; thinkSubOpen = false; } }),
                    makeLoc({ text: () => '极致', onClick: () => { currentEffort = '极致'; thinkMenuOpen = false; thinkSubOpen = false; } })
                ] : []);
            }
            if (sel === 'button.network-status-button') {
                return makeLoc({
                    visible: () => networkOff,
                    attrs: () => ({ class: networkOff ? 'network-status-button' : 'network-status-button network-status-button--active' })
                });
            }
            if (sel.includes('tool-icon-button--add-menu') || sel === 'button[aria-label="添加"]') {
                return makeLoc({
                    visible: () => true,
                    onClick: () => { addMenuOpen = !addMenuOpen; if (!addMenuOpen) netMenuOpen = false; }
                });
            }
            if (sel.includes('chat-sender-add-popover')) {
                return makeLoc({ visible: () => addMenuOpen });
            }
            if (sel.includes('chat-sender-network-popover')) {
                return makeLoc({ visible: () => netMenuOpen });
            }
            if (sel === 'button.sender-add-menu__row') {
                return makeListLoc(() => addMenuOpen ? [
                    makeLoc({ text: () => '上传文件或图片' }),
                    makeLoc({ text: () => '联网搜索', onHover: () => { netMenuOpen = true; }, onClick: () => { netMenuOpen = true; } })
                ] : []);
            }
            if (sel === 'button.sender-network-menu__row') {
                return makeListLoc(() => netMenuOpen ? [
                    makeLoc({ text: () => '自动' }),
                    makeLoc({
                        text: () => '关闭 不再联网获取信息',
                        onClick: () => { networkOff = true; netMenuOpen = false; addMenuOpen = false; },
                        subLocators: () => makeLoc({ visible: () => networkOff })
                    })
                ] : []);
            }
            if (sel.includes('textarea')) {
                return makeLoc({
                    visible: () => true,
                    onClick: () => { inputFocused = true; }
                });
            }
            if (sel.includes('send-button') || sel === 'button[aria-label="发送"]') {
                return makeLoc({
                    visible: () => true,
                    attrs: () => ({
                        class: (sendButtonDisabled || inputVal.length === 0) ? 'send-button send-button--disabled' : 'send-button'
                    }),
                    onClick: async () => { await triggerSend(); }
                });
            }
            return makeLoc({ visible: () => false });
        },
        getStats: () => ({
            currentMode,
            currentModel,
            currentEffort,
            networkOff,
            sendCount,
            forwardedRequests,
            abortedRequests,
            remainingRoutes: routes.length
        })
    };

    return page;
}

test('1. parseChatglmModelsPayload 与 expandChatglmAdapterModels：严格按 reasoning_efforts 派生，不虚构思考模型', () => {
    const payload = makeAvailableModelsPayload([
        {
            selected_model: 'glm-5.4',
            display_name: 'GLM-5.4',
            reasoning_efforts: [
                { effort: 'low', display_name: '快速' },
                { effort: 'high', display_name: '深度' },
                { effort: 'max', display_name: '极致' }
            ]
        },
        {
            selected_model: 'glm-5.4', // 重复项应去重
            display_name: 'GLM-5.4 Dup',
            reasoning_efforts: [{ effort: 'low', display_name: '快速' }]
        },
        {
            selected_model: 'glm-lite',
            display_name: 'GLM-Lite',
            reasoning_efforts: [{ effort: 'low', display_name: '快速' }] // 无 high/max，严禁虚构思考变体
        },
        {
            selected_model: 'glm-retired',
            display_name: 'GLM-Retired',
            disabled: true,
            reasoning_efforts: [{ effort: 'low' }, { effort: 'high' }]
        },
        { selected_model: '' }
    ]);

    const parsed = parseChatglmModelsPayload(payload);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.models.map(m => m.id), ['glm-5.4', 'glm-lite']);
    assert.equal(parsed.stats.deduplicated, 1);
    assert.equal(parsed.stats.filteredDisabled, 1);
    assert.equal(parsed.stats.filteredInvalid, 1);

    const expanded = expandChatglmAdapterModels(parsed.models);
    assert.deepEqual(
        expanded.map(m => ({ id: m.id, effort: m.reasoningEffort, thinking: m.thinking })),
        [
            { id: 'glm-5.4', effort: 'low', thinking: false },
            { id: 'glm-5.4-thinking', effort: 'high', thinking: true },
            { id: 'glm-5.4-deep-thinking', effort: 'max', thinking: true },
            { id: 'glm-lite', effort: 'low', thinking: false }
        ]
    );
    assert.equal(expanded.some(m => m.id === 'glm-lite-thinking'), false, '未声明 high 绝不可派生 -thinking');
    assert.equal(expanded.some(m => m.id === 'glm-lite-deep-thinking'), false, '未声明 max 绝不可派生 -deep-thinking');

    // 错误响应与空列表拒绝覆盖
    assert.equal(parseChatglmModelsPayload({ status: 40001, message: 'bad request', result: null }).ok, false);
    assert.equal(parseChatglmModelsPayload(makeAvailableModelsPayload([])).ok, false);
    assert.equal(parseChatglmModelsPayload(null).ok, false);
});

test('2. 被动 response 捕获、监听器去重、防访客静默降级覆盖与 Worker 生命周期一致性', async () => {
    await registry.loadAll();
    const fakePage = createFakeChatglmPage();
    assert.equal(attachChatglmPageListener(fakePage), true);
    assert.equal(attachChatglmPageListener(fakePage), false, '重复绑定必须幂等去重');

    // 模拟已登录 user/info 与 available_models_v2 响应（严禁保留手机号等 PII）
    fakePage.emit('response', {
        url: () => `${CHATGLM_ORIGIN}/chatglm/user-api/user/info`,
        status: () => 200,
        json: async () => ({ status: 0, result: { is_guest: false, phone: '13800138000', username: 'u1' } })
    });
    fakePage.emit('response', {
        url: () => `${CHATGLM_ORIGIN}/chatglm/agent-api/operation/detail?tag=available_models_v2`,
        status: () => 200,
        json: async () => makeAvailableModelsPayload([
            {
                selected_model: 'glm-5.4',
                display_name: 'GLM-5.4',
                reasoning_efforts: [{ effort: 'low', display_name: '快速' }, { effort: 'high', display_name: '深度' }]
            },
            {
                selected_model: 'glm-6-preview',
                display_name: 'GLM-6-Preview',
                reasoning_efforts: [{ effort: 'low', display_name: '快速' }]
            }
        ])
    });
    await new Promise(r => setTimeout(r, 20));

    assert.equal(await isChatglmPageAuthenticated(fakePage), true);
    const synced = await syncModels({ page: fakePage });
    assert.equal(synced.ok, true);
    assert.equal(synced.source, 'page-auth:available_models_v2');
    assert.deepEqual(synced.models.map(m => m.id), ['glm-5.4', 'glm-5.4-thinking', 'glm-6-preview']);
    assert.equal(JSON.stringify(synced).includes('13800138000'), false, '目录结果严禁包含任何手机号/PII');

    // 模拟登录态退化为访客态 -> 拒绝覆盖之前的已登录目录
    fakePage.emit('response', {
        url: () => `${CHATGLM_ORIGIN}/chatglm/user-api/user/info`,
        status: () => 200,
        json: async () => ({ status: 0, result: { is_guest: true } })
    });
    await new Promise(r => setTimeout(r, 20));
    const downgraded = await fetchChatglmModels({
        page: fakePage,
        previousSource: 'page-auth:available_models_v2'
    });
    assert.equal(downgraded.ok, false);
    assert.equal(downgraded.reason, 'visitor_downgrade_detected');

    // 验证 Worker._setupPageRuntime 统一绑定 _humanizeCursorMode / _browserMutex / 监听器
    const worker = new Worker(
        { browser: { humanizeCursor: true } },
        { name: 'glm_w1', type: 'chatglm_text', userDataDir: '/tmp/glm_w1' }
    );
    worker._browserMutex = { tag: 'mutex' };
    const p2 = createFakeChatglmPage();
    worker._setupPageRuntime(p2);
    assert.equal(p2._humanizeCursorMode, true);
    assert.equal(p2._browserMutex.tag, 'mutex');
    assert.ok(p2.cursor);
    assert.equal(attachChatglmPageListener(p2), false, 'Worker._setupPageRuntime 应已自动绑定去重监听器');
});

test('3. rewriteChatglmRequestPayload 与 verifyChatglmRequestSafeForSend：强制对话模式/禁搜/清MCP且不改 messages', () => {
    const raw = {
        conversation_id: '',
        meta_data: {
            chat_mode: 'chat_agent',
            is_networking: true,
            mcp_list: ['lark', 'web_search'],
            selected_model: 'glm-5.3-flash',
            reasoning_effort: 'low',
            platform: 'pc'
        },
        tools: [{ name: 'native_search' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: '<tool_call>原始正文绝对不可改动</tool_call>' }] }]
    };

    const rawCopy = structuredClone(raw);
    const res = rewriteChatglmRequestPayload(raw, { codeName: 'glm-5.4', reasoningEffort: 'high' });
    assert.equal(res.modified, true);
    assert.deepEqual(raw, rawCopy, '不得原地修改入参');
    assert.equal(res.payload.meta_data.chat_mode, 'main_chat');
    assert.equal(res.payload.meta_data.is_networking, false);
    assert.deepEqual(res.payload.meta_data.mcp_list, []);
    assert.deepEqual(res.payload.tools, []);
    assert.equal(res.payload.meta_data.selected_model, 'glm-5.4');
    assert.equal(res.payload.meta_data.reasoning_effort, 'high');
    assert.deepEqual(res.payload.messages, rawCopy.messages, 'messages 正文必须原样保留');

    assert.equal(verifyChatglmRequestSafeForSend(res.payload, { codeName: 'glm-5.4', reasoningEffort: 'high' }).ok, true);
    assert.equal(verifyChatglmRequestSafeForSend({ ...res.payload, meta_data: { ...res.payload.meta_data, chat_mode: 'chat_agent' } }).ok, false);
    assert.equal(verifyChatglmRequestSafeForSend({ ...res.payload, meta_data: { ...res.payload.meta_data, is_networking: true } }).ok, false);
    assert.equal(verifyChatglmRequestSafeForSend({ ...res.payload, meta_data: { ...res.payload.meta_data, mcp_list: ['x'] } }).ok, false);

    // URL 匹配器精度验证
    assert.equal(isChatglmChatStreamUrl('https://chatglm.cn/chatglm/agent-api/chat/stream'), true);
    assert.equal(isChatglmChatStreamUrl('https://evil.example/chatglm/agent-api/chat/stream'), false);
    assert.equal(isChatglmBlockedTaskStreamUrl('https://chatglm.cn/chatglm/mainchat-api/engine/stream'), true);
    assert.equal(isChatglmBlockedTaskStreamUrl('https://chatglm.cn/chatglm/agent-api/stream'), true);
    assert.equal(isChatglmBlockedTaskStreamUrl('https://chatglm.cn/chatglm/backend-api/assistant/stream'), true);
    assert.equal(isChatglmAvailableModelsUrl('https://chatglm.cn/chatglm/agent-api/operation/detail?tag=available_models_v2'), true);
    assert.equal(isChatglmUserInfoUrl('https://chatglm.cn/chatglm/user-api/user/info'), true);
});

test('4. parseChatglmSseBody：精准合并增量帧与 meta_data.full 快照帧、严格隔离 think/text、过滤工具块与识别错误', () => {
    // 4a. 实测格式：init -> think 增量 -> think full finish -> text 增量 -> text full finish（无重复！）
    const sse = [
        'data: {"id":"m1","conversation_id":"c1","parts":[],"status":"init","last_error":{},"meta_data":{}}',
        'data: {"id":"m1","conversation_id":"c1","parts":[{"id":"m1","logic_id":"L_think","role":"assistant","content":[{"type":"think","think":"23×"}],"status":"init"}],"status":"init","last_error":{},"meta_data":{}}',
        'data: {"id":"m1","conversation_id":"c1","parts":[{"id":"m1","logic_id":"L_think","role":"assistant","content":[{"type":"think","think":"19 = 437"}],"status":"init"}],"status":"init","last_error":{},"meta_data":{}}',
        'data: {"id":"m1","conversation_id":"c1","parts":[{"id":"m1","logic_id":"L_think","role":"assistant","content":[{"type":"think","think":"23×19 = 437"}],"status":"finish"}],"status":"init","last_error":{},"meta_data":{"full":true}}',
        'data: {"id":"m1","conversation_id":"c1","parts":[{"id":"m1","logic_id":"L_tool","role":"assistant","content":[{"type":"tool_calls","name":"web_search"},{"type":"tool_result","text":"不应泄漏"}],"meta_data":{"show_type":"mc_tool_result2"},"status":"finish"}],"status":"init","last_error":{},"meta_data":{"full":true}}',
        'data: {"id":"m1","conversation_id":"c1","parts":[{"id":"m1","logic_id":"L_text","role":"assistant","content":[{"type":"text","text":"答案是 "}],"status":"init"}],"status":"init","last_error":{},"meta_data":{}}',
        'data: {"id":"m1","conversation_id":"c1","parts":[{"id":"m1","logic_id":"L_text","role":"assistant","content":[{"type":"text","text":"437"}],"status":"init"}],"status":"init","last_error":{},"meta_data":{}}',
        'data: {"id":"m1","conversation_id":"c1","parts":[{"id":"m1","logic_id":"L_text","role":"assistant","content":[{"type":"text","text":"答案是 437"}],"status":"finish"}],"status":"init","last_error":{},"meta_data":{"full":true}}'
    ].join('\n\n');

    const parsed = parseChatglmSseBody(sse);
    assert.equal(parsed.isComplete, true);
    assert.equal(parsed.isTerminalError, false);
    assert.equal(parsed.reasoning, '23×19 = 437');
    assert.equal(parsed.text, '答案是 437');
    assert.equal(parsed.diagnostics.filteredToolChunks >= 1, true);

    // 4b. 仅思考完成、正文未开始就断流 -> 严禁判为完成
    const thinkOnly = [
        'data: {"id":"m2","parts":[{"logic_id":"L1","role":"assistant","content":[{"type":"think","think":"草稿"}],"status":"finish"}],"status":"init","last_error":{},"meta_data":{"full":true}}'
    ].join('\n\n');
    const parsedThinkOnly = parseChatglmSseBody(thinkOnly);
    assert.equal(parsedThinkOnly.isComplete, false);
    assert.equal(parsedThinkOnly.text, '');

    // 4c. last_error / intervene / status=fail -> 严格判为终态错误
    const errSse = 'data: {"id":"m3","parts":[],"status":"init","last_error":{"intervene_text":"内容触发风控"},"meta_data":{}}';
    const parsedErr = parseChatglmSseBody(errSse);
    assert.equal(parsedErr.isTerminalError, true);
    assert.equal(parsedErr.isComplete, false);
    assert.equal(parsedErr.errorMessage, '内容触发风控');

    const partErrSse = 'data: {"id":"m4","parts":[{"logic_id":"L1","role":"assistant","status":"error","error":{"err_msg":"upstream_failed"}}],"status":"init","last_error":{},"meta_data":{}}';
    const parsedPartErr = parseChatglmSseBody(partErrSse);
    assert.equal(parsedPartErr.isTerminalError, true);
    assert.equal(parsedPartErr.isComplete, false);
});

test('5. DOM 兜底隔离与适配器完整流程：强制从任务模式切回对话模式、关闭联网、拦截任务流并输出结构化工具调用', async () => {
    // 5a. DOM 兜底严格隔离思考块与历史消息
    const domText = selectChatglmAnswerFromDomSnapshot({
        assistantTurns: [
            { messageId: 'old', status: 'finish', answerBlocks: [{ text: '历史回复', excluded: false }] },
            {
                messageId: 'new',
                status: 'finish',
                answerBlocks: [
                    { text: '思考过程不应泄露', excluded: true },
                    { text: '最终答案 437', excluded: false }
                ]
            }
        ]
    }, { baseline: { assistantTurnCount: 1 }, knownThinking: '思考过程不应泄露' });
    assert.equal(domText, '最终答案 437');

    // 所有候选均被排除时返回空
    assert.equal(selectChatglmAnswerFromDomSnapshot({
        assistantTurns: [{ messageId: 'm1', answerBlocks: [{ text: '思考过程', excluded: true }] }]
    }, { baseline: { assistantTurnCount: 0 } }), '');

    // 5b. 端到端 generate：初始为任务模式 + 联网开启 -> 自动切至对话模式 + 切 GLM-5.4 深度 + 关联网 + route 改写 + XML 工具调用
    const xmlToolReply = '<tool_call>\n<name>get_weather</name>\n<param name="city">Chengdu</param>\n</tool_call>';
    const page = createFakeChatglmPage({
        initialMode: 'task',
        initialModel: 'GLM-5.3-Flash',
        initialEffort: '快速',
        initialNetworkOff: false,
        sseFrames: [
            { id: 'm1', conversation_id: 'c1', parts: [{ logic_id: 't1', role: 'assistant', content: [{ type: 'think', think: '<tool_call><name>fake</name></tool_call>' }], status: 'finish' }], status: 'init', last_error: {}, meta_data: { full: true } },
            { id: 'm1', conversation_id: 'c1', parts: [{ logic_id: 'a1', role: 'assistant', content: [{ type: 'text', text: xmlToolReply }], status: 'finish' }], status: 'finish', last_error: {}, meta_data: { full: true } }
        ]
    });

    const genRes = await manifest.generate({ page, config: {} }, '请查成都天气', [], 'glm-5.4-thinking', { skipDomFallbackDelay: true });
    assert.equal(genRes.error, undefined);
    assert.equal(genRes.text, xmlToolReply);
    assert.equal(genRes.reasoning, '<tool_call><name>fake</name></tool_call>');

    const stats = page.getStats();
    assert.equal(stats.currentMode, 'chat', '必须已切回对话模式');
    assert.equal(stats.currentModel, 'GLM-5.4');
    assert.equal(stats.currentEffort, '深度');
    assert.equal(stats.networkOff, true, '必须已关闭联网搜索');
    assert.equal(stats.sendCount, 1);
    assert.equal(stats.remainingRoutes, 0, 'finally 必须精准解绑路由');
    assert.equal(stats.forwardedRequests.length, 1);
    assert.equal(stats.forwardedRequests[0].body.meta_data.chat_mode, 'main_chat');
    assert.equal(stats.forwardedRequests[0].body.meta_data.is_networking, false);
    assert.deepEqual(stats.forwardedRequests[0].body.meta_data.mcp_list, []);
    assert.equal(stats.forwardedRequests[0].body.meta_data.selected_model, 'glm-5.4');
    assert.equal(stats.forwardedRequests[0].body.meta_data.reasoning_effort, 'high');

    // 与现有 Tool Calling 流水线联调：思考块中的假标签被忽略，正文 XML 转为标准 OpenAI tool_calls
    const tools = [{
        type: 'function',
        function: {
            name: 'get_weather',
            description: 'Query weather',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
        }
    }];
    const parsedReq = await parseRequest(
        { model: 'glm-5.4-thinking', messages: [{ role: 'user', content: '查成都天气' }], tools },
        {
            tempDir: process.cwd(),
            imageLimit: 5,
            backendName: 'pool',
            getSupportedModels: () => ({ data: [{ id: 'glm-5.4-thinking' }] }),
            getImagePolicy: () => 'forbidden',
            getModelType: () => 'text',
            toolConfig: normalizeToolCallingConfig(undefined, {}),
            requestId: 'glm-tc-1',
            logger: { info() {}, warn() {}, debug() {}, error() {} }
        }
    );
    assert.equal(parsedReq.success, true);
    const tcOut = await runToolCallingPipeline({
        initialResult: genRes,
        toolContext: parsedReq.data.toolContext,
        toolConfig: normalizeToolCallingConfig(undefined, {}),
        retryGenerate: async () => ({ error: 'should_not_retry' }),
        meta: { requestId: 'glm-tc-1' }
    });
    assert.equal(tcOut.mode, 'tool_calls');
    assert.equal(tcOut.toolCalls.length, 1);
    assert.equal(tcOut.toolCalls[0].function.name, 'get_weather');
    assert.equal(tcOut.toolCalls[0].function.arguments, '{"city":"Chengdu"}');

    // 5c. 任务流端点 /chatglm/mainchat-api/engine/stream 必须 fail-closed 中止
    const taskPage = createFakeChatglmPage({
        initialMode: 'chat',
        initialNetworkOff: true,
        streamUrl: `${CHATGLM_ORIGIN}/chatglm/mainchat-api/engine/stream`,
        sseFrames: []
    });
    const blockedRes = await manifest.generate({ page: taskPage, config: {} }, '你好', [], 'glm-5.3-flash', { skipDomFallbackDelay: true });
    assert.ok(blockedRes.error && blockedRes.error.includes('task_mode_stream_blocked'));
    assert.equal(taskPage.getStats().abortedRequests.length, 1);
    assert.equal(taskPage.getStats().forwardedRequests.length, 0);

    // 5d. 图片输入显式拒绝
    const imgRes = await manifest.generate({ page, config: {} }, '看图', ['/tmp/a.png'], 'glm-5.4', {});
    assert.ok(imgRes.error && imgRes.retryable === false);
});

test('6. ChatGLM SSE 原生工具误调信号：精确区分 tool_calls/tool_result/mcp_tool/mc_tool_result2 与非工具块，并支持工具模式空正文纠错透传', async () => {
    // 6a. 仅含 image/file/widget/citation 过滤块 -> nativeToolAttempted 必须为 false，不得误判
    const nonToolSse = [
        'data: {"id":"m10","parts":[{"logic_id":"L_img","role":"assistant","content":[{"type":"image","url":"x"},{"type":"file","name":"a.pdf"},{"type":"widget"},{"type":"citation"}],"status":"finish"}],"status":"init","last_error":{},"meta_data":{"full":true}}',
        'data: {"id":"m10","parts":[{"logic_id":"L_txt","role":"assistant","content":[{"type":"text","text":"普通回答"}],"status":"finish"}],"status":"finish","last_error":{},"meta_data":{"full":true}}'
    ].join('\n\n');
    const nonToolParsed = parseChatglmSseBody(nonToolSse);
    assert.equal(nonToolParsed.isComplete, true);
    assert.equal(nonToolParsed.nativeToolAttempted, false);
    assert.equal(nonToolParsed.diagnostics.nativeToolChunks, 0);
    assert.equal(nonToolParsed.diagnostics.filteredToolChunks, 4);
    assert.equal(nonToolParsed.text, '普通回答');

    // 6b. 增量帧出现 tool_calls/mcp_tool，随后完整快照仅含正文 -> 已观察到的 nativeToolAttempted 必须保留，且不污染正文/思考
    const snapshotAfterNativeSse = [
        'data: {"id":"m11","parts":[{"logic_id":"L_t","role":"assistant","content":[{"type":"think","think":"规划一下"}],"status":"finish"}],"status":"init","last_error":{},"meta_data":{"full":true}}',
        'data: {"id":"m11","parts":[{"logic_id":"L_mcp","role":"assistant","content":[{"type":"tool_calls","name":"qingyan-context","arguments":"{\\"secret\\":1}"},{"type":"mcp_tool","name":"qingyan-context"}],"status":"init"}],"status":"init","last_error":{},"meta_data":{"if_increase_push":true}}',
        'data: {"id":"m11","parts":[{"logic_id":"L_res","role":"assistant","content":[{"type":"text","text":"SHOULD_NOT_LEAK"}],"meta_data":{"show_type":"mc_tool_result2"},"status":"finish"}],"status":"init","last_error":{},"meta_data":{"full":true}}',
        'data: {"id":"m11","parts":[{"logic_id":"L_txt","role":"assistant","content":[{"type":"text","text":"用命令行来查找这个文件："}],"status":"finish"}],"status":"finish","last_error":{},"meta_data":{"full":true}}'
    ].join('\n\n');
    const nativeParsed = parseChatglmSseBody(snapshotAfterNativeSse);
    assert.equal(nativeParsed.isComplete, true);
    assert.equal(nativeParsed.isTerminalError, false);
    assert.equal(nativeParsed.nativeToolAttempted, true);
    assert.equal(nativeParsed.diagnostics.nativeToolChunks, 3);
    assert.equal(nativeParsed.text, '用命令行来查找这个文件：');
    assert.equal(nativeParsed.reasoning, '规划一下');
    assert.equal(nativeParsed.text.includes('SHOULD_NOT_LEAK'), false);
    assert.equal(nativeParsed.text.includes('qingyan-context'), false);

    // 6c. 终态错误即使包含原生工具块，仍按错误处理不误判成功
    const errWithNativeSse = [
        'data: {"id":"m12","parts":[{"logic_id":"L_mcp","role":"assistant","content":[{"type":"tool_calls","name":"qingyan-context"}],"status":"init"}],"status":"init","last_error":{},"meta_data":{}}',
        'data: {"id":"m12","parts":[],"status":"fail","last_error":{"err_msg":"upstream_error"},"meta_data":{}}'
    ].join('\n\n');
    const errNativeParsed = parseChatglmSseBody(errWithNativeSse);
    assert.equal(errNativeParsed.isTerminalError, true);
    assert.equal(errNativeParsed.isComplete, false);
    assert.equal(errNativeParsed.nativeToolAttempted, true);

    // 6d. generate() 端到端透传 nativeToolAttempted，且仅当 allowNativeToolRecovery=true 时允许完整 SSE 原生误调空正文进入流水线
    const emptyNativeFrames = [
        { id: 'm13', conversation_id: 'c13', parts: [{ logic_id: 'L_mcp', role: 'assistant', content: [{ type: 'tool_calls', name: 'qingyan-context' }], status: 'finish' }], status: 'finish', last_error: {}, meta_data: { full: true } }
    ];

    // 普通聊天（无 allowNativeToolRecovery）：空正文仍严格报错
    const plainEmptyPage = createFakeChatglmPage({
        initialMode: 'chat',
        initialModel: 'GLM-5.4',
        initialEffort: '快速',
        initialNetworkOff: true,
        sseFrames: emptyNativeFrames
    });
    const plainEmptyRes = await manifest.generate({ page: plainEmptyPage, config: {} }, '你好', [], 'glm-5.4', { skipDomFallbackDelay: true });
    assert.equal(plainEmptyRes.error, '回复内容为空');

    // 工具调用模式（allowNativeToolRecovery=true）：透传 { text: '', nativeToolAttempted: true } 供流水线触发静默纠错
    const toolEmptyPage = createFakeChatglmPage({
        initialMode: 'chat',
        initialModel: 'GLM-5.4',
        initialEffort: '快速',
        initialNetworkOff: true,
        sseFrames: emptyNativeFrames
    });
    const toolEmptyRes = await manifest.generate(
        { page: toolEmptyPage, config: {} },
        '找文件',
        [],
        'glm-5.4',
        { skipDomFallbackDelay: true, allowNativeToolRecovery: true }
    );
    assert.equal(toolEmptyRes.error, undefined);
    assert.equal(toolEmptyRes.text, '');
    assert.equal(toolEmptyRes.nativeToolAttempted, true);

    // 有短过渡正文 + 原生误调信号 -> 正常透传正文与 nativeToolAttempted: true
    const shortTextNativePage = createFakeChatglmPage({
        initialMode: 'chat',
        initialModel: 'GLM-5.4',
        initialEffort: '快速',
        initialNetworkOff: true,
        sseFrames: [
            { id: 'm14', conversation_id: 'c14', parts: [{ logic_id: 'L_mcp', role: 'assistant', content: [{ type: 'tool_calls', name: 'qingyan-context' }], status: 'finish' }], status: 'init', last_error: {}, meta_data: { full: true } },
            { id: 'm14', conversation_id: 'c14', parts: [{ logic_id: 'L_txt', role: 'assistant', content: [{ type: 'text', text: '用命令行来查找这个文件：' }], status: 'finish' }], status: 'finish', last_error: {}, meta_data: { full: true } }
        ]
    });
    const shortRes = await manifest.generate(
        { page: shortTextNativePage, config: {} },
        '找文件',
        [],
        'glm-5.4',
        { skipDomFallbackDelay: true, allowNativeToolRecovery: true }
    );
    assert.equal(shortRes.error, undefined);
    assert.equal(shortRes.text, '用命令行来查找这个文件：');
    assert.equal(shortRes.nativeToolAttempted, true);
});

test('7. ChatGLM 工具菜单非遮挡 CLICK_TIMEOUT 受控回退、TARGET_OCCLUDED 严格阻断与无 Escape 弹窗点击外部收起', async () => {
    // 7a. `+` 按钮拟人点击触发 CLICK_TIMEOUT -> 受控原生点击降级成功打开菜单并完成关闭联网搜索（绝不直接 502）
    {
        let addMenuOpen = false;
        let netMenuOpen = false;
        let networkOff = false;
        let nativeAddClickCount = 0;

        const makeLoc = ({
            visible = () => true,
            text = () => '',
            attrs = () => ({}),
            box = () => ({ x: 227, y: 364, width: 32, height: 32 }),
            onNativeClick = null,
            onHandleClick = null,
            onHover = null,
            occluded = false,
            subVisible = () => false
        }) => {
            const loc = {
                async count() { return visible() ? 1 : 0; },
                nth() { return loc; },
                first() { return loc; },
                async isVisible() { return visible(); },
                async boundingBox() { return visible() ? box() : null; },
                async innerText() { return text(); },
                async getAttribute(k) { return attrs()[k] ?? null; },
                async evaluate(fn) {
                    if (occluded) return { inView: true, occluded: true, hitTag: 'DIV', hitClass: 'el-overlay' };
                    return { inView: true, occluded: false };
                },
                async hover() { if (onHover) onHover(); },
                async click(opts) {
                    if (onNativeClick) return await onNativeClick(opts);
                },
                async elementHandle() {
                    return {
                        async scrollIntoViewIfNeeded() { },
                        async boundingBox() { return visible() ? box() : null; },
                        async evaluate(_fn, arg) {
                            if (arg && typeof arg === 'object' && 'x' in arg) {
                                return { ok: !occluded, reason: occluded ? 'occluded' : 'ok', hitTag: occluded ? 'DIV' : null, hitClass: occluded ? 'el-overlay' : '' };
                            }
                            return visible() ? box() : null;
                        },
                        async click() {
                            if (onHandleClick) return await onHandleClick();
                        },
                        asElement() { return this; }
                    };
                },
                locator() {
                    return makeLoc({ visible: subVisible });
                }
            };
            return loc;
        };

        const page = {
            _humanizeCursorMode: false,
            viewportSize: () => ({ width: 1280, height: 720 }),
            keyboard: { async press() { } },
            mouse: { async click() { addMenuOpen = false; netMenuOpen = false; } },
            async evaluate() { return { width: 1280, height: 720, x: 640, y: 40 }; },
            locator(sel) {
                if (sel === 'button.network-status-button') {
                    return makeLoc({
                        visible: () => networkOff,
                        attrs: () => ({ class: networkOff ? 'network-status-button' : 'network-status-button network-status-button--active' })
                    });
                }
                if (sel.includes('tool-icon-button--add-menu') || sel === 'button[aria-label="添加"]') {
                    return makeLoc({
                        onHandleClick: async () => { throw new Error('CLICK_TIMEOUT(resolve_element)'); },
                        onNativeClick: async (opts) => {
                            assert.notEqual(opts?.force, true, '受控原生点击降级严禁使用 force:true 穿透遮挡');
                            nativeAddClickCount += 1;
                            addMenuOpen = true;
                        }
                    });
                }
                if (sel.includes('chat-sender-add-popover')) {
                    return makeLoc({ visible: () => addMenuOpen, box: () => ({ x: 139, y: 404, width: 160, height: 94 }) });
                }
                if (sel.includes('chat-sender-network-popover')) {
                    return makeLoc({ visible: () => netMenuOpen, box: () => ({ x: 305, y: 430, width: 180, height: 88 }) });
                }
                if (sel === 'button.sender-add-menu__row') {
                    return makeLoc({
                        visible: () => addMenuOpen,
                        text: () => '联网搜索',
                        box: () => ({ x: 145, y: 450, width: 148, height: 34 }),
                        onHover: () => { netMenuOpen = true; },
                        onHandleClick: () => { netMenuOpen = true; },
                        onNativeClick: () => { netMenuOpen = true; }
                    });
                }
                if (sel === 'button.sender-network-menu__row') {
                    return makeLoc({
                        visible: () => netMenuOpen,
                        text: () => '关闭 不再联网获取信息',
                        box: () => ({ x: 312, y: 472, width: 166, height: 34 }),
                        onHandleClick: () => { networkOff = true; netMenuOpen = false; addMenuOpen = false; },
                        subVisible: () => networkOff
                    });
                }
                return makeLoc({ visible: () => false });
            }
        };

        const res = await ensureChatglmWebSearchDisabled(page, { controlClickTimeoutMs: 600 });
        assert.equal(res.ok, true, `非遮挡 CLICK_TIMEOUT 时 + 菜单应经受控降级成功关闭联网，实际: ${JSON.stringify(res)}`);
        assert.equal(networkOff, true);
        assert.equal(nativeAddClickCount, 1);
    }

    // 7b. `+` 按钮被遮挡（TARGET_OCCLUDED）时严禁任何原生/DOM 穿透回退，必须 fail-closed 阻断
    {
        let nativeClickCalled = 0;
        const occludedLoc = {
            async count() { return 1; },
            nth() { return occludedLoc; },
            first() { return occludedLoc; },
            async isVisible() { return true; },
            async boundingBox() { return { x: 227, y: 364, width: 32, height: 32 }; },
            async getAttribute() { return ''; },
            async evaluate() { return { inView: true, occluded: true, hitTag: 'DIV', hitClass: 'el-overlay-modal' }; },
            async click() { nativeClickCalled += 1; }
        };
        const occludedPage = {
            _humanizeCursorMode: false,
            keyboard: { async press() { } },
            locator(sel) {
                if (sel.includes('tool-icon-button--add-menu')) return occludedLoc;
                return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
            }
        };
        const resOccluded = await ensureChatglmWebSearchDisabled(occludedPage, { controlClickTimeoutMs: 400 });
        assert.equal(resOccluded.ok, false, '目标被遮挡时必须严格 fail-closed 拒绝');
        assert.match(resOccluded.error, /TARGET_OCCLUDED/);
        assert.equal(nativeClickCalled, 0, 'TARGET_OCCLUDED 严禁触发任何原生点击穿透');
    }

    // 7b-2. 存在未排空在途操作时，受控降级必须拒绝执行原生点击，防止与滞留操作重叠误点
    {
        let nativeClickCalled = 0;
        const page = {
            _humanizeCursorMode: false,
            viewportSize: () => ({ width: 1280, height: 720 }),
            keyboard: { async press() { } },
            locator(sel) {
                if (sel.includes('tool-icon-button--add-menu') || sel === 'button[aria-label="添加"]') {
                    const loc = {
                        async count() { return 1; },
                        nth() { return loc; },
                        first() { return loc; },
                        async isVisible() { return true; },
                        async boundingBox() { return { x: 227, y: 364, width: 32, height: 32 }; },
                        async getAttribute() { return ''; },
                        async evaluate() { return { inView: true, occluded: false }; },
                        async click() { nativeClickCalled += 1; },
                        async elementHandle() {
                            return {
                                async boundingBox() { return { x: 227, y: 364, width: 32, height: 32 }; },
                                async evaluate(_fn, arg) {
                                    if (arg && typeof arg === 'object' && 'x' in arg) return { ok: true, reason: 'ok' };
                                    return { x: 227, y: 364, width: 32, height: 32 };
                                },
                                async click() { throw new Error('CLICK_TIMEOUT(mouse_click)'); },
                                asElement() { return this; }
                            };
                        }
                    };
                    return loc;
                }
                return { async count() { return 0; }, nth() { return null; }, first() { return { async count() { return 0; } }; } };
            }
        };
        // 登记一个挂起超过预算的在途操作
        trackInFlightPageOperation(page, new Promise(() => { }));
        const resBusy = await ensureChatglmWebSearchDisabled(page, { controlClickTimeoutMs: 250 });
        assert.equal(resBusy.ok, false, '在途操作未排空时绝不得执行原生点击降级');
        assert.equal(nativeClickCalled, 0, '在途操作未排空时原生点击调用次数必须为 0');
    }

    // 7c. 实测 `.chat-sender-add-popover` 不响应 Escape：closeChatglmPopups 必须通过安全空白区域点击将其关闭
    {
        let popoverOpen = true;
        const outsideClicks = [];
        const page = {
            keyboard: { async press() { /* Escape 故意不关闭浮层，复刻实测行为 */ } },
            async evaluate() { return { x: 704, y: 24 }; },
            mouse: {
                async click(x, y) {
                    outsideClicks.push({ x, y });
                    popoverOpen = false;
                }
            },
            locator(sel) {
                if (sel.includes('chat-sender-add-popover')) {
                    const loc = {
                        async count() { return popoverOpen ? 1 : 0; },
                        nth() { return loc; },
                        async isVisible() { return popoverOpen; },
                        async boundingBox() { return popoverOpen ? { x: 139, y: 404, width: 160, height: 94 } : null; }
                    };
                    return loc;
                }
                return { async count() { return 0; }, nth() { return null; } };
            }
        };
        const closeRes = await closeChatglmPopups(page, { popupSelectors: ['.chat-sender-add-popover'] });
        assert.equal(closeRes.closed, true, 'Escape 无效时应通过安全空白区点击收起浮层');
        assert.equal(outsideClicks.length, 1);
        assert.deepEqual(outsideClicks[0], { x: 704, y: 24 });
    }
});

test('8. ChatGLM 原生工具死循环看门狗：旧 DOM 不误计、1~2 次放过、第 3 次仅停止 1 次并早退熔断；普通聊天/取消/失权均安全退出', async () => {
    // 8a. 单元测试 watchChatglmNativeToolLoop：历史轮次节点绝不计入；1~2 次不触发；第 3 次 qingyan-context 立即触发
    {
        const turns = [
            { messageId: 'hist-1', nativeToolNodes: [{ name: 'qingyan-context' }, { name: 'qingyan-context' }, { name: 'qingyan-context' }] }
        ];
        let evalCount = 0;
        const page = {
            isClosed: () => false,
            async evaluate() {
                evalCount += 1;
                if (evalCount === 1) {
                    // 仅历史轮次有 3 个工具节点，当前无新轮次 -> 必须为 0
                    return { assistantTurns: turns.map(t => ({ ...t })) };
                }
                if (evalCount === 2) {
                    // 新轮次出现 1 次 -> 不触发
                    return { assistantTurns: [...turns, { messageId: 'cur-1', nativeToolNodes: [{ name: 'qingyan-context' }] }] };
                }
                if (evalCount === 3) {
                    // 新轮次出现 2 次 -> 不触发（留出模型自恢复空间）
                    return { assistantTurns: [...turns, { messageId: 'cur-1', nativeToolNodes: [{ name: 'qingyan-context' }, { name: 'qingyan-context' }] }] };
                }
                // 第 4 次轮询：新轮次累计 3 次 -> 触发熔断
                return {
                    assistantTurns: [
                        ...turns,
                        {
                            messageId: 'cur-1',
                            nativeToolNodes: [
                                { name: 'qingyan-context', text: '检索会话历史中的文献名称' },
                                { name: 'qingyan-context', text: '检索会话历史中的文献名称' },
                                { name: 'qingyan-context', text: '检索会话历史中的文献名称' }
                            ]
                        }
                    ]
                };
            }
        };

        const baseline = { assistantTurnCount: 1, existingMessageIds: ['hist-1'] };
        const watcher = watchChatglmNativeToolLoop(page, {
            baseline,
            threshold: 3,
            pollIntervalMs: 30,
            evalTimeoutMs: 300
        });
        const res = await watcher.promise;
        assert.equal(res.triggered, true, '第 3 次 qingyan-context 必须触发熔断');
        assert.equal(res.toolCount, 3);
        assert.equal(res.qingyanContextCount, 3);
        assert.equal(res.pollCount, 4, '前 3 轮采样（0/1/2）绝不得误触发');
        assert.ok(Number.isFinite(res.firstDetectedAt), '必须记录首次发现时间戳');
    }

    // 8b. 取消信号与页面所有权失效时，看门狗必须立即停止且不触发熔断
    {
        const ac = new AbortController();
        const page = {
            isClosed: () => false,
            async evaluate() {
                return { assistantTurns: [{ messageId: 'cur', nativeToolNodes: [{ name: 'qingyan-context' }] }] };
            }
        };
        const watcherAbort = watchChatglmNativeToolLoop(page, {
            baseline: { assistantTurnCount: 0, existingMessageIds: [] },
            threshold: 3,
            pollIntervalMs: 30,
            signal: ac.signal
        });
        setTimeout(() => ac.abort(), 45);
        const abortRes = await watcherAbort.promise;
        assert.equal(abortRes.triggered, false);
        assert.equal(abortRes.reason, 'aborted');

        let owner = true;
        const watcherOwner = watchChatglmNativeToolLoop(page, {
            baseline: { assistantTurnCount: 0, existingMessageIds: [] },
            threshold: 3,
            pollIntervalMs: 30,
            isPageOwner: () => owner
        });
        setTimeout(() => { owner = false; }, 45);
        const ownerRes = await watcherOwner.promise;
        assert.equal(ownerRes.triggered, false);
        assert.equal(ownerRes.reason, 'not_page_owner');
    }

    // 8c. 端到端 generate()：工具调用模式出现 3 次 qingyan-context 死循环 -> 远早于 waitTimeout 主动停止（Stop 仅点击 1 次）并返回 nativeToolAttempted + nativeToolLoopAborted
    {
        const baseTurns = [
            { messageId: 'old-turn', nativeToolNodes: [{ name: 'qingyan-context' }, { name: 'qingyan-context' }, { name: 'qingyan-context' }] }
        ];
        const liveTurns = [...baseTurns];
        let generating = false;
        let stopClickCount = 0;

        const page = createFakeChatglmPage({
            initialMode: 'chat',
            initialModel: 'GLM-5.4',
            initialEffort: '极致',
            initialNetworkOff: true,
            sseFrames: null, // 模拟 SSE 流挂起不结束
            domTurns: liveTurns
        });
        const origLocator = page.locator.bind(page);
        page.locator = (sel) => {
            if (sel.includes('send-button--stop')) {
                const stopLoc = {
                    count: async () => (generating ? 1 : 0),
                    nth: () => stopLoc,
                    first: () => stopLoc,
                    isVisible: async () => generating,
                    isDisabled: async () => false,
                    getAttribute: async (k) => {
                        if (k === 'class') return generating ? 'send-button send-button--stop' : 'send-button';
                        if (k === 'aria-label') return generating ? '停止生成' : '发送';
                        return null;
                    },
                    boundingBox: async () => (generating ? { x: 640, y: 580, width: 34, height: 34 } : null),
                    elementHandle: async () => ({
                        boundingBox: async () => (generating ? { x: 640, y: 580, width: 34, height: 34 } : null),
                        click: async () => {
                            stopClickCount += 1;
                            generating = false;
                        },
                        evaluate: async () => ({ ok: true, x: 640, y: 580, width: 34, height: 34 })
                    }),
                    evaluate: async () => generating
                };
                return stopLoc;
            }
            const loc = origLocator(sel);
            if (sel.includes('send-button') && !sel.includes('--stop')) {
                const origHandle = loc.elementHandle.bind(loc);
                loc.elementHandle = async () => {
                    const h = await origHandle();
                    const origClick = h.click.bind(h);
                    h.click = async () => {
                        generating = true;
                        await origClick();
                        // 模拟服务端不断追加 qingyan-context 原生工具节点（1 -> 2 -> 3）
                        setTimeout(() => {
                            liveTurns.push({
                                messageId: 'new-loop-turn',
                                nativeToolNodes: [{ name: 'qingyan-context' }]
                            });
                        }, 40);
                        setTimeout(() => {
                            liveTurns[liveTurns.length - 1].nativeToolNodes.push({ name: 'qingyan-context' });
                        }, 90);
                        setTimeout(() => {
                            liveTurns[liveTurns.length - 1].nativeToolNodes.push({ name: 'qingyan-context' });
                        }, 140);
                    };
                    return h;
                };
            }
            return loc;
        };

        const t0 = Date.now();
        const res = await manifest.generate(
            { page, config: { backend: { pool: { waitTimeout: 10000 } } } },
            '请读取本地 PDF',
            [],
            'glm-5.4-deep-thinking',
            {
                skipDomFallbackDelay: true,
                allowNativeToolRecovery: true,
                nativeToolLoopThreshold: 3,
                nativeToolWatchIntervalMs: 35,
                nativeToolWatchEvalTimeoutMs: 300,
                stopBudgetMs: 1200
            }
        );
        const elapsed = Date.now() - t0;

        assert.ok(elapsed < 4000, `看门狗应在远早于 10s waitTimeout 内熔断，实际 ${elapsed}ms`);
        assert.equal(res.error, undefined);
        assert.equal(res.text, '');
        assert.equal(res.nativeToolAttempted, true);
        assert.equal(res.nativeToolLoopAborted, true);
        assert.equal(res.pageCleanupConfirmed, true);
        assert.equal(stopClickCount, 1, 'Stop 按钮必须且仅能点击 1 次');
        assert.equal(res.nativeToolWatchDiagnostics?.toolCount, 3);
        assert.equal(res.nativeToolWatchDiagnostics?.qingyanContextCount, 3);
        assert.equal(res.nativeToolWatchDiagnostics?.stopSucceeded, true);
        assert.equal(page.getStats().remainingRoutes, 0, '熔断后路由必须已解绑');

        // 8d. 接续进入工具调用流水线：nativeToolLoopAborted 触发有限静默纠错，且纠错提示包含禁止 qingyan-context 与外部工具说明，成功后返回标准 tool_calls
        let capturedRetryPrompt = '';
        const tcOut = await runToolCallingPipeline({
            initialResult: res,
            toolContext: {
                tools: [{
                    name: 'Read',
                    description: 'Read local file',
                    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
                }],
                toolChoice: { mode: 'auto' },
                parallelToolCalls: true,
                prompt: 'BASE_PROMPT'
            },
            toolConfig: {
                fallback_cleaner: { enabled: false },
                silent_retry: { enabled: true, max_retries: 1 }
            },
            retryGenerate: async (retryPrompt) => {
                capturedRetryPrompt = retryPrompt;
                return { text: '<bridge_call>\n<name>Read</name>\n<bridge_param name="path">/docs/paper.pdf</bridge_param>\n</bridge_call>' };
            }
        });
        assert.equal(tcOut.mode, 'tool_calls');
        assert.equal(tcOut.toolCalls[0].function.name, 'Read');
        assert.ok(capturedRetryPrompt.includes('循环被强制中止'));
        assert.ok(capturedRetryPrompt.includes('qingyan-context'));
    }

    // 8e. 普通聊天（allowNativeToolRecovery 未启用）绝不启动原生工具看门狗
    {
        let evalSawWatchdogQuery = false;
        const page = createFakeChatglmPage({
            initialMode: 'chat',
            initialModel: 'GLM-5.4',
            initialEffort: '快速',
            initialNetworkOff: true,
            sseFrames: [
                { id: 'm-plain', conversation_id: 'c-plain', parts: [{ logic_id: 'a1', role: 'assistant', content: [{ type: 'text', text: '普通聊天回复' }], status: 'finish' }], status: 'finish', last_error: {}, meta_data: { full: true } }
            ]
        });
        const origEval = page.evaluate.bind(page);
        page.evaluate = async (fn, arg) => {
            if (String(fn).includes('process-node--tool') || String(fn).includes('QINGYAN_RE')) {
                evalSawWatchdogQuery = true;
            }
            return await origEval(fn, arg);
        };
        const plainRes = await manifest.generate({ page, config: {} }, '你好', [], 'glm-5.4', { skipDomFallbackDelay: true });
        assert.equal(plainRes.text, '普通聊天回复');
        assert.equal(evalSawWatchdogQuery, false, '普通聊天绝不得启动原生工具循环看门狗');
    }

    // 8f. 正常超时（responseWaiter 超时）与 unroute 挂死：超时自动点击 Stop；unroute 挂死在预算内返回并标记页面毒化与 pageCleanupConfirmed=false
    {
        let generating = false;
        let stopClicks = 0;
        const page = createFakeChatglmPage({
            initialMode: 'chat',
            initialModel: 'GLM-5.4',
            initialEffort: '快速',
            initialNetworkOff: true,
            sseFrames: null // 模拟响应超时
        });
        // 让 page.unroute 永不返回以测试有界清理
        page.unroute = () => new Promise(() => { });
        const origLocator = page.locator.bind(page);
        page.locator = (sel) => {
            if (sel.includes('send-button--stop')) {
                const stopLoc = {
                    count: async () => (generating ? 1 : 0),
                    nth: () => stopLoc,
                    first: () => stopLoc,
                    isVisible: async () => generating,
                    isDisabled: async () => false,
                    getAttribute: async (k) => (k === 'class' ? (generating ? 'send-button send-button--stop' : 'send-button') : (generating ? '停止生成' : '发送')),
                    boundingBox: async () => (generating ? { x: 640, y: 580, width: 34, height: 34 } : null),
                    elementHandle: async () => ({
                        boundingBox: async () => (generating ? { x: 640, y: 580, width: 34, height: 34 } : null),
                        click: async () => { stopClicks += 1; generating = false; },
                        evaluate: async () => ({ ok: true, x: 640, y: 580, width: 34, height: 34 })
                    }),
                    evaluate: async () => generating
                };
                return stopLoc;
            }
            const loc = origLocator(sel);
            if (sel.includes('send-button') && !sel.includes('--stop')) {
                const origHandle = loc.elementHandle.bind(loc);
                loc.elementHandle = async () => {
                    const h = await origHandle();
                    const origClick = h.click.bind(h);
                    h.click = async () => {
                        generating = true;
                        await origClick();
                    };
                    return h;
                };
            }
            return loc;
        };

        const t0 = Date.now();
        const timeoutRes = await manifest.generate(
            { page, config: { backend: { pool: { waitTimeout: 180 } } } },
            '测试超时停止',
            [],
            'glm-5.4',
            { skipDomFallbackDelay: true, stopBudgetMs: 900, unrouteTimeoutMs: 120 }
        );
        const elapsed = Date.now() - t0;

        assert.ok(elapsed < 4000, `超时停止 + unroute 超时保护应在短时间内退出，实际 ${elapsed}ms`);
        assert.ok(timeoutRes.error, '响应超时应返回错误');
        assert.equal(stopClicks, 1, '响应超时必须自动点击一次 Stop 停止后台生成');
        assert.equal(timeoutRes.pageCleanupConfirmed, false, 'unroute 超时必须上报 pageCleanupConfirmed=false 通知 Worker 隔离页面');
        assert.equal(isPageInteractionPoisoned(page), true, 'unroute 超时必须标记页面毒化禁止直接复用');
    }
});
