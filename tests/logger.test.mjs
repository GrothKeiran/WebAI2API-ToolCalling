import test from 'node:test';
import assert from 'node:assert/strict';
import { logger, sanitizeLogMeta, formatLogMeta, setLogLevel } from '../src/utils/logger.js';

test('1. logger.js 过滤函数与 undefined、单行归一化换行、保护 Error/循环引用与敏感字段', () => {
    const capturedConsole = [];
    const origLog = console.log;
    console.log = (...args) => capturedConsole.push(args.join(' '));

    try {
        setLogLevel('info');

        const circular = { label: 'loop\nnext' };
        circular.self = circular;

        logger.info('适配器', '开启 Qwen 新会话...\n第二行', {
            id: 'req-001',
            adapter: 'qwen_text',
            model: 'qwen4-max-thinking',
            reasoning: false,
            disableWebTools: true,
            onDelta: (delta) => {
                if (delta?.reasoning) {
                    return 'streamController.pushReasoningDelta';
                }
                if (delta?.content) {
                    return 'streamController.pushContentDelta';
                }
            },
            callback: function namedCallback() { return 1; },
            undefinedValue: undefined,
            text: 'line1\nline2',
            nested: {
                fn: () => 'hidden',
                text: 'a\r\nb',
                arr: [1, () => 'skip', undefined, 'x\ny'],
                token: 'secret-token-value',
                cookie: 'sid=123'
            },
            authorization: 'Bearer top-secret',
            err: new Error('boom\ndetail'),
            circular
        });
    } finally {
        console.log = origLog;
    }

    assert.equal(capturedConsole.length, 1);
    // 剥离 ANSI 颜色码检查原始文本
    const plainLine = capturedConsole[0].replace(/\x1b\[[0-9;]*m/g, '');

    // 1. 严禁出现物理换行或函数源码碎片
    assert.equal(/[\r\n]/.test(plainLine), false, '单条日志不得包含任何物理换行');
    assert.equal(plainLine.includes('onDelta='), false);
    assert.equal(plainLine.includes('callback='), false);
    assert.equal(plainLine.includes('undefinedValue='), false);
    assert.equal(plainLine.includes('streamController.pushContentDelta'), false);
    assert.equal(plainLine.includes('streamController.pushReasoningDelta'), false);
    assert.equal(plainLine.includes('function ('), false);
    assert.equal(plainLine.includes('=> {'), false);

    // 2. 换行归一化为 ↵ 且普通 meta 正常保留
    assert.ok(plainLine.includes('[req-001] [qwen_text] [qwen4-max-thinking]'));
    assert.ok(plainLine.includes('开启 Qwen 新会话... ↵ 第二行'));
    assert.ok(plainLine.includes('reasoning=false'));
    assert.ok(plainLine.includes('disableWebTools=true'));
    assert.ok(plainLine.includes('text=line1 ↵ line2'));
    assert.ok(plainLine.includes('a ↵ b'));
    assert.ok(plainLine.includes('x ↵ y'));
    assert.ok(plainLine.includes('err=boom ↵ detail'));
    assert.ok(plainLine.includes('[Circular]'));

    // 3. 敏感键自动脱敏
    assert.equal(plainLine.includes('secret-token-value'), false);
    assert.equal(plainLine.includes('sid=123'), false);
    assert.equal(plainLine.includes('Bearer top-secret'), false);
    assert.ok(plainLine.includes('authorization=[REDACTED]'));
});

test('2. sanitizeLogMeta 与 formatLogMeta 纯函数边界与日志等级控制不回归', () => {
    const onlyCallbacks = formatLogMeta({
        id: 'abc',
        onDelta: () => {},
        onAbort: function () {},
        signal: new AbortController().signal,
        pageOperationToken: Symbol('op'),
        empty: undefined
    });
    assert.equal(onlyCallbacks, '');

    const cleanObj = sanitizeLogMeta({
        ok: true,
        count: 3,
        fn: () => {},
        nested: { deep: { a: '1\n2', skip: undefined } }
    });
    assert.deepEqual(cleanObj, {
        ok: true,
        count: 3,
        nested: { deep: { a: '1 ↵ 2' } }
    });

    // 验证日志级别过滤保持原语义
    const seen = [];
    const origLog = console.log;
    console.log = (...args) => seen.push(args.join(' '));
    try {
        setLogLevel('warn');
        logger.info('测试', 'should_be_filtered', { ok: true });
        assert.equal(seen.length, 0);
        setLogLevel('info');
    } finally {
        console.log = origLog;
    }
});
