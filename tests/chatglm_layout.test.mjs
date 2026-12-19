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
function buildChatglmFixtureHtml({
    initialMode = 'task',
    initialNetworkOn = true,
    forceTaskStreamBug = false,
    sidebarCollapsed = false,
    strictHoverClose = true,
    dropNetSubmenuTimes = 0,
    offsetSubmenuY = 0,
    stopAppearDelayMs = 0,
    neverShowStopButton = false
} = {}) {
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
  aside.sidebar { width: ${sidebarCollapsed ? '0px' : '220px'}; flex-shrink: 0; border-right: ${sidebarCollapsed ? 'none' : '1px solid #eceef2'}; padding: ${sidebarCollapsed ? '0px' : '12px'}; display: ${sidebarCollapsed ? 'none' : 'flex'}; flex-direction: column; gap: 8px; background: #f8f9fb; }
  @media (max-width: 820px) {
    aside.sidebar { width: ${sidebarCollapsed ? '0px' : '64px'}; padding: ${sidebarCollapsed ? '0px' : '8px'}; }
    aside.sidebar .label { display: none; }
  }
  .sidebar-nav__item { height: 36px; border: 1px solid #e0e3eb; border-radius: 8px; background: #fff; cursor: pointer; padding: 0 10px; text-align: left; }
  main.chat-main { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; padding: 16px; position: relative; overflow: hidden; }
  .chat-list { flex: 1; width: 100%; max-width: 720px; overflow-y: auto; padding-bottom: 12px; }
  .underlying-trap-btn { position: fixed; left: 260px; bottom: 96px; width: 140px; height: 36px; border: 1px dashed #d0d5dd; background: #fafafa; color: #999; font-size: 11px; z-index: 10; }
  .chat-sender { width: 100%; max-width: 720px; border: 1px solid #dce1eb; border-radius: 16px; padding: 12px 14px; background: #fff; position: relative; box-shadow: 0 2px 10px rgba(0,0,0,0.04); z-index: 20; }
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
  .send-button--stop { background: #1f2329; color: #fff; cursor: pointer; }
  .el-popper { position: fixed; z-index: 2000; background: #fff; border: 1px solid #dce1eb; border-radius: 12px; box-shadow: 0 8px 24px rgba(0,0,0,0.12); padding: 6px; display: none; }
  .el-popper.open { display: block; }
  .chat-sender-think-popover { right: 56px; bottom: 84px; width: 220px; }
  .sender-think-sub-popover { right: 282px; bottom: ${84 + offsetSubmenuY}px; width: 170px; }
  .chat-sender-add-popover { left: ${sidebarCollapsed ? 24 : 236}px; bottom: 84px; width: 170px; }
  .chat-sender-network-popover { left: ${sidebarCollapsed ? 200 : 412}px; bottom: ${84 + offsetSubmenuY}px; width: 210px; }
  @media (max-width: 820px) {
    .chat-sender-think-popover { right: 12px; bottom: 84px; width: 200px; }
    .sender-think-sub-popover { right: 218px; bottom: ${84 + offsetSubmenuY}px; width: 150px; }
    .chat-sender-add-popover { left: ${sidebarCollapsed ? 16 : 74}px; bottom: 84px; width: 165px; }
    .chat-sender-network-popover { left: ${sidebarCollapsed ? 186 : 244}px; bottom: ${84 + offsetSubmenuY}px; width: 200px; }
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
    <button type="button" class="underlying-trap-btn" id="trapBtn">底层不可误点按钮</button>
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
  trapClicks: 0,
  submenuHoverClosedCount: 0,
  nanEvents: 0,
  sendCount: 0,
  stopClickCount: 0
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
  if (e.target.closest('#trapBtn')) window.__PROBE__.trapClicks += 1;
}, true);

const state = {
  mode: ${JSON.stringify(initialMode)},
  modelId: 'glm-5.3-flash',
  modelName: 'GLM-5.3-Flash',
  effort: 'low',
  effortLabel: '快速',
  isNetworking: ${JSON.stringify(initialNetworkOn)},
  forceTaskStreamBug: ${JSON.stringify(forceTaskStreamBug)},
  strictHoverClose: ${JSON.stringify(strictHoverClose)},
  remainingNetDrops: ${JSON.stringify(dropNetSubmenuTimes)}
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
  if (state.isGenerating) {
    sendBtn.classList.remove('send-button--disabled');
    sendBtn.classList.add('send-button--stop');
    sendBtn.setAttribute('aria-label', '停止生成');
    sendBtn.textContent = '■';
  } else {
    sendBtn.classList.remove('send-button--stop');
    sendBtn.setAttribute('aria-label', '发送');
    sendBtn.textContent = '↑';
    sendBtn.classList.toggle('send-button--disabled', empty);
  }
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

// 真实 Element Plus el-popover 悬停二级菜单生命周期：离开父项与子菜单热区立即收起子菜单（严禁静态常开掩盖轨迹越界）
function attachRealHoverSubmenu(parentEl, subPopEl, isParentPopOpen, options = {}) {
  let hoveringParent = false;
  let hoveringSub = false;
  let closeTimer = null;
  let moveStepsSinceOpen = 0;

  const cancelClose = () => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
  };
  const scheduleClose = () => {
    if (!state.strictHoverClose) return;
    cancelClose();
    closeTimer = setTimeout(() => {
      if (!hoveringParent && !hoveringSub && subPopEl.classList.contains('open')) {
        subPopEl.classList.remove('open');
        window.__PROBE__.submenuHoverClosedCount += 1;
      }
    }, 35);
  };

  parentEl.addEventListener('mouseenter', () => {
    hoveringParent = true;
    cancelClose();
    if (isParentPopOpen()) {
      moveStepsSinceOpen = 0;
      subPopEl.classList.add('open');
    }
  });
  parentEl.addEventListener('mouseleave', () => {
    hoveringParent = false;
    scheduleClose();
  });
  subPopEl.addEventListener('mouseenter', () => {
    hoveringSub = true;
    cancelClose();
  });
  subPopEl.addEventListener('mouseleave', () => {
    hoveringSub = false;
    scheduleClose();
  });

  // 在任意 mousemove 上实时检查点位是否划出父项与子菜单之外（复现贝塞尔大弧线划出热区立即收起子菜单）
  document.addEventListener('mousemove', (e) => {
    if (!subPopEl.classList.contains('open')) return;
    const pr = parentEl.getBoundingClientRect();
    const sr = subPopEl.getBoundingClientRect();
    const inParent = e.clientX >= pr.left - 3 && e.clientX <= pr.right + 3 && e.clientY >= pr.top - 3 && e.clientY <= pr.bottom + 3;
    const inSub = e.clientX >= sr.left - 3 && e.clientX <= sr.right + 3 && e.clientY >= sr.top - 3 && e.clientY <= sr.bottom + 3;
    // 可选故障注入：当鼠标从父项实际进入子菜单移动途中触发意外收起（避免在 safeHover 父项期间被提前消耗）
    if (options.enableDropFault && state.remainingNetDrops > 0 && inSub) {
      moveStepsSinceOpen += 1;
      if (moveStepsSinceOpen >= 2) {
        state.remainingNetDrops -= 1;
        hoveringParent = false;
        hoveringSub = false;
        subPopEl.classList.remove('open');
        window.__PROBE__.submenuHoverClosedCount += 1;
        return;
      }
    }
    if (!state.strictHoverClose) return;
    if (!inParent && !inSub) {
      hoveringParent = false;
      hoveringSub = false;
      subPopEl.classList.remove('open');
      window.__PROBE__.submenuHoverClosedCount += 1;
    }
  }, true);
}

const effortEntry = document.getElementById('effortEntry');
attachRealHoverSubmenu(effortEntry, thinkSubPop, () => thinkPop.classList.contains('open'));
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
attachRealHoverSubmenu(netEntry, netPop, () => addPop.classList.contains('open'), { enableDropFault: true });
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

let activeStreamAbortController = null;
let pendingStopAppearTimer = null;
const stopAppearDelayMs = ${JSON.stringify(stopAppearDelayMs)};
const neverShowStopButton = ${JSON.stringify(neverShowStopButton)};

sendBtn.addEventListener('click', async () => {
  if (sendBtn.classList.contains('send-button--stop')) {
    window.__PROBE__.stopClickCount += 1;
    if (pendingStopAppearTimer) {
      clearTimeout(pendingStopAppearTimer);
      pendingStopAppearTimer = null;
    }
    state.isGenerating = false;
    if (activeStreamAbortController) {
      try { activeStreamAbortController.abort(); } catch {}
      activeStreamAbortController = null;
    }
    renderState();
    return;
  }
  if (sendBtn.classList.contains('send-button--disabled')) return;
  window.__PROBE__.sendCount += 1;
  const text = textarea.value;
  textarea.value = '';
  if (pendingStopAppearTimer) {
    clearTimeout(pendingStopAppearTimer);
    pendingStopAppearTimer = null;
  }
  if (!neverShowStopButton) {
    if (stopAppearDelayMs > 0) {
      pendingStopAppearTimer = setTimeout(() => {
        pendingStopAppearTimer = null;
        if (activeStreamAbortController) {
          state.isGenerating = true;
          renderState();
        }
      }, stopAppearDelayMs);
    } else {
      state.isGenerating = true;
      renderState();
    }
  }

  const endpoint = state.forceTaskStreamBug || state.mode === 'task'
    ? '/chatglm/mainchat-api/engine/stream'
    : '/chatglm/agent-api/chat/stream';

  activeStreamAbortController = new AbortController();
  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: activeStreamAbortController.signal,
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
  finally {
    if (pendingStopAppearTimer) {
      clearTimeout(pendingStopAppearTimer);
      pendingStopAppearTimer = null;
    }
    activeStreamAbortController = null;
    state.isGenerating = false;
    renderState();
  }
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
                assert.equal(probe.trapClicks, 0, `${vp.name} R${i + 1}: 不得误点底层按钮`);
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

test('ChatGLM 真实 Chromium 悬停二级菜单专项回归（侧栏收起/垂直错位/首次途中关闭恢复一次/连续两次关闭阻断发送且零底层误点）', async () => {
    const browser = await chromium.launch({
        executablePath: '/usr/bin/chromium',
        headless: true,
        args: ['--no-sandbox']
    });

    const runScenario = async ({ viewport, sidebarCollapsed, dropNetSubmenuTimes, offsetSubmenuY, failNetCorridorTimes = 0 }) => {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        page._humanizeCursorMode = true;
        page.cursor = { getLocation: () => ({ x: 10, y: 10 }) };
        const capturedPayloads = [];
        let corridorNullInjected = 0;
        let movesDuringNullCorridor = 0;
        let awaitingCorridorReject = false;

        if (failNetCorridorTimes > 0) {
            let remainingCorridorFails = failNetCorridorTimes;
            const origMouseMove = page.mouse.move.bind(page.mouse);
            page.mouse.move = async (...args) => {
                if (awaitingCorridorReject) movesDuringNullCorridor += 1;
                return await origMouseMove(...args);
            };
            const origKeyPress = page.keyboard.press.bind(page.keyboard);
            page.keyboard.press = async (key, ...rest) => {
                if (key === 'Escape') awaitingCorridorReject = false;
                return await origKeyPress(key, ...rest);
            };
            const origLocator = page.locator.bind(page);
            const wrapCorridorLoc = (loc) => new Proxy(loc, {
                get(target, prop) {
                    if (prop === 'boundingBox') {
                        return async (opts) => {
                            if (opts?.timeout === 800 && remainingCorridorFails > 0) {
                                remainingCorridorFails -= 1;
                                corridorNullInjected += 1;
                                awaitingCorridorReject = true;
                                return null;
                            }
                            return await target.boundingBox(opts);
                        };
                    }
                    if (prop === 'first' || prop === 'last' || prop === 'nth') {
                        return (...args) => wrapCorridorLoc(target[prop](...args));
                    }
                    const val = target[prop];
                    return typeof val === 'function' ? val.bind(target) : val;
                }
            });
            page.locator = (selector, ...rest) => {
                const loc = origLocator(selector, ...rest);
                if (selector === '.chat-sender-network-popover') {
                    return wrapCorridorLoc(loc);
                }
                return loc;
            };
        }

        await context.route(`${CHATGLM_ORIGIN}/**`, async (route) => {
            const req = route.request();
            if (req.url() === `${CHATGLM_ORIGIN}/` && req.method() === 'GET') {
                await route.fulfill({
                    status: 200,
                    contentType: 'text/html; charset=utf-8',
                    body: buildChatglmFixtureHtml({
                        initialMode: 'chat',
                        initialNetworkOn: true,
                        sidebarCollapsed,
                        strictHoverClose: true,
                        dropNetSubmenuTimes,
                        offsetSubmenuY
                    })
                });
                return;
            }
            await route.abort('failed');
        });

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
                                capturedPayloads.push(typeof rawBody === 'string' ? JSON.parse(rawBody) : req.postDataJSON());
                                await target.fulfill({
                                    status: 200,
                                    contentType: 'text/event-stream; charset=utf-8',
                                    body: makeMockSseBody('HOVER_RECOVER_OK')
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

        try {
            const res = await chatglmManifest.generate(
                { page, config: {} },
                'Submenu corridor hover test prompt (> 50 chars) verifying sidebar collapse and safe recovery.',
                [],
                'glm-5.4-thinking',
                { skipDomFallbackDelay: true, controlClickTimeoutMs: 6000 }
            );
            const probe = await page.evaluate(() => ({
                ...window.__PROBE__,
                openPopovers: document.querySelectorAll('.el-popper.open').length,
                netBadgeVisible: document.querySelector('button.network-status-button')?.classList.contains('visible') || false
            }));
            return { res, probe, capturedPayloads, corridorNullInjected, movesDuringNullCorridor };
        } finally {
            await context.close();
        }
    };

    try {
        // 1. 侧栏收起 + 1080x640 + 垂直错位（复现不开侧边栏时的真实悬停关闭场景）：走廊轨迹一次通过，零误点
        const s1 = await runScenario({
            viewport: { width: 1080, height: 640 },
            sidebarCollapsed: true,
            dropNetSubmenuTimes: 0,
            offsetSubmenuY: 18
        });
        assert.equal(s1.res.error, undefined, `侧栏收起走廊测试不应报错: ${s1.res.error}`);
        assert.equal(s1.res.text, 'HOVER_RECOVER_OK');
        assert.equal(s1.probe.netBadgeVisible, true);
        assert.equal(s1.probe.openPopovers, 0);
        assert.equal(s1.probe.trapClicks, 0);
        assert.equal(s1.probe.nanEvents, 0);
        assert.equal(s1.probe.sendCount, 1);
        assert.equal(s1.capturedPayloads[0].meta_data.is_networking, false);

        // 2. 第一次移动途中子菜单意外收起 -> 不误点底层，收起浮层并重新悬停恢复成功
        const s2 = await runScenario({
            viewport: { width: 1100, height: 640 },
            sidebarCollapsed: true,
            dropNetSubmenuTimes: 1,
            offsetSubmenuY: 0
        });
        assert.equal(s2.res.error, undefined, `首次途中收起应恢复成功: ${s2.res.error}`);
        assert.equal(s2.res.text, 'HOVER_RECOVER_OK');
        assert.equal(s2.probe.netBadgeVisible, true);
        assert.equal(s2.probe.trapClicks, 0, '子菜单意外收起时绝不得误点底层按钮');
        assert.equal(s2.probe.openPopovers, 0);
        assert.equal(s2.probe.sendCount, 1);
        assert.ok(s2.probe.submenuHoverClosedCount >= 1, '应实际经历一次中途收起再恢复');

        // 3. 连续两次移动途中子菜单都收起 -> 严格阻断发送，零发送、零底层误点
        const s3 = await runScenario({
            viewport: { width: 1100, height: 640 },
            sidebarCollapsed: true,
            dropNetSubmenuTimes: 3,
            offsetSubmenuY: 0
        });
        assert.ok(s3.res.error && s3.res.error.includes('禁用联网搜索'), `连续失败应阻断发送，实际: ${JSON.stringify(s3.res)}`);
        assert.equal(s3.probe.sendCount, 0, '无法确认联网关闭时绝不得发送请求');
        assert.equal(s3.capturedPayloads.length, 0);
        assert.equal(s3.probe.trapClicks, 0, '连续失败也绝不得误点底层按钮');
        assert.equal(s3.probe.nanEvents, 0);

        // 4. 首次走廊矩形读取失败（返回 null） -> 严禁退回默认贝塞尔曲线，触发有界重新悬停恢复成功，零误点且热区不越界
        const s4 = await runScenario({
            viewport: { width: 1080, height: 640 },
            sidebarCollapsed: true,
            dropNetSubmenuTimes: 0,
            offsetSubmenuY: 18,
            failNetCorridorTimes: 1
        });
        assert.equal(s4.corridorNullInjected, 1, '应精确注入 1 次走廊矩形读取失败');
        assert.equal(s4.movesDuringNullCorridor, 0, '走廊测量返回 null 时必须直接拒绝且零鼠标移动，绝不得退回默认贝塞尔曲线');
        assert.equal(s4.res.error, undefined, `首次走廊矩形读取失败后重悬停应恢复成功: ${s4.res.error}`);
        assert.equal(s4.res.text, 'HOVER_RECOVER_OK');
        assert.equal(s4.probe.netBadgeVisible, true);
        assert.equal(s4.probe.openPopovers, 0);
        assert.equal(s4.probe.trapClicks, 0, '走廊测量失败恢复期间绝不得误点底层按钮');
        assert.equal(s4.probe.sendCount, 1);
        assert.equal(s4.capturedPayloads[0].meta_data.is_networking, false);
    } finally {
        await browser.close();
    }
});

test('ChatGLM 真实 Chromium 客户端取消、停止生成与同页复用回归（发送前取消零 Stop/零发送 + 3 轮长流式取消精确点 Stop 一次并恢复下一请求）', async () => {
    const browser = await chromium.launch({
        executablePath: '/usr/bin/chromium',
        headless: true,
        args: ['--no-sandbox']
    });

    try {
        const context = await browser.newContext({ viewport: { width: 1100, height: 640 } });
        const page = await context.newPage();
        page._humanizeCursorMode = true;
        page.cursor = { getLocation: () => ({ x: 10, y: 10 }) };

        let holdNextStream = false;
        let onStreamObserved = null;
        let pendingFulfillTimers = [];

        await context.route(`${CHATGLM_ORIGIN}/**`, async (route) => {
            const req = route.request();
            if (req.url() === `${CHATGLM_ORIGIN}/` && req.method() === 'GET') {
                await route.fulfill({
                    status: 200,
                    contentType: 'text/html; charset=utf-8',
                    body: buildChatglmFixtureHtml({ initialMode: 'chat', initialNetworkOn: false })
                });
                return;
            }
            await route.abort('failed');
        });

        const origPageRoute = page.route.bind(page);
        const origPageUnroute = page.unroute.bind(page);
        const wrappedHandlers = new Map();
        page.route = async (matcher, handler) => {
            const wrapped = async (route) => {
                const proxiedRoute = new Proxy(route, {
                    get(target, prop) {
                        if (prop === 'continue') {
                            return async () => {
                                if (holdNextStream) {
                                    if (onStreamObserved) {
                                        const cb = onStreamObserved;
                                        onStreamObserved = null;
                                        cb();
                                    }
                                    // 模拟长时间流式生成（15s），等待页面点击 Stop 主动中止 fetch，绝不卡满 15s
                                    await new Promise((resolve) => {
                                        const t = setTimeout(resolve, 15000);
                                        pendingFulfillTimers.push({ timer: t, resolve });
                                    });
                                    await target.fulfill({
                                        status: 200,
                                        contentType: 'text/event-stream; charset=utf-8',
                                        body: makeMockSseBody('SHOULD_HAVE_ABORTED')
                                    }).catch(() => { });
                                    return;
                                }
                                await target.fulfill({
                                    status: 200,
                                    contentType: 'text/event-stream; charset=utf-8',
                                    body: makeMockSseBody('AFTER_CANCEL_OK')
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

        try {
            // 1. 发送前取消：刚进入输入阶段立即取消 -> 零发送、零 Stop 点击、零残留路由
            {
                const acPre = new AbortController();
                const origType = page.keyboard.type.bind(page.keyboard);
                let abortedPre = false;
                page.keyboard.type = async (...args) => {
                    if (!abortedPre) {
                        abortedPre = true;
                        acPre.abort();
                    }
                    return await origType(...args);
                };

                const preRes = await chatglmManifest.generate(
                    { page, config: { backend: { pool: { waitTimeout: 15000 } } } },
                    'short pre-send abort prompt',
                    [],
                    'glm-5.3-flash',
                    { skipDomFallbackDelay: true, controlClickTimeoutMs: 5000, signal: acPre.signal }
                );
                page.keyboard.type = origType;

                assert.equal(preRes.aborted, true);
                assert.equal(preRes.code, 'CLIENT_ABORTED');
                assert.equal(wrappedHandlers.size, 0, '发送前取消不得残留路由');

                const preProbe = await page.evaluate(() => window.__PROBE__);
                assert.equal(preProbe.sendCount, 0, '发送前取消必须零发送');
                assert.equal(preProbe.stopClickCount, 0, '发送前取消必须零 Stop 点击');
            }

            // 2. 连续 3 轮：长流式生成中主动取消 -> 精确点击 Stop 一次 + 毫秒/秒级退出（远小于 15s 超时）+ 同页下一正常请求成功
            for (let round = 1; round <= 3; round++) {
                const baselineListeners = page.listenerCount('response');
                holdNextStream = true;
                const acMid = new AbortController();
                const streamObserved = new Promise((resolve) => { onStreamObserved = resolve; });

                const genPromise = chatglmManifest.generate(
                    { page, config: { backend: { pool: { waitTimeout: 15000 } } } },
                    `Long streaming round ${round} (> 50 chars) verifying client cancel clicks ChatGLM stop button once.`,
                    [],
                    'glm-5.3-flash',
                    { skipDomFallbackDelay: true, controlClickTimeoutMs: 5000, signal: acMid.signal }
                );

                await streamObserved;
                const tCancel = Date.now();
                acMid.abort();
                const cancelRes = await genPromise;
                const cancelElapsed = Date.now() - tCancel;

                // 清理挂起的模拟服务端定时器
                for (const item of pendingFulfillTimers) {
                    clearTimeout(item.timer);
                    item.resolve();
                }
                pendingFulfillTimers = [];

                assert.equal(cancelRes.aborted, true, `Round ${round}: 取消必须返回 aborted=true`);
                assert.equal(cancelRes.code, 'CLIENT_ABORTED', `Round ${round}: 必须返回 CLIENT_ABORTED`);
                assert.ok(cancelElapsed < 5000, `Round ${round}: 取消后不得等待 15s SSE 超时，实际耗时 ${cancelElapsed}ms`);
                assert.equal(wrappedHandlers.size, 0, `Round ${round}: 取消后必须精准解绑路由`);
                assert.equal(page.listenerCount('response'), baselineListeners, `Round ${round}: 取消后不得残留 response 监听`);

                const cancelProbe = await page.evaluate(() => ({
                    ...window.__PROBE__,
                    stopStillActive: Boolean(document.querySelector('button.send-button--stop'))
                }));
                assert.equal(cancelProbe.sendCount, 1, `Round ${round}: 取消前仅发送 1 次`);
                assert.equal(cancelProbe.stopClickCount, 1, `Round ${round}: 必须精确点击 ChatGLM 停止按钮 1 次`);
                assert.equal(cancelProbe.stopStillActive, false, `Round ${round}: 点击停止后页面必须退出生成态`);
                assert.equal(cancelProbe.trapClicks, 0, `Round ${round}: 零底层误点`);
                assert.equal(cancelProbe.sidebarClicks, 0, `Round ${round}: 零侧栏误点`);

                // 紧接着在同一页面发起正常请求，验证完全可复用
                holdNextStream = false;
                const nextRes = await chatglmManifest.generate(
                    { page, config: { backend: { pool: { waitTimeout: 10000 } } } },
                    `Follow-up normal request after cancel round ${round} (> 50 chars) must succeed cleanly.`,
                    [],
                    'glm-5.3-flash',
                    { skipDomFallbackDelay: true, controlClickTimeoutMs: 5000 }
                );
                assert.equal(nextRes.error, undefined, `Round ${round} 取消后下一请求不应报错: ${nextRes.error}`);
                assert.equal(nextRes.text, 'AFTER_CANCEL_OK');
                assert.equal(wrappedHandlers.size, 0);
            }
        } finally {
            for (const item of pendingFulfillTimers) {
                clearTimeout(item.timer);
                item.resolve();
            }
            await context.close();
        }
    } finally {
        await browser.close();
    }
});

test('ChatGLM 真实 Chromium 取消加固回归：延迟出现 Stop 按钮、始终无 Stop 按钮强制隔离及隔离失败不伪造成功', async () => {
    const browser = await chromium.launch({
        executablePath: '/usr/bin/chromium',
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });

    const runScenario = async ({ stopAppearDelayMs = 0, neverShowStopButton = false }, fn) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        const page = await context.newPage();
        const html = buildChatglmFixtureHtml({
            initialMode: 'chat',
            initialNetworkOn: false,
            stopAppearDelayMs,
            neverShowStopButton
        });

        let holdNextStream = false;
        let onStreamObserved = null;
        let pendingTimers = [];

        await page.route('**/*', async (route) => {
            const url = route.request().url();
            if (url === `${CHATGLM_ORIGIN}/` || url === CHATGLM_ORIGIN) {
                await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
                return;
            }
            if (url.startsWith(`${CHATGLM_ORIGIN}/chatglm/agent-api/chat/stream`)) {
                await route.fulfill({
                    status: 200,
                    contentType: 'text/event-stream; charset=utf-8',
                    body: makeMockSseBody('AFTER_HARDENED_CANCEL_OK')
                });
                return;
            }
            await route.abort('failed');
        });

        const origPageRoute = page.route.bind(page);
        const origPageUnroute = page.unroute.bind(page);
        const wrappedHandlers = new Map();
        page.route = async (matcher, handler) => {
            const wrapped = async (route) => {
                const proxiedRoute = new Proxy(route, {
                    get(target, prop) {
                        if (prop === 'continue') {
                            return async () => {
                                if (holdNextStream) {
                                    if (onStreamObserved) {
                                        const cb = onStreamObserved;
                                        onStreamObserved = null;
                                        cb();
                                    }
                                    await new Promise((resolve) => {
                                        const t = setTimeout(resolve, 15000);
                                        pendingTimers.push({ timer: t, resolve });
                                    });
                                    await target.fulfill({
                                        status: 200,
                                        contentType: 'text/event-stream; charset=utf-8',
                                        body: makeMockSseBody('SHOULD_NOT_FINISH')
                                    }).catch(() => { });
                                    return;
                                }
                                await target.fulfill({
                                    status: 200,
                                    contentType: 'text/event-stream; charset=utf-8',
                                    body: makeMockSseBody('AFTER_HARDENED_CANCEL_OK')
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

        try {
            return await fn({
                page,
                setHoldNextStream: (v) => { holdNextStream = v; },
                waitStreamObserved: () => new Promise((r) => { onStreamObserved = r; }),
                clearPendingTimers: () => {
                    for (const item of pendingTimers) {
                        clearTimeout(item.timer);
                        item.resolve();
                    }
                    pendingTimers = [];
                }
            });
        } finally {
            for (const item of pendingTimers) {
                clearTimeout(item.timer);
                item.resolve();
            }
            await context.close();
        }
    };

    try {
        // 1. 延迟出现的 Stop 按钮（850ms > 旧 650ms 窗口）：必须等待捕获并精确点击 1 次确认停止，紧接着下一次请求正常成功
        await runScenario({ stopAppearDelayMs: 850 }, async ({ page, setHoldNextStream, waitStreamObserved, clearPendingTimers }) => {
            setHoldNextStream(true);
            const ac = new AbortController();
            const observed = waitStreamObserved();

            const genP = chatglmManifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 15000 } } } },
                'Delayed stop button test (> 50 chars) verifying ChatGLM catches Stop appearing after 850ms.',
                [],
                'glm-5.3-flash',
                { skipDomFallbackDelay: true, controlClickTimeoutMs: 5000, signal: ac.signal }
            );
            await observed;
            ac.abort();
            const res = await genP;
            clearPendingTimers();

            assert.equal(res.aborted, true);
            assert.equal(res.pageCleanupConfirmed, true);
            assert.equal(res.stopResult?.clicked, true, '必须等待并点击延迟出现的 Stop 按钮');
            assert.equal(res.stopResult?.stopped, true);
            assert.equal(res.stopResult?.isolated, false, '点击 Stop 确认停止后不应误触发页面隔离');

            const probe = await page.evaluate(() => window.__PROBE__);
            assert.equal(probe.stopClickCount, 1);

            setHoldNextStream(false);
            const nextRes = await chatglmManifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 10000 } } } },
                'Follow-up ChatGLM request after delayed Stop (> 50 chars) must succeed cleanly.',
                [],
                'glm-5.3-flash',
                { skipDomFallbackDelay: true, controlClickTimeoutMs: 5000 }
            );
            assert.equal(nextRes.error, undefined);
            assert.equal(nextRes.text, 'AFTER_HARDENED_CANCEL_OK');
        });

        // 2. 发送后始终未出现 Stop 按钮（且未完成流）：绝不得伪报 stopped=true，必须触发强制页面隔离，且后续请求正常恢复
        await runScenario({ neverShowStopButton: true }, async ({ page, setHoldNextStream, waitStreamObserved, clearPendingTimers }) => {
            setHoldNextStream(true);
            const ac = new AbortController();
            const observed = waitStreamObserved();
            let isolateCalled = 0;

            const genP = chatglmManifest.generate(
                {
                    page,
                    config: { backend: { pool: { waitTimeout: 15000 } } },
                    recreateIsolatedPage: async () => {
                        isolateCalled += 1;
                        await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 2500 });
                        return true;
                    }
                },
                'Missing stop button test (> 50 chars) verifying ChatGLM escalates to mandatory page isolation.',
                [],
                'glm-5.3-flash',
                {
                    skipDomFallbackDelay: true,
                    controlClickTimeoutMs: 5000,
                    stopBudgetMs: 900,
                    stopAppearBudgetMs: 350,
                    signal: ac.signal
                }
            );
            await observed;
            ac.abort();
            const res = await genP;
            clearPendingTimers();

            assert.equal(res.aborted, true);
            assert.equal(isolateCalled, 1, '始终未出现 Stop 按钮时必须强制触发独占页面隔离');
            assert.equal(res.stopResult?.isolated, true);
            assert.equal(res.stopResult?.stopped, true);
            assert.equal(res.pageCleanupConfirmed, true);
            assert.equal(page.url(), 'about:blank');

            // 隔离后下一正常请求重新导航并成功返回
            setHoldNextStream(false);
            const nextRes = await chatglmManifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 10000 } } } },
                'Follow-up ChatGLM request after missing-stop isolation (> 50 chars) must succeed.',
                [],
                'glm-5.3-flash',
                { skipDomFallbackDelay: true, controlClickTimeoutMs: 5000 }
            );
            assert.equal(nextRes.error, undefined);
            assert.equal(nextRes.text, 'AFTER_HARDENED_CANCEL_OK');
        });

        // 3. 始终无 Stop 按钮且页面隔离导航失败：严禁吞错伪造成功，必须诚实返回 stopped=false, isolated=false, pageCleanupConfirmed=false
        await runScenario({ neverShowStopButton: true }, async ({ page, setHoldNextStream, waitStreamObserved, clearPendingTimers }) => {
            setHoldNextStream(true);
            const ac = new AbortController();
            const observed = waitStreamObserved();

            const origGoto = page.goto.bind(page);
            let failBlankNav = false;
            page.goto = async (url, opts) => {
                if (failBlankNav && url === 'about:blank') {
                    throw new Error('Simulated about:blank navigation failure');
                }
                return await origGoto(url, opts);
            };

            const genP = chatglmManifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 15000 } } } },
                'Failed isolation test (> 50 chars) verifying ChatGLM never swallows about:blank failure.',
                [],
                'glm-5.3-flash',
                {
                    skipDomFallbackDelay: true,
                    controlClickTimeoutMs: 5000,
                    stopBudgetMs: 900,
                    stopAppearBudgetMs: 300,
                    signal: ac.signal
                }
            );
            await observed;
            failBlankNav = true;
            ac.abort();
            const res = await genP;
            clearPendingTimers();
            page.goto = origGoto;

            assert.equal(res.aborted, true);
            assert.equal(res.stopResult?.isolated, false, 'about:blank 失败绝不得伪造 isolated=true');
            assert.equal(res.stopResult?.stopped, false, 'about:blank 失败绝不得伪造 stopped=true');
            assert.equal(res.pageCleanupConfirmed, false, '必须上报 pageCleanupConfirmed=false 供 Worker 禁复用该页面');
        });
    } finally {
        await browser.close();
    }
});

test('ChatGLM 真实 Chromium 原生工具死循环看门狗回归：历史节点不误触发、第 3 次 qingyan-context 立即点击 Stop 停止，停止后可恢复发送下一轮', async () => {
    const browser = await chromium.launch({
        executablePath: '/usr/bin/chromium',
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });

    try {
        const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
        const page = await context.newPage();

        // 在离线 Fixture 中预置一条包含 3 个 qingyan-context 工具节点的历史助手轮次（验证基线严格隔离历史节点）
        const baseHtml = buildChatglmFixtureHtml({
            initialMode: 'chat',
            initialNetworkOn: false
        }).replace(
            '<div class="messages-wrapper" id="messages"></div>',
            `<div class="messages-wrapper" id="messages">
              <div class="chat-list__message-row" data-message-role="assistant" data-message-id="hist-msg-0" data-message-status="finish">
                <div class="message-content-wrapper">
                  <div class="part-bubble-container is-full-width"><div class="task-process">
                    <div class="process-node process-node--tool" data-mcp-tool="qingyan-context">检索会话历史（旧轮次 1）</div>
                    <div class="process-node process-node--tool" data-mcp-tool="qingyan-context">检索会话历史（旧轮次 2）</div>
                    <div class="process-node process-node--tool" data-mcp-tool="qingyan-context">检索会话历史（旧轮次 3）</div>
                  </div></div>
                </div>
              </div>
            </div>`
        );

        let holdNextStream = false;
        let streamAttempt = 0;
        let pendingTimers = [];

        await page.route('**/*', async (route) => {
            const url = route.request().url();
            if (url === `${CHATGLM_ORIGIN}/` || url === CHATGLM_ORIGIN) {
                await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: baseHtml });
                return;
            }
            if (url.startsWith(`${CHATGLM_ORIGIN}/chatglm/agent-api/chat/stream`)) {
                await route.fulfill({
                    status: 200,
                    contentType: 'text/event-stream; charset=utf-8',
                    body: makeMockSseBody('RECOVERED_NEXT_TURN_OK')
                });
                return;
            }
            await route.abort('failed');
        });

        const origPageRoute = page.route.bind(page);
        const origPageUnroute = page.unroute.bind(page);
        const wrappedHandlers = new Map();
        page.route = async (matcher, handler) => {
            const wrapped = async (route) => {
                const proxiedRoute = new Proxy(route, {
                    get(target, prop) {
                        if (prop === 'continue') {
                            return async () => {
                                streamAttempt += 1;
                                if (holdNextStream) {
                                    // 在真实 Chromium DOM 中分阶段追加新助手轮次的 .process-node--tool（模拟 GLM-5.4 极致 qingyan-context 死循环）
                                    const scheduleDomInject = (delayMs, fn) => {
                                        const t = setTimeout(() => { fn().catch(() => { }); }, delayMs);
                                        pendingTimers.push({ timer: t, resolve: () => { } });
                                    };
                                    scheduleDomInject(50, () => page.evaluate(() => {
                                        const wrap = document.getElementById('messages');
                                        const row = document.createElement('div');
                                        row.className = 'chat-list__message-row';
                                        row.setAttribute('data-message-role', 'assistant');
                                        row.setAttribute('data-message-id', 'new-loop-msg-1');
                                        row.innerHTML = `<div class="message-content-wrapper">
                                          <div class="part-bubble-container is-full-width"><div class="task-process" id="liveLoopProcess">
                                            <div class="process-node process-node--tool" data-mcp-tool="qingyan-context">↓ 检索会话历史中的文献名称 #1</div>
                                          </div></div>
                                        </div>`;
                                        wrap.appendChild(row);
                                    }));
                                    scheduleDomInject(130, () => page.evaluate(() => {
                                        const proc = document.getElementById('liveLoopProcess');
                                        if (!proc) return;
                                        const n = document.createElement('div');
                                        n.className = 'process-node process-node--tool';
                                        n.setAttribute('data-mcp-tool', 'qingyan-context');
                                        n.textContent = '↓ 检索会话历史中的文献名称 #2';
                                        proc.appendChild(n);
                                    }));
                                    scheduleDomInject(220, () => page.evaluate(() => {
                                        const proc = document.getElementById('liveLoopProcess');
                                        if (!proc) return;
                                        const n = document.createElement('div');
                                        n.className = 'process-node process-node--tool';
                                        n.setAttribute('data-mcp-tool', 'qingyan-context');
                                        n.textContent = '↓ 检索会话历史中的文献名称 #3';
                                        proc.appendChild(n);
                                    }));

                                    await new Promise((resolve) => {
                                        const t = setTimeout(resolve, 15000);
                                        pendingTimers.push({ timer: t, resolve });
                                    });
                                    await target.fulfill({
                                        status: 200,
                                        contentType: 'text/event-stream; charset=utf-8',
                                        body: makeMockSseBody('SHOULD_NOT_FINISH')
                                    }).catch(() => { });
                                    return;
                                }
                                await target.fulfill({
                                    status: 200,
                                    contentType: 'text/event-stream; charset=utf-8',
                                    body: makeMockSseBody('RECOVERED_NEXT_TURN_OK')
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

        try {
            // 1. 仅存在历史 3 个原生工具节点、当前请求正常返回 -> 历史节点绝不误触发看门狗
            holdNextStream = false;
            const normalRes = await chatglmManifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 10000 } } } },
                'Normal request with historical tool nodes (> 50 chars) must not trigger watchdog.',
                [],
                'glm-5.3-flash',
                {
                    skipDomFallbackDelay: true,
                    controlClickTimeoutMs: 5000,
                    allowNativeToolRecovery: true,
                    nativeToolLoopThreshold: 3,
                    nativeToolWatchIntervalMs: 40
                }
            );
            assert.equal(normalRes.error, undefined);
            assert.equal(normalRes.text, 'RECOVERED_NEXT_TURN_OK');
            assert.equal(normalRes.nativeToolLoopAborted, undefined, '历史轮次的 3 个工具节点绝不得误触发本轮看门狗');

            // 2. 当前新轮次连续出现 3 个 qingyan-context 工具节点 -> 远早于 15s waitTimeout 立即点击 Stop 停止，并返回 nativeToolLoopAborted
            holdNextStream = true;
            const t0 = Date.now();
            const loopRes = await chatglmManifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 15000 } } } },
                'Native tool loop request (> 50 chars) verifying Chromium DOM watchdog clicks Stop once and aborts early.',
                [],
                'glm-5.3-flash',
                {
                    skipDomFallbackDelay: true,
                    controlClickTimeoutMs: 5000,
                    allowNativeToolRecovery: true,
                    nativeToolLoopThreshold: 3,
                    nativeToolWatchIntervalMs: 50,
                    nativeToolWatchEvalTimeoutMs: 500
                }
            );
            const elapsed = Date.now() - t0;
            for (const item of pendingTimers) {
                clearTimeout(item.timer);
                item.resolve();
            }
            pendingTimers = [];

            assert.ok(elapsed < 6000, `真实 Chromium 看门狗应在远早于 15s waitTimeout 内熔断，实际 ${elapsed}ms`);
            assert.equal(loopRes.error, undefined);
            assert.equal(loopRes.text, '');
            assert.equal(loopRes.nativeToolAttempted, true);
            assert.equal(loopRes.nativeToolLoopAborted, true);
            assert.equal(loopRes.pageCleanupConfirmed, true);
            assert.equal(loopRes.stopResult?.clicked, true, '必须真实点击 Stop 按钮');
            assert.equal(loopRes.stopResult?.stopped, true);
            const probe = await page.evaluate(() => window.__PROBE__);
            assert.equal(probe.stopClickCount, 1, 'Stop 按钮只应点击 1 次');
            assert.equal(probe.nanEvents, 0);

            // 3. Stop 清理完成后，紧接着发送下一轮请求完全恢复正常
            holdNextStream = false;
            const afterRes = await chatglmManifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 10000 } } } },
                'Recovery request after native tool loop stop (> 50 chars) must succeed cleanly.',
                [],
                'glm-5.3-flash',
                { skipDomFallbackDelay: true, controlClickTimeoutMs: 5000 }
            );
            assert.equal(afterRes.error, undefined);
            assert.equal(afterRes.text, 'RECOVERED_NEXT_TURN_OK');
            assert.ok(streamAttempt >= 3);
        } finally {
            for (const item of pendingTimers) {
                clearTimeout(item.timer);
                item.resolve();
            }
            await context.close();
        }
    } finally {
        await browser.close();
    }
});
