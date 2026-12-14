---
name: pause
description: Pause or resume the Call.md meeting recording for an off-the-record moment, mute one side of it (the user's microphone or the computer's audio), or keep it going past its longest length. Use when the user asks to pause or resume the Call.md recording, go off or back on the record, mute or unmute their mic or the other side, or keep recording when Call.md says it stops soon.
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" pause:*), Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" resume:*), Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" mute:*), Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" unmute:*), Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" extend:*), Bash(node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" status:*)
---

# Pause, resume, mute and keep going

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" pause --data "${CLAUDE_PLUGIN_DATA}"
node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" resume --data "${CLAUDE_PLUGIN_DATA}"
```

To mute just one side, use `mute mic` (the user's microphone) or `mute system` (the computer's audio, which is everyone else), and `unmute mic` or `unmute system` to undo it:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" mute mic --data "${CLAUDE_PLUGIN_DATA}"
node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" unmute mic --data "${CLAUDE_PLUGIN_DATA}"
```

A muted side is not recorded or transcribed; the other side and the timer keep going. The user can also click the microphone or speaker icon on the floating controls.

While paused nothing is captured or transcribed, and the round button on the floating controls turns amber with a play icon. Confirm in one line. The user can also click the round button to pause and click it again to resume.

After 20 minutes paused, or with both sides muted, Call.md asks "Still need this recording?", and stops 10 minutes later if nobody answers. If the reply says the pause, resume or mute did not work, the recording is as it was before; say so and offer to try again.

A recording stops at the longest length set in Settings (1 hour, 90 minutes by default, 2 hours or 3 hours of recording; paused time does not count). Five minutes before, the controls offer Keep going, and a line in the live feed says so. If the user wants to keep recording, run `extend`, which does the same: 30 more minutes, as often as needed. `status` shows when it stops.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/callmd.mjs" extend --data "${CLAUDE_PLUGIN_DATA}"
```
