'use strict';

/**
 * What the VideoDB capture program says about itself, copied into
 * recorder.log. The SDK prints the program's own messages to the console
 * ("[Capture Binary]: ..." for its error output, "[Capture Binary Debug]: ..."
 * for its other output, "VideoDB Capture: ..." for the SDK's own notes) and
 * passes on only a few of its events. In the app nobody reads that console,
 * so a capture that went silent or failed left no trace in the log.
 *
 * This copies those lines, and every event the program sends that the SDK
 * does not pass on, into the log: at most LINES_PER_MIN a minute, each cut
 * to LINE_MAX characters, with a count of what was skipped. Meeting text and
 * window titles are never copied from events (see summarize).
 */

const PREFIXES = [
  ['[Capture Binary Debug]: ', 'capture output'],
  ['[Capture Binary]: ', 'capture'],
  ['VideoDB Capture: ', 'capture sdk'],
];
const LINES_PER_MIN = 120;
const LINE_MAX = 500;
// The SDK's CaptureClient already passes these on (and capture.js logs the ones it uses); transcript events carry meeting text.
const PASSED_ON = new Set(['error', 'shutdown', 'recording:started', 'recording:stopped', 'recording:error', 'transcript', 'upload:progress', 'upload:complete']);
const HIDDEN_KEY = /title|text|transcript|caption|name|label/i;
const MAX_KEYS = 12;

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g; // eslint-disable-line no-control-regex

/** error, warn or info, from the words the capture program puts in its lines. */
function levelOf(line) {
  if (/\b(ERROR|FATAL|CRITICAL)\b|panicked|❌/.test(line)) return 'error';
  if (/\bWARN(ING)?\b|⚠/.test(line)) return 'warn';
  return 'info';
}

/** One console line from the SDK as a log entry, or null when it is not about the capture. */
function parseLine(args) {
  const first = args && args[0];
  if (typeof first !== 'string') return null;
  const hit = PREFIXES.find(([prefix]) => first.startsWith(prefix));
  if (!hit) return null;
  const rest = args
    .slice(1)
    .map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : safeJson(a)))
    .join(' ');
  const line = `${first.slice(hit[0].length)}${rest ? ` ${rest}` : ''}`.replace(ANSI, '').replace(/\s+/g, ' ').trim();
  if (!line) return null;
  return { level: levelOf(line), msg: hit[1], line: line.length > LINE_MAX ? `${line.slice(0, LINE_MAX)}…` : line };
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** An event's payload as short log fields: keys that could hold meeting text or window titles are left out. */
function summarize(payload) {
  if (payload === undefined || payload === null) return {};
  if (typeof payload !== 'object') return { value: String(payload).slice(0, 200) };
  const out = {};
  const keys = Object.keys(payload);
  for (const key of keys.slice(0, MAX_KEYS)) {
    const value = payload[key];
    if (HIDDEN_KEY.test(key)) out[key] = '[left out]';
    else if (value === null || typeof value === 'number' || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'string') out[key] = value.length > 120 ? `${value.slice(0, 120)}…` : value;
    else out[key] = Array.isArray(value) ? `[${value.length} items]` : '[object]';
  }
  if (keys.length > MAX_KEYS) out.more_keys = keys.length - MAX_KEYS;
  return out;
}

/**
 * A log function that writes at most perMin entries a minute and then says
 * how many it skipped. now is injectable for tests.
 */
function limited(log, { perMin = LINES_PER_MIN, now = () => Date.now() } = {}) {
  let windowStart = now();
  let written = 0;
  let skipped = 0;
  return (level, msg, extra) => {
    const t = now();
    if (t - windowStart >= 60_000) {
      if (skipped) log('warn', 'capture messages skipped', { count: skipped });
      windowStart = t;
      written = 0;
      skipped = 0;
    }
    if (written >= perMin) {
      skipped += 1;
      return;
    }
    written += 1;
    log(level, msg, extra);
  };
}

// The console is shared by the whole app: hooked once, writing to the newest capture's log.
let sink = null;
let hooked = false;

function hookConsole() {
  if (hooked) return;
  hooked = true;
  for (const method of ['log', 'warn', 'error']) {
    const original = console[method];
    console[method] = (...args) => {
      if (sink) {
        try {
          const entry = parseLine(args);
          if (entry) sink(entry.level, entry.msg, { line: entry.line });
        } catch {
          // logging must never break recording
        }
      }
      return original.apply(console, args);
    };
  }
}

/**
 * Copies a capture client's messages into log. attach(client) runs once per
 * client: it points the console copy at this log and logs every event the
 * capture program sends that the SDK does not pass on.
 */
function createCaptureLog(log, options = {}) {
  const write = limited(log, options);
  return {
    write,
    attach(client) {
      hookConsole();
      sink = write;
      const manager = client && client.binaryManager;
      if (!manager || typeof manager.emit !== 'function' || manager.callmdLogged) return;
      manager.callmdLogged = true;
      const emit = manager.emit;
      manager.emit = function emitAndLog(name, ...args) {
        if (!PASSED_ON.has(name)) {
          try {
            write('info', 'capture event', { event: String(name), ...summarize(args[0]) });
          } catch {
            // logging must never break recording
          }
        }
        return emit.call(this, name, ...args);
      };
    },
  };
}

/** For tests: forget the console target. */
function resetSink() {
  sink = null;
}

module.exports = { createCaptureLog, parseLine, summarize, limited, levelOf, resetSink, LINES_PER_MIN, LINE_MAX };
