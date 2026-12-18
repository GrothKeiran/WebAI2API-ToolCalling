import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';

import {
    manifest as chatglmManifest
} from '../src/backend/adapter/chatglm_text.js';
import { CHATGLM_ORIGIN } from '../src/backend/catalog/chatglm.js';

const VIEWPORTS = [
    { name: '1280x720', width: 1280, height: 720 },
    { name: '1100x640', width: 1100, height: 640 },
    { name: '900x600', width: 900, height: 600 },
    { name: '767x600', width: 767, height: 600 },
    { name: '760x600', width: 760, height: 600 }
];

/**
 * 构建高保真 ChatGLM 离线 HTML Fixture（复刻实测 DOM 结构、CSS 类与交互行为，严禁外发任何真实网络请求）：
 * - 侧边栏（含新对话、搜索历史等不应误点的按钮）
 * - 首页模式切换栏 `div.mode-switch[aria-label="切换聊天模式"]`（对话 / 任务）
 * - 输入框 `textarea.el-textarea__inner`
 * - 模型/思考强度触发器 `button.think-mode-button` -> `.el-popper.chat-sender-think-popover` + `.sender-think-sub-popover`
 * - `+` 菜单 `button.tool-icon-button--add-menu[aria-label="添加"]` -> `.chat-sender-add-popover` -> `.chat-sender-network-popover`（自动 / 关闭）
 * - 联网状态徽标 `button.network-status-button`
 * - 发送按钮 `button.send-button[aria-label="发送"]`（空输入时使用 `send-button--disabled` 类，原生 `disabled` 为 false！）
 * - 页面内事件探针：记录 `mousemove`、`mousedown`、`mouseup`、`click`、侧栏误点次数与 `NaN` 坐标
 */
function buildChatglmFixtureHtml({ initialMode = 'task', initialNetworkOn = true, forceTaskStreamBug = false } = {}) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>智谱清言 Offline Layout Fixture</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: sans-serif; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: #fff; color: #1f2329; }
  .app-shell { display: flex; width: 100vw; height: 100vh; }
  aside.sidebar { width: 220px; flex-shrink: 0; border-right: 1px solid #eceef2; padding: 12px; display: flex; flex-direction: column; gap: 8px; background: #f8f9fb; }
  @media (max-width: 820px) {
    aside.sidebar { width: 64px; padding: 8px; }
    aside.sidebar .label { display: none; }
  }
  .sidebar-nav__item { height: 36px; border: 1px solid #e0e3eb; border-radius: 8px; background: #fff; cursor: pointer; padding: 0 10px; text-align: left; }
  main.chat-main { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; padding: 16px; position: relative; overflow: hidden; }
  .chat-list { flex: 1; width: 100%; max-width: 720px; overflow-y: auto; padding-bottom: 12px; }
  .chat-sender { width: 100%; max-width: 720px; border: 1px solid #dce1eb; border-radius: 16px; padding: 12px 14px; background: #fff; position: relative; box-shadow: 0 2px 10px rgba(0,0,0,0.04); }
  textarea.el-textarea__inner { width: 100%; min-height: 54px; max-height: 120px; border: none; outline: none; resize: none; font-size: 14px; line-height: 1.5; }
  .sender-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; flex-wrap: nowrap; }
  .toolbar-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .toolbar-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
  .tool-icon-button--add-menu { width: 32px; height: 32px; border-radius: 50%; border: 1px solid #dce1eb; background: #fff; cursor: pointer; font-size: 16px; }
  .mode-switch { display: inline-flex; background: #f2f4f8; border-radius: 16px; padding: 2px; gap: 2px; }
  .mode-switch__item { border: none; background: transparent; padding: 5px 12px; border-radius: 14px; cursor: pointer; font-size: 13px; color: #555; }
  .mode-switch__item--active { background: #fff; color: #111; font-weight: 600; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
  .network-status-button { border: 1px solid #d9dee8; border-radius: 14px; padding: 4px 10px; background: #f5f7fa; color: #666; font-size: 12px; cursor: pointer; display: none; }
  .network-status-button.visible { display: inline-flex; align-items: center; }
  .network-status-button--active { border-color: #1677ff; color: #1677ff; background: #e6f4ff; }
  .think-mode-button { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 14px; border: 1px solid #dce1eb; background: #fff; cursor: pointer; font-size: 12px; white-space: nowrap; }
  .send-button { width: 34px; height: 34px; border-radius: 50%; border: none; background: #1677ff; color: #fff; cursor: pointer; font-size: 14px; }
  .send-button--disabled { background: #c9d2e3; cursor: not-allowed; }
  .el-popper { position: fixed; z-index: 2000; background: #fff; border: 1px solid #dce1eb; border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.12); padding: 6px; display: none; }
  .el-popper.open { display: block; }
  .chat-sender-think-popover { right: 56px; bottom: 84px; width: 220px; }
  .sender-think-sub-popover { right: 282px; bottom: 84px; width: 170px; }
  .chat-sender-add-popover { left: 24px; bottom: 84px; width: 170px; }
  .chat-sender-network-popover { left: 200px; bottom: 84px; width: 190px; }
  @media (max-width: 820px) {
    .chat-sender-think-popover { right: 12px; bottom: 84px; width: 200px; }
    .sender-think-sub-popover { right: 218px; bottom: 84px; width: 150px; }
  }
  .sender-think-menu__row--model,
  .sender-think-menu__row--has-submenu,
  .sender-think-sub-menu__row,
  .sender-add-menu__row,
  .sender-network-menu__row {
    width: 100%; display: flex; justify-content: space-between; align-items: center;
    padding: 8px 10px; border: none; background: transparent; border-radius: 8px; cursor: pointer; font-size: 13px; text-align: left;
  }
  .sender-think-menu__row--model:hover,
  .sender-think-menu__row--has-submenu:hover,
  .sender-think-sub-menu__row:hover,
  .sender-add-menu__row:hover,
  .sender-network-menu__row:hover { background: #f3f5f9; }
</style>
</head>
<body>
<div class="app-shell">
  <aside class="sidebar">
    <button type="button" class="sidebar-nav__item" aria-label="新对话"><span class="label">新对话</span></button>
    <button type="button" class="sidebar-nav__item" aria-label="搜索历史"><span class="label">搜索历史</span></button>
  </aside>
  <main class="chat-main">
    <div class="chat-list"><div class="messages-wrapper" id="messages"></div></div>
    <div class="chat-sender" id="sender">
      <textarea class="el-textarea__inner" placeholder="${initialMode === 'task' ? '处理复杂工作' : '和我聊聊天吧～'}"></textarea>
      <div class="sender-toolbar">
        <div class="toolbar-left">
          <button type="button" class="tool-icon-button--add-menu" aria-label="添加">+</button>
          <div class="mode-switch" aria-label="切换聊天模式" data-tour="mode-switch">
            <button type="button" class="mode-switch__item ${initialMode === 'chat' ? 'mode-switch__item--active' : ''}" data-mode="chat">对话</button>
            <button type="button" class="mode-switch__item ${initialMode === 'task' ? 'mode-switch__item--active' : ''}" data-mode="task">任务</button>
          </div>
          <button type="button" class="network-status-button ${initialNetworkOn ? '' : 'visible'}" title="联网已关闭，无法搜索信息">联网已关</button>
        </div>
        <div class="toolbar-right">
          <button type="button" class="think-mode-button">
            <span class="model-name">GLM-5.3-Flash</span>
            <span class="think-text">快速</span>
            <span class="think-mode-button__arrow">▾</span>
          </button>
          <button type="button" class="send-button send-button--disabled" aria-label="发送">↑</button>
        </div>
      </div>
    </div>
  </main>
</div>

<div class="el-popper chat-sender-think-popover" id="thinkPop">
  <div class="sender-think-menu">
    <button type="button" class="sender-think-menu__row--model" data-id="glm-5.4" data-name="GLM-5.4">GLM-5.4 NEW</button>
    <button type="button" class="sender-think-menu__row--model" data-id="glm-5.3" data-name="GLM-5.3">GLM-5.3</button>
    <button type="button" class="sender-think-menu__row--model" data-id="glm-5.3-flash" data-name="GLM-5.3-Flash">GLM-5.3-Flash</button>
    <button type="button" class="sender-think-menu__row--has-submenu" id="effortEntry">思考强度 · <span id="effortEntryVal">快速</span> &gt;</button>
  </div>
</div>

<div class="el-popper sender-think-sub-popover" id="thinkSubPop">
  <div class="sender-think-sub-menu">
    <button type="button" class="sender-think-sub-menu__row" data-effort="low" data-label="快速">快速</button>
    <button type="button" class="sender-think-sub-menu__row" data-effort="high" data-label="深度">深度</button>
    <button type="button" class="sender-think-sub-menu__row" data-effort="max" data-label="极致">极致</button>
  </div>
</div>

<div class="el-popper chat-sender-add-popover" id="addPop">
  <div class="sender-add-menu">
    <button type="button" class="sender-add-menu__row">上传文件或图片</button>
    <button type="button" class="sender-add-menu__row" id="netEntry">联网搜索 &gt;</button>
  </div>
</div>

<div class="el-popper chat-sender-network-popover" id="netPop">
  <div class="sender-network-menu">
    <button type="button" class="sender-network-menu__row" data-net="on">自动</button>
    <button type="button" class="sender-network-menu__row" data-net="off"><span><strong>关闭</strong> <em>不再联网获取信息</em></span></button>
  </div>
</div>

<script>
window.__PROBE__ = {
  mousemoves: [],
  mousedowns: [],
  mouseups: [],
  clicks: [],
  sidebarClicks: 0,
  nanEvents: 0,
  sendCount: 0
};
function rec(arr, e) {
  if (!Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) window.__PROBE__.nanEvents += 1;
  arr.push({ x: e.clientX, y: e.clientY, tag: e.target?.tagName || '', cls: String(e.target?.className || '') });
}
document.addEventListener('mousemove', e => rec(window.__PROBE__.mousemoves, e), true);
document.addEventListener('mousedown', e => rec(window.__PROBE__.mousedowns, e), true);
document.addEventListener('mouseup', e => rec(window.__PROBE__.mouseups, e), true);
document.addEventListener('click', e => {
  rec(window.__PROBE__.clicks, e);
  if (e.target.closest('aside.sidebar')) window.__PROBE__.sidebarClicks += 1;
}, true);

const state = {
  mode: ${JSON.stringify(initialMode)},
  modelId: 'glm-5.3-flash',
  modelName: 'GLM-5.3-Flash',
  effort: 'low',
  effortLabel: '快速',
  isNetworking: ${JSON.stringify(initialNetworkOn)},
  forceTaskStreamBug: ${JSON.stringify(forceTaskStreamBug)}
};

const textarea = document.querySelector('textarea.el-textarea__inner');
const sendBtn = document.querySelector('button.send-button');
const thinkBtn = document.querySelector('button.think-mode-button');
const thinkPop = document.getElementById('thinkPop');
const thinkSubPop = document.getElementById('thinkSubPop');
const addBtn = document.querySelector('button.tool-icon-button--add-menu');
const addPop = document.getElementById('addPop');
const netPop = document.getElementById('netPop');
const netBadge = document.querySelector('button.network-status-button');

function closeAllPopovers() {
  thinkPop.classList.remove('open');
  thinkSubPop.classList.remove('open');
  addPop.classList.remove('open');
  netPop.classList.remove('open');
}

function renderState() {
  document.querySelectorAll('.mode-switch__item').forEach(btn => {
    btn.classList.toggle('mode-switch__item--active', btn.dataset.mode === state.mode);
  });
  textarea.placeholder = state.mode === 'task' ? '处理复杂工作' : '和我聊聊天吧～';
  thinkBtn.querySelector('.model-name').textContent = state.modelName;
  thinkBtn.querySelector('.think-text').textContent = state.effortLabel;
  document.getElementById('effortEntryVal').textContent = state.effortLabel;
  netBadge.classList.toggle('visible', !state.isNetworking);
  netBadge.classList.toggle('network-status-button--active', state.isNetworking);
  const empty = textarea.value.trim().length === 0;
  sendBtn.classList.toggle('send-button--disabled', empty);
}

textarea.addEventListener('input', renderState);

document.querySelectorAll('.mode-switch__item').forEach(btn => {
  btn.addEventListener('click', () => {
    state.mode = btn.dataset.mode;
    renderState();
  });
});

thinkBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const willOpen = !thinkPop.classList.contains('open');
  closeAllPopovers();
  if (willOpen) thinkPop.classList.add('open');
});

document.querySelectorAll('.sender-think-menu__row--model').forEach(btn => {
  btn.addEventListener('click', () => {
    state.modelId = btn.dataset.id;
    state.modelName = btn.dataset.name;
    closeAllPopovers();
    renderState();
  });
});

const effortEntry = document.getElementById('effortEntry');
effortEntry.addEventListener('mouseenter', () => { if (thinkPop.classList.contains('open')) thinkSubPop.classList.add('open'); });
effortEntry.addEventListener('click', (e) => { e.stopPropagation(); thinkSubPop.classList.add('open'); });

document.querySelectorAll('.sender-think-sub-menu__row').forEach(btn => {
  btn.addEventListener('click', () => {
    state.effort = btn.dataset.effort;
    state.effortLabel = btn.dataset.label;
    closeAllPopovers();
    renderState();
  });
});

addBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const willOpen = !addPop.classList.contains('open');
  closeAllPopovers();
  if (willOpen) addPop.classList.add('open');
});

const netEntry = document.getElementById('netEntry');
netEntry.addEventListener('mouseenter', () => { if (addPop.classList.contains('open')) netPop.classList.add('open'); });
netEntry.addEventListener('click', (e) => { e.stopPropagation(); netPop.classList.add('open'); });

document.querySelectorAll('.sender-network-menu__row').forEach(btn => {
  btn.addEventListener('click', () => {
    state.isNetworking = btn.dataset.net === 'on';
    closeAllPopovers();
    renderState();
  });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeAllPopovers();
});

sendBtn.addEventListener('click', async () => {
  if (sendBtn.classList.contains('send-button--disabled')) return;
  window.__PROBE__.sendCount += 1;
  const text = textarea.value;
  textarea.value = '';
  renderState();

  const endpoint = state.forceTaskStreamBug || state.mode === 'task'
    ? '/chatglm/mainchat-api/engine/stream'
    : '/chatglm/agent-api/chat/stream';

  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversation_id: '',
        meta_data: {
          chat_mode: state.mode === 'task' ? 'chat_agent' : 'main_chat',
          selected_model: state.modelId,
          reasoning_effort: state.effort,
          is_networking: state.isNetworking,
          mcp_list: ['stale_mcp']
        },
        messages: [{ role: 'user', content: [{ type: 'text', text }] }]
      })
    });
  } catch {}
});

renderState();
</script>
</body>
</html>`;
}

function makeMockSseBody(answerText, thinkText = '思考步骤：23*19=437') {
    const frames = [
        { id: 'm1', conversation_id: 'c1', parts: [], status: 'init', last_error: {}, meta_data: {} },
        { id: 'm1', conversation_id: 'c1', parts: [{ logic_id: 'l_think', role: 'assistant', content: [{ type: 'think', think: thinkText }], status: 'finish' }], status: 'init', last_error: {}, meta_data: { full: true } },
        { id: 'm1', conversation_id: 'c1', parts: [{ logic_id: 'l_text', role: 'assistant', content: [{ type: 'text', text: answerText }], status: 'finish' }], status: 'finish', last_error: {}, meta_data: { full: true } }
    ];
    return frames.map(f => `data: ${JSON.stringify(f)}`).join('\n\n') + '\n\n';
}

test('ChatGLM 真实 Chromium 多视口离线布局与连续切模回归 (1280x720 / 1100x640 / 900x600 / 767x600 / 760x600)', async () => {
    const browser = await chromium.launch({
        executablePath: '/usr/bin/chromium',
        headless: true,
        args: ['--no-sandbox']
    });

    try {
        for (const vp of VIEWPORTS) {
            const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
            const page = await context.newPage();
            page._humanizeCursorMode = true;
            page.cursor = { getLocation: () => ({ x: 10, y: 10 }) };

            const capturedPayloads = [];
            let roundIdx = 0;

            await context.route(`${CHATGLM_ORIGIN}/**`, async (route) => {
                const req = route.request();
                const url = req.url();
                if (url === `${CHATGLM_ORIGIN}/` && req.method() === 'GET') {
                    await route.fulfill({
                        status: 200,
                        contentType: 'text/html; charset=utf-8',
                        body: buildChatglmFixtureHtml({ initialMode: 'task', initialNetworkOn: true })
                    });
                    return;
                }
                await route.abort('failed');
            });

            // 离线测试桥接：让 chatglm_text.js 正常执行真实 route 改写与 fail-closed 校验，并在 continue() 后于本地离线返回 SSE（绝不外发公网）
            const origPageRoute = page.route.bind(page);
            const origPageUnroute = page.unroute.bind(page);
            const wrappedHandlers = new Map();
            page.route = async (matcher, handler) => {
                const wrapped = async (route) => {
                    const proxiedRoute = new Proxy(route, {
                        get(target, prop) {
                            if (prop === 'continue') {
                                return async (overrides = {}) => {
                                    const req = target.request();
                                    const rawBody = overrides?.postData ?? req.postData();
                                    const parsedBody = typeof rawBody === 'string' ? JSON.parse(rawBody) : req.postDataJSON();
                                    capturedPayloads.push(parsedBody);
                                    roundIdx += 1;
                                    await target.fulfill({
                                        status: 200,
                                        contentType: 'text/event-stream; charset=utf-8',
                                        body: makeMockSseBody(`CHATGLM_OK_${vp.name}_R${roundIdx}`)
                                    });
                                };
                            }
                            const val = target[prop];
                            return typeof val === 'function' ? val.bind(target) : val;
                        }
                    });
                    return await handler(proxiedRoute);
                };
                wrappedHandlers.set(handler, wrapped);
                return await origPageRoute(matcher, wrapped);
            };
            page.unroute = async (matcher, handler) => {
                const wrapped = wrappedHandlers.get(handler) || handler;
                wrappedHandlers.delete(handler);
                return await origPageUnroute(matcher, wrapped);
            };

            // 在同一页面上连续 2 轮切换不同模型与思考强度：
            // Round 1: glm-5.4-thinking (high/深度，从初始任务模式+联网开启自动切换)
            // Round 2: glm-5.3-deep-thinking (max/极致，验证切模后第二轮仍有真实拟人轨迹且成功发送)
            const plan = [
                { modelId: 'glm-5.4-thinking', expectedModel: 'glm-5.4', expectedEffort: 'high', prompt: `ChatGLM layout round 1 (${vp.name}): verify chat mode, search off, model switch and exact prompt integrity.` },
                { modelId: 'glm-5.3-deep-thinking', expectedModel: 'glm-5.3', expectedEffort: 'max', prompt: `ChatGLM layout round 2 (${vp.name}): verify consecutive model switch preserves humanized mouse animation and single send.` }
            ];

            for (let i = 0; i < plan.length; i++) {
                const step = plan[i];
                const res = await chatglmManifest.generate(
                    { page, config: {} },
                    step.prompt,
                    [],
                    step.modelId,
                    { skipDomFallbackDelay: true, controlClickTimeoutMs: 6000 }
                );
                assert.equal(res.error, undefined, `${vp.name} Round ${i + 1} 不应失败: ${res.error}`);
                assert.equal(res.text, `CHATGLM_OK_${vp.name}_R${i + 1}`);
                assert.equal(res.reasoning, '思考步骤：23*19=437');

                const probe = await page.evaluate(() => ({
                    ...window.__PROBE__,
                    openPopovers: document.querySelectorAll('.el-popper.open').length,
                    chatActive: document.querySelector('.mode-switch__item[data-mode="chat"]')?.classList.contains('mode-switch__item--active') || false,
                    taskActive: document.querySelector('.mode-switch__item[data-mode="task"]')?.classList.contains('mode-switch__item--active') || false,
                    netBadgeVisible: document.querySelector('button.network-status-button')?.classList.contains('visible') || false,
                    netBadgeActive: document.querySelector('button.network-status-button')?.classList.contains('network-status-button--active') || false
                }));

                assert.equal(probe.chatActive, true, `${vp.name} R${i + 1}: 对话模式必须激活`);
                assert.equal(probe.taskActive, false, `${vp.name} R${i + 1}: 任务模式绝不可激活`);
                assert.equal(probe.netBadgeVisible, true, `${vp.name} R${i + 1}: 联网关闭徽标必须可见`);
                assert.equal(probe.netBadgeActive, false, `${vp.name} R${i + 1}: 联网不得处于激活态`);
                assert.equal(probe.openPopovers, 0, `${vp.name} R${i + 1}: 不得残留打开的浮层`);
                assert.equal(probe.sidebarClicks, 0, `${vp.name} R${i + 1}: 不得误点侧边栏`);
                assert.equal(probe.nanEvents, 0, `${vp.name} R${i + 1}: 不得产生任何 NaN 鼠标坐标`);
                assert.equal(probe.sendCount, 1, `${vp.name} R${i + 1}: 每轮必须精确发送 1 次`);
                assert.ok(probe.mousemoves.length >= 15, `${vp.name} R${i + 1}: 必须存在真实多步 mousemove 动画，实际 ${probe.mousemoves.length}`);
                assert.ok(probe.mousedowns.length >= 4 && probe.mouseups.length >= 4 && probe.clicks.length >= 4, `${vp.name} R${i + 1}: 必须产生完整 mousemove->mousedown->mouseup->click`);

                const sent = capturedPayloads[i];
                assert.ok(sent, `${vp.name} R${i + 1}: 必须捕获到 POST /chat/stream 请求`);
                assert.equal(sent.meta_data.chat_mode, 'main_chat');
                assert.equal(sent.meta_data.is_networking, false);
                assert.deepEqual(sent.meta_data.mcp_list, []);
                assert.equal(sent.meta_data.selected_model, step.expectedModel);
                assert.equal(sent.meta_data.reasoning_effort, step.expectedEffort);
                assert.equal(sent.messages[0].content[0].text, step.prompt, 'messages 正文严禁被篡改');
            }

            await context.close();
        }

        // Fail-closed 专项：即使页面脚本错误地尝试往任务流端点发送，路由守卫必须立即阻断
        const guardCtx = await browser.newContext({ viewport: { width: 1100, height: 640 } });
        const guardPage = await guardCtx.newPage();
        guardPage._humanizeCursorMode = true;
        guardPage.cursor = { getLocation: () => ({ x: 10, y: 10 }) };
        let leakedTaskStream = 0;

        await guardCtx.route(`${CHATGLM_ORIGIN}/**`, async (route) => {
            const url = route.request().url();
            if (url === `${CHATGLM_ORIGIN}/`) {
                await route.fulfill({
                    status: 200,
                    contentType: 'text/html; charset=utf-8',
                    body: buildChatglmFixtureHtml({ initialMode: 'chat', initialNetworkOn: false, forceTaskStreamBug: true })
                });
                return;
            }
            if (url.includes('/mainchat-api/engine/stream')) {
                leakedTaskStream += 1;
                await route.fulfill({ status: 200, body: '' });
                return;
            }
            await route.abort('failed');
        });

        const guardRes = await chatglmManifest.generate(
            { page: guardPage, config: {} },
            '测试拦截任务流',
            [],
            'glm-5.3-flash',
            { skipDomFallbackDelay: true, controlClickTimeoutMs: 5000 }
        );
        assert.ok(guardRes.error && guardRes.error.includes('task_mode_stream_blocked'), `应拦截任务流，实际: ${JSON.stringify(guardRes)}`);
        assert.equal(leakedTaskStream, 0, '任务流请求绝不得放行至上游');
        await guardCtx.close();
    } finally {
        await browser.close();
    }
});
