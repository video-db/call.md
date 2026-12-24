'use strict';

const path = require('node:path');
const { acquire } = require('./profile-lock');
const { profileId, userHome, userPath } = require('./paths');

const EXIT_MS = 10_000;

// All profiles use the same per-user lock, even with separate Codex homes.
function lockInstance(target) {
  const id = profileId(JSON.stringify([target.pid, target.started]));
  return acquire(userPath(path.join(userHome(), '.callmd-restart-' + id)));
}

function sameApp(a, b) {
  return a && b && a.product === 'ChatGPT' && a.product === b.product &&
    a.file === b.file && a.pid === b.pid && a.started === b.started;
}

function createRestart({ platform, installed, connected, control, reopen, changed, lock = lockInstance,
  schedule = setTimeout, cancel = clearTimeout, now = Date.now }) {
  let view = null;
  let offer = null;
  let pending = null;
  let generation = 0;
  let fade, original;
  function show(state) {
    view = state && { state, id: generation };
    changed();
  }

  function clear() {
    generation++;
    offer = null;
    original = null;
    pending?.abort();
    cancel(fade);
    show(null);
  }

  async function afterAdd() {
    if (pending) return;
    const id = ++generation;
    original = null;
    offer = null;
    cancel(fade);
    view = null;
    try {
      if (!connected()) return;
      if (platform !== 'darwin' && platform !== 'win32') return show(installed() ? 'hint' : 'codex');
      const target = await control.inspect();
      if (generation !== id || !connected()) return;
      // Windows can report absence, but no Windows target is eligible for restart.
      if (platform === 'win32' && target !== null) return show('manual');
      if (!target) return show(installed() ? 'ready' : 'codex');
      if (target.product !== 'ChatGPT' || !Number.isSafeInteger(target.pid) || target.pid <= 0 ||
          !target.started || !['number', 'string'].includes(typeof target.started) || typeof target.file !== 'string' ||
          !path.posix.isAbsolute(target.file)) return show('manual');
      original = target;
      offer = { id, target };
      show('running');
    } catch {
      if (generation === id) show('manual');
    }
  }

  async function restart(id) {
    if (!offer || id !== offer.id || pending) return;
    const { target } = offer;
    offer = null; // consumed before lock acquisition or any await
    const op = new AbortController();
    pending = op;
    let release, timer, requestedClose = false;
    const deadline = now() + EXIT_MS;
    const live = () => generation === id && !op.signal.aborted && now() < deadline && connected();
    let result = 'manual';
    try {
      release = lock(target);
      if (!release || !live()) return;
      show('restarting');
      const expired = new Promise(resolve => {
        op.signal.addEventListener('abort', () => resolve(false), { once: true });
        timer = schedule(() => op.abort(), Math.max(0, deadline - now()));
      });
      // Helpers can only inspect, request normal exit and wait. The only
      // launch is here, after a fresh check, and never in a late callback.
      const wait = async () => {
        const current = await control.inspect(op.signal);
        if (!live() || !sameApp(target, current)) return false;
        requestedClose = true;
        if (!await control.closeAndWait(target, deadline, op.signal) || !live()) return false;
        return control.canReopen(target, op.signal);
      };
      if (!await Promise.race([expired, wait()]) || !live()) return;
      cancel(timer);
      result = 'failed';
      if (await reopen(target.file)) result = 'done';
    } catch {
      // No exception text or process details go to the renderer.
    } finally {
      cancel(timer);
      op.abort();
      release?.();
      pending = null;
      if (generation === id) {
        show(result);
        // A graceful quit can finish just after the deadline. Check once more for display only.
        if (result === 'manual' && requestedClose && now() >= deadline) {
          schedule(() => { if (generation === id && view?.state === 'manual') recheck(); }, 1000);
        }
        if (result === 'done') fade = schedule(() => { if (generation === id) clear(); }, 4200);
      }
    }
  }

  function dismiss(id) {
    if (id === view?.id && !pending) clear();
  }

  // If the person quits or reopens ChatGPT themselves, the next focus
  // change can identify the fresh instance without a background poll.
  async function recheck() {
    if (!original || !['manual', 'running', 'failed'].includes(view?.state)) return;
    const current = view;
    try {
      const active = await control.inspect();
      if (view !== current || pending) return;
      if (active === null && current.state === 'manual') return show('failed');
      if (active?.product === 'ChatGPT' && active.file === original?.file &&
          (active.pid !== original.pid || active.started !== original.started)) clear();
    } catch {
      // An unavailable lookup proves nothing about a manual restart.
    }
  }

  function reached() {
    // Codex shares this connection. Its use cannot prove ChatGPT reopened.
    if (['ready', 'hint', 'codex', 'manual'].includes(view?.state)) clear();
  }
  return { afterAdd, restart, dismiss, clear, reached, recheck, state: () => view };
}

module.exports = { createRestart, EXIT_MS };
