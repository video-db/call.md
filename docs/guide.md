# Call.md guide

Everything about using Call.md beyond the [README](../README.md): the controls, shortcuts and settings, the plugin and its tools, when a recording stops by itself, where files live, privacy, uninstalling, limits, troubleshooting and development.

## What it does, in detail

- **Records with one click.** Small glass controls sit at the bottom centre of your screen: a round button to record, pause and resume, a square button to stop, and a timer, a soft orange chip while recording. The Call.md icon in the menu bar turns red while recording; it shows no timer, so a shared or recorded screen does not show one either. A keyboard shortcut works too.
- **Reminds you before meetings, and notices calls.** Before a meeting on your calendar (Claude reads it through the calendar connector you already use), and when another app starts a call, a card in the corner of the screen offers to record it: top right on a Mac, bottom right on Windows. Settings, General, has Meeting reminders and Ask to record detected calls. Another app on the microphone, such as dictation, is asked about only once it has held it for 30 seconds.
- **Records your screen with the call (Mac).** A recording records your main display with the audio, unless you choose otherwise: click the screen icon on the controls, before or during a call, to pick a window or another display, or Audio Only. Settings, Recording, has Screen (Main display or Audio only) and Video quality (720p or 1080p). The video goes into your VideoDB account; nothing on screen is analysed live.
- **Live transcript.** The latest lines show just above the controls while you talk: your side is "You"; the other side is "Them" until Call.md tells the speakers apart ("Speaker A", "Speaker B") and finds their names. Claude gets the same transcript, so it can answer "what did they just say about pricing?" in the middle of the call.
- **Ask.** The Ask button opens a new chat about the call in Claude or ChatGPT, whichever you chose (Settings, Ask changes it), with the assistant's logo on the button. The chat reads the call through VideoDB's connector, live while the call runs, so connect VideoDB there first: the button says Connect until you have. It opens the app when it is installed (Settings, Ask: Open in App or Web); the ChatGPT app opens with the question copied, to paste. It stays on the controls for an hour after the call ends.
- **Live coaching.** Short tips on the controls, in the coach's own warm card, when you talk too much, run a long monologue, ask few questions, speak fast, or skip a question they asked. An AI coach adds a tip when it spots something more, following a coach prompt you can rewrite in Settings ("I run sales discovery calls; coach me on budget and who decides").
- **The call's page.** Every call has its own page, and it opens in your browser each time you stop. The recording plays at the top of the page, in VideoDB's player; while it processes, that place shows how far it is, and the player comes in by itself when it is ready. When it can play, the controls say "<title> is ready" with Watch, and a notification says "Recording ready to play". The page also has the coach's take on the whole call (what went well, what to work on, habits for next time), who spoke when with the coach's tips pinned where they fired, talking time and pace charts, moments to revisit and the transcript. The AI coach writes its take when the call had 45 seconds of speech, 20 of them yours; otherwise the page says you spoke too little for one. The same take is saved as `coach-review.md`. The page also has "Ask about this call": Claude and ChatGPT open a chat about the recording once it is a video in your VideoDB account (Claude in its app when it is installed and Settings, Ask says App, else on claude.ai), and, where Claude opens in its app, Claude with your files opens the call's folder in Claude Cowork, on paid Claude plans. Recent Calls in the menu opens it again (a call still processing reads "· Processing"), and All Calls… opens one page that lists every call; Settings can turn the automatic page off.
- **Live agents.** Describe a watcher in plain words, such as "flag every competitor mention", and it alerts on the controls and in Claude while the call runs.
- **Recap, share and clip.** After the call Claude offers to write the summary, decisions, owners and next steps, drafts the follow-up email, shares a link to the recording, or cuts just the moment that matters onto its own link.
- **Your meetings in Claude and ChatGPT.** Every recording is a video in your own VideoDB account. Connect VideoDB once and you can find your meeting recordings in Claude or ChatGPT and continue your work there, from any chat and any device. See [Find your meetings in Claude and ChatGPT](../README.md#find-your-meetings-in-claude-and-chatgpt).


## Install

In Claude Code:

```
/plugin marketplace add video-db/call.md
/plugin install call-md@call-md
```

You need Node.js 22.12 or later, and macOS 13 or later (Apple silicon or Intel) or Windows 10 or later on an x64 PC. The first session installs the recorder in the background. That takes a few minutes, downloads about 150 MB and uses about 500 MB of disk space. While it installs, it needs about 800 MB free.

On a Mac, the plugin puts its app in the Applications folder in your home folder (`~/Applications/Call.md.app`), so Spotlight, Launchpad and Finder find it. That path is the plugin's alone: the app you install from the disk image goes in `/Applications`. Your meetings go in a Call.md folder in your home folder.

The install downloads from `registry.npmjs.org` (or the npm registry you set), from `github.com` and `release-assets.githubusercontent.com` (Electron), and from `artifacts.videodb.io` (the VideoDB capture program). On a company network, it uses `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` for all three, `ELECTRON_MIRROR` for Electron, and `NODE_EXTRA_CA_CERTS` for a company certificate. If a download fails, Call.md says why and tries again within the hour; asking Claude to run the Call.md doctor tries again at once.

### Call.md as an app

Call.md also comes as an app of its own, with the recorder already inside it. It needs no Claude Code and no Node.js. It is released as a disk image (DMG) for macOS 13 or later, for Apple silicon and for Intel: open it and drag Call.md to Applications. On Windows 10 or later (x64) it is an installer: open it and Call.md installs for you alone, with no administrator, and opens. The installer is not code-signed yet, so the first time Windows may say "Windows protected your PC"; choose More info, then Run anyway. It is published at `artifacts.videodb.io/call.md`, where it replaces the earlier Call.md app (1.1.0); 1.1.0 does not update to it, so install 2.0 over it. Only one VideoDB recorder runs at a time, so quit the one you are not recording with.

The app updates itself. It looks for a newer version a few minutes after it opens and every 4 hours, downloads and checks it in the background, and puts it in when you quit Call.md, never while a recording is being made or processed. Help ▸ Check for Updates… looks at once and offers to restart; Settings, About has the same, and a switch for installing updates when Call.md quits.

The Mac app is signed with Call.md's own release certificate, the capture program inside it included, so macOS keeps its Microphone and Screen & System Audio Recording permissions from one version to the next.

The app works by itself: the floating controls, recording, the live transcript, the coach and the review page are all in it. The plugin adds Claude. With the app installed, the plugin uses that app: it downloads nothing and builds nothing, and every Claude session, the commands and the tools talk to the one app. The plugin's own commands still run with Node.js. The app keeps its settings and sign-in in `~/Library/Application Support/Call.md`; meetings are in the Call.md folder of your home folder either way.

A plugin update does not update the app. When the app is older than the plugin, Call.md says so once.

## Sign in

Call.md signs in to your VideoDB account, because that is where your recordings go.

1. Click **Sign in with VideoDB** on the Connect card above the Call.md controls (or Sign In with VideoDB… in the menu). [console.videodb.io](https://console.videodb.io) opens in your browser.
2. Sign in or sign up there with Google, GitHub or email, and approve Call.md.
3. Call.md carries on by itself. The card goes on to Permissions, then Ready. On Permissions, Allow asks macOS for the microphone, then for Screen & System Audio Recording; turn Call.md on in System Settings, then click **Reopen Call.md**, because macOS applies that permission only after the app reopens.

That is all. Call.md keeps the sign-in encrypted on your computer. Call.md renews it automatically. If the saved sign-in expires or VideoDB returns an incomplete renewal, the controls ask you to sign in again. A new VideoDB account comes with free credits; when they run out, Call.md shows an "Add credits" link to VideoDB billing. No subscription is needed.

If you close the browser page before you finish, click **Sign in with VideoDB** again in Call.md and it opens the browser again. Claude never asks for your key in the chat.

**Sign in once.** Right after you sign in, Call.md has one more step for you: connect VideoDB to Claude or ChatGPT, so your meeting recordings are there in any chat. If the Claude app or the ChatGPT app is on your Mac, Call.md opens VideoDB's page in that one by itself. Your browser has just signed in to VideoDB, so you connect it there with the same account. With both apps, or with neither, the controls ask which one you want. Call.md cannot do that part for you: only you can add something to your Claude or ChatGPT account.

## Use it

- **Floating controls:** the round button records, pauses and resumes; the square button stops; click the microphone to mute your side (the live transcript stops for it and comes back when you unmute); before a call, during the count-in or while it starts, the same click turns the microphone off for that recording: it still records and is muted right after the start, so a click unmutes it. Call.md records the system's input device; choose the microphone in your sound settings (System Settings, Sound, Input on a Mac). The computer's audio has no button: it is recorded unless it was turned off another way, such as by Claude. During a call, People lists who is speaking and their names; before a call, the screen button chooses what is recorded. Ask opens Claude or ChatGPT about the call; right-click for the menu (the recording actions, Microphone, Claude and ChatGPT, Recent Calls, live transcript on or off, Settings, Hide); drag the bar anywhere. The ⋮ at the end of the bar opens a short list: first Claude and ChatGPT (a button each to connect VideoDB there, then one Ask button once you have); Show controls Always or only while recording; Live transcript, Coaching tips, Show in screen shares and Open at Login (the installed app only) as switches; Recent Calls, Settings…, Send Feedback…, About Call.md, Hide controls and Quit Call.md. Hidden controls come back when Call.md starts again or a recording begins. Messages that ask nothing are short toasts above the bar that go by themselves; a click closes one sooner.
- **Recorder notices:** a microphone that sends only silence gets a card and an amber dot on the mic button; no sound at all for a while asks "No sound for N minutes. Is the meeting over?" with Stop and Keep recording, and never stops by itself; a disk nearly full shows the minutes left ("N min left"); a full disk stops the recording and keeps what was recorded; with too little space, nothing starts.
- **Menu bar:** the Call.md icon has the same actions and brings hidden controls back. Recent Calls ▸ opens the page of each of your last calls, and All Calls… lists every call on one page; Help ▸ has Set Up Call.md…, Export Diagnostics… and Restart Call.md. Quitting while a recording is still processing asks first; processing continues the next time Call.md opens.
- **Shortcuts:** ⌥⇧R (Option+Shift+R) records, pauses and resumes, like the round button; ⌥⇧. (Option+Shift+Period) stops, a full stop. On Windows: Ctrl+Alt+Shift+R and Ctrl+Alt+Shift+Period. To change them, open Settings, click a shortcut and press the keys you want. Option+Space is one click away there; it is not the default because ChatGPT, Alfred and Raycast use it on many Macs. If a shortcut you pick is taken, Call.md keeps the one you had and says so. The first few times you click the buttons, the controls show the matching shortcut.
- **Settings:** five tabs, General, Coach, Recording, Account and About; every change saves as you make it.
- **Recording a window (Mac):** click the screen button on the bar (the screen icon). Before a call the chooser has three tabs: Audio only, Display and Window. One click chooses: the Audio only tab itself, a display's tile, or a window's row; there is no button to confirm. Window lists the windows you can record, call windows first, then the rest grouped by app, with a search box (the arrow keys and Enter choose too). Before a call it is recorded when you start; during a call the video moves to it on the same recording. Click the icon again to switch to another window, or to Stop recording the screen. The app you picked last time is selected next time; Call.md remembers only the app's name. Only that window is recorded, even when other windows cover it. While it is minimized or its app is hidden, the recording shows a plain gray card, and the controls say so. If the window closes, the audio keeps recording and the controls offer to pick another one. If the capture program restarts, the window comes back by itself. Without a choice, the next recording records the main display (Settings, Recording, Screen). You can ask Claude to record with a window; you still pick it on the controls.
- **What the coach looks for:** Settings, Coach, has the prompt the AI coach follows, in plain words. Change what it watches for and how it talks to you; Use the default puts the original back.
- **Screen sharing:** Call.md asks the system to leave the floating controls, the live transcript and coach tips out of screen shares and screenshots, so the other side does not see them. Some screen-sharing apps on newer macOS versions may still capture them, so check once before a call where it matters. Turn on "Show the controls in screen shares" in Settings to share them on purpose.
- **Ask Claude:** "record this call", "what did they say about the timeline?", "how am I doing?", "review my last call", "tell me when someone asks about security", "recap the meeting", "send the recording to Priya", "clip the part where we agreed on pricing".

Let the other people on the call know you are recording.

When a recording starts, the controls help with that: a Copy button gives you a line for the meeting chat, and for a calendar meeting Claude can offer to add a line to the invite. See [Telling people you record](#privacy-and-data) under Privacy and data.
When the screen is recorded too (the main display, unless you choose a window or Audio Only), tell them that as well: the recording then shows whatever is on it, and the line Copy gives says so.

## The tools

The plugin carries a small local MCP server (`scripts/mcp-server.mjs`) with one tool for each Call.md command: `start_recording`, `stop_recording`, `read_transcript`, `share_meeting`, `clip_meeting` and the rest. A host that starts a plugin's local servers on your computer runs it with Node.js, the same Node.js the rest of the plugin needs.

It has no logic of its own. Each tool runs one command of the Call.md CLI on your computer and returns what the command printed, so the tools and the commands never disagree. It downloads nothing and opens no connection of its own.

- **Where it helps:** in a host whose shell cannot reach your computer, such as a Cowork session that runs on your computer (its commands run in a sandbox). There the tools are how Claude starts, stops and reads recordings.
- **In Claude Code** both are there. The skills keep using the commands, because a recording started that way brings the live feed into the session.
- **Asking first:** the host asks you before a tool runs, as it does for any tool. Tools that only read are marked that way; recording, sharing, clips, live agents, sign-in and saving the calendar list are not.

It speaks both versions of the protocol in use: the one that opens with a handshake (MCP 2025-11-25 and older) and the stateless one (2026-07-28).

## When a recording stops by itself

A recording runs until you stop it, even if you close Claude. So that a forgotten recording does not run on, Call.md watches for these signs. Mostly it asks first, and stops only when nobody answers:

- **Nobody heard for 5 minutes:** it asks "Meeting over?", with a countdown on the card. Without an answer, and still quiet 2 minutes later, it stops (Settings, Recording: 1, 2, 5 or 10 minutes, or Never, where it only asks). Keep recording means no new question for 10 minutes. Before anyone has spoken, it waits 15 minutes to ask, and stops 5 minutes later without an answer.
- **The other side silent for 15 minutes while you talk:** it asks once, and never stops for this.
- **A calendar meeting's end time has passed:** it asks "Meeting over?" once the other side has been quiet for 2 minutes, and once more 30 minutes after the end. It never stops for this.
- **Paused, or both sides muted, for 20 minutes:** it asks "Still need this recording?". Without an answer, it stops 10 minutes later.
- **The computer asleep for 15 minutes or more:** it stops when the computer wakes up.
- **The longest length**, set in Settings: 1 hour, 90 minutes (the default), 2 hours or 3 hours. Paused time does not count. Five minutes before, Keep going adds 30 minutes, as often as you like. You can also ask Claude to keep recording.
- **The disk is full:** it stops at once, and what was recorded is kept. Before that, the controls show the minutes of recording left.

Everything recorded up to the stop is saved, and the controls and a notification say why it stopped.

## Where files live

Your meetings are in a folder named Call.md in your home folder: `~/Call.md` on a Mac, `%USERPROFILE%\Call.md` on Windows. Each meeting has its own folder:

```
~/Call.md/
  index.md          every meeting, newest first
  2026-10-30-1030-design-review/
    transcript.md   the readable transcript, updated during the call
    summary.md      overview, key points, decisions, action items
    metrics.md      talk ratio, pace, questions
    coach-review.md the coach's take on the whole call
    review.html     the call's page: the recording's player, the coach's take, charts, moments, transcript
    coach.json      the AI coach's review, as it came back
    events.jsonl    every transcript line, nudge and alert
    info.json       VideoDB ids, recording link, clips
```

Times in `transcript.md` count from the start of the meeting. Times on the review page and in `coach-review.md` are positions in the recording, so paused time is left out of them.

On a Mac, the app from the disk image is `/Applications/Call.md.app`, with its settings, sign-in and logs in `~/Library/Application Support/Call.md`. The plugin's own app is `~/Applications/Call.md.app`; everything else of the plugin's, such as your settings, your sign-in, the recorder's runtime, its logs and the `ask/` folder, is in the plugin's data folder, under `~/.claude/plugins/data/`.

In the data folder, the app's or the plugin's, your sign-in is the encrypted file `auth.enc`. On macOS and Linux the key it is encrypted with is beside it, in `credentials.key`; on Windows, Windows keeps it. Both can be read only by your account on the computer.

## Privacy and data

**Telling people you record.** Let the other people on the call know you are recording. Call.md helps in two ways:

- **A line for the meeting chat.** When a recording starts, the controls show "Let people know you're recording" with a Copy button. Copy puts a short line on the clipboard for the meeting chat: "I'm recording this call with Call.md for notes." (or "I'm recording this call and my screen with Call.md for notes." while a display or a window is recorded). The card shows on every recording, and stays until you copy it, close it, or about 30 seconds pass. To turn it off, switch off "Remind me to tell people I'm recording" in Settings.
- **A note in the calendar invite.** When you record a meeting from your calendar and your calendar is connected to Claude, Claude can add one line to the invite: "This call is recorded with Call.md for notes." Only a Claude Code session that started or follows the recording offers it, once per meeting. Claude asks you first, every time, and adds the line only after you say yes. It uses only a calendar connector you already connected, and never asks you to connect one. It adds the line once, skips it if the invite already has it, and changes nothing else in the event. Call.md never pre-approves this edit, because it writes to your calendar, so Claude Code asks you to allow it too, unless you allowed that calendar tool yourself. The recorder itself never touches your calendar. To stop the offers, set "Note in calendar invites" to Never in Settings.

**Sent to VideoDB, into your own account.** While a recording runs, the audio of your microphone and of your computer's sound (paused time and muted sides are not captured), the video of your screen when it is recorded (the main display on a Mac and on Windows, or the display or window you chose; none with Audio Only), the meeting title, and the requests you make: live-agent descriptions, clip ranges and share links. VideoDB transcribes the audio with its AssemblyAI engine (its pro model wherever that supports the language; the language is the one you choose in Settings, or found by itself on Automatic) and keeps the recording and the transcript in your account, in a collection named "call.md Recordings". Before each recording the recorder checks your credit balance. Live agents add an AI summary of the transcript on VideoDB so alerts can fire.

**How the recording gets to your account on a Mac.** During the call, VideoDB transcribes the audio live. When the call ends, the recording processes for a few minutes and becomes a video in your VideoDB account; the call's page shows how far it is, then plays it. Keep Call.md open until it is ready; quitting before asks first. If you quit anyway, or the network is down, nothing is lost: processing continues the next time Call.md runs. Call.md names each video after the meeting and asks VideoDB to index its spoken words, in the transcription language from Settings, so Claude, ChatGPT and other apps reading your account can find and search it. The video uses storage in your account like any other video there.

**How the recording gets there on Windows, and with an older capture program.** VideoDB keeps your side and their side as audio during the call. After the call, Call.md asks VideoDB to export them, and to make one recording that plays both together over a plain card with the meeting title and date; that is the recording link Call.md shows. A minute or two later VideoDB also keeps that recording as a video in the same collection, so the VideoDB apps in ChatGPT and Claude can open it; the link does not change. Making the mixed recording uses a little VideoDB credit, and the saved video uses storage in your account like any other video there.

**Recording the screen.** On a Mac and on Windows, not on Linux. A recording records the main display unless you choose a window, another display or Audio Only with the screen icon on the controls, or set Screen to Audio only in Settings, Recording. Choosing a window is on a Mac only; on Windows the screen is a display or Audio only, set in Settings, Recording. What you choose goes to VideoDB with the audio, as the recording's video (paused time is not captured). With a capture program that can switch windows, a recording without a window has a plain gray video until you pick one. VideoDB keeps it in your account with the recording; nothing analyses it live. Window titles, and the list of windows you pick from, stay on this computer: they show only in the picker on the controls, and never go into the log, the meeting's files, Claude's live feed or VideoDB. The window you picked is remembered in memory only (its app and title), so the same window can come back after a capture restart. The meeting's `info.json` keeps only the names of the apps whose windows were recorded, and Settings keeps the app you picked last, so it can be selected next time. To stop it, click the screen icon and choose Stop recording the screen.

**The AI coach.** It sends transcripts to VideoDB's text generation in your account. During a call, at most every two and a half minutes and only when the fixed rules have nothing to say, the last five minutes of the transcript go there with your coach prompt, to a basic model, for one tip. After the call, the whole transcript, its numbers and your coach prompt go there once, to a pro model, for the review. This uses a little VideoDB credit. To stop it, turn off Coaching tips (the tips) or Call review after each call (the review) in Settings, Coach.

**Speaker names and call names.** Both also use VideoDB's text generation in your account, and a little VideoDB credit. While someone on the other side has no name yet, the last 60 lines of the transcript go there, to a pro model, at most every 45 seconds and 20 times a call. With them go the meeting's title, the names already found, a name read from your sign-in's email address (so that it is never given to someone else) and, when Claude saved the meeting from your calendar, the names or addresses of the people invited. To stop it, turn off Speaker names in Settings, Coach. A call that has only a time or the call app for a name is named when it ends: its transcript goes there once (the opening and the close of a long one), to a basic model. A call named by you or by your calendar is not sent for this.

**What Claude sees.** Claude reads meeting text as part of your conversation with it, so it reaches Anthropic like anything else you share with Claude:

- **The live feed.** While a Claude Code session follows a meeting, the transcript arrives in it about once a minute, with coaching tips and alerts. A session follows the meeting it started, a meeting you asked it to follow, the meeting an Ask session is about, and, when you start a recording from the controls, the shortcut, the menu bar or a reminder while only one Claude Code session is open, that session. To stop it, ask Claude to stop following the meeting (the `unfollow` command); it stops at once.
- **The meeting title.** A new session's first note names the meeting being recorded, if there is one.
- **The recap.** When a meeting ends, one session that followed it (the one that started it, when there is one) offers a recap. If you say yes, Claude reads the transcript to write it. Say no, or ignore the offer, and it does not.
- **The calendar check.** For reminders, Claude reads the next 24 hours of your calendar through a calendar connector you already connected, at most once every six hours and only after it has handled your first request. It never asks you to connect one. To stop it, turn off Meeting reminders in Settings.
- **The invite note.** When you say yes to the note in the invite of a meeting being recorded, Claude reads that event's description through your calendar connector, to see whether the line is already there, then adds it. To stop the offers, set "Note in calendar invites" to Never in Settings.
- **At your request.** Claude reads meeting files at other times only when you ask, for example "what did they say about pricing?".
- **Ask about this call, on the review page.** Once the recording is a video in your VideoDB account, Claude and ChatGPT open a new chat with a question naming that video, for VideoDB connected there to answer; this works on every Claude plan. "Claude with your files", shown only where Claude opens in its app, opens the meeting's folder in Claude Cowork (paid Claude plans) with a question typed in; Claude asks you before it uses the folder, and reads the files only after you send. The links hold the meeting's title, the video's id or the folder's path, and nothing that was said. It is an ordinary link in a page on your computer: nothing happens until you click it.
- **The tools.** A Call.md tool returns what the same command prints. Asking for the transcript through a tool sends those lines to Claude, like reading the file does.

**Kept on your computer:** your meetings in the Call.md folder; and, in Call.md's data folder, your settings, your saved sign-ins (encrypted, see Sign-in below), Call.md's logs, and the list of upcoming meetings Claude reads from your calendar (titles, times, meeting links and attendee names). The app's data folder is `~/Library/Application Support/Call.md` on a Mac, `%LOCALAPPDATA%\Call.md` on Windows and `~/.local/share/Call.md` on Linux; the plugin has its own, under `~/.claude/plugins/data/`. Calendar data is never sent to VideoDB, except the title of a meeting you record and, with Speaker names on, the people invited to it when Claude saved them (see Speaker names and call names above).

**Noticing calls.** While nothing records, Call.md keeps its capture program running without recording anything, only to notice when another app starts using the microphone or the camera, so the card can offer to record. Call.md learns which app it is, to name it on the card; when only the camera came on, on a Mac it looks at which app is in front. Nothing is recorded for this, and nothing about the app or the call is sent anywhere; to run, the capture program takes a short-lived token from VideoDB, as it does for a recording, so calls are noticed only while you are signed in. The app's name goes into Call.md's log on this computer, and the apps you chose not to be asked about are kept in your settings. To stop it, set "When a call starts in another app" to Do nothing in Settings, General. Linux does not notice calls.

**Ask:** opens a new chat in Claude or ChatGPT, in the app or on the web, with a question about the call already typed in (the ChatGPT app gets it on the clipboard instead). The question asks the assistant only to read, and to check before it answers: that VideoDB's connector works in that chat, then that it sees this call by its VideoDB ids (the collection, the capture session and its RTStreams), which proves it uses the account Call.md records into. If a check fails, the reply says only what is wrong and how to fix it. The question carries those ids and the call's start time, never its title or what was said. Nothing is sent from Call.md: the chat reads the call through VideoDB's connector, under the account you connected there.

**Sign-in:** Sign in with VideoDB (OAuth with your VideoDB account). Tokens are kept encrypted, only in Call.md's data folder, in files that only your account on the computer can read. On macOS and Linux Call.md encrypts them with a key of its own, kept in that folder (`credentials.key`), and never asks for the keychain; on Windows, Windows encrypts them for your account.

**The Mac app's permissions:** Call.md.app holds the Microphone and Screen & System Audio Recording permissions, so it starts only the plugin's own recorder. The app the plugin builds is signed on your Mac with its bundle identifier as its identity; the app from the installer is signed with Call.md's own release certificate, capture program included. Neither has an Apple certificate behind it. That identity is what macOS checks before it keeps a permission across updates. It refuses arguments that point it at other code, and the Electron settings that let another program run its code inside the app (`ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, `--inspect`) are turned off. This does not protect against a program that already runs as you: like any program you run, it can change the plugin's files.

**Deleting a recording:** delete the meeting's folder in the Call.md folder, and delete the recording's video and its audio in your VideoDB account at [console.videodb.io](https://console.videodb.io) (collection "call.md Recordings").

**Downloads at install:** the recorder's pinned npm packages from the npm registry, the Electron runtime from Electron's GitHub releases, and the VideoDB capture binary from artifacts.videodb.io. Each download is checked against a checksum.

**Where it connects:** `api.videodb.io`, plus the streaming, storage and websocket addresses that API hands out for a recording (the audio, the screen's video, the recording after a call on a Mac, live transcript, live agents, credit checks); `console.videodb.io` for sign-in, whose page opens in your browser, and to add credits; and VideoDB's player (`player.videodb.io`), which the call's page embeds to play the recording. The app from the disk image, the installer or the package also reads `artifacts.videodb.io/call.md` for updates, a few minutes after it opens and every 4 hours, and downloads a newer version from there; the request carries nothing about you or your meetings. During the plugin's install only: `registry.npmjs.org`; `github.com`, `objects.githubusercontent.com` and `release-assets.githubusercontent.com` for Electron (GitHub hands release files out from those two hosts); and `artifacts.videodb.io`. Share and clip links open in the VideoDB player at `console.videodb.io/player`.

**Diagnostics.** Help ▸ Export Diagnostics… and Send Feedback… save one zip on your computer and send nothing. It holds Call.md's logs of the last 7 days, the versions, permission states and your settings (choices only), and your recent recordings by id, date and state. Keys, tokens, signed links and email addresses are removed, and it never holds a recording, a transcript, a meeting's name, an attendee or a window title. You decide whether to share it.

**VideoDB in Claude and ChatGPT.** The two menu items, the question on the controls and the links on the review page only open a web page: VideoDB in Claude's directory, or VideoDB in ChatGPT, where you connect it yourself. Call.md sends nothing to Claude, Anthropic, ChatGPT or OpenAI for this. What the assistant can then read is what is in your VideoDB account, under the permissions you give there. The menu's VideoDB MCP server section copies the server's address to your clipboard and opens a page of VideoDB's docs. It connects nothing either. To know whether the Claude or ChatGPT app is installed, Call.md asks the system which app opens Claude's or ChatGPT's links, and on a Mac also looks for an app of that name in your two Applications folders. It checks the name only, opens nothing, and that answer stays on your computer.

**Ask ChatGPT, on the review page.** Once the recording is a video in your VideoDB account, the review page also has a ChatGPT link. It opens chatgpt.com with a question that names the meeting's title and the video's id, for the VideoDB app there to answer. Nothing that was said is in the link, and nothing is sent until you click it. ChatGPT may send the question as soon as the page opens.

The recorder app itself sends nothing to Anthropic.

## Uninstall

`claude plugin uninstall call-md` removes the plugin and its data folder: your settings, your sign-in, the recorder's runtime and its logs. Add `--keep-data` to keep the data folder. Your meetings are not in it, so they stay either way.

These stay on your computer after an uninstall. Remove what you no longer want:

- **Your meetings:** the Call.md folder in your home folder. Delete it to delete every meeting on this computer. The recordings in your VideoDB account stay until you delete them at console.videodb.io.
- **The app (Mac):** `/Applications/Call.md.app` from the disk image, or `~/Applications/Call.md.app` from the plugin. Quit Call.md from the menu bar, then move the app to the Trash. If you open it after an uninstall, it only says that it was removed.
- **The app from the disk image (Mac):** it is not part of the plugin, so uninstalling the plugin leaves it working. To remove it, quit Call.md from the menu bar and move `/Applications/Call.md.app` to the Trash. Its settings, sign-in and logs are in `~/Library/Application Support/Call.md`.
- **Electron's download cache:** `~/Library/Caches/electron` on a Mac, `%LOCALAPPDATA%\electron\Cache` on Windows. About 120 to 150 MB.
- **The permissions (Mac):** System Settings, Privacy & Security, Microphone and Screen & System Audio Recording list Call.md (and `call-md` from older versions). Select each and click the minus button, or run `tccutil reset All com.videodb.call-md` in Terminal (`io.videodb.callmd.recorder` for 2.0.0 to 2.0.5).
- **The keychain item (Mac, from earlier versions):** Call.md no longer uses the keychain. If an earlier version ran on this Mac, Keychain Access may still have an item named `call-md Safe Storage`, which held the key that encrypted your sign-in then. From 2.0.6 Call.md removes it by itself while the keychain is unlocked, unless Call.md 1.x's data is on the Mac (1.x uses the same item). You can also delete it yourself, unless you still use Call.md 1.x.
- **The Start Menu shortcut (Windows):** `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Call.md.lnk`.

## Platforms and limits

- The app records on macOS 13 or later, Windows 10 or later on x64, and Ubuntu x64; through **Claude Code**, recording runs on macOS 13+ and Windows 10+ on x64. Past meetings can be read anywhere.
- **Cowork:** in a session that runs on your computer, commands run in a separate sandboxed workspace that cannot capture your computer's audio, so Call.md's own tools are there to do the work instead (see [The tools](#the-tools)). This is new: it is tested against a stand-in recorder, and has not been tried in a real Cowork session yet. There is no live feed there: ask Claude what was said. The first setup still needs Node.js on your computer. In chat, and in a Cowork session that runs in the cloud, nothing from a plugin runs on your computer, so recording is not available there.
- Windows has been tested on virtual machines; a full test on a physical PC is still to come, so tell us what you find.
- **Linux (Ubuntu x64):** recording the microphone and computer audio, the live transcript, the call's page and updates work as on the Mac and Windows. There is no call detection and no screen recording, and on GNOME with Wayland the record and stop shortcuts do not work. Each update asks for the administrator password when Call.md quits.
- The live transcript shows on the floating controls. It also reaches the Claude Code session that started the recording, sessions in a folder where you asked Claude to follow meetings, and the only open session when you start it from the controls. Elsewhere, ask Claude to read it.
- On a Mac and on Windows, a recording records the main display with the audio, unless you choose Audio Only (on a Mac also one window or another display, with the screen icon), or set Screen to Audio only in Settings, Recording. Linux records audio only. With an older capture program that cannot record the screen, the screen icon goes and Settings says why. Call.md never records the camera.
- Only one VideoDB recorder can use the microphone at a time. Quit Record.md, the earlier Call.md desktop app (1.x) or Pair Programmer before recording; when one of them holds the recorder, Call.md names it ("Record.md is using the VideoDB recorder. Quit Record.md, then record."). Call.md never ends another app's recorder.
- On macOS, allow Microphone, and Screen & System Audio Recording, for Call.md in System Settings, Privacy & Security. macOS calls it "screen and audio": this setting is how macOS lets an app hear the other side of a call, and Call.md uses it to record your main display, or the window you choose, unless you choose Audio Only. After you turn it on, choose Quit & Reopen and Call.md comes back by itself. macOS may also ask to let Call.md "bypass the system private window picker"; click Allow.
- If Call.md still asks for screen access after reopening, open **System Settings → Privacy & Security → Screen & System Audio Recording**. If Call.md already appears switched on, select its row and click **−**. Click **+**, select the installed Call.md from Applications, enable it, and quit and reopen Call.md.

## Troubleshooting

Ask Claude to "run the Call.md doctor". It tries a failed install again at once, then lists what is wrong and what to do. To run it yourself, find where the plugin is installed with `claude plugin list --json` (the `installPath` of `call-md`), then run:

```
node "<installPath>/scripts/callmd.mjs" doctor
```

- **"node" is not found**, or Claude Code says `Executable not found in $PATH: "node"`: Call.md needs Node.js 22.12 or newer. Install the current LTS version from [nodejs.org](https://nodejs.org), then start Claude Code again.
- **A download failed or stalled:** the doctor names the cause and the step. Behind a proxy, set `HTTPS_PROXY`; on a network that inspects secure traffic, set `NODE_EXTRA_CA_CERTS` to the company certificate file.
- **Call.md was quit from its menu:** it stays closed until you ask for something that needs it, such as starting a recording, sharing, a clip or Settings. Asking Claude to stop or pause then only says that nothing is recording.
- **The plugin's Call.md.app is missing or damaged (Mac):** the next start builds it again in `~/Applications`, from Electron's download cache. The app from the disk image is not built this way: download it again and drag it to Applications.
- **macOS says an app "was prevented from modifying apps" (Mac):** macOS App Management kept Call.md from updating its app. Call.md keeps working meanwhile. To allow the update, open System Settings, then Privacy & Security, then App Management, and turn on the app you run Claude Code in (Terminal, for example). Then ask Claude to run the Call.md doctor.
- **Opening Call.md says it was removed from Claude Code:** the plugin is not installed any more. Reinstall it, or delete the app.
- **Meetings from an older version are missing:** they move to the Call.md folder the next time Call.md starts; until then, Claude's list of meetings says where they are.

Logs are in the data folder, under `logs/`: `install.log` (and `install.log.1`) for the install, `boot.log` for the Mac app's start, and the recorder's: `recorder.log` for today and `recorder-YYYY-MM-DD.log` for earlier days, kept 7 days and at most 50 MB. Help ▸ Export Diagnostics… in the menu saves them in one zip, with keys, tokens, signed links and email addresses removed, to send to VideoDB; nothing is sent by itself.

## Development

```
cd recorder && npm test
node --test test/*.test.mjs
claude plugin validate --strict --profile directory .
```

How quality is checked, and the release checklist for a real Mac, are in [docs/qa/README.md](qa/README.md). The tests build the Mac app in `CALL_MD_APPS_DIR` and keep meetings in `CALL_MD_MEETINGS_DIR`, both temporary folders, so they never touch `~/Applications` or `~/Call.md`. Outside a test run, both are honoured only with `CALL_MD_DEV=1`, so a project's settings can never move your meetings or the app.

For testing only, a VideoDB API key can be handed to the running recorder with `node scripts/callmd.mjs signin --key -` (read from stdin, checked against VideoDB, kept encrypted); the app itself signs in only with Sign in with VideoDB. To point sign-in at another OAuth server, set `auth.issuer` in the data folder's `settings.json`. `CALL_MD_AUTH_ISSUER` does the same, but only together with `CALL_MD_DEV=1`, and only on Windows: macOS opens the app without your shell's variables. How Sign in with VideoDB works is described at the top of `recorder/lib/auth.js`.

A development copy (`cd recorder && npm start`) follows `recorder/lib/release.json`, which points at VideoDB's production servers with Sign in with VideoDB. With `CALL_MD_DEV=1`, `CALL_MD_SERVERS=production` runs it against the production servers whatever that file says, and `CALL_MD_SIGN_IN=console` or `browser` picks the way to sign in; a build never reads them. The production servers are the only ones the code names. `CALL_MD_SERVERS=dev` runs it against another set, read from the JSON file that `CALL_MD_SERVERS_FILE` names (`name`, `api`, `console`, `connector`, `player`, all https, and `oauth_client_id` if that set has one); without such a file Call.md stops at start and says so. `npm run start:prod` runs it on the production servers with Sign in with VideoDB and its own data folder, `recorder/.prod-data`.
