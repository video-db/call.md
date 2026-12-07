# Changelog

What changed in each version of Call.md. The app updates itself; the newest files are in the [README](README.md#download).

## 2.0.7

- **Mac screen recording after an update.** If Call.md keeps asking for screen access after upgrading from 2.0.5 or 2.0.6, setup explains how to remove the old Call.md entry in Screen & System Audio Recording, add Call.md from Applications and reopen it.

## 2.0.6

- **Call.md 1.x moves to 2.0 by itself.** Macs running Call.md 1.1 update to this version. After this update a Mac asks once more for the microphone and the screen.
- **Call.md missing from the Screen & System Audio Recording list, or on there but not working?** Click + and add Call.md from Applications. The Permissions card now says so.
- **Leftovers from earlier versions are tidied once, without asking.** On a Mac, an older second copy of Call.md (such as `call.md-v2.app`) goes to the Trash when it is not open, and the keychain item and preferences file earlier versions used are removed. On every system, downloaded updates that are already installed are removed. Call.md 1.x and its calls stay.

## 2.0.5

- **A welcome when Call.md first opens.** A short card says what Call.md does and asks you to sign in; the controls never show bare before that. Setup picks up where it stopped if you reopen Call.md.
- **Record with a 3-2-1.** Record counts down before the recording starts, and Stop during the count cancels it.
- **Choose what to record in one click.** The chooser shows a picture of each display and window; one click on a display, a window or Audio only chooses it and closes. Before a call, the screen button names the display or the window's app.
- **Leaner floating controls.** One segment for the microphone, the screen and an AI button with coaching tips, the live transcript and the coaching style; × hides the controls. One orange while recording: Stop. Smoother movement throughout, a soft Record button, and short one-line messages.
- **Live transcripts hold up better on long calls**, with an updated VideoDB library.
- **Unplug a display and the controls use the built-in one** until it is back, on the screen button and in the chooser.
- **The microphone switches at any time**, also during the count-in and while the recording starts.
- **Recent calls** as small cards in the ⋮ list, opened with a click.
- **Use your calls in Claude or ChatGPT.** Setup, the controls, the menu and each call's page offer Claude and ChatGPT, with their logos, in their app or on the web. Pick one; Ask then opens it with a question about the call you are on or the last one. The chat first checks that VideoDB is connected with the account Call.md records into, and says how to fix it if not. Settings has an Ask tab to change it and check the connection.
- **Settings, easier to find your way.** Tabs with icons in a highlighted bar, room for all six, a height that fits the tallest tab and can be made shorter, and the shortcuts together at the bottom of General.
- **A countdown before Call.md stops by itself.** "Meeting over?", the paused question and the length-limit warning show when the recording stops. Settings, Recording sets how long "Meeting over?" waits: 1, 2 (the default), 5 or 10 minutes, or never.
- **Quitting never loses a recording.** Quit while a recording runs, processes or is being saved, and the controls go at once; Call.md closes by itself when the recording is ready. Quit again and it asks before cutting the processing short; Restart and Sign out wait for it.
- **Sign in with your VideoDB account.** Setup and Settings no longer offer an API key.
- **Mac, moving from Call.md 1.x:** the old app's permission entries are cleared once, so macOS asks for this version cleanly.
- **Each call's page looks like Call.md**: the app's font, colours, buttons and icons, in light and dark. "Claude with your files" shows when the Claude app is there.
- **Ask Claude about a call on any Claude plan.** On the call's page, Claude opens a new chat that asks about the recording through VideoDB, as ChatGPT does. "Claude with your files" still opens the call's folder in Claude Cowork, on paid Claude plans.
- **A soft tone when a recording starts and stops**, now on by default. Turn it off in Settings, General.
- **Signing in as another account rechecks its credits.** "Add credits" no longer stays on after you sign in with an account that has them.
- **Tooltips on the controls.** Rest the pointer on a button and a small label says what it does, with its shortcut.
- **No keychain question on a Mac.** Call.md no longer uses the macOS keychain or a Linux keyring. Your VideoDB sign-in is kept encrypted in Call.md's own folder. After this update on a Mac or on Linux, sign in once more.
- **More call apps in the window chooser.** Slack, Discord, WhatsApp and Skype windows are listed first, with Zoom, Teams, FaceTime and Webex.
- **Out of Mission Control (Mac).** The floating controls and the call card no longer show among your windows there.
- **Call card fixes.** A browser's helper is named as its browser, a reminder that comes due during a pause shows when the pause ends, and one unanswered card no longer silences later calls.
- **Updates do not get stuck** when an in-between version fails to install, and this version prepares the next update's move to Call.md 1.x's app identity.
- The message about another VideoDB recorder names Record.md, the new name of Bloom.
- Nothing asks or starts recording after you sign out or while Call.md quits.

## 2.0.4

- **Settings, tidied.** Five tabs: General, Coach, Recording, Account and About, with a theme (System, Light or Dark), Open at login, and sounds when recording starts and stops.
- **When a call starts in another app:** ask to record, record automatically, or do nothing. Stop when the call ends, and pause cards and reminders for an hour or until tomorrow.
- **Fewer call cards for apps that are not calls.** Dictation, recorders and voice assistants get a card only after holding the microphone for 30 seconds, and are not asked about again for 3 hours once you pass.
- **No timer in the menu bar.** The icon alone turns red while recording, so a shared screen does not show the running time.
- **One font on every system**, so Call.md looks the same on macOS, Windows and Linux.
- **The display you chose last is remembered** across recordings and restarts.
- **Windows:** the controls and the call card always take clicks, also after a lock, sleep or a remote desktop reconnect, and Settings looks at home there.
- **Updates come from Call.md's own download address**; earlier 2.0 versions move across by themselves.
- Export Diagnostics removes more kinds of keys and tokens.

## 2.0.3

- **The Mac app updates itself.** Help ▸ Check for Updates…, the update settings and Open at Login now work on a Mac. A Mac on 2.0.0, 2.0.1 or 2.0.2 needs this version, or a later one, installed once by hand.

## 2.0.2

- **Windows.** A one-click installer for Windows 10 or later (x64), with no administrator needed. It records the main display with the call and updates itself.
- **Linux (Ubuntu x64).** A Debian package that records a call's microphone and computer audio and updates itself.
- **Calls noticed for you.** When another app starts a call, a card in the corner of the screen offers to record it.
- **Speaker names.** The people on the other side are told apart, and named once someone says who they are. You can type a name too.
- **A better live transcript.** It finds the language by itself, handles Hindi and mixed Hindi and English calls, is larger, and coach tips float above it instead of covering it.
- **Recording starts sooner**, and the controls show clearly while it is starting.
- **Controls you can put anywhere on the screen**, with a leaner bar: the microphone, People, Stop and the time.
- **Calls are named for you** from what was said, when a call had only a time or an app for a name.
- **In the Dock (Mac)**, with Call.md's own icon and menu.

## 2.0.1

- The Call.md icon on the app and on its disk image.
- After you allow Screen & System Audio Recording, the Permissions card offers to reopen Call.md, which macOS needs before the permission applies.

## 2.0.0

Call.md 2.0 is a new app, written from the start, that takes the place of Call.md 1.x.

- **One-click recording.** Small floating controls at the bottom of your screen, or a keyboard shortcut, record your microphone and your computer's audio. It works with Zoom, Google Meet, Microsoft Teams or any other call app, and no bot joins the call.
- **Screen and window recording.** The main display by default; on a Mac, one window or another display instead, or audio only.
- **Live transcript.** The latest lines show above the controls while you talk.
- **Coaching.** Short tips during the call when you talk too much, run a long monologue or ask few questions, and an AI coach whose prompt you can rewrite in plain words.
- **Speaker names.** The people on the other side are told apart and named.
- **The call's page.** It opens in your browser when you stop: the recording, who spoke when, the coach's take, talking time and pace, moments to revisit and the transcript.
- **Call detection and reminders.** A card offers to record when a call starts in another app, or before a meeting on your calendar.
- **A recording never runs on forgotten.** Call.md asks when a call seems to be over, and stops at the longest length you set.
- **Mac, Windows and Linux.** A disk image for macOS 13 or later (Apple silicon and Intel), an installer for Windows 10 or later (x64) and a package for Ubuntu (x64).
- **Automatic updates**, checked against Call.md's own signature before they go in.
- **Your recordings in your own VideoDB account.** Sign in with VideoDB, and every call is a video there, so you can find it and ask about it in Claude, ChatGPT or any app that connects to VideoDB.
- **Also a Claude Code plugin.** Ask Claude to record, to say what was just said, to recap the meeting, share it, or clip the moment that matters.

## 1.x

Call.md 1.0.0 to 1.1.0 was the first Call.md desktop app.

- Recording of the screen, the microphone and the computer's audio, on a Mac, with a history of past recordings and their transcripts.
- Live transcription of your side and the other side separately, in a language you choose or found automatically.
- Live assistance during the call: suggestions for what to say and ask, talk ratio, pace and question counts, and coaching nudges.
- Your own MCP tools called from the conversation, with their results shown during the meeting.
- Bookmarks for important moments.
- After the call: a summary, key points and action items, a Markdown export, and webhooks to send a meeting to other tools.
- Meeting preparation: questions and a checklist made from the meeting's description, and Google Calendar for upcoming meetings.
- Settings, history and transcripts kept on your computer.
