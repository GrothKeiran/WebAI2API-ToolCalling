import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import { createCursor } from 'ghost-cursor-playwright-port';
import {
    manifest,
    QWEN_KNOWN_NATIVE_TOOL_KEYS
} from '../src/backend/adapter/qwen_text.js';
import { resetPageInteractionState } from '../src/backend/engine/utils.js';
import { registry } from '../src/backend/registry.js';

const CHROMIUM_PATH = '/usr/bin/chromium';

function buildQwenLayoutFixtureHtml({
    locale = 'en',
    initialModel = 'Qwen3.7-Plus',
    initialThinkingMode = 'Auto',
    initialToolsChecked = true,
    keepPopupOpenUntilEscape = false,
    strictSecondaryHover = true,
    dropSecondaryTimes = 0,
    initialSecondaryOpen = false,
    revertStopToSendAfterMoves = 0,
    stopAppearDelayMs = 0,
    neverShowStopButton = false
} = {}) {
    const isZh = locale === 'zh';
    const modeLabel = isZh ? '选择模式' : 'Select Mode';
    const modelAriaPrefix = isZh ? '模型' : 'Models';
    const expandText = isZh ? '展开更多模型' : 'Expand more models';
    const toolsText = isZh ? '工具' : 'Tools';
    const sendAria = isZh ? '发送' : 'Send';
    const thinkingLabel = isZh ? '思考' : 'Thinking';
    const fastLabel = isZh ? '快速' : 'Fast';
    const autoLabel = isZh ? '自动' : 'Auto';
    const allDisabledKeysJson = JSON.stringify(
        Object.fromEntries(QWEN_KNOWN_NATIVE_TOOL_KEYS.map((k) => [k, false]))
    );

    return `<!doctype html>
<html lang="${isZh ? 'zh-CN' : 'en-US'}">
<head>
<meta charset="utf-8" />
<title>Qwen Layout Fixture</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; font-family: sans-serif; }
  .app-shell { display: flex; width: 100vw; height: 100vh; position: relative; }
  aside.qwen-sidebar {
    width: 250px; flex: 0 0 250px; height: 100vh; background: #f7f7f8; border-right: 1px solid #e5e5e5;
    padding: 12px; display: flex; flex-direction: column; gap: 8px;
  }
  .sidebar-btn { height: 34px; text-align: left; border: 1px solid #ddd; background: #fff; border-radius: 6px; padding: 0 10px; cursor: pointer; }
  .sidebar-search-input { width: 100%; height: 30px; }
  .main-area { flex: 1; position: relative; height: 100vh; display: flex; flex-direction: column; }
  .top-header { height: 56px; display: flex; align-items: center; padding: 0 16px; position: relative; z-index: 20; }
  .wms-trigger {
    display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 12px;
    border-radius: 8px; cursor: pointer; background: #f3f3f4; font-weight: 600;
  }
  .mms-trigger {
    display: none; align-items: center; gap: 6px; height: 26px; padding: 0 10px;
    border-radius: 8px; cursor: pointer; background: #f3f3f4; font-weight: 600;
  }
  .wms-popup {
    display: none; position: fixed; top: 50px; left: 266px; width: 380px; height: 390px;
    background: #fff; border: 1px solid #ddd; border-radius: 12px; padding: 12px; z-index: 100;
    box-shadow: 0 8px 24px rgba(0,0,0,0.16);
  }
  .wms-popup.open { display: block; }
  .wms-list__item {
    padding: 12px 10px; border-radius: 8px; cursor: pointer; margin-bottom: 6px; border: 1px solid #eee;
  }
  .wms-list__name-text { font-weight: 600; font-size: 14px; }
  .wms-list__desc { font-size: 12px; color: #666; }
  .wms-more-entry {
    margin-top: 8px; padding: 10px; border-radius: 8px; cursor: pointer; background: #fafafa; border: 1px solid #eee;
  }
  .wms-popup--secondary {
    display: none; position: fixed; top: 140px; left: 650px; width: 320px; height: 240px;
    background: #fff; border: 1px solid #ddd; border-radius: 12px; padding: 10px; z-index: 105;
    box-shadow: 0 8px 24px rgba(0,0,0,0.16);
  }
  .wms-popup--secondary.open { display: block; }
  .mms-popup {
    display: none; position: fixed; left: 0; right: 0; bottom: 0; height: 300px;
    background: #fff; border-top: 1px solid #ddd; border-radius: 16px 16px 0 0; padding: 16px; z-index: 120;
  }
  .mms-popup.open { display: block; }
  .mms-list__item { padding: 10px; border-bottom: 1px solid #eee; cursor: pointer; }
  .mms-list__name-text { font-weight: 600; }

  .center-stage {
    flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 0 16px; position: relative;
  }
  .message-input-container-area {
    width: min(740px, calc(100% - 24px)); min-height: 52px; padding: 10px 12px;
    border: 1px solid #d4d4d8; border-radius: 24px; background: #fff;
    display: flex; align-items: center; gap: 8px; position: relative;
  }
  .mode-select-open {
    width: 32px; height: 32px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
    background: #f4f4f5; cursor: pointer; flex: 0 0 32px;
  }
  .message-input-editor { flex: 1; display: flex; }
  textarea.message-input-textarea {
    width: 100%; height: 32px; border: none; outline: none; resize: none; font-size: 14px; line-height: 24px;
  }
  .qwen-thinking-selector { position: relative; flex: 0 0 auto; }
  .qwen-chat-v2-dropdown-menu-select {
    height: 32px; padding: 0 10px; border-radius: 16px; background: #f4f4f5;
    display: inline-flex; align-items: center; cursor: pointer; font-size: 13px;
  }
  .chat-prompt-send-button { display: inline-flex; align-items: center; flex: 0 0 32px; }
  button.send-button {
    width: 32px; height: 32px; border-radius: 50%; border: none; background: #111; color: #fff;
    cursor: pointer; flex: 0 0 32px;
  }
  button.send-button:disabled { background: #ccc; cursor: not-allowed; opacity: 0.5; }
  button.stop-button {
    width: 32px; height: 32px; border-radius: 50%; border: none; background: #222; color: #fff;
    cursor: pointer; flex: 0 0 32px;
  }

  /* 弹出菜单：模拟实测 640px 高度下的溢出滚动容器（底部“工具”开关默认掉出容器与视口外） */
  .qwen-chat-v2-dropdown-menu-popup {
    display: none; position: fixed; background: #fff; border: 1px solid #ddd; border-radius: 12px;
    z-index: 95; box-shadow: 0 8px 24px rgba(0,0,0,0.14); padding: 4px;
  }
  .qwen-chat-v2-dropdown-menu-popup.open { display: block; }
  #mode-menu-popup {
    width: min(680px, calc(100vw - 280px));
    max-height: calc(100vh - 320px);
  }
  .qwen-chat-v2-dropdown-menu-popup-scroll {
    max-height: calc(100vh - 332px);
    overflow-y: auto;
  }
  .qwen-chat-v2-dropdown-menu-item {
    height: 40px; padding: 0 12px; display: flex; align-items: center; justify-content: space-between;
    cursor: pointer; border-radius: 8px;
  }
  .qwen-chat-v2-dropdown-menu-item:hover { background: #f5f5f5; }
  button[role="switch"] {
    width: 34px; height: 18px; border-radius: 9px; border: none; background: #111; cursor: pointer;
    position: relative;
  }
  button[role="switch"][aria-checked="false"] { background: #bbb; }
  .qwen-chat-v2-switch-handle { display: inline-block; width: 14px; height: 14px; border-radius: 50%; background: #fff; }

  @media (max-width: 767px) {
    aside.qwen-sidebar { display: none !important; }
    .wms-trigger { display: none !important; }
    .mms-trigger { display: inline-flex !important; }
    .qwen-thinking-selector { display: none !important; }
    .wms-popup, .wms-popup--secondary { display: none !important; }
    #secondary-trap-btn { display: none !important; }
    .center-stage { justify-content: flex-end; padding-bottom: 24px; }
    .message-input-container-area { width: calc(100% - 16px); }
    #mode-menu-popup { width: calc(100vw - 32px); top: 180px !important; left: 16px !important; max-height: 290px; }
    .qwen-chat-v2-dropdown-menu-popup-scroll { max-height: 278px; }
  }
</style>
</head>
<body>
<!-- 故意排在最前面的隐藏 textarea，用于验证绝不会被 page.$ 盲目命中 -->
<textarea class="message-input-textarea hidden-decoy" style="display:none" aria-hidden="true"></textarea>

<div class="app-shell">
  <aside class="qwen-sidebar">
    <button type="button" class="sidebar-btn active" id="sidebar-new-chat">New Chat</button>
    <button type="button" class="sidebar-btn search-active enabled" id="sidebar-search-chats" aria-pressed="true">Search Chats</button>
    <button type="button" class="sidebar-btn active" id="sidebar-create-image" aria-pressed="true">Create Image</button>
    <textarea class="message-input-textarea sidebar-search-input" placeholder="Search chats"></textarea>
  </aside>

  <main class="main-area">
    <header class="top-header">
      <div class="wms-trigger" role="button" aria-label="Select Model">${initialModel}</div>
      <div class="mms-trigger" role="button" aria-label="${modelAriaPrefix} ${initialModel}">${initialModel}</div>
    </header>

    <div class="wms-popup" id="wms-popup">
      <div class="wms-list__item" role="option"><div class="wms-list__name-text">Qwen3.7-Plus</div><div class="wms-list__desc">Plus</div></div>
      <div class="wms-list__item" role="option"><div class="wms-list__name-text">Qwen4-Max</div><div class="wms-list__desc">Flagship 4</div></div>
      <div class="wms-list__item" role="option"><div class="wms-list__name-text">Qwen3.8-Max</div><div class="wms-list__desc">Flagship 3.8</div></div>
      <div class="wms-more-entry" id="wms-more-entry"><div class="wms-more-entry__text">${expandText}</div></div>
    </div>

    <div class="wms-popup--secondary" id="wms-secondary">
      <div class="wms-list__item" role="option"><div class="wms-list__name-text">Qwen3.8-Omni-Flash</div></div>
      <div class="wms-list__item" role="option"><div class="wms-list__name-text">Qwen3.7-Max</div></div>
      <div class="wms-list__item" role="option"><div class="wms-list__name-text">Qwen3.5-Omni-Plus</div></div>
    </div>

    <!-- 位于二级菜单正后方的底层陷阱按钮，验证二级菜单收起或走廊测量失败时绝不发生误点 -->
    <button type="button" id="secondary-trap-btn" style="position:fixed; left:650px; top:120px; width:320px; height:140px; opacity:0.01; z-index:5;">Trap</button>

    <div class="mms-popup" id="mms-popup" role="dialog">
      <div class="mms-list__item" role="option"><div class="mms-list__name-text">Qwen3.7-Plus</div></div>
      <div class="mms-list__item" role="option"><div class="mms-list__name-text">Qwen4-Max</div></div>
      <div class="mms-list__item" role="option"><div class="mms-list__name-text">Qwen3.8-Max</div></div>
      <div class="mms-list__item" role="option"><div class="mms-list__name-text">Qwen3.8-Omni-Flash</div></div>
    </div>

    <div class="center-stage">
      <div class="message-input-container-area">
        <div class="mode-select-open" role="button" aria-label="${modeLabel}">+</div>
        <div class="message-input-editor">
          <textarea class="message-input-textarea" id="real-chat-textarea" placeholder="Ask Qwen"></textarea>
        </div>
        <div class="qwen-thinking-selector" data-mode="${initialThinkingMode}">
          <div class="qwen-chat-v2-dropdown-menu-select">${autoLabel}</div>
        </div>
        <div class="chat-prompt-send-button" id="send-slot">
          <button type="button" class="send-button" aria-label="${sendAria}" disabled><span class="icon-send">↑</span></button>
        </div>
      </div>
    </div>

    <!-- 思考模式菜单 -->
    <div class="qwen-chat-v2-dropdown-menu-popup" id="thinking-menu-popup" role="menu">
      <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item" data-val="Auto">${autoLabel}</div>
      <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item" data-val="Thinking">${thinkingLabel}</div>
      <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item" data-val="Fast">${fastLabel}</div>
    </div>

    <!-- + 模式菜单（含 8 项常规项 + 第 9 项底部“工具”总开关） -->
    <div class="qwen-chat-v2-dropdown-menu-popup" id="mode-menu-popup" role="menu">
      <div class="qwen-chat-v2-dropdown-menu-popup-scroll">
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item">Upload Attachment</div>
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item">Agent Mode</div>
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item">Web Dev</div>
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item">Image Gen</div>
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item">Video Gen</div>
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item">Web Search</div>
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item">Deep Research</div>
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item">More</div>
        <div role="menuitem" class="qwen-chat-v2-dropdown-menu-item mode-select-common-item--control">
          <span>${toolsText}</span>
          <span class="mode-select-tools-right">
            <button type="button" role="switch" aria-checked="${initialToolsChecked ? 'true' : 'false'}" class="qwen-chat-v2-switch">
              <span class="qwen-chat-v2-switch-handle"></span>
            </button>
          </span>
        </div>
      </div>
    </div>
  </main>
</div>

<script>
(() => {
  localStorage.setItem('token', 'fake-local-fixture-token');

  const metrics = {
    mousemove: 0,
    mousedown: 0,
    mouseup: 0,
    click: 0,
    focusin: 0,
    input: 0,
    sidebarClicks: 0,
    trapClicks: 0,
    domForceClicks: 0,
    sendCount: 0,
    stopClickCount: 0,
    stopRevertedToSendCount: 0,
    lastFocusedId: null
  };
  window.__metrics = metrics;

  // 监测是否发生绕过真实指针的 DOM .click() 强点
  const origDomClick = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function(...args) {
    metrics.domForceClicks += 1;
    return origDomClick.apply(this, args);
  };

  for (const evtName of ['mousemove', 'mousedown', 'mouseup', 'click', 'focusin', 'input']) {
    document.addEventListener(evtName, (e) => {
      metrics[evtName] += 1;
      if (evtName === 'focusin' && e.target) {
        metrics.lastFocusedId = e.target.id || e.target.className || e.target.tagName;
      }
    }, true);
  }

  document.querySelectorAll('aside.qwen-sidebar button, aside.qwen-sidebar textarea').forEach((el) => {
    el.addEventListener('click', () => { metrics.sidebarClicks += 1; });
  });
  const secondaryTrapBtn = document.getElementById('secondary-trap-btn');
  if (secondaryTrapBtn) {
    secondaryTrapBtn.addEventListener('click', () => { metrics.trapClicks += 1; });
  }

  const wmsTrigger = document.querySelector('.wms-trigger');
  const mmsTrigger = document.querySelector('.mms-trigger');
  const wmsPopup = document.getElementById('wms-popup');
  const wmsSecondary = document.getElementById('wms-secondary');
  const wmsMore = document.getElementById('wms-more-entry');
  const mmsPopup = document.getElementById('mms-popup');
  const thinkingSelector = document.querySelector('.qwen-thinking-selector');
  const thinkingPopup = document.getElementById('thinking-menu-popup');
  const modeOpenBtn = document.querySelector('.mode-select-open');
  const modePopup = document.getElementById('mode-menu-popup');
  const toolsSwitch = document.querySelector('.mode-select-tools-right button[role="switch"]');
  const chatTextarea = document.getElementById('real-chat-textarea');
  const sendSlot = document.getElementById('send-slot');
  let sendBtn = sendSlot.querySelector('button.send-button');
  let activeFetchController = null;
  let pendingStopMountTimer = null;
  let isStreamingNow = false;
  let stopMoveCount = 0;
  const revertStopAfterMoves = ${JSON.stringify(revertStopToSendAfterMoves)};
  const stopAppearDelayMs = ${JSON.stringify(stopAppearDelayMs)};
  const neverShowStopButton = ${JSON.stringify(neverShowStopButton)};

  function mountSendButton(forceEnable = false) {
    isStreamingNow = false;
    sendSlot.innerHTML = '<button type="button" class="send-button" aria-label="' + ${JSON.stringify(sendAria)} + '"><span class="icon-send">↑</span></button>';
    sendBtn = sendSlot.querySelector('button.send-button');
    sendBtn.disabled = forceEnable ? false : (chatTextarea.value.trim().length === 0);
    sendBtn.addEventListener('click', () => { submitChat(); });
  }

  function mountStopButton() {
    isStreamingNow = true;
    stopMoveCount = 0;
    sendSlot.innerHTML = '<button type="button" class="stop-button" aria-label="' + ${JSON.stringify(isZh ? '停止生成' : 'Stop')} + '"><span class="icon-stop">■</span></button>';
    const stopBtn = sendSlot.querySelector('button.stop-button');
    stopBtn.addEventListener('click', () => {
      metrics.stopClickCount += 1;
      if (activeFetchController) {
        try { activeFetchController.abort(); } catch {}
        activeFetchController = null;
      }
      mountSendButton(false);
    });
  }

  document.addEventListener('mousemove', () => {
    if (isStreamingNow && revertStopAfterMoves > 0) {
      stopMoveCount += 1;
      if (stopMoveCount === revertStopAfterMoves) {
        metrics.stopRevertedToSendCount += 1;
        // 模拟流式恰好在鼠标移向 Stop 途中自然结束并切回可点击 Send 按钮（若误点将导致 sendCount 异常递增）
        if (activeFetchController) {
          try { activeFetchController.abort(); } catch {}
          activeFetchController = null;
        }
        chatTextarea.value = 'Draft that must NOT be accidentally sent';
        mountSendButton(true);
      }
    }
  }, true);

  let selectedModel = ${JSON.stringify(initialModel)};
  let selectedThinking = ${JSON.stringify(initialThinkingMode)};

  function syncTriggerText() {
    wmsTrigger.textContent = selectedModel;
    mmsTrigger.textContent = selectedModel;
    mmsTrigger.setAttribute('aria-label', ${JSON.stringify(modelAriaPrefix)} + ' ' + selectedModel);
  }

  function closeAllModelPopups() {
    wmsPopup.classList.remove('open');
    wmsSecondary.classList.remove('open');
    mmsPopup.classList.remove('open');
  }

  function closeAllDropdowns() {
    thinkingPopup.classList.remove('open');
    modePopup.classList.remove('open');
  }

  // 在 1100x640 / 900x600 下让 wmsPopup 真正覆盖输入框左半区与 + 按钮
  function positionWmsPopup() {
    const tr = wmsTrigger.getBoundingClientRect();
    wmsPopup.style.left = Math.max(16, tr.left) + 'px';
    wmsPopup.style.top = (tr.bottom + 4) + 'px';
    wmsSecondary.style.left = Math.min(window.innerWidth - 330, Math.max(16, tr.left) + 384) + 'px';
    wmsSecondary.style.top = (tr.bottom + 80) + 'px';
  }

  wmsTrigger.addEventListener('click', () => {
    const willOpen = !wmsPopup.classList.contains('open');
    closeAllDropdowns();
    if (willOpen) {
      positionWmsPopup();
      wmsPopup.classList.add('open');
      if (${JSON.stringify(initialSecondaryOpen)}) {
        secondaryMoveSteps = 0;
        wmsSecondary.classList.add('open');
      }
    } else {
      closeAllModelPopups();
    }
  });

  mmsTrigger.addEventListener('click', () => {
    const willOpen = !mmsPopup.classList.contains('open');
    closeAllDropdowns();
    if (willOpen) mmsPopup.classList.add('open');
    else closeAllModelPopups();
  });

  let remainingSecondaryDrops = ${JSON.stringify(dropSecondaryTimes)};
  const strictSecondaryHover = ${JSON.stringify(strictSecondaryHover)};
  let secondaryMoveSteps = 0;

  wmsMore.addEventListener('mouseenter', () => {
    if (wmsPopup.classList.contains('open')) {
      positionWmsPopup();
      secondaryMoveSteps = 0;
      wmsSecondary.classList.add('open');
    }
  });
  wmsMore.addEventListener('click', () => {
    if (wmsPopup.classList.contains('open')) {
      positionWmsPopup();
      secondaryMoveSteps = 0;
      wmsSecondary.classList.toggle('open');
    }
  });

  // 真实悬停二级菜单生命周期：离开父项与二级弹窗热区立即收起，并支持进入二级弹窗途中故障注入验证一次安全恢复
  document.addEventListener('mousemove', (e) => {
    if (!wmsSecondary.classList.contains('open')) return;
    const pr = wmsMore.getBoundingClientRect();
    const sr = wmsSecondary.getBoundingClientRect();
    const inParent = e.clientX >= pr.left - 3 && e.clientX <= pr.right + 3 && e.clientY >= pr.top - 3 && e.clientY <= pr.bottom + 3;
    const inSub = e.clientX >= sr.left - 3 && e.clientX <= sr.right + 3 && e.clientY >= sr.top - 3 && e.clientY <= sr.bottom + 3;
    if (remainingSecondaryDrops > 0 && inSub) {
      secondaryMoveSteps += 1;
      if (secondaryMoveSteps >= 2) {
        remainingSecondaryDrops -= 1;
        wmsSecondary.classList.remove('open');
        metrics.secondaryHoverClosed = (metrics.secondaryHoverClosed || 0) + 1;
        return;
      }
    }
    if (!strictSecondaryHover) return;
    if (!inParent && !inSub) {
      wmsSecondary.classList.remove('open');
      metrics.secondaryHoverClosed = (metrics.secondaryHoverClosed || 0) + 1;
    }
  }, true);

  document.querySelectorAll('.wms-list__item, .mms-list__item').forEach((item) => {
    item.addEventListener('click', () => {
      const nameEl = item.querySelector('.wms-list__name-text, .mms-list__name-text');
      selectedModel = (nameEl ? nameEl.textContent : item.textContent).trim();
      syncTriggerText();
      if (!${JSON.stringify(keepPopupOpenUntilEscape)}) {
        closeAllModelPopups();
      }
    });
  });

  thinkingSelector.addEventListener('click', () => {
    const rect = thinkingSelector.getBoundingClientRect();
    thinkingPopup.style.left = Math.max(12, Math.min(window.innerWidth - 140, rect.left)) + 'px';
    thinkingPopup.style.top = Math.min(window.innerHeight - 130, rect.bottom + 4) + 'px';
    thinkingPopup.classList.toggle('open');
  });

  thinkingPopup.querySelectorAll('[role="menuitem"]').forEach((item) => {
    item.addEventListener('click', () => {
      selectedThinking = item.getAttribute('data-val');
      thinkingSelector.setAttribute('data-mode', selectedThinking);
      thinkingSelector.querySelector('.qwen-chat-v2-dropdown-menu-select').textContent = item.textContent;
      thinkingPopup.classList.remove('open');
    });
  });

  modeOpenBtn.addEventListener('click', () => {
    const rect = modeOpenBtn.getBoundingClientRect();
    const scrollBox = modePopup.querySelector('.qwen-chat-v2-dropdown-menu-popup-scroll');
    const isMobile = window.innerWidth <= 767;
    if (!isMobile) {
      const top = Math.round(rect.bottom + 8);
      const availH = Math.max(140, window.innerHeight - top - 8);
      modePopup.style.left = Math.max(260, Math.min(window.innerWidth - 520, rect.left)) + 'px';
      modePopup.style.top = top + 'px';
      modePopup.style.maxHeight = availH + 'px';
      if (scrollBox) scrollBox.style.maxHeight = Math.max(120, availH - 12) + 'px';
    } else {
      const top = 160;
      const availH = Math.max(180, window.innerHeight - top - 110);
      modePopup.style.left = '16px';
      modePopup.style.top = top + 'px';
      modePopup.style.maxHeight = availH + 'px';
      if (scrollBox) scrollBox.style.maxHeight = Math.max(150, availH - 12) + 'px';
    }
    modePopup.classList.toggle('open');
  });

  toolsSwitch.addEventListener('click', async () => {
    const nextVal = toolsSwitch.getAttribute('aria-checked') === 'true' ? 'false' : 'true';
    const resp = await fetch('/api/v2/users/user/settings/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tools_enabled: ${allDisabledKeysJson} })
    });
    if (resp.ok) {
      toolsSwitch.setAttribute('aria-checked', nextVal);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllModelPopups();
      closeAllDropdowns();
    }
  });

  chatTextarea.addEventListener('input', () => {
    if (!isStreamingNow && sendBtn) {
      sendBtn.disabled = chatTextarea.value.trim().length === 0;
    }
  });

  async function submitChat() {
    if (isStreamingNow || !sendBtn || sendBtn.disabled) return;
    metrics.sendCount += 1;
    const isThinking = selectedThinking.toLowerCase() === 'thinking';
    const modelId = selectedModel.toLowerCase();
    const textToSend = chatTextarea.value;
    if (pendingStopMountTimer) {
      clearTimeout(pendingStopMountTimer);
      pendingStopMountTimer = null;
    }
    activeFetchController = new AbortController();
    if (!neverShowStopButton) {
      if (stopAppearDelayMs > 0) {
        pendingStopMountTimer = setTimeout(() => {
          pendingStopMountTimer = null;
          if (activeFetchController) {
            mountStopButton();
          }
        }, stopAppearDelayMs);
      } else {
        mountStopButton();
      }
    }
    try {
      await fetch('/api/v2/chat/completions?chat_id=local-layout-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: activeFetchController.signal,
        body: JSON.stringify({
          stream: true,
          model: modelId,
          chat_type: 't2t',
          messages: [{
            role: 'user',
            content: textToSend,
            models: [modelId],
            chat_type: 't2t',
            sub_chat_type: 't2t',
            feature_config: {
              thinking_enabled: isThinking,
              thinking_mode: isThinking ? 'Thinking' : 'Fast',
              auto_thinking: true,
              auto_search: true,
              output_schema: 'phase'
            }
          }]
        })
      });
    } catch {}
    finally {
      if (pendingStopMountTimer) {
        clearTimeout(pendingStopMountTimer);
        pendingStopMountTimer = null;
      }
      activeFetchController = null;
      if (isStreamingNow) {
        mountSendButton(false);
      }
    }
  }

  sendBtn.addEventListener('click', () => { submitChat(); });
  chatTextarea.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitChat();
    }
  });
})();
</script>
</body>
</html>`;
}

async function runSingleLayoutRound(browser, {
    viewport,
    locale = 'en',
    targetModelId = 'qwen4-max-thinking',
    initialModel = 'Qwen3.7-Plus',
    initialToolsChecked = true,
    keepPopupOpenUntilEscape = false,
    strictSecondaryHover = true,
    dropSecondaryTimes = 0,
    failSecondaryCorridorTimes = 0,
    initialSecondaryOpen = false,
    prompt = 'Please inspect layout and respond with XML tool call test prompt > 50 chars to exercise paste flow.'
}) {
    const context = await browser.newContext({
        locale: locale === 'zh' ? 'zh-CN' : 'en-US',
        viewport
    });

    const capturedPayloads = [];
    const settingsUpdates = [];
    const fixtureHtml = buildQwenLayoutFixtureHtml({
        locale,
        initialModel,
        initialToolsChecked,
        keepPopupOpenUntilEscape,
        strictSecondaryHover,
        dropSecondaryTimes,
        initialSecondaryOpen
    });

    await context.route('https://chat.qwen.ai/**', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.pathname === '/' && req.method() === 'GET') {
            await route.fulfill({
                status: 200,
                contentType: 'text/html; charset=utf-8',
                body: fixtureHtml
            });
            return;
        }
        if (url.pathname === '/api/v2/configs/setting-config') {
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    success: true,
                    data: {
                        tools_enabled: Object.fromEntries(QWEN_KNOWN_NATIVE_TOOL_KEYS.map((k) => [k, true]))
                    }
                })
            });
            return;
        }
        if (url.pathname === '/api/v2/users/user/settings/update' && req.method() === 'POST') {
            settingsUpdates.push(req.postDataJSON());
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({ success: true })
            });
            return;
        }
        if (url.pathname === '/api/v2/chat/completions' && req.method() === 'POST') {
            const body = req.postDataJSON();
            capturedPayloads.push(body);
            const sse = [
                'data: {"response.created":{"chat_id":"c-layout","response_id":"resp-layout-1"}}',
                'data: {"choices":[{"delta":{"role":"assistant","content":"LAYOUT_OK","phase":"answer","status":"typing"}}],"response_id":"resp-layout-1"}',
                'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}],"response_id":"resp-layout-1"}'
            ].join('\n') + '\n';
            await route.fulfill({
                status: 200,
                contentType: 'text/event-stream; charset=utf-8',
                body: sse
            });
            return;
        }
        await route.fulfill({ status: 404, body: '' });
    });

    const page = await context.newPage();
    page.authState = { isHandlingAuth: false };
    page._humanizeCursorMode = true;
    page.cursor = createCursor(page);

    let corridorNullInjected = 0;
    let movesDuringNullCorridor = 0;
    let awaitingCorridorReject = false;
    if (failSecondaryCorridorTimes > 0) {
        let remainingCorridorFails = failSecondaryCorridorTimes;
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
        const wrapSecondaryLoc = (loc) => new Proxy(loc, {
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
                    return (...args) => wrapSecondaryLoc(target[prop](...args));
                }
                const val = target[prop];
                return typeof val === 'function' ? val.bind(target) : val;
            }
        });
        page.locator = (selector, ...rest) => {
            const loc = origLocator(selector, ...rest);
            if (selector === '.wms-popup--secondary') {
                return wrapSecondaryLoc(loc);
            }
            return loc;
        };
    }

    // 离线测试桥接：Playwright 的 page.route 内调用 route.continue() 会绕过外层 context.route 直接发往公网；
    // 这里在测试侧包装 page.route，让 qwen_text.js 正常执行真实改写与安全校验，并在其放行 continue() 后于本地离线返回 SSE 响应。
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
                            const sse = [
                                'data: {"response.created":{"chat_id":"c-layout","response_id":"resp-layout-1"}}',
                                'data: {"choices":[{"delta":{"role":"assistant","content":"LAYOUT_OK","phase":"answer","status":"typing"}}],"response_id":"resp-layout-1"}',
                                'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}],"response_id":"resp-layout-1"}'
                            ].join('\n') + '\n';
                            await target.fulfill({
                                status: 200,
                                contentType: 'text/event-stream; charset=utf-8',
                                body: sse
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

    const scopeKey = 'layout-test-scope';
    try {
        // 预先加载适配器并注册完整的 6 模型登录目录作用域，覆盖主菜单与二级菜单模型
        await registry.loadAll();
        registry.setAdapterModels('qwen_text', [
            { id: 'qwen3.7-plus', codeName: 'qwen3.7-plus', displayName: 'Qwen3.7-Plus', type: 'text', imagePolicy: 'forbidden', thinking: false },
            { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max', type: 'text', imagePolicy: 'forbidden', thinking: false },
            { id: 'qwen4-max-thinking', codeName: 'qwen4-max', displayName: 'Qwen4-Max', type: 'text', imagePolicy: 'forbidden', thinking: true },
            { id: 'qwen3.8-max', codeName: 'qwen3.8-max', displayName: 'Qwen3.8-Max', type: 'text', imagePolicy: 'forbidden', thinking: false },
            { id: 'qwen3.8-omni-flash', codeName: 'qwen3.8-omni-flash', displayName: 'Qwen3.8-Omni-Flash', type: 'text', imagePolicy: 'forbidden', thinking: false },
            { id: 'qwen3.8-omni-flash-thinking', codeName: 'qwen3.8-omni-flash', displayName: 'Qwen3.8-Omni-Flash', type: 'text', imagePolicy: 'forbidden', thinking: true }
        ], { scopeKey, source: 'page-auth:fixture' });

        const res = await manifest.generate(
            { page, config: { backend: { pool: { waitTimeout: 10000 } } }, modelScopeKey: scopeKey },
            prompt,
            [],
            targetModelId,
            { disableWebTools: true, skipDomFallbackDelay: true }
        );

        const domCheck = await page.evaluate(() => {
            const visiblePopups = Array.from(
                document.querySelectorAll('.wms-popup, .wms-popup--secondary, .mms-popup, .qwen-chat-v2-dropdown-menu-popup')
            ).filter((el) => {
                const cs = getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
            }).length;

            const ta = document.getElementById('real-chat-textarea');
            const decoy = document.querySelector('.hidden-decoy');
            const sidebarTa = document.querySelector('.sidebar-search-input');
            const sw = document.querySelector('.mode-select-tools-right button[role="switch"]');
            const wms = document.querySelector('.wms-trigger');
            const mms = document.querySelector('.mms-trigger');
            const visibleModelText = (getComputedStyle(wms).display !== 'none' ? wms.textContent : mms.textContent).trim();

            return {
                metrics: window.__metrics,
                visiblePopups,
                visibleModelText,
                toolsAriaChecked: sw?.getAttribute('aria-checked'),
                chatValue: ta?.value || '',
                decoyValue: decoy?.value || '',
                sidebarTaValue: sidebarTa?.value || ''
            };
        });

        return { res, domCheck, capturedPayloads, settingsUpdates, corridorNullInjected, movesDuringNullCorridor };
    } finally {
        registry.resetDynamicModels('qwen_text', scopeKey);
        await context.close();
    }
}

test('真实 Chromium 8 视口布局回归（1366x768 ~ 760x600，中英文 + 二级菜单 + 滚动开关 + 拟人鼠标事件）', async () => {
    assert.ok(fs.existsSync(CHROMIUM_PATH), `本地缺少 ${CHROMIUM_PATH}，不得静默跳过关键真实浏览器布局验证`);

    const browser = await chromium.launch({
        executablePath: CHROMIUM_PATH,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });

    const cases = [
        { name: '1366x768 desktop en', viewport: { width: 1366, height: 768 }, locale: 'en', targetModelId: 'qwen4-max-thinking' },
        { name: '1280x720 desktop zh', viewport: { width: 1280, height: 720 }, locale: 'zh', targetModelId: 'qwen3.8-omni-flash' },
        { name: '1100x640 tight popup+scroll en', viewport: { width: 1100, height: 640 }, locale: 'en', targetModelId: 'qwen4-max-thinking', keepPopupOpenUntilEscape: true },
        { name: '1080x640 tight secondary en', viewport: { width: 1080, height: 640 }, locale: 'en', targetModelId: 'qwen3.8-omni-flash-thinking' },
        { name: '900x600 short desktop zh', viewport: { width: 900, height: 600 }, locale: 'zh', targetModelId: 'qwen4-max' },
        { name: '768x600 desktop boundary en', viewport: { width: 768, height: 600 }, locale: 'en', targetModelId: 'qwen4-max-thinking' },
        { name: '767x600 mobile boundary en', viewport: { width: 767, height: 600 }, locale: 'en', targetModelId: 'qwen4-max-thinking' },
        { name: '760x600 mobile zh', viewport: { width: 760, height: 600 }, locale: 'zh', targetModelId: 'qwen3.8-omni-flash' }
    ];

    try {
        for (const c of cases) {
            const prompt = `Layout check [${c.name}] with sufficient length (> 50 chars) to validate real paste and send flow.`;
            const { res, domCheck, capturedPayloads, settingsUpdates } = await runSingleLayoutRound(browser, {
                viewport: c.viewport,
                locale: c.locale,
                targetModelId: c.targetModelId,
                keepPopupOpenUntilEscape: Boolean(c.keepPopupOpenUntilEscape),
                prompt
            });

            assert.equal(res.error, undefined, `[${c.name}] 不应报错，实际: ${res.error}`);
            assert.equal(res.text, 'LAYOUT_OK', `[${c.name}] 应完整收到 SSE 回复`);
            assert.equal(domCheck.visiblePopups, 0, `[${c.name}] 残留弹窗数量必须为 0`);
            assert.equal(domCheck.toolsAriaChecked, 'false', `[${c.name}] 工具开关必须关闭`);
            assert.equal(settingsUpdates.length, 1, `[${c.name}] 应触发 1 次 settings/update`);
            assert.equal(domCheck.metrics.sidebarClicks, 0, `[${c.name}] 侧边栏误点击次数必须为 0`);
            assert.equal(domCheck.metrics.domForceClicks, 0, `[${c.name}] 正常路径 DOM 强制点击次数必须为 0`);
            assert.equal(domCheck.metrics.sendCount, 1, `[${c.name}] 发送次数必须严格等于 1`);
            assert.equal(capturedPayloads.length, 1, `[${c.name}] 请求拦截器必须仅捕获 1 次发送`);
            assert.equal(domCheck.chatValue, prompt, `[${c.name}] 真实聊天输入框内容必须匹配`);
            assert.equal(domCheck.decoyValue, '', `[${c.name}] 隐藏 decoy textarea 不得写入内容`);
            assert.equal(domCheck.sidebarTaValue, '', `[${c.name}] 侧边栏搜索框不得写入内容`);
            assert.ok(domCheck.metrics.mousemove >= 20, `[${c.name}] 拟人模式必须产生真实连续 mousemove 轨迹，实际 ${domCheck.metrics.mousemove}`);
            assert.ok(domCheck.metrics.mousedown >= 4 && domCheck.metrics.mouseup >= 4, `[${c.name}] 必须产生真实指针按压/抬起事件`);
            assert.ok(domCheck.metrics.focusin >= 1 && domCheck.metrics.input >= 1, `[${c.name}] 必须触发真实 focusin 与 input 事件`);

            const sent = capturedPayloads[0];
            assert.equal(sent.messages[0].feature_config.auto_search, false, `[${c.name}] 请求体必须强制关闭 auto_search`);
            assert.equal(sent.messages[0].feature_config.auto_thinking, false, `[${c.name}] 请求体必须关闭 auto_thinking`);
            const expectThinking = c.targetModelId.endsWith('-thinking');
            assert.equal(sent.messages[0].feature_config.thinking_enabled, expectThinking, `[${c.name}] 思考开关需与模型变体一致（含移动无 UI 控件场景）`);
            assert.equal(sent.messages[0].feature_config.thinking_mode, expectThinking ? 'Thinking' : 'Fast');
            const expectedModel = c.targetModelId.replace(/-thinking$/, '');
            assert.equal(sent.model, expectedModel);
            assert.equal(domCheck.visibleModelText.toLowerCase(), expectedModel);
        }
    } finally {
        await browser.close();
    }
});

test('高风险视口连续 10 轮稳定性回归（1100x640 与 900x600 各 10 轮，校验连续动画与零残留）', async () => {
    assert.ok(fs.existsSync(CHROMIUM_PATH), `本地缺少 ${CHROMIUM_PATH}，不得静默跳过连续稳定性回归`);

    const browser = await chromium.launch({
        executablePath: CHROMIUM_PATH,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });

    const stressViewports = [
        { label: '1100x640', viewport: { width: 1100, height: 640 } },
        { label: '900x600', viewport: { width: 900, height: 600 } }
    ];

    try {
        for (const sv of stressViewports) {
            for (let round = 1; round <= 10; round++) {
                const targetModelId = round % 2 === 1 ? 'qwen4-max-thinking' : 'qwen3.8-omni-flash';
                const initialToolsChecked = round === 1 || round % 3 === 0;
                const prompt = `Stress round ${round} at ${sv.label}: verify repeated humanized clicks, scrolling and exact single send.`;

                const { res, domCheck, capturedPayloads } = await runSingleLayoutRound(browser, {
                    viewport: sv.viewport,
                    locale: round % 2 === 0 ? 'zh' : 'en',
                    targetModelId,
                    initialToolsChecked,
                    keepPopupOpenUntilEscape: round % 2 === 1,
                    prompt
                });

                assert.equal(res.error, undefined, `[${sv.label}#${round}] 报错: ${res.error}`);
                assert.equal(res.text, 'LAYOUT_OK');
                assert.equal(domCheck.visiblePopups, 0);
                assert.equal(domCheck.toolsAriaChecked, 'false');
                assert.equal(domCheck.metrics.sidebarClicks, 0);
                assert.equal(domCheck.metrics.domForceClicks, 0);
                assert.equal(domCheck.metrics.sendCount, 1);
                assert.equal(capturedPayloads.length, 1);
                assert.equal(domCheck.chatValue, prompt);
                assert.ok(domCheck.metrics.mousemove >= 15, `[${sv.label}#${round}] 拟人移动轨迹不足: ${domCheck.metrics.mousemove}`);
            }
        }
    } finally {
        await browser.close();
    }
});

test('同一 Qwen 页面连续切模 3 轮回归（1100x640：校验切模后第二/三轮仍有真实鼠标移动、无 NaN 且成功单次发送）', async () => {
    assert.ok(fs.existsSync(CHROMIUM_PATH), `本地缺少 ${CHROMIUM_PATH}，不得静默跳过同一页面连续切模回归`);

    const browser = await chromium.launch({
        executablePath: CHROMIUM_PATH,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });

    try {
        const context = await browser.newContext({ viewport: { width: 1100, height: 640 } });
        const capturedPayloads = [];
        let toolsCheckedState = true;

        await context.route('https://chat.qwen.ai/**', async (route) => {
            const req = route.request();
            const url = new URL(req.url());
            if (url.pathname === '/' || url.pathname === '') {
                await route.fulfill({
                    status: 200,
                    contentType: 'text/html; charset=utf-8',
                    body: buildQwenLayoutFixtureHtml({
                        locale: 'en',
                        initialToolsChecked: toolsCheckedState,
                        keepPopupOpenUntilEscape: true
                    })
                });
                return;
            }
            if (url.pathname === '/api/v2/configs/setting-config') {
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({
                        success: true,
                        data: {
                            tools_enabled: Object.fromEntries(QWEN_KNOWN_NATIVE_TOOL_KEYS.map((k) => [k, true]))
                        }
                    })
                });
                return;
            }
            if (url.pathname === '/api/v2/users/user/settings/update' && req.method() === 'POST') {
                toolsCheckedState = false;
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ success: true })
                });
                return;
            }
            await route.fulfill({ status: 404, body: '' });
        });

        const page = await context.newPage();
        page.authState = { isHandlingAuth: false };
        page._humanizeCursorMode = true;
        page.cursor = createCursor(page);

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
                                const sse = [
                                    'data: {"response.created":{"chat_id":"c-samepage","response_id":"resp-sp-1"}}',
                                    'data: {"choices":[{"delta":{"role":"assistant","content":"SAME_PAGE_OK","phase":"answer","status":"typing"}}],"response_id":"resp-sp-1"}',
                                    'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}],"response_id":"resp-sp-1"}'
                                ].join('\n') + '\n';
                                await target.fulfill({ status: 200, contentType: 'text/event-stream; charset=utf-8', body: sse });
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

        const scopeKey = 'qwen-same-page-switch';
        await registry.loadAll();
        registry.setAdapterModels('qwen_text', [
            { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max', type: 'text', imagePolicy: 'forbidden', thinking: false },
            { id: 'qwen4-max-thinking', codeName: 'qwen4-max', displayName: 'Qwen4-Max', type: 'text', imagePolicy: 'forbidden', thinking: true },
            { id: 'qwen3.8-omni-flash', codeName: 'qwen3.8-omni-flash', displayName: 'Qwen3.8-Omni-Flash', type: 'text', imagePolicy: 'forbidden', thinking: false }
        ], { scopeKey, source: 'page-auth:fixture' });

        const sequence = ['qwen4-max-thinking', 'qwen3.8-omni-flash', 'qwen4-max'];
        for (let i = 0; i < sequence.length; i++) {
            const modelId = sequence[i];
            const prompt = `Same page switch round ${i + 1} -> ${modelId}: ensure humanized animation never breaks across switches.`;
            const res = await manifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 10000 } } }, modelScopeKey: scopeKey },
                prompt,
                [],
                modelId,
                { disableWebTools: true, skipDomFallbackDelay: true }
            );
            assert.equal(res.error, undefined, `Round ${i + 1} (${modelId}) 不应报错: ${res.error}`);
            assert.equal(res.text, 'SAME_PAGE_OK');

            const domCheck = await page.evaluate(() => ({
                metrics: window.__metrics,
                visiblePopups: Array.from(document.querySelectorAll('.wms-popup, .wms-popup--secondary, .qwen-chat-v2-dropdown-menu-popup'))
                    .filter((el) => getComputedStyle(el).display !== 'none').length
            }));
            assert.equal(domCheck.visiblePopups, 0, `Round ${i + 1}: 不得残留浮层`);
            assert.equal(domCheck.metrics.sidebarClicks, 0, `Round ${i + 1}: 不得误点侧边栏`);
            assert.equal(domCheck.metrics.domForceClicks, 0, `Round ${i + 1}: 不得退化为 DOM 强点`);
            assert.equal(domCheck.metrics.sendCount, 1, `Round ${i + 1}: 必须精确发送 1 次`);
            assert.ok(domCheck.metrics.mousemove >= 15, `Round ${i + 1}: 必须持续产生真实鼠标移动轨迹，实际 ${domCheck.metrics.mousemove}`);
        }

        assert.equal(capturedPayloads.length, 3);
        assert.deepEqual(capturedPayloads.map(p => p.model), ['qwen4-max', 'qwen3.8-omni-flash', 'qwen4-max']);
        assert.ok(capturedPayloads.every(p => p.messages[0].feature_config.auto_search === false));

        registry.resetDynamicModels('qwen_text', scopeKey);
        await context.close();
    } finally {
        await browser.close();
    }
});

test('Qwen 真实 Chromium 悬停更多模型二级菜单走廊与中途关闭恢复回归（1080x640：首次收起恢复一次，连续收起阻止误发）', async () => {
    assert.ok(fs.existsSync(CHROMIUM_PATH), `本地缺少 ${CHROMIUM_PATH}，不得静默跳过 Qwen 二级菜单恢复回归`);

    const browser = await chromium.launch({
        executablePath: CHROMIUM_PATH,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });

    try {
        // 1. 首次悬停移动到二级模型项途中弹窗意外收起 -> 收起浮层并重新悬停恢复成功，完成后续输入与单次发送
        const recovered = await runSingleLayoutRound(browser, {
            viewport: { width: 1080, height: 640 },
            locale: 'en',
            targetModelId: 'qwen3.8-omni-flash-thinking',
            strictSecondaryHover: true,
            dropSecondaryTimes: 1,
            prompt: 'Qwen secondary hover submenu recovery check (> 50 chars) verifying corridor click and single send.'
        });
        assert.equal(recovered.res.error, undefined, `Qwen 二级菜单首次途中收起应恢复成功: ${recovered.res.error}`);
        assert.equal(recovered.res.text, 'LAYOUT_OK');
        assert.equal(recovered.domCheck.visiblePopups, 0);
        assert.equal(recovered.domCheck.metrics.sidebarClicks, 0);
        assert.equal(recovered.domCheck.metrics.domForceClicks, 0);
        assert.equal(recovered.domCheck.metrics.sendCount, 1);
        assert.equal(recovered.capturedPayloads.length, 1);
        assert.equal(recovered.capturedPayloads[0].model, 'qwen3.8-omni-flash');
        assert.ok((recovered.domCheck.metrics.secondaryHoverClosed || 0) >= 1, '应实际触发过一次中途关闭并成功恢复');

        // 2. 连续两次悬停移动途中二级弹窗都收起 -> 严格阻断切模与发送，绝不退化为 DOM 强点或发错模型
        const blocked = await runSingleLayoutRound(browser, {
            viewport: { width: 1080, height: 640 },
            locale: 'en',
            targetModelId: 'qwen3.8-omni-flash-thinking',
            strictSecondaryHover: true,
            dropSecondaryTimes: 3,
            prompt: 'Qwen secondary submenu repeated drop check (> 50 chars) must fail closed without sending.'
        });
        assert.ok(blocked.res.error && blocked.res.error.includes('切换 Qwen 模型失败'), `连续收起应中止并报错，实际: ${JSON.stringify(blocked.res)}`);
        assert.equal(blocked.domCheck.metrics.domForceClicks, 0);
        assert.equal(blocked.domCheck.metrics.trapClicks, 0);
        assert.equal(blocked.domCheck.metrics.sendCount, 0);
        assert.equal(blocked.capturedPayloads.length, 0);

        // 3. 连续两次走廊矩形读取失败 -> 严禁退回普通贝塞尔曲线，明确报 SUBMENU_CORRIDOR_UNAVAILABLE，零底层误点且阻止发送
        const corridorBlocked = await runSingleLayoutRound(browser, {
            viewport: { width: 1080, height: 640 },
            locale: 'en',
            targetModelId: 'qwen3.8-omni-flash-thinking',
            strictSecondaryHover: true,
            dropSecondaryTimes: 0,
            failSecondaryCorridorTimes: 3,
            prompt: 'Qwen secondary submenu repeated corridor measurement failure (> 50 chars) must fail closed.'
        });
        assert.equal(corridorBlocked.corridorNullInjected, 2, `两次尝试均应触发走廊矩形测量失败且最多尝试 2 次，实际 ${corridorBlocked.corridorNullInjected}`);
        assert.equal(corridorBlocked.movesDuringNullCorridor, 0, '走廊测量返回 null 时必须直接拒绝且零鼠标移动，绝不得退回默认贝塞尔曲线');
        assert.ok(
            corridorBlocked.res.error && corridorBlocked.res.error.includes('SUBMENU_CORRIDOR_UNAVAILABLE'),
            `连续走廊测量失败应明确报 SUBMENU_CORRIDOR_UNAVAILABLE，实际: ${JSON.stringify(corridorBlocked.res)}`
        );
        assert.equal(corridorBlocked.domCheck.metrics.trapClicks, 0, '走廊测量失败绝不得误点底层按钮');
        assert.equal(corridorBlocked.domCheck.metrics.domForceClicks, 0);
        assert.equal(corridorBlocked.domCheck.metrics.sendCount, 0, '走廊测量连续失败绝不得继续发送');
        assert.equal(corridorBlocked.capturedPayloads.length, 0);

        // 4. 主菜单与 .wms-popup--secondary 首次查找时已同时可见：仍必须识别为二级菜单走走廊保护，绝不提前误判为一级普通点击
        const preOpenedCorridorBlocked = await runSingleLayoutRound(browser, {
            viewport: { width: 1080, height: 640 },
            locale: 'en',
            targetModelId: 'qwen3.8-omni-flash-thinking',
            strictSecondaryHover: true,
            dropSecondaryTimes: 0,
            initialSecondaryOpen: true,
            failSecondaryCorridorTimes: 3,
            prompt: 'Qwen pre-opened secondary submenu check (> 50 chars) must still enforce corridor protection.'
        });
        assert.equal(preOpenedCorridorBlocked.corridorNullInjected, 2, `已展开二级菜单仍应真实进入走廊测量且最多尝试 2 次，实际 ${preOpenedCorridorBlocked.corridorNullInjected}`);
        assert.equal(preOpenedCorridorBlocked.movesDuringNullCorridor, 0, '已展开二级菜单走廊测量返回 null 时绝不得退回默认贝塞尔曲线');
        assert.ok(
            preOpenedCorridorBlocked.res.error && preOpenedCorridorBlocked.res.error.includes('SUBMENU_CORRIDOR_UNAVAILABLE'),
            `已展开二级菜单连续走廊测量失败应返回 SUBMENU_CORRIDOR_UNAVAILABLE，实际: ${JSON.stringify(preOpenedCorridorBlocked.res)}`
        );
        assert.equal(preOpenedCorridorBlocked.domCheck.metrics.trapClicks, 0, '已展开二级菜单走廊失败绝不得误点底层按钮');
        assert.equal(preOpenedCorridorBlocked.domCheck.metrics.domForceClicks, 0);
        assert.equal(preOpenedCorridorBlocked.domCheck.metrics.sendCount, 0);
        assert.equal(preOpenedCorridorBlocked.capturedPayloads.length, 0);
    } finally {
        await browser.close();
    }
});

test('Qwen 真实 Chromium 客户端取消、停止生成、Stop 切回 Send 竞态防误发与同页复用回归（3 轮竞争复验）', async () => {
    assert.ok(fs.existsSync(CHROMIUM_PATH), `本地缺少 ${CHROMIUM_PATH}，不得静默跳过 Qwen 取消回归`);

    const browser = await chromium.launch({
        executablePath: CHROMIUM_PATH,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage']
    });

    const scopeKey = 'qwen-cancel-regression';
    await registry.loadAll();
    registry.setAdapterModels('qwen_text', [
        { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max', type: 'text', imagePolicy: 'forbidden', thinking: false }
    ], { scopeKey, source: 'page-auth:fixture' });

    const runCancelContext = async ({ revertStopToSendAfterMoves = 0, scenario }) => {
        const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1100, height: 640 } });
        const page = await context.newPage();
        page._humanizeCursorMode = true;
        page.cursor = createCursor(page);

        let holdNextStream = false;
        let onStreamObserved = null;
        let pendingTimers = [];

        await context.route('https://chat.qwen.ai/**', async (route) => {
            const url = route.request().url();
            if (url === 'https://chat.qwen.ai/' || url === 'https://chat.qwen.ai') {
                await route.fulfill({
                    status: 200,
                    contentType: 'text/html; charset=utf-8',
                    body: buildQwenLayoutFixtureHtml({
                        locale: 'en',
                        initialModel: 'Qwen4-Max',
                        initialThinkingMode: 'Fast',
                        initialToolsChecked: false,
                        revertStopToSendAfterMoves
                    })
                });
                return;
            }
            if (url.includes('/api/v2/configs/setting-config')) {
                await route.fulfill({
                    status: 200,
                    contentType: 'application/json',
                    body: JSON.stringify({ data: { tools_enabled: Object.fromEntries(QWEN_KNOWN_NATIVE_TOOL_KEYS.map((k) => [k, false])) } })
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
                                        body: 'data: {"choices":[{"delta":{"role":"assistant","content":"SHOULD_NOT_FINISH","phase":"answer","status":"finished"}}]}\n'
                                    }).catch(() => { });
                                    return;
                                }
                                await target.fulfill({
                                    status: 200,
                                    contentType: 'text/event-stream; charset=utf-8',
                                    body: [
                                        'data: {"choices":[{"delta":{"role":"assistant","content":"QWEN_AFTER_CANCEL_OK","phase":"answer","status":"typing"}}],"response_id":"resp-ok"}',
                                        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}],"response_id":"resp-ok"}'
                                    ].join('\n') + '\n'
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
            return await scenario({
                page,
                wrappedHandlers,
                setHoldNextStream: (v) => { holdNextStream = v; },
                waitStreamObserved: () => new Promise((resolve) => { onStreamObserved = resolve; }),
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
        // 1. 发送前取消：在输入阶段取消 -> 零发送、零 Stop、零 DOM 强点、零残留路由
        await runCancelContext({
            scenario: async ({ page, wrappedHandlers }) => {
                const acPre = new AbortController();
                const origType = page.keyboard.type.bind(page.keyboard);
                let didAbort = false;
                page.keyboard.type = async (...args) => {
                    if (!didAbort) {
                        didAbort = true;
                        acPre.abort();
                    }
                    return await origType(...args);
                };

                const res = await manifest.generate(
                    { page, config: { backend: { pool: { waitTimeout: 15000 } } }, modelScopeKey: scopeKey },
                    'short qwen pre-send abort',
                    [],
                    'qwen4-max',
                    { disableWebTools: true, skipDomFallbackDelay: true, signal: acPre.signal }
                );
                page.keyboard.type = origType;

                assert.equal(res.aborted, true);
                assert.equal(res.code, 'CLIENT_ABORTED');
                assert.equal(wrappedHandlers.size, 0);
                const m = await page.evaluate(() => window.__metrics);
                assert.equal(m.sendCount, 0, '发送前取消必须零发送');
                assert.equal(m.stopClickCount, 0, '发送前取消必须零 Stop');
                assert.equal(m.domForceClicks, 0);
            }
        });

        // 2. 连续 3 轮：长流式生成中取消 -> 精确点 Stop 一次、远早于 15s 超时退出、零残留监听、同页下一请求成功
        await runCancelContext({
            scenario: async ({ page, wrappedHandlers, setHoldNextStream, waitStreamObserved, clearPendingTimers }) => {
                for (let round = 1; round <= 3; round++) {
                    const baselineListeners = page.listenerCount('response');
                    setHoldNextStream(true);
                    const acMid = new AbortController();
                    const observed = waitStreamObserved();

                    const genP = manifest.generate(
                        { page, config: { backend: { pool: { waitTimeout: 15000 } } }, modelScopeKey: scopeKey },
                        `Qwen long streaming round ${round} (> 50 chars) verifying client cancel clicks stop-button once.`,
                        [],
                        'qwen4-max',
                        { disableWebTools: true, skipDomFallbackDelay: true, signal: acMid.signal }
                    );

                    await observed;
                    const t0 = Date.now();
                    acMid.abort();
                    const cancelRes = await genP;
                    const elapsed = Date.now() - t0;
                    clearPendingTimers();

                    assert.equal(cancelRes.aborted, true, `Round ${round}: 必须返回 aborted=true`);
                    assert.equal(cancelRes.code, 'CLIENT_ABORTED');
                    assert.ok(elapsed < 5000, `Round ${round}: 不得等待 15s SSE 超时，实际 ${elapsed}ms`);
                    assert.equal(wrappedHandlers.size, 0);
                    assert.equal(page.listenerCount('response'), baselineListeners);

                    const domState = await page.evaluate(() => ({
                        metrics: window.__metrics,
                        stopStillPresent: Boolean(document.querySelector('button.stop-button'))
                    }));
                    assert.equal(domState.metrics.sendCount, 1, `Round ${round}: 仅发送 1 次`);
                    assert.equal(domState.metrics.stopClickCount, 1, `Round ${round}: 精确点击 Stop 1 次`);
                    assert.equal(domState.stopStillPresent, false, `Round ${round}: 点击 Stop 后必须恢复为非生成态`);
                    assert.equal(domState.metrics.sidebarClicks, 0);
                    assert.equal(domState.metrics.domForceClicks, 0);

                    // 同页下一正常请求必须成功
                    setHoldNextStream(false);
                    const nextRes = await manifest.generate(
                        { page, config: { backend: { pool: { waitTimeout: 10000 } } }, modelScopeKey: scopeKey },
                        `Qwen follow-up normal round ${round} (> 50 chars) after client cancel must succeed.`,
                        [],
                        'qwen4-max',
                        { disableWebTools: true, skipDomFallbackDelay: true }
                    );
                    assert.equal(nextRes.error, undefined, `Round ${round} 取消后下一请求不应报错: ${nextRes.error}`);
                    assert.equal(nextRes.text, 'QWEN_AFTER_CANCEL_OK');
                    assert.equal(wrappedHandlers.size, 0);
                }
            }
        });

        // 3. 连续 3 轮 Stop -> Send 竞态：鼠标移向 Stop 途中页面恰好切回可点击 Send 按钮 -> 绝不误点 Send！
        for (let raceRound = 1; raceRound <= 3; raceRound++) {
            await runCancelContext({
                revertStopToSendAfterMoves: 4,
                scenario: async ({ page, wrappedHandlers, setHoldNextStream, waitStreamObserved, clearPendingTimers }) => {
                    setHoldNextStream(true);
                    const acRace = new AbortController();
                    const observed = waitStreamObserved();

                    const genP = manifest.generate(
                        { page, config: { backend: { pool: { waitTimeout: 15000 } } }, modelScopeKey: scopeKey },
                        `Qwen Stop->Send race round ${raceRound} (> 50 chars) must block accidental Send click.`,
                        [],
                        'qwen4-max',
                        { disableWebTools: true, skipDomFallbackDelay: true, signal: acRace.signal }
                    );

                    await observed;
                    // 将指针基准重置回左上角，确保 stopQwenGeneration 产生完整多步拟人轨迹并在第 4 步精确触发 Stop->Send 竞态
                    resetPageInteractionState(page);
                    acRace.abort();
                    const raceRes = await genP;
                    clearPendingTimers();

                    assert.equal(raceRes.aborted, true);
                    assert.equal(raceRes.code, 'CLIENT_ABORTED');
                    assert.equal(wrappedHandlers.size, 0);

                    const m = await page.evaluate(() => window.__metrics);
                    assert.ok(m.stopRevertedToSendCount >= 1, `Race ${raceRound}: 必须实际触发 Stop 切回 Send 竞态`);
                    assert.equal(m.sendCount, 1, `Race ${raceRound}: Stop 切回 Send 瞬间绝不得误触发第 2 次 Send！`);
                    assert.equal(m.domForceClicks, 0);
                    assert.equal(m.sidebarClicks, 0);
                }
            });
        }
    } finally {
        registry.resetDynamicModels('qwen_text', scopeKey);
        await browser.close();
    }
});

test('Qwen 真实 Chromium 取消加固回归：延迟出现 Stop 按钮、始终无 Stop 按钮强制隔离及隔离失败不伪造成功', async () => {
    assert.ok(fs.existsSync(CHROMIUM_PATH), `需要本地 Chromium: ${CHROMIUM_PATH}`);
    const scopeKey = 'qwen-hardened-stop-test';
    await registry.loadAll();
    registry.setAdapterModels('qwen_text', [
        { id: 'qwen4-max', codeName: 'qwen4-max', displayName: 'Qwen4-Max', type: 'text', imagePolicy: 'forbidden', thinking: false },
        { id: 'qwen4-max-thinking', codeName: 'qwen4-max', displayName: 'Qwen4-Max', type: 'text', imagePolicy: 'forbidden', thinking: true }
    ], { scopeKey, source: 'page-auth:fixture' });

    const browser = await chromium.launch({
        executablePath: CHROMIUM_PATH,
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
    });

    const runScenario = async ({ stopAppearDelayMs = 0, neverShowStopButton = false }, fn) => {
        const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 720 } });
        const page = await context.newPage();
        page._humanizeCursorMode = true;
        page.cursor = createCursor(page);

        const html = buildQwenLayoutFixtureHtml({
            locale: 'en',
            initialModel: 'Qwen4-Max',
            initialThinkingMode: 'Fast',
            initialToolsChecked: false,
            stopAppearDelayMs,
            neverShowStopButton
        });

        let holdNextStream = false;
        let onStreamObserved = null;
        let pendingTimers = [];

        await page.route('**/*', async (route) => {
            const url = route.request().url();
            if (url === 'https://chat.qwen.ai/' || url === 'https://chat.qwen.ai') {
                await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
                return;
            }
            if (url.includes('/api/v2/users/user/settings')) {
                await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { tools_enabled: {} } }) });
                return;
            }
            if (url.includes('/api/v2/chat/completions')) {
                await route.fulfill({
                    status: 200,
                    contentType: 'text/event-stream; charset=utf-8',
                    body: 'data: {"choices":[{"delta":{"role":"assistant","content":"QWEN_HARDENED_OK","phase":"answer","status":"finished"}}],"response_id":"r1"}\n'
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
                                        body: 'data: {"choices":[{"delta":{"role":"assistant","content":"SHOULD_NOT_FINISH","phase":"answer","status":"finished"}}]}\n'
                                    }).catch(() => { });
                                    return;
                                }
                                await target.fulfill({
                                    status: 200,
                                    contentType: 'text/event-stream; charset=utf-8',
                                    body: [
                                        'data: {"choices":[{"delta":{"role":"assistant","content":"QWEN_HARDENED_OK","phase":"answer","status":"typing"}}],"response_id":"r1"}',
                                        'data: {"choices":[{"delta":{"role":"assistant","content":"","phase":"answer","status":"finished"}}],"response_id":"r1"}'
                                    ].join('\n') + '\n'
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

            const genP = manifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 15000 } } }, modelScopeKey: scopeKey },
                'Delayed stop button test (> 50 chars) verifying Qwen catches Stop appearing after 850ms.',
                [],
                'qwen4-max',
                { disableWebTools: true, skipDomFallbackDelay: true, signal: ac.signal }
            );
            await observed;
            ac.abort();
            const res = await genP;
            clearPendingTimers();

            assert.equal(res.aborted, true);
            assert.equal(res.pageCleanupConfirmed, true);
            assert.equal(res.stopResult?.clicked, true, '必须等待并点击延迟出现的 Qwen Stop 按钮');
            assert.equal(res.stopResult?.stopped, true);
            assert.equal(res.stopResult?.isolated, false);

            const m = await page.evaluate(() => window.__metrics);
            assert.equal(m.stopClickCount, 1);

            setHoldNextStream(false);
            const nextRes = await manifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 10000 } } }, modelScopeKey: scopeKey },
                'Follow-up Qwen request after delayed Stop (> 50 chars) must succeed cleanly.',
                [],
                'qwen4-max',
                { disableWebTools: true, skipDomFallbackDelay: true }
            );
            assert.equal(nextRes.error, undefined);
            assert.equal(nextRes.text, 'QWEN_HARDENED_OK');
        });

        // 2. 发送后始终未出现 Stop 按钮：绝不得伪报 stopped=true，必须触发强制页面隔离且后续请求正常恢复
        await runScenario({ neverShowStopButton: true }, async ({ page, setHoldNextStream, waitStreamObserved, clearPendingTimers }) => {
            setHoldNextStream(true);
            const ac = new AbortController();
            const observed = waitStreamObserved();
            let isolateCalled = 0;

            const genP = manifest.generate(
                {
                    page,
                    config: { backend: { pool: { waitTimeout: 15000 } } },
                    modelScopeKey: scopeKey,
                    recreateIsolatedPage: async () => {
                        isolateCalled += 1;
                        await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 2500 });
                        return true;
                    }
                },
                'Missing stop button test (> 50 chars) verifying Qwen escalates to mandatory page isolation.',
                [],
                'qwen4-max',
                {
                    disableWebTools: true,
                    skipDomFallbackDelay: true,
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

            setHoldNextStream(false);
            const nextRes = await manifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 10000 } } }, modelScopeKey: scopeKey },
                'Follow-up Qwen request after missing-stop isolation (> 50 chars) must succeed.',
                [],
                'qwen4-max',
                { disableWebTools: true, skipDomFallbackDelay: true }
            );
            assert.equal(nextRes.error, undefined);
            assert.equal(nextRes.text, 'QWEN_HARDENED_OK');
        });

        // 3. 始终无 Stop 按钮且页面隔离导航失败：绝不吞错伪造成功，必须诚实返回 stopped=false, isolated=false, pageCleanupConfirmed=false
        await runScenario({ neverShowStopButton: true }, async ({ page, setHoldNextStream, waitStreamObserved, clearPendingTimers }) => {
            setHoldNextStream(true);
            const ac = new AbortController();
            const observed = waitStreamObserved();

            const origGoto = page.goto.bind(page);
            let failBlankNav = false;
            page.goto = async (url, opts) => {
                if (failBlankNav && url === 'about:blank') {
                    throw new Error('Simulated Qwen about:blank failure');
                }
                return await origGoto(url, opts);
            };

            const genP = manifest.generate(
                { page, config: { backend: { pool: { waitTimeout: 15000 } } }, modelScopeKey: scopeKey },
                'Failed isolation test (> 50 chars) verifying Qwen never swallows about:blank failure.',
                [],
                'qwen4-max',
                {
                    disableWebTools: true,
                    skipDomFallbackDelay: true,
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
        registry.resetDynamicModels('qwen_text', scopeKey);
        await browser.close();
    }
});
