'use strict';

/**
 * A meeting signal from the capture program, cleaned: { kind: 'detected' | 'ended', at, camera, microphone,
 * app }. app is the app's id (a bundle id on macOS, a package family or file name on Windows), never a path.
 */
function meetingSignal(kind, e) {
  const d = e && typeof e === 'object' ? e : {};
  const at = Date.parse(d.timestamp);
  const app = typeof d.app === 'string' && /^[\w.\- ]{1,120}$/.test(d.app) ? d.app : null;
  if (kind === 'ended') {
    const last = Date.parse(d.lastActiveAt);
    return { kind, at: Number.isFinite(at) ? at : Date.now(), lastActiveAt: Number.isFinite(last) ? last : null };
  }
  return { kind, at: Number.isFinite(at) ? at : Date.now(), camera: d.camera === true, microphone: d.microphone === true, app };
}

module.exports = { meetingSignal };
