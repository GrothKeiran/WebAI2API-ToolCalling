/**
 * @fileoverview 控制台日志模块
 * @description 提供带时间戳/级别/模块名的彩色日志输出，并支持通过环境变量控制日志等级。
 *
 * - 环境变量：LOG_LEVEL=debug|info|warn|error
 * - 输出格式：YYYY-MM-DD HH:mm:ss.SSS [LEVEL] [模块] 消息 | k=v ...
 * - 日志文件：data/logs/system.log（超过 5MB 自动轮转）
 */

import process from 'process';
import fs from 'fs';
import path from 'path';

const LEVELS = ['debug', 'info', 'warn', 'error'];

// ANSI 颜色代码
const COLORS = {
    reset: '\x1b[0m',
    red: '\x1b[31m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    white: '\x1b[37m'
};

// 日志文件配置
const LOG_DIR = path.join(process.cwd(), 'data', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'system.log');
const LOG_FILE_OLD = path.join(LOG_DIR, 'system.log.old');
const MAX_LOG_SIZE = 5 * 1024 * 1024; // 5MB

// 确保日志目录存在
function ensureLogDir() {
    if (!fs.existsSync(LOG_DIR)) {
        fs.mkdirSync(LOG_DIR, { recursive: true });
    }
}

// 日志轮转：超过 5MB 时重命名为 .old
function rotateLogIfNeeded() {
    try {
        if (fs.existsSync(LOG_FILE)) {
            const stats = fs.statSync(LOG_FILE);
            if (stats.size >= MAX_LOG_SIZE) {
                // 删除旧的 .old 文件
                if (fs.existsSync(LOG_FILE_OLD)) {
                    fs.unlinkSync(LOG_FILE_OLD);
                }
                // 重命名当前日志
                fs.renameSync(LOG_FILE, LOG_FILE_OLD);
            }
        }
    } catch (e) {
        // 忽略轮转错误
    }
}

// 写入日志文件
function writeToFile(line) {
    try {
        ensureLogDir();
        rotateLogIfNeeded();
        fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
    } catch (e) {
        // 忽略写入错误
    }
}

// 根据日志级别获取颜色
function getColor(level) {
    switch (level.toLowerCase()) {
        case 'error':
            return COLORS.red;
        case 'warn':
            return COLORS.yellow;
        case 'info':
            return COLORS.white;
        case 'debug':
            return COLORS.blue;
        default:
            return COLORS.reset;
    }
}

function formatTime(date = new Date()) {
    const pad = (n, len = 2) => n.toString().padStart(len, '0');
    const yyyy = date.getFullYear();
    const MM = pad(date.getMonth() + 1);
    const dd = pad(date.getDate());
    const HH = pad(date.getHours());
    const mm = pad(date.getMinutes());
    const ss = pad(date.getSeconds());
    const SSS = pad(date.getMilliseconds(), 3);
    return `${yyyy}-${MM}-${dd} ${HH}:${mm}:${ss}.${SSS}`;
}

let currentLogLevel = (process.env.LOG_LEVEL || 'info').toLowerCase();

export function setLogLevel(level) {
    if (level && LEVELS.includes(level.toLowerCase())) {
        currentLogLevel = level.toLowerCase();
    }
}

function shouldLog(level) {
    const targetLevel = level.toLowerCase();
    const envIndex = LEVELS.indexOf(currentLogLevel);
    const targetIndex = LEVELS.indexOf(targetLevel);

    // If env level is invalid, default to info (index 1)
    const effectiveEnvIndex = envIndex === -1 ? 1 : envIndex;

    return targetIndex >= effectiveEnvIndex;
}

// 需要提取到前面用方括号显示的 meta 字段
const FRONT_META_KEYS = ['id', 'adapter', 'model'];
const SENSITIVE_META_KEY_RE = /^(?:authorization|cookie|set-cookie|token|access_?token|refresh_?token|api_?key|password|passwd|secret)$/i;
const MAX_LOG_META_DEPTH = 4;
const SKIP_META_VALUE = Symbol('SKIP_LOG_META');
const INTERNAL_META_KEYS = new Set(['signal', 'abortController', 'pageOperationToken', 'isPageOwner']);

/**
 * 将字符串中的任意换行符归一化为单行 ` ↵ `
 * @param {any} text
 * @returns {string}
 */
function sanitizeLogString(text) {
    return String(text ?? '').replace(/\r\n|\r|\n/g, ' ↵ ');
}

/**
 * 递归清洗日志 meta 值：
 * - 跳过 function 与 undefined（绝不将回调序列化为函数源码）；
 * - 对字符串归一化换行，防止多行伪日志切碎 system.log；
 * - 对敏感键名自动脱敏；
 * - 安全处理 Error、有限深度嵌套对象/数组及循环引用。
 * @param {any} value
 * @param {number} [depth=0]
 * @param {WeakSet<object>} [seen]
 * @returns {any}
 */
export function sanitizeLogMeta(value, depth = 0, seen = new WeakSet()) {
    if (value === undefined || typeof value === 'function') {
        return SKIP_META_VALUE;
    }
    if (
        (typeof AbortSignal === 'function' && value instanceof AbortSignal)
        || (typeof AbortController === 'function' && value instanceof AbortController)
    ) {
        return SKIP_META_VALUE;
    }
    if (value === null || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    if (typeof value === 'symbol') {
        return sanitizeLogString(value.toString());
    }
    if (typeof value === 'string') {
        return sanitizeLogString(value);
    }
    if (value instanceof Error) {
        return {
            name: sanitizeLogString(value.name || 'Error'),
            message: sanitizeLogString(value.message || '')
        };
    }
    if (typeof value === 'object') {
        if (seen.has(value)) {
            return '[Circular]';
        }
        if (depth >= MAX_LOG_META_DEPTH) {
            return '[MaxDepth]';
        }
        seen.add(value);
        try {
            if (Array.isArray(value)) {
                const out = [];
                for (const item of value) {
                    const cleaned = sanitizeLogMeta(item, depth + 1, seen);
                    if (cleaned !== SKIP_META_VALUE) {
                        out.push(cleaned);
                    }
                }
                return out;
            }

            const out = {};
            for (const [k, v] of Object.entries(value)) {
                if (v === undefined || typeof v === 'function') continue;
                if (SENSITIVE_META_KEY_RE.test(k)) {
                    out[k] = '[REDACTED]';
                    continue;
                }
                const cleaned = sanitizeLogMeta(v, depth + 1, seen);
                if (cleaned !== SKIP_META_VALUE) {
                    out[k] = cleaned;
                }
            }
            return out;
        } finally {
            seen.delete(value);
        }
    }
    return sanitizeLogString(value);
}

/**
 * 将日志 meta 格式化为严格单行的 ` | k=v ...` 后缀（不含前置关键键与函数源码）
 * @param {object} meta
 * @returns {string}
 */
export function formatLogMeta(meta = {}) {
    if (!meta || typeof meta !== 'object') return '';
    const parts = [];

    for (const [k, v] of Object.entries(meta)) {
        if (FRONT_META_KEYS.includes(k) || INTERNAL_META_KEYS.has(k)) continue;
        if (v === undefined || typeof v === 'function') continue;

        if (SENSITIVE_META_KEY_RE.test(k)) {
            parts.push(`${k}=[REDACTED]`);
            continue;
        }

        if (v instanceof Error) {
            parts.push(`${k}=${sanitizeLogString(v.message || v.name || 'Error')}`);
            continue;
        }

        const sanitized = sanitizeLogMeta(v, 0, new WeakSet());
        if (sanitized === SKIP_META_VALUE) continue;

        if (typeof sanitized === 'object' && sanitized !== null) {
            try {
                parts.push(`${k}=${sanitizeLogString(JSON.stringify(sanitized))}`);
            } catch {
                parts.push(`${k}=[Unserializable]`);
            }
        } else {
            parts.push(`${k}=${sanitizeLogString(sanitized)}`);
        }
    }

    return parts.length > 0 ? ` | ${parts.join(' ')}` : '';
}

export function log(level, mod, msg, meta = {}) {
    if (!shouldLog(level)) return;

    const ts = formatTime();
    const levelMap = { debug: 'DBUG', info: 'INFO', warn: 'WARN', error: 'ERRO' };
    const levelTag = levelMap[level.toLowerCase()] || level.toUpperCase().slice(0, 4);

    // 将消息中的换行符替换为 ↵ 符号，保持日志为单行
    const sanitizedMsg = sanitizeLogString(msg);

    // 提取关键字段放在前面用方括号显示
    const frontParts = [];
    if (meta && typeof meta === 'object') {
        for (const [k, v] of Object.entries(meta)) {
            if (FRONT_META_KEYS.includes(k) && v !== undefined && v !== null && typeof v !== 'function') {
                frontParts.push(`[${sanitizeLogString(v)}]`);
            }
        }
    }
    const frontStr = frontParts.length ? ' ' + frontParts.join(' ') : '';

    const base = `${ts} [${levelTag}] [${sanitizeLogString(mod)}]${frontStr} ${sanitizedMsg}`;
    const metaStr = formatLogMeta(meta);

    const line = sanitizeLogString(base + metaStr);
    const color = getColor(level);
    const coloredLine = `${color}${line}${COLORS.reset}`;

    // 输出到控制台
    if (level === 'error') {
        console.error(coloredLine);
    } else if (level === 'warn') {
        console.warn(coloredLine);
    } else {
        console.log(coloredLine);
    }

    // 写入日志文件（不带颜色）
    writeToFile(line);
}

/**
 * 获取日志文件路径
 */
export function getLogPath() {
    return LOG_FILE;
}

/**
 * 获取旧日志文件路径
 */
export function getOldLogPath() {
    return LOG_FILE_OLD;
}

/**
 * 清除日志文件
 */
export function clearLogs() {
    try {
        if (fs.existsSync(LOG_FILE)) {
            fs.unlinkSync(LOG_FILE);
        }
        if (fs.existsSync(LOG_FILE_OLD)) {
            fs.unlinkSync(LOG_FILE_OLD);
        }
        return true;
    } catch (e) {
        return false;
    }
}

/**
 * 读取日志文件（返回最后 N 行）
 * @param {number} lines - 读取行数
 * @returns {{logs: string[], total: number, file: string}}
 */
export function readLogs(lines = 200) {
    const result = { logs: [], total: 0, file: LOG_FILE };

    try {
        if (!fs.existsSync(LOG_FILE)) {
            return result;
        }

        const content = fs.readFileSync(LOG_FILE, 'utf8');
        const allLines = content.split('\n').filter(line => line.trim());
        result.total = allLines.length;

        // 返回最后 N 行
        result.logs = allLines.slice(-lines);
    } catch (e) {
        // 忽略读取错误
    }

    return result;
}

export const logger = {
    debug: (mod, msg, meta) => log('debug', mod, msg, meta),
    info: (mod, msg, meta) => log('info', mod, msg, meta),
    warn: (mod, msg, meta) => log('warn', mod, msg, meta),
    error: (mod, msg, meta) => log('error', mod, msg, meta),
    setLevel: setLogLevel,
    getLogPath,
    getOldLogPath,
    clearLogs,
    readLogs
};

