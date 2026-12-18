import assert from 'node:assert/strict';
import { parseDeepSeekSseBody } from '../src/backend/adapter/deepseek_text.js';

function makeSse(lines) {
    return lines.join('\n') + '\n';
}

const tests = [
    {
        name: '1. 经典 APPEND + 粘性裸字符串 + BATCH FINISHED',
        run() {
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
            assert.equal(res.finishStatus, 'FINISHED');
            assert.equal(res.text, '你好，世界！');
            assert.equal(res.reasoning, '');
        }
    },
    {
        name: '2. 新版 SET 全量替换 fragments（THINK -> RESPONSE 切换不重复、不丢正文）',
        run() {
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
        }
    },
    {
        name: '3. 新版 SET 仅下发新 RESPONSE 段（归档旧 THINK，索引 0 正确路由到 RESPONSE）',
        run() {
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
        }
    },
    {
        name: '4. 省略 o 的 response/fragments 初始化 + 带 o 省略 p 的 APPEND 续传',
        run() {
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
        }
    },
    {
        name: '5. 无外层 p 的 BATCH + 内嵌 fragments/0/content + elapsed_secs 不污染粘性路径',
        run() {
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
        }
    },
    {
        name: '6. 单索引路径 response/fragments/0 与 response/fragments/1 对象写入',
        run() {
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
        }
    },
    {
        name: '7. 防状态字符串泄漏与 SEARCH 片段隔离',
        run() {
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
        }
    },
    {
        name: '8. XML 工具调用标签在 CRLF 流中完整保真（且 THINK 中标签严格隔离到 reasoning）',
        run() {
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
        }
    }
];

let passed = 0;
for (const t of tests) {
    try {
        t.run();
        console.log(`PASS: ${t.name}`);
        passed += 1;
    } catch (err) {
        console.error(`FAIL: ${t.name}`);
        console.error(err);
        process.exitCode = 1;
    }
}

console.log(`\nDeepSeek SSE tests: ${passed}/${tests.length} passed`);
