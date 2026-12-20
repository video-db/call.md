'use strict';

/** The Linux desktop session, read from the environment: one answer shared by the start, the windows and the tips. */

/**
 * Whether the session is Wayland. The session type decides when it is set. Some sessions don't set it; then a Wayland
 * display means Wayland.
 */
function waylandSession(env = {}) {
  return env.XDG_SESSION_TYPE ? /wayland/i.test(String(env.XDG_SESSION_TYPE)) : Boolean(env.WAYLAND_DISPLAY);
}

module.exports = { waylandSession };
