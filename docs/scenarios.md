# What should happen: every surface, every case

How Call.md should behave from the user's side, and where each case is tested. When a case changes, change this page and its test together.

Tests: `recorder/test/*.test.js` (run with `cd recorder && npm test`) and the plugin tests in `test/` (run with `node --test test/*.test.mjs`). Cases marked "app check" were run in the real app (Electron under a virtual display, driven through its debugging port), because they need windows. Cases marked "Mac check" are on the release checklist in `docs/qa/mac-checklist.md`, because they need a real Mac.

## Install, update and launch

| When | What happens | Tested in |
|---|---|---|
| First session | One line for the user ("Setting up Call.md: downloading its recorder (about 150 MB, a few minutes)"); installs in the background; the controls appear | `install.test.mjs` |
| First install on a Mac | Call.md.app is built in `~/Applications`, named Call.md, with the bundle identifier com.videodb.call-md (Call.md 1.1.0's, since 2.0.6) and permission prompts that say Call.md. It is opened by its full path, never by name | `install.test.mjs` |
| Call.md.app is built | In a hidden folder beside it, then swapped in with a rename, so there is never a half-built app; only while no recorder runs from it. Then Electron.app goes from the runtime, so one copy of it stays on disk | `install.test.mjs` |
| Call.md.app deleted by hand | The next start puts Electron.app back from its download cache and builds the app again | `install.test.mjs` |
| Building Call.md.app fails | It runs from the app already in place, or as Electron.app; not retried until the next plugin version, or until the doctor runs; a failed build never touches the app in place. Once the new app is swapped in, nothing after that can fail the build | `install.test.mjs`, `cli.test.mjs` |
| A build is stopped halfway, or cut off between the two renames of its swap | The next build removes what was left in Applications; with no app in place, it puts the old one back first. The old app is deleted only after a swap that worked | `install.test.mjs` |
| macOS App Management refuses to let Call.md replace its app | The app in place stays and Call.md keeps working; the next session says once what to allow in System Settings, then to run the doctor | `install.test.mjs` |
| `~/.claude` or the data folder is reached through a link | One data folder, by its real path: the app is built and signed once, and finds the recorder after an update | `install.test.mjs`, `boot.test.mjs`, `paths.test.js` |
| Two copies of Call.md, and Call.md.app belongs to the other one | Its app is never swapped while that copy's recorder runs; this copy runs as Electron.app; the doctor says to uninstall one | `install.test.mjs`, `cli.test.mjs` |
| Opened from Spotlight, Launchpad, Finder or Quit & Reopen | The starter reads the data folder written inside the app and starts the plugin's recorder | `boot.test.mjs` |
| Opened after the plugin was uninstalled | "Call.md was removed from Claude Code. Reinstall the plugin to use it." Then it quits | `boot.test.mjs` |
| Another program asks Call.md.app to run its code (arguments, Node.js variables or switches) | Refused (starter check, fuses off). A program that already runs as the user is not stopped: it can change the plugin's files | `boot.test.mjs`, `runtime.test.mjs` |
| Install fails (offline, proxy, disk full, damaged npm cache) | The cause and "tries again within the hour"; no new download until then; ensure or doctor try again at once | `install.test.mjs`, `runtime.test.mjs` |
| A download stalls | That step stops after 3 minutes with no progress and names the download | `install.test.mjs`, `runtime.test.mjs` |
| HTTPS_PROXY set | npm, Electron and the capture program all download through it | `runtime.test.mjs` |
| Node older than 22.12 | One line for the user; nothing downloaded | `install.test.mjs` |
| macOS 12 or older, WSL, Linux | Nothing downloaded; Claude is told why | `runtime.test.mjs` |
| Data folder cannot be written | "Call.md cannot save files in <folder>" | `install.test.mjs` |
| Update with new recorder packages | They install beside the running recorder; it switches when they are ready and it is idle; the old ones are removed | `install.test.mjs` |
| The same, offline | The old recorder keeps working; the user hears the update waits | `install.test.mjs` |
| A meeting is recording or being saved during an update | Restart only once it is done | `install.test.mjs` |
| recorder.json left after a crash and a restart, or its pid now runs another program, or its runtime is gone | Removed; the recorder opens again | `runtime.test.mjs` |
| The user quit Call.md | It stays closed until the user asks for something that needs it: start, share, clip, settings, sign-in, sign-out, ensure or doctor | `install.test.mjs`, `cli.test.mjs` |
| Slow first start | "Still starting", opened once | `install.test.mjs` |
| Windows: Program Files, a folder with a space, electron.exe removed or blocked | Installs; a plain message; a removed electron.exe is put back | `install.test.mjs` |
| A session sets VIDEO_DB_BASE_URL, NODE_OPTIONS, CALL_MD_MEETINGS_DIR or CALL_MD_APPS_DIR | The recorder never gets them unless CALL_MD_DEV=1 | `runtime.test.mjs` |
| Two copies from two marketplaces | The user is told to uninstall one | `install.test.mjs` |
| A Windows PATH with network folders off the VPN | The hook still starts the install or the recorder first; the search for the claude command skips network folders and stops after two seconds | `session-start.test.mjs` |
| The tests run | They build the app in a temporary folder (CALL_MD_APPS_DIR) and keep meetings in another (CALL_MD_MEETINGS_DIR), never `~/Applications` or `~/Call.md` | `runtime.test.mjs` |

## Floating controls

| When | What the user sees | Tested in |
|---|---|---|
| Call.md starts (install, update, login, Quit & Reopen) | The controls show at the bottom centre, even if they were hidden last time. With Show controls set to Recording in the ⋮ list, they wait for a recording or a question | app check, `main.js` (ready-to-show) |
| Hide controls in the ⋮ list, or Hide Floating Controls in the right-click menu | They hide. Show Floating Controls in the menu bar menu brings them back | app check, `menus.test.js` |
| User opens Call.md again (Finder, Spotlight, a second launch) | The controls show | app check |
| A recording starts while they are hidden | The controls show | `main.js` (onRecorderState) |
| A question with buttons arrives while they are hidden (a reminder, "Meeting over?", a permission) | The controls show with the question | `main.js` (showPill) |
| The ⋮ at the end of the bar | A short list opens above it, over whatever the panel shows: Show controls (Always or Recording); Live transcript, Coaching tips, Show in screen shares and Open at Login as switches; Recent Calls (the last calls, then All Calls…), Settings… ⌘,, Send Feedback… (Export Diagnostics), About Call.md (Settings, About); Hide controls and Quit Call.md ⌘Q. It closes with the ⋮, after an action, when a new question arrives, or 1.5 s after the pointer leaves it | manual, Mac check C19 |
| Open at Login in the ⋮ list | A switch in the installed app only. In a development copy it is greyed out, with "Works in the installed Call.md app" | `main.js` (loginItem), Mac check C20 |
| Show controls: Recording | The bar comes up when a recording starts and goes a few seconds after it is saved, without being saved as hidden; a question still brings it up | `main.js` (hideWhenIdle), Mac check C21 |
| Before a recording, the microphone button | A click switches the microphone off (slashed) or on again, before a recording, during the 3-2-1 count-in and while the recording starts; no toast, the tooltip says "Microphone off. Click to turn it on." The recording always captures the microphone and mutes it right after the start, so it can be unmuted; the choice is used once. Both sides off cannot start | `window.test.js` |
| During a recording, the microphone button | The microphone mutes at once (slashed); click again to unmute. Two quick clicks mute and unmute, in order. The computer's audio has no button: when it was turned off another way (by asking Claude, for example), the time chip shows a slashed speaker, and a click on it turns the audio back on | `recorder.test.js` |
| Both sides muted | A short message: "Both sides muted. Nothing is recorded." | `recorder.test.js` |
| Resume with both sides muted | "Both sides are muted…" | `recorder.test.js` |
| The round button is clicked (Starting) | From the click until it records: the record button stays a grey dot with a ring turning round it, the square is a grey ✕ to cancel, and "Starting…" stands where the time will count ("Still starting…" after 10 s). No red and no pause bars until it records; then the dot turns red into the pause bars and the time starts. The ✕ calls the start off | manual, `menus.test.js` (Cancel Recording), Mac check C22 |
| The timer | While recording, the time in a soft orange chip in Figtree, the app's font, with even digits; amber while paused; nothing before a call (no 0:00); while it starts, "Starting…" ("Still starting…" after 10 s). In the last five minutes before the length limit, or while the disk is nearly full, "N min left" beside it | manual, Mac check C23 |
| Ask on the bar | During a call and for an hour after it, a small bot with the label Ask. It blinks every few seconds and its antenna pulses; with Reduce Motion it stays still. Once Claude or ChatGPT is chosen, its logo in place of the bot. A click opens a new chat about the call there, or Connect until it is connected | `menus.test.js`, `assistants.test.js`, manual, Mac check E7 |
| A message that asks nothing (a toast) | One line above the bar, as wide as its words, with no label and no x; a thin line drains as its time runs and a click closes it. A confirmation stays 4 s, a coach tip 9 s, the recording notice (with Copy) 10 s, and something to fix (a start that failed, both sides muted, no speech, the disk filling up, a live agent's alert) gets an amber dot and 8 s, or 10 s when its caller asked for 10 s or more. A toast with buttons stays at least 8 s; the pointer over it holds it. Questions keep the card | `captions.test.js`, Mac check C24 |
| A coach tip, or a live-agent alert | A toast: a coach tip with a lightbulb and an amber edge, 9 s; an alert with a bell and the amber tone, 8 s | `captions.test.js`, screenshots |
| Messages arrive while one shows | The more important one goes first (alert, the recording notice, coach tip, hint); the others wait; none is replaced unseen | `captions.test.js` |
| A recording starts | "Let people know you're recording" with a Copy button. It comes first, before any coach tip, and waits for a message already showing to finish. It stays 10 seconds, or until Copy or a click, and goes when the recording ends. Every recording shows it; pausing and resuming does not show it again | `recorder.test.js`, `captions.test.js`, app check UI-C03, Mac check |
| Copy on that toast | `I'm recording this call with Call.md for notes.` is on the clipboard, ready for the meeting chat (with the screen recorded: `I'm recording this call and my screen with Call.md for notes.`); it says "Copied" for a moment, then goes | `consent.test.js`, `captions.test.js`, app check UI-C04, UI-C05, Mac check |
| "Remind me to tell people I'm recording" is off in Settings | No notice when a recording starts | `recorder.test.js`, `settings.test.js`, app check UI-C06, UI-C07 |
| Pointer over a message, or a question is showing | The message's time stops; it shows after the question closes unless it is stale | `captions.test.js` |
| A message comes while Call.md is still starting | It shows once the controls are up | app check UI-W05 |
| Bar parked near the top or a side edge, and something opens | The bar stays put; the panel opens below it or slides sideways | `layout.test.js`, app check UI-W08 |
| The pointer rests on a control: a button on the bar, the time while it has something to say, the × on a card, Copy on the recording notice | Call.md's own tooltip after about a third of a second, never the system's: a small dark label in Figtree with an arrow pointing at the control, saying what that control's tooltip said before, and for Record, Pause, Resume, Stop and Cancel the keyboard shortcut in a key chip beside the name (on a Mac the symbols with the keys spelled out, "⌥⇧R (Option+Shift+R)"; on Windows and Linux "Ctrl+Alt+Shift+R"). It fades and rises in; with Reduce Motion it just appears. Moving to the next control shows its tooltip at once. It fades as the pointer leaves, and goes at once on a click, when a drag starts and when the controls hide; none shows while the ⋮ list or the People list is open. It sits above the control, or below it when the bar is in the top half of the screen; near the window's edge it slides sideways and the arrow stays on the control. Rows inside the ⋮ list, the People list and the window chooser, and a speaker's name in the transcript, keep the system's tooltip | `tooltip.test.js`, app check UI-T01 to UI-T05 |
| Screen share or screenshot | The controls are left out, unless "Show the controls in screen shares" (Settings) or Show in screen shares (the ⋮ list) is on | `settings.test.js`, app check UI-W06, UI-S13, Mac check |
| Controls hidden and a live-agent alert arrives | A notification instead; hints and the recording notice wait; coach tips are skipped | `prompts.test.js` |
| Two questions at once | The newest shows; the other comes back when it is answered | `prompts.test.js` |
| Clicking a notification | The controls show with its question; only the notification's buttons record or stop | `main.js` (Mac check) |
| The next meeting's reminder during a recording | "Your next meeting starts at 11:00 AM." with Stop and record <title> and Skip; unanswered, it asks "Record it?" after the stop | `prompts.test.js` |
| Out of credits, and Record is pressed | The balance is checked again; it records if credits are back, otherwise billing opens | `menus.test.js` |
| Quit while recording | "Stop the recording and quit?" with Stop and quit and Cancel; the recording is saved first | `prompts.test.js` |
| Quit Call.md while a recording is still processing (from the menu or the ⋮ list) | No question: the controls go at once, a notification says "Call.md closes once your recording is ready.", and Call.md quits by itself when processing ends (at most 15 minutes; what is left goes on at the next start) | manual, Mac check C25 |
| Paused, as shown in the menu bar | A pause sign, not only a colour | `icons.test.js` |

## Live transcript strip

| When | What the user sees | Tested in |
|---|---|---|
| VideoDB asks for a fresh sign-in during a call | Call.md renews the credential and can repeat a read once. It never automatically repeats a request to create an event after an authentication error. If starting transcription fails, recording continues and the controls explain how to try again. | `recorder.test.js` |
| Recording starts and the live transcript comes on | "Listening…" until the first words, at most 8 seconds | `captions.test.js` |
| Someone speaks | Their words at once, unfinished words in grey, "You" or "Them" pinned at the left | `captions.test.js` |
| 15 seconds of silence | The strip fades; the next words bring it back | `captions.test.js` |
| One side muted | The other side's words keep coming; the muted side's unfinished words go | `captions.test.js`, `recorder.test.js` |
| Both sides muted | No strip | `captions.test.js` |
| A side unmuted | Its live transcript starts again on VideoDB (retried while the audio comes back), and "Listening…" shows until words arrive | `recorder.test.js`, `captions.test.js` |
| Unmuted after only a few seconds | The recent lines stay on screen | `captions.test.js` |
| Paused | No strip; VideoDB transcription pauses too | `captions.test.js`, `recorder.test.js` |
| Resumed | The sides that are not muted start transcribing again; "Listening…" until words arrive | `recorder.test.js`, `captions.test.js` |
| The live transcript does not come back after three tries | A message says so; the recording carries on; muting and unmuting tries again | `recorder.test.js` |
| The live transcript connection drops | It reconnects by itself; after 20 s down, "Live transcript paused, reconnecting…", then "The live transcript is back."; missed lines are filled in | `recorder.test.js` |
| Nothing transcribed 75 s into a recording | On a Mac with Microphone and Screen & System Audio Recording both allowed, nothing is said: a dead microphone is the recorder's silent-microphone notice, a long quiet its no-sound question. With one missing, one toast names only that one ("Allow Call.md under … in System Settings, Privacy & Security."). On Windows, a toast to check the microphone settings and that the call plays through this computer | `recorder.test.js` |
| Your words come through but nothing from the other side for 3 min | On a Mac, a toast only when Screen & System Audio Recording is not allowed: "Nothing heard from them. Allow Screen & System Audio Recording, then restart Call.md." With it allowed, a quiet other side is just quiet. On Windows, a toast to check that the call plays through this computer | `recorder.test.js` |
| Only one audio stream opens | "Only you are transcribed…", with what to allow on a Mac or what to check elsewhere | `recorder.test.js` |
| The transcript won't start in the chosen language | Three tries, then Automatic, with a message | `recorder.test.js` |
| Live transcript switched off (Show Live Transcript in a menu, or Live transcript in the ⋮ list) | No strip, and no "Listening…" either. Switched back on: recent words show again | `captions.test.js` |
| A message arrives (coach tip, alert, hint) | It takes the panel for a few seconds, then the strip returns | `captions.test.js` |
| Recording stops | Everything clears; the next meeting starts clean | `captions.test.js` |

## Starting, stopping and problems during a recording

| When | What the user sees | Tested in |
|---|---|---|
| Capture 0.3.6 on macOS and Windows (instant start) | The capture records as soon as it starts, so Recording shows then; the live transcript waits for the capture's recording-live ("Listening…" meanwhile) and starts a few seconds later. A live connection for the transcript that fails does not stop the recording | `recorder.test.js` |
| The live streams never come (LIVE_UNAVAILABLE) | "The live transcript is not available for this meeting. The recording continues." The recording goes on and is sent as usual; if the streams come later, the transcript starts then | `recorder.test.js` |
| Stop, the stop shortcut or Quit while "Starting…" (including the macOS permission prompt) | Nothing records; "Recording cancelled." Asked from Claude, the stop says it was still starting, so nothing was recorded | `recorder.test.js`, `cli.test.mjs` |
| Cancel or Stop while waiting for sign-in | The start is called off; signing in later starts nothing | `recorder.test.js` |
| A second start while starting, signing in or saving | "A recording is already starting." / "Waiting for you to sign in…" / "The last recording is still being saved…" | `recorder.test.js` |
| A start fails | "Recording did not start." and the reason, on the controls and in a notification | `recorder.test.js` |
| Record counts in 3, 2, 1 (the round button on the controls) | Nothing changes on screen. While it counts, the start's first steps begin: the collection is looked up (not made), the credits and the recording token are asked for, and the session's live connection opens, which takes VideoDB a few seconds. At zero the start takes them over, so it records about the count-in's length sooner (the log's `start timing` says `warm: true` and which steps were taken over). The capture session is made only after zero. A count-in called off, a sign-out or Quit closes the connection; one no start takes is closed after 10 s. The shortcut, the call card and Claude start at once, as before | `recorder.test.js` |
| A start meets a request that hangs, a network error or a VideoDB server error | Each VideoDB request of the start is given up after 15 s, and the capture program's start after 20 s (it once waited a minute, then said "Request timeout"). The start then goes once more by itself, from the beginning, with new connections and a new capture session, while the controls still say "Starting…". Only when that fails too: "Recording did not start." and the reason, once. A refusal (a 403, the sign-in, credits, a permission, the disk) is said at once. The first try's capture session is never recorded into | `recorder.test.js`, `capture.test.js` |
| VideoDB refuses the start (a 403 or "Error 403: …") | "Recording did not start. VideoDB did not accept this recording. Try again; if it keeps happening, sign out and in again." in place of the server's own reply | `recorder.test.js` |
| Another app holds the VideoDB recorder (only one runs per person on a Mac) | The app is named from the running capture program's path: "Record.md is using the VideoDB recorder. Quit Record.md, then record." When no app can be told: "Another VideoDB recorder is already using the microphone. Quit Record.md, Pair Programmer or any other VideoDB recorder, then try again." | `recorder-owner.test.js`, `recorder.test.js`, `recording-file.test.js` |
| Setup was skipped and macOS never asked for the microphone | The round button and the shortcut ask for it from Call.md itself before the recording starts, so the prompt names Call.md | `main.js` (askForMediaAccess), Mac check B1 |
| The recorder's notices (capture 0.3.4): the microphone sends only silence | A toast to check the input in System Settings, Sound, and that the headset is connected, and an amber dot on the mic button while it lasts. Not while muted or paused | `recorder.test.js`, Mac check C14 |
| The recorder's notices: no sound at all for a while | "No sound for N minutes. Is the meeting over?" with Stop and Keep recording. It only asks; Call.md's own quiet rule can still take its place, and it goes when sound comes back | `recorder.test.js`, Mac check C15 |
| The recorder's notices: the disk nearly full | "Your disk is almost full: about N minutes of recording left. Free some space to keep recording.", and "N min left" on the bar | `recorder.test.js`, Mac check C16 |
| The recorder's notices: the disk full | The recording stops: "Recording stopped: the disk is full. What was recorded is kept." Unknown notice codes are left alone | `recorder.test.js`, Mac check C16 |
| Not enough disk space at the start | "Recording did not start. Not enough disk space to record. Free some space, then try again." Nothing starts | `capture.test.js`, `recorder.test.js`, Mac check C17 |
| The computer sleeps and wakes | The clock pauses; new connections open on waking; clip times leave the sleep out | `recorder.test.js` |
| The capture process crashes | It restarts with mutes kept and a short message; after two failed tries the recording stops and says why | `recorder.test.js` |
| The capture stops answering | After 10 s the controls show the real state, with "Could not pause the recording. Try again." | `recorder.test.js` |
| Out of credits, then credits added | The round button, shortcut and menu check the balance again and record | `recorder.test.js` |
| Credits run out mid-call | The recording continues; the controls say so once | `recorder.test.js` |
| Status while a meeting is being saved | "saving now" | `cli.test.mjs` |
| Stopped, but the files could not be saved | Said on the controls, in a notification and to Claude; Call.md finishes them at the next start | `recorder.test.js`, `cli.test.mjs` |
| Call.md crashed mid-recording | At the next launch: files finished, review page written, coach review run, recording link fetched, "Your recording from <time> is saved." | `recorder.test.js` |

## When a recording stops by itself

A forgotten recording should not run all day. Call.md asks first, and stops by itself only when nobody answers. Everything recorded until then is saved, and the controls and a notification say why.

| When | What the user sees | Tested in |
|---|---|---|
| Nobody heard for 5 minutes | "Meeting over?" on the controls (with a countdown, "Stops in 1:42") and in a notification; unanswered and still quiet 2 minutes later (Settings, Recording: 1, 2, 5, 10 minutes or Never), it stops and says why. The paused/muted question and the length-limit warning count down too | `schedule.test.js`, `recorder.test.js` |
| Keep recording is chosen, or someone speaks | No new question for 10 minutes; someone speaking takes "Meeting over?" away at once | `schedule.test.js`, `recorder.test.js` |
| Nobody has spoken yet in the recording | "Meeting over?" after 15 quiet minutes; unanswered and still quiet 5 minutes later, it stops with "Stopped because nobody spoke in this recording." | `schedule.test.js`, `recorder.test.js` |
| The other side quiet for 15 minutes while you keep talking | Asked once; it never stops anything | `schedule.test.js` |
| A calendar meeting's end time has passed | "Meeting over?" once the other side is quiet for 2 minutes; 30 minutes after the end, asked once even while people talk; neither stops | `schedule.test.js`, `recorder.test.js` |
| Paused, or both sides muted, for 20 minutes | "Still need this recording?"; unanswered 10 minutes later, it stops | `schedule.test.js` |
| Unmuting after a long break with both sides muted | No "Meeting over?" at once | `recorder.test.js` |
| The computer asleep for 15 minutes or more | It stops on waking and says why; a shorter sleep only pauses the clock | `recorder.test.js` |
| The longest length set in Settings (1 h, 90 min by default, 2 h, 3 h) | Five minutes before, a question with Keep going, which adds 30 minutes, any number of times; paused time does not count; the stop never comes sooner than five minutes after the warning | `schedule.test.js`, `recorder.test.js` |
| A "Meeting over?" notification is clicked later | It asks again for that meeting only and never stops anything | `recorder.test.js` |
| A stop like these in a followed Claude session | "Call.md: meeting ended: …" says why it stopped | `monitor.test.mjs` |
| The five-minute warning, Keep going or an end question in a followed Claude session | One line each; the warning says Keep going or the extend command adds 30 minutes | `monitor.test.mjs` |
| The user asks Claude to keep recording | `extend` adds 30 minutes, like Keep going; `status` says when the recording stops | `cli.test.mjs` |

## Menu bar menu and right-click menu

| When | What the menu shows | Tested in |
|---|---|---|
| Not recording | The first line says "Call.md · Ready to record" (or "Not signed in"). Then Claude and ChatGPT (below); Start Recording (with its shortcut); Microphone as a checkmark that follows the bar's switch (Turn Computer Audio On only when the computer's audio was turned off another way); no Screen ▸ (the screen is chosen on the bar); Recent Calls ▸; Other AI Apps ▸ (AI Apps ▸ once one is connected); Show Floating Controls and Show Live Transcript as checkmarks; every line has an icon, the checkmark lines too, so the words line up; Settings… ⌘,; Help ▸ (Set Up Call.md…, Export Diagnostics…, Restart Call.md); the account ▸ (Add Credits…, Sign Out); Quit Call.md ⌘Q. Labels are in Title Case | `menus.test.js` |
| Recording | "Recording · <title>" at the top; Ask Claude About This Call (or ChatGPT, once one is connected; else Connect Claude… and Connect ChatGPT…), Pause, Stop Recording, Microphone (unchecked when muted), Turn Computer Audio On (only when it is off), the two checkmarks, Settings… and Quit Call.md. Nothing that would cut the call: no Recent Calls, AI apps, Help or account | `menus.test.js`, `window.test.js` |
| Paused | "Paused · <title>", and Resume instead of Pause | `menus.test.js` |
| Starting, or waiting for sign-in | Cancel Recording, or Open the Sign-In Page Again and Cancel Sign-In | `menus.test.js` |
| Saving | "Saving the recording" at the top; Start Recording greyed out; Set Up Call.md…, Restart Call.md and Sign Out wait | `menus.test.js` |
| A recording still processing | One line under the first: "Processing the last recording: 42% · about 2 min left" (the time left only when the recorder estimates it), or "Waiting for a connection to process the last recording" | `menus.test.js` |
| Recent Calls ▸ | The last five calls, newest first, each as title · when (Today 11:02, Yesterday, a weekday or a date) · how long; a call still processing reads "<title> · Processing". A click opens its page. "No Calls Yet" greyed out when there is none. In the menu bar menu and the ⋮ list, All Calls… at the end | `menus.test.js` |
| All Calls… | One page in the browser listing every call, newest first, each to its page with its state; it is written into the meetings folder. The folder itself is in Settings, About | `review.test.js`, `menus.test.js` |
| Claude and ChatGPT, first in both menus | Until one is connected through Call.md: "Use Your Calls In", then Connect Claude… and Connect ChatGPT…, with their logos. Once one is (Ask's default, Connect clicked or confirmed): "Ask Claude About the Last Call" (This Call while one runs or is saved), a new chat there. The menu bar menu adds Other AI Apps ▸ (Copy MCP Server Address and, in a release, How to Connect Other Apps…, which opens videodb.io/agents); once connected it is AI Apps ▸, with the connected one ("Connected" only once confirmed, else "Default"), Connect for the other, and the MCP items. The ⋮ list on the controls starts the same way: two logo buttons to connect, then one Ask button | `menus.test.js` |
| The right-click menu on the controls | The same recording actions, the screen and the switches, Claude and ChatGPT as above, then Recent Calls ▸ (no All Calls…), Show Live Transcript, Settings… and Hide Floating Controls | `menus.test.js` |
| Signed out, or out of credits | Sign In with VideoDB…, or Add VideoDB Credits… near the top | `menus.test.js` |
| Every item | An action, and an icon (macOS SF Symbols) unless it is a checkmark | `menus.test.js` |

## The call card

| When | What happens | Tested in |
|---|---|---|
| A call app starts a call while nothing records (Zoom, Teams, Slack, FaceTime, WhatsApp, Discord, Skype, Webex, a browser, or anything turning the camera on) | A card in the corner, top right on a Mac and bottom right on Windows: "Meeting detected" ("Huddle detected" for Slack, "Call detected" for FaceTime, WhatsApp and the like), which app is using the microphone or camera, and Record. A calendar meeting within 15 minutes gives the card its title and time. It stays 30 seconds, longer while the pointer is on it | `callcard.test.js`, app check UI-K01 |
| Another app holds the microphone (dictation such as Wispr Flow, a recorder, a voice assistant) | The card waits until that app has held the microphone for 30 seconds; if it lets go first, nothing shows and nothing stops | `callcard.test.js` |
| The card goes unanswered, or Not now in its ⋮ menu | Not asked again during that call; for an app that is not a call app, not for 3 hours. A card that names no app (the camera alone) goes quiet only with Not now, until that call ends | `callcard.test.js` |
| Don't ask for <app> in the card's ⋮ menu | That app's calls are never asked about, its helpers' included (a helper is named and muted as its app); Settings, General, Don't ask for lists it and a click takes it off | `callcard.test.js`, `settings.test.js` |
| A calendar meeting at its reminder time | A card with the meeting's title and time and Join and record (or Record without a link; Stop and record while another recording runs) | `callcard.test.js` |
| The call ends while it records | "The <app> call ended" with Stop, or the recording stops at once with Stop when the call ends (a recording of a call app's call only; any other recording gets the card) | `callcard.test.js`, app check UI-K03, UI-K04 |
| Linux | No call watch and no call card | `settings.test.js` |

## Settings

| When | What happens | Tested in |
|---|---|---|
| Settings opens (Settings… in a menu or the ⋮ list; About Call.md opens its About tab) | Six tabs: General (Theme and Show the controls; Open at login, Sounds; Meeting reminders, When a call starts, Stop when the call ends, Pause cards and reminders, Don't ask for; then the Shortcuts segment at the bottom, where a shortcut that does not work is said), Coach (Live transcript, Coaching tips, Speaker names, Call review after each call, What the coach looks for), Ask (Ask in Claude or ChatGPT, Open in App or Web, Connect and Check connection, How to connect, Other AI apps), Recording (Screen, Video quality, recording a window, Show controls in screen shares, Language, Stop a forgotten recording, the recording notice and the invite note), Account (signed in as, Sign in with VideoDB or Sign out, VideoDB credits; no API key field) and About (version, Check for Updates, Install updates when Call.md quits, Export Diagnostics…, meetings folder). Cards without outlines, short hints, the page fading in as a tab is picked; switches and buttons take the controls' orange; text in Figtree, bundled with the app | app check, Mac check F6 |
| An earlier build's Google Calendar connection | Call.md no longer connects a calendar itself: meeting reminders come from the list Claude saves (`upcoming --set`). At launch, `calendar.enc` and the meetings that connection read are removed, Claude's meetings stay, and its saved settings are ignored. Settings has no Calendar row | `settings.test.js`, app check UI-S31 |
| General, Theme | System (the default), Light or Dark, for Settings, the controls and the call card; saves at once | `settings.test.js`, app check |
| General, Sounds when recording starts and stops | On by default: a short soft tone as a recording starts and as it stops. A value saved by an earlier version counts as its old default; a choice made in Settings is kept | `settings.test.js` |
| General, When a call starts in another app | Ask to record (the default: the call card), Record automatically (the card's Record without the card, also when a calendar reminder shows for the same meeting) or Do nothing (no call watch) | `settings.test.js`, `callcard.test.js` |
| General, Stop when the call ends | Off by default; on, a recording of a call app's call (the apps and browsers the card knows) stops as soon as the call app lets go of the microphone, instead of the card asking; a recording of anything else still gets the card | `settings.test.js`, `callcard.test.js` |
| General, Pause cards and reminders | Off, For 1 hour or Until tomorrow: no call cards, reminders or automatic recordings until then; the hint says until when. A reminder still due when the pause ends shows then. Opened again, Settings shows the choice that is on | `settings.test.js`, `prompts.test.js`, app check UI-S30 |
| Recording, Screen | Main display (the default) or Audio only: what a recording records when nothing is chosen with the screen button. Shown only where Call.md records the screen | `settings.test.js`, `window.test.js`, Mac check F8 |
| Recording, Video quality | 720p (the recorder's default) or 1080p, for slides and code that stay readable. A recorder that refuses 1080p records 720p and nothing else changes | `settings.test.js`, `recorder.test.js`, Mac check F7 |
| Export Diagnostics… (Help ▸, Settings About, or Send Feedback… in the ⋮ list) | Asks where to save and writes one zip: a README, report.json (versions, system, permissions, setting choices, recent recordings by id and state, never a name) and the last 7 days of logs, with keys, tokens, signed links and email addresses removed and the home folder as ~. It shows the file in Finder; nothing is sent | `diagnostics.test.js`, Mac check F9 |
| The logs | One file per day, kept 7 days and at most 50 MB. Today's is recorder.log; a finished day becomes recorder-YYYY-MM-DD.log. Every line names the version and the launch. The old .1 file becomes a dated file | `diagnostics.test.js` |
| Any switch or list changes | It saves at once and the footer says "Saved"; there is no Save button | app check |
| The coach prompt is edited | It saves a moment after typing stops, and when the box loses focus | app check |
| Settings closed while a shortcut is being pressed, or right after typing the prompt | The shortcuts work again; the prompt is saved | app check UI-S15, UI-S16 |
| Use the default | Puts the original prompt back and saves it (stored as empty, so better defaults reach users who never changed it) | app check |
| A new shortcut is pressed | It saves and works right away | app check |
| The shortcut is taken by another app | The old shortcut stays, the box shows it, and the footer says the new one is taken and which one was kept. Other settings still save | app check |
| Same keys for record and stop, or an unusable key | Refused with a reason | app check UI-S11, UI-S12 |
| A default shortcut is taken by another app at launch | Said once on the controls; Settings says it too | `keys.test.js` |
| First click on a control in a window that is not active yet | It works (macOS accepts the first click) | `main.js` (acceptFirstMouse) |
| "Remind me to tell people I'm recording" | On by default; saves at once | `settings.test.js`, app check UI-C01, UI-C06 |
| "Note in calendar invites" | Ask each time (the default) or Never; saves at once; there is no choice that adds the note without asking | `settings.test.js`, `consent.test.js`, app check UI-C01, UI-C02 |

## Signing in

| When | What the user sees | Tested in |
|---|---|---|
| Signed out, at the first run or after Sign Out | Setup's Connect card on the controls: "Connect your VideoDB account" with Sign in with VideoDB only (this release signs in through the browser, on VideoDB's production servers); onboarding asks for no API key | `release.test.mjs`, `auth-control.test.js`, app check UI-W07, UI-W23 |
| Signing in | The card says "Finish signing in in your browser" with Open again and Cancel; a failure or a cancel is said on the card. An ended 30-day sign-in says so and asks to sign in again | `auth-control.test.js`, app check UI-W07 |
| Sign-in cancelled or failed | The reason on the Connect card, with Sign in with VideoDB to try again | app check UI-W10 |
| Signed in, on macOS or Linux | The sign-in is kept in `auth.enc`, encrypted with Call.md's own key in `credentials.key`, both readable only by the person's account. The keychain is never asked, so macOS never shows its question. It is still there after a restart. Windows keeps it with its own storage, as before | `secret-file.test.js`, `credentials.test.js`, app check UI-W25, UI-W26 |
| The saved sign-in cannot be read at launch (saved by an earlier version on macOS or Linux, which used the keychain; or its key file is missing or damaged) | Once after the update: "Sign in again. Call.md could not read the sign-in it saved on this computer.", on the controls with Sign in with VideoDB, and in a notification. Signing in writes it afresh; it is never kept as plain text | `credentials.test.js`, app check UI-W18, UI-W25 |
| Settings, Account, while signed out | Sign in with VideoDB only; there is no API key field anywhere in the app | app check UI-S09 |
| Claude is asked to sign in | Claude runs `signin`, which opens Sign in with VideoDB in the browser; Claude never asks for a key in the chat, and the `settings` command has no `--apikey` | `cli.test.mjs`, `skills.test.mjs` |

## After a meeting

| When | What happens | Tested in |
|---|---|---|
| Every Stop the person makes, review on | The call's page opens in the browser, short calls too, and one toast says "Processing your recording." While the recording processes, the player's place shows "Processing the recording" (or "Processing: 42% · about 2 min left", or "Waiting for a connection"), that it usually takes a few minutes, to keep Call.md open until it is ready, and that the page updates by itself | `recorder.test.js`, `recording-file.test.js`, `review.test.js` |
| The recording is ready | It plays on the page, in VideoDB's own player embedded at the top, with a small link "Open in the VideoDB player". The page swaps the player in by itself, then stops reloading so playback is not cut; while the coach's take is still being written it says to reload in a minute. Only VideoDB player links are embedded | `review.test.js`, Mac check E2, E3 |
| The first time a call's recording can play | One notification, "Recording ready to play: <title>", whose click opens its page, and a toast "<title> is ready" with Watch, which opens it too. Once per call | `recording-file.test.js`, `mixed-recording.test.js`, Mac check E2 |
| The coach's take | Written only when there were 45 s of speech in all and 20 s of yours. A call you only listened to says "No coach's take: you spoke too little in this call for one.", and a silent one "No speech was transcribed in this call.", with no advice about permissions | `review.test.js`, `recorder.test.js` |
| A review opens while another recording runs | It opens in the background | `recorder.test.js` |
| Review off in Settings | Nothing opens; opening the call from Recent Calls builds its page on demand | `recorder.test.js` |
| The AI coach fails or credits run out | A quick take from the call's numbers, with the reason and an Add credits link | `recorder.test.js` |
| A recap is written | The recap skill runs `review --refresh`, which updates the page from the meeting's files on the spot, without the recorder, so a recorder the user quit stays quit | `cli.test.mjs` |
| Review asked for while Call.md was quit from its menu | The page is updated right there and its path given; Call.md stays closed | `cli.test.mjs` |
| The recording link, with a capture program that writes no file | Call.md makes the recording itself, because VideoDB makes none for a call with audio only: after the call it asks VideoDB to export your side and their side, then has VideoDB's editor play both together over a dark card with the meeting title and date. The link reaches the review page, summary.md, share and the live feed, usually a few minutes after the call. While it is made, the page says "Processing the recording" and updates itself | `mixed-recording.test.js`, `mix.test.js`, `review.test.js` |
| A side was muted, the meeting paused, the computer slept or the capture restarted | Both sides stay in step. Nothing plays while paused or asleep (that time is left out, as on the review page); a muted side is silent; a capture restart leaves a few silent seconds | `mix.test.js` |
| VideoDB still finishing the audio after the stop | Asked again on every check, with the usual waits; given up on after an hour | `mixed-recording.test.js` |
| One side recorded nothing | The recording has the other side; with neither side, "The recording could not be prepared." | `mixed-recording.test.js` |
| VideoDB's editor fails to make the recording | Tried once more, then "The recording could not be prepared."; the next launch does not try again | `mixed-recording.test.js` |
| VideoDB is still making the recording after an hour | Call.md keeps waiting for it, up to two hours from when it started | `mixed-recording.test.js`, `review.test.js` |
| Call.md restarts while the recording is being made | It picks the job up where it was, without starting it again | `mixed-recording.test.js` |
| The first launch after updating to 0.5.2 | Each meeting from the last seven days that never got its link gets the recording, once | `mixed-recording.test.js` |
| A clip of the recording | Made from the same audio, cut to the moment, under the same card. It can take up to two minutes; after that the reply says it is still being made, and asking for the same clip again gives its link | `mixed-recording.test.js` |
| The export fails or never arrives | The review page stops waiting; share says VideoDB could not prepare it; opening the call from Recent Calls checks again after a wait that ran out | `recorder.test.js`, `mixed-recording.test.js`, `monitor.test.mjs` |
| No speech was transcribed | "No speech was transcribed in this call." in place of the coach's take. No talk share or charts | `review.test.js` |
| The meeting was paused | Times on the page and in coach-review.md match the recording player. A mark on the tape and a note give the paused time | `review.test.js` |
| A side was muted for a minute or more | Talk share leaves that time out and says so; the muted stretch is hatched on the tape | `review.test.js` |
| One side was muted the whole time | Talk share shows "–" and why | `review.test.js` |
| The recording failed, or isn't ready after an hour | "The recording could not be prepared." (or "could not be processed" for a recording file), or "Open this call from Recent Calls in the Call.md menu later to check again." The page stops refreshing | `review.test.js` |
| The AI coach never finished | The quick take stays and says to open this call from Recent Calls to try again; the page stops refreshing | `review.test.js` |
| The AI reply has extra text or was cut off | The review is still read; a cut-off reply keeps what arrived whole | `coach-ai.test.js` |
| A two-hour call on a phone | Axis labels stay apart; one length is used throughout | `review.test.js` |
| Long words, links or right-to-left text | They wrap without sideways scrolling; Arabic and Hebrew read right to left | `review.test.js` |
| Summary with images or code | An image becomes a link; code shows as code | `review.test.js` |
| Meeting in Japanese, Arabic, Spanish or Greek | Questions are counted, pace is measured, and the English-only next-steps check is skipped | `coach.test.js`, `review.test.js` |
| Dates on the review page | In the computer's own language and format | `review.test.js` |

## Live coaching

| When | What the user sees | Tested in |
|---|---|---|
| Right after a side is unmuted or the meeting resumes | No talk-share or monologue nudge comes from the muted stretch; no rule nudges while still muted | `coach.test.js` |
| You speak faster than 180 words a minute of your own speaking time | "You're speaking quickly." The same pace shows in metrics.md, the CLI and the review | `coach.test.js`, `export-md.test.js` |
| You only say "Mm-hmm" while they ask | Still counted as unanswered | `coach.test.js` |
| The AI coach answers "No tip right now." | Nothing is shown | `coach-ai.test.js` |
| AI tips in another language | Each new tip shows; only true repeats are dropped | `coach-ai.test.js` |
| AI tips stop for credits | The controls say so once; a dropped tip does not delay the next one | `recorder.test.js` |
| Claude is asked "how am I doing?" | `coach` gives talk share, pace per minute of your own speaking time, questions and monologues, with muted and paused time left out; "No speech yet" before anyone speaks; "not measured" when one side was muted the whole time | `cli.test.mjs` |

## Claude sessions and the live feed

| When | What happens | Tested in |
|---|---|---|
| The user asks Claude to record | The record skill starts it; the session that ran it follows the meeting. Claude reminds the user to tell the others on the call | `skills.test.mjs`, `cli.test.mjs` |
| The user only mentions a call | Nothing records; Claude may ask once whether to record it | `skills.test.mjs` |
| A session is open in a parent, child or other folder of the one that started the recording | It gets nothing | `monitor.test.mjs` |
| A recording starts from the controls, the shortcut, the menu bar or a reminder with one Claude Code session open | That session follows it and says why. With several open, each gets one "not following" line | `monitor.test.mjs`, `plugin.test.mjs` |
| Two sessions open at the same moment during such a recording | They see each other, so neither follows by itself | `monitor.test.mjs` |
| `follow` with nothing recording | The session follows the next meeting that starts, within a day | `cli.test.mjs` |
| `unfollow` during a meeting | The feed stops in that session at once, also when it followed by itself; other sessions keep theirs | `monitor.test.mjs` |
| The Ask button | The Ask session follows by its own folder only, and answers questions; it does not offer the recap | `monitor.test.mjs`, `ask.test.mjs` |
| A session starts following more than a minute in (late follow, new session, monitor restart) | One line with how many lines were said so far, then only new lines | `monitor.test.mjs` |
| The meeting ends | The session that started it (or, for a meeting started outside Claude, the one that followed it as the only session) offers the recap once and writes it only after a yes. The others get a plain "meeting ended" line | `monitor.test.mjs` |
| Lines in the feed | Titles and speech are quoted and marked as data; a long line is split into whole pieces; a character split between two reads arrives whole; a mute or notice keeps its place after what was said before it | `monitor.test.mjs` |
| Lines filled in after the live transcript reconnects | Never sent twice; each batch in spoken order; lines from before what was already sent come in their own batch that says they were filled in | `monitor.test.mjs` |
| A pause, resume or mute that did not take, a sleep, a failed export | One plain line each: the recording is as it was; the computer slept for so long; VideoDB could not prepare the recording | `monitor.test.mjs` |
| A new session while a meeting records | Its first note names the meeting, its title quoted as data, also while an older recorder version runs | `session-start.test.mjs` |
| A new session and the calendar | The note asks for a calendar refresh only on startup, with reminders on, the recorder not quit, and only through a calendar connector that is already connected | `session-start.test.mjs` |
| A calendar meeting is recorded (its event came from `upcoming` or a reminder), and a session started it or follows it | Right after "following the meeting", that session is told once that it may offer to add `This call is recorded with Call.md for notes.` to the invite. Once per meeting: a monitor restart or a second session is not told again. Never with "Note in calendar invites" on Never, never for a meeting not from the calendar, never in a session that is not following | `monitor.test.mjs` |
| Claude offers the invite note | It runs `invite-note` (which only reads the setting and the event), asks the user every time and waits for a yes, uses only a calendar connector already connected and never asks to connect one, adds the line once (skips it if the description has it) and changes nothing else. The edit writes to the calendar, so no skill pre-approves it | `skills.test.mjs`, `cli.test.mjs`, Mac check |
| A meeting named by words (`--meeting "design review"`, `show Réunion`) | The newest meeting whose title or id matches; when none does, "No meeting matches" with the three most recent, and exit code 1 | `cli.test.mjs` |
| A mistyped option (`live --lines 10`) or a switch before a word (`mute --json system`) | An error that lists the options; a switch never swallows the next word | `cli.test.mjs` |
| `live --since 10m` on a meeting that has ended | Its last ten minutes; `10 min`, `90s` and `1h` work too, anything else is an error | `cli.test.mjs` |
| Claude runs a command while Call.md was quit from its menu | Commands about a live recording (stop, pause, resume, mute, unmute, watch, unwatch) say nothing is recording and leave it closed. Share, clip and sign-out (like start, settings, sign-in, ensure and doctor) open it again. Review updates the page without it; status, live, show and meetings only read files | `cli.test.mjs`, `install.test.mjs` |
| The doctor | It retries a failed install at once and a failed app build at the next start, then shows the platform, Node.js, the install and its last error, the Mac app, the last start, whether the user quit, the account, the folders and the logs (with boot.log) | `cli.test.mjs` |
| Browser sign-in does not work | Claude says Sign in with VideoDB in Call.md opens the browser again; it never asks for a key in the chat | `skills.test.mjs` |
| What Claude and the user read | It says Call.md; `call-md` appears only as an identifier (plugin id, skill ids, commands, folders) | `naming.test.mjs` |

## The standalone app

| When | What happens | Tested in |
|---|---|---|
| The app is opened (Finder, Spotlight, the plugin) | Its starter runs only the recorder inside the app, on `~/Library/Application Support/Call.md`. Anything else it is asked to run is refused | `standalone.test.mjs` |
| The plugin is installed too | The plugin uses the app: its data folder for every command, no npm, no build. The hook opens the app when it is not running | `standalone.test.mjs` |
| The app is older than the plugin | Nothing restarts. The user is told once, with how to update it | `standalone.test.mjs` |
| The user quit the app from its menu | It stays quit until they ask for something that needs it | `standalone.test.mjs` |
| The app was installed over the one a plugin built | That recorder quits, the app is replaced, and the plugin moves to the new app | `standalone.test.mjs` |
| The first start of a new version (a few seconds after it, never while a recording runs or is processed) | Once per version, nothing asks or shows; what it did goes to the log. Mac: another Call.md 2.x app in /Applications or ~/Applications (such as `call.md-v2.app`) goes to the Trash when it is not running, not newer, not the plugin's app, signed by the same developer and movable without a password; Call.md 1.x stays. The `call-md Safe Storage` keychain item goes only while the login keychain is unlocked and no Call.md 1.x data folder is there. The old preferences file goes once the app has the new identifier and no other copy uses the old one. Every system: update folders of this version and older go; a newer one stays. Linux's keyring and Windows' sign-in are left alone | `tidy.test.js` |
| A real build and a real install on a Mac | Mac check | Mac checklist L |

## The tools (local MCP server)

| When | What happens | Tested in |
|---|---|---|
| A host starts the plugin's local MCP server | It lists one tool for each Call.md command, with the plugin's version and the rules of the skills as instructions | `mcp.test.mjs` |
| The shell cannot reach the user's computer (a sandbox) | The skills use the tools there instead of the CLI; each tool runs the same command on the computer and returns its words | `skills.test.mjs`, `mcp.test.mjs` |
| The user asks to record through a tool | The recorder starts as with the CLI. The session follows the meeting only where the host names its folder; elsewhere there is no live feed, and `read_transcript` reads it | `mcp.test.mjs` |
| A tool gets a wrong argument | Nothing runs; the reply says what to fix | `mcp.test.mjs` |
| A title or meeting name looks like an option | It stays a value | `mcp.test.mjs` |
| The recorder is installing or still starting | The reply says so; `get_ready` waits up to 45 seconds and says to ask again | `mcp.test.mjs` |
| The host cancels a call or closes the connection | The command behind it stops; a recording that already started keeps going | `mcp.test.mjs` |
| The host speaks the handshake versions of MCP, or the stateless 2026-07-28 | Both work, also on one connection | `mcp.test.mjs` |
| A real host on a real Mac (Claude Code, a Cowork session on the computer) | Mac check | Mac checklist K |

## Recording the screen (added for window recording)

On macOS only: a recording records the main display by default, as Record.md does, unless a window or Audio only is chosen with the screen button for that recording, or Settings, Recording, Screen is Audio only. A window the user picks, such as the Zoom or Meet window, or another display, can be recorded instead. The screen goes to VideoDB with the audio, as the recording's video, with no live analysis. Window titles stay on the computer. In this release recording the screen is on (`window_recording` in `recorder/lib/release.json`), with the SDK's own capture program 0.3.4 (videodb 0.4.3), which records displays and windows; nothing is pinned. The table at the end of this section says what a release with the switch off does. Cases marked "Mac check" are in section J of `docs/qa/mac-checklist.md`; `window.test.js` is in `recorder/test/`.

| When | What happens | Tested in |
|---|---|---|
| The controls, on a Mac | A screen button next to the microphone and speaker, showing display 1 ("Records display 1 when you start") before a call, and back on the main display after every recording | `window.test.js`, app check UI-P10, UI-P16, Mac check J1 |
| Settings, on a Mac | Recording has Screen (Main display or Audio only), Video quality (720p or 1080p) and the line "Choose a display or one window with the screen button." | `window.test.js`, `settings.test.js`, app check UI-S23, and UI-S22 and UI-W19 when the app check runs on a Mac |
| Anywhere else | Settings says recording a window works on macOS only. On Windows a recording records the main display, unless Screen is Audio only, and Settings says so (with Screen and Video quality); the screen button and the ⋮ list's pill show that display, a click opening Settings, Recording. Elsewhere no screen button, and audio only | `window.test.js`, app check UI-S22, UI-W19 when run elsewhere |
| An older capture program | Audio only; the screen button goes for this runtime, and comes back after an update | `window.test.js`, Mac check J12 |
| Click the screen button before a call | The chooser opens at once, on the display tab ("Looking for displays…" until the list comes), from a capture process kept 90 s for the next click. Three tabs, with a chip that slides to the tab chosen: Audio only, Display (numbered tiles: "Everything on this display is recorded, including notifications.") and Window (call windows first, marked Call, then the others grouped by app, with a search box and Refresh; Call.md's own windows are left out). One click chooses and closes the chooser: the Audio only tab, a tile or a row; choosing what is on already just closes it. The screen button, × or Esc closes it. Picking a window: "Records the <App> window when you start" | `window.test.js`, app check UI-P17, UI-P18, Mac check J2 |
| The screen, on the controls only | No Screen ▸ in the menus. Before a call the bar's screen button chooses it (Audio only, a display, a window); during a call the ⋮ list's screen pill switches or stops the window recorded. The ⋮ list shows no screen pill before a call | `window.test.js`, `menus.test.js` |
| The recording starts with a window picked before | Its capture process finds that window again by bundle id and title (or as its app's only window) and records it, without asking. Gone, or two windows match: the chooser opens with "That window is gone. Choose it again, or record audio only." | `window.test.js`, app check UI-P19, Mac check J3, J8 |
| A display chosen | It is recorded as the video, found again by its id; a display gone by then records audio only and says why. It stays until the call ends: the screen button says "The display is recorded until the call ends. Choose a window or audio only before the next one." | `window.test.js` |
| `start --window` from Claude | The chooser on the controls before anything records, with Cancel (calls the start off) and Audio only; one click on a window starts with it. The reply tells Claude the user picks there, and `status` says starting until they do. No answer for two minutes: audio only, and it says why. `--no-window` records audio only, even with a window picked | `cli.test.mjs`, `window.test.js`, app check UI-P01, Mac check J7 |
| The chooser in a later recording | The app picked last time comes first, with its first window selected; with no app chosen before, the first call window on screen. Only the app's name is remembered on disk | `window.test.js`, app check UI-P02 |
| Typing in the search box | The list narrows by app or title, in any case, with or without accents; the selection moves to a window that shows; "No window matches." when none does | `window.test.js`, app check UI-P04 |
| Audio only for a recording | Audio only. A capture program that can switch records a gray card as the video instead, so a window can be picked later; the page still says Listen | `window.test.js` |
| Click the screen button during a call with a window | The same chooser, the window recorded now marked "Recording now", with Stop recording the screen. One click on another window moves the video to that window on the same recording: "Recording the <App> window." Cancel changes nothing | `window.test.js`, app check UI-P11, UI-P12, Mac check J13 |
| Stop recording the screen during a call | The window's video goes to the gray card (setWindowEnabled); picking a window turns it on again with that one. A capture program without setWindowEnabled pauses the window's track instead, which freezes the last picture, and Resume leaves it off. A window picked while paused stays paused | `window.test.js`, Mac check J13, J14 |
| A recording with no video (no gray card at the start, or its window failed to start) | The screen button shows "Turn on the screen before you start recording. Adding it during a call is coming." instead of a chooser | `window.test.js` |
| A switch that fails | SWITCH_FAILED: "Could not switch to <App>. Try again.", and the old window stays. A window gone: the chooser again. A capture program that can't switch: "This version of Call.md's recorder can't switch windows during a call yet." The screen button then offers only Stop recording the screen, and turning that window back on | `window.test.js` |
| Pause and resume | The window, or the gray card, pauses and resumes with the audio. Muting a side never touches it | `window.test.js` |
| The window is minimized, or its app hidden | "<App> is minimized. The video shows a gray card until it's back." (or "is hidden"); the screen button dims | `window.test.js`, app check UI-P07, Mac check J4 |
| It comes back | "<App> is back." | `window.test.js`, Mac check J4 |
| It closes, or its app quits | With a capture program that can switch, the video shows the gray card and the controls ask: "The <App> window closed." with Pick another window and Keep audio only. Left unanswered for 30 s it goes, as Keep audio only: the audio keeps recording and the slashed screen button shows that no window is recorded. While the chooser is open for it, it waits. Otherwise "The <App> window closed. Audio keeps recording." Pause and resume carry on | `window.test.js`, app check UI-P13, UI-P14, UI-P15, Mac check J5 |
| The capture process restarts during the recording | The window comes back by itself: found again in the new process by bundle id and title, without asking. "The capture stopped for a moment and is running again, with the <App> window. A few seconds may be missing." Not found: "The <App> window closed. Pick another window, or keep audio only." (with the gray card), or it says the recording goes on with audio only | `window.test.js`, Mac check J9, J15 |
| The meeting ends | info.json has `screen: { app, recorded, apps }`, app names only. The call's page says Watch for a recording with a picture, and its tape marks where the window showed a gray card and where it moved to another window | `window.test.js`, app check UI-P08, Mac check J6 |
| No video from VideoDB after the screen was recorded (a capture program that writes no file) | Call.md makes the mixed recording from the two audio streams (see The recording link above); the screen is left out of it. The page says Listen and keeps the window lane | `window.test.js` |
| The recording notice while the screen is recorded | Copy gives "I'm recording this call and my screen with Call.md for notes."; a window turned on later in the call shows no second notice | `window.test.js`, app check UI-P22 |
| Window titles | Only on the chooser, and in memory for the window being recorded or picked. Never in the log, info.json, events.jsonl or any other file, the state Claude reads, CLI output, the live feed, or the channels sent to VideoDB | `window.test.js`, app check UI-P03, UI-P09, Mac check J11 |

### A release with recording a window switched off

`window_recording` off in `recorder/lib/release.json` is what a release looks like whose capture program cannot record the screen. In this release it is on.

| When | What happens | Tested in |
|---|---|---|
| The controls, the menus and Settings, on any computer | No screen button, no Screen ▸ in the menus, and no row about recording a window in Settings | `window.test.js`, app check UI-S22, UI-W19, UI-S24, UI-W20, Mac check N1 |
| A recording starts | Audio only: the microphone and the computer's sound. The capture program is never asked about windows, even one that could record them | `window.test.js` |
| `start --window` from Claude | The recording starts, audio only. The controls say once "Call.md records audio only in this version.", and the reply says "Audio only: this version of Call.md records audio only." | `window.test.js`, `cli.test.mjs` |
| The tools | `start_recording` has no window option and says it records audio only | `mcp.test.mjs` |
| The README, the skills and the command line help | Nothing about recording a window | `release.test.mjs` |
| macOS asks for Screen & System Audio Recording | Switch off: "Call.md uses this to record computer audio. It does not record your screen." Switch on: "Call.md uses this to record computer audio and your main display, unless you choose a window or audio only." | `install.test.mjs`, `release.test.mjs`, Mac check N1 |
| A capture program is pinned in `release.json` | It is installed instead of the videodb package's own, only on the computers the pin lists, from the same address, with its checksum checked, as a runtime of its own | `release.test.mjs`, Mac check N2 |
| The switch is turned on | It needs a capture program that records windows: one pinned for both kinds of Mac, or the SDK's own from 0.3.4 on. Otherwise the tests fail and say what is missing | `release.test.mjs` |

## Where files live

| When | What happens | Tested in |
|---|---|---|
| A meeting is recorded | Its folder is `~/Call.md/<meeting id>/` (`%USERPROFILE%\Call.md` on Windows), with index.md beside the meetings; tests use CALL_MD_MEETINGS_DIR | `pure.test.js` |
| Meetings folder, Open in Settings, About, and where the app names it | `~/Call.md` on macOS, the full path on Windows | `wording.test.js` |
| The plugin is uninstalled | The meetings in `~/Call.md` and, on a Mac, Call.md.app stay; the README says how to remove them, Electron's download cache, the permission entries and the keychain item an earlier version left | `skills.test.mjs` |

## Ask about this call

- You finish a call and its page opens. Under the player there is a row: "Ask about this call", with Claude.
- You click Claude with your files (on a paid Claude plan). Claude Cowork opens and asks whether it may use the meeting's folder. You say yes. The question is already typed: the decisions, who owns each one and the next steps. You can change it before you send it.
- You only have the Call.md app, with no plugin and no Claude Code. It works the same, because the answer comes from the Markdown files in the meeting's folder.
- Once the recording is ready it is a video in your VideoDB account, and ChatGPT appears in the same row. The link opens a chat that names the recording, and the VideoDB app there reads it. If VideoDB is not connected, ChatGPT tells you where to add it.
- You quit Call.md while the recording is still processing. Call.md asks first; processing continues the next time Call.md opens, from where it was. Nothing is processed twice.
- VideoDB cannot make the video. Nothing else changes: the transcript and the notes are kept, and the row shows Claude only.
- A link holds the meeting's title and where it is. It never holds what was said, and nothing leaves your computer until you click.

### The recording on a Mac with capture 0.3.4

With the SDK's own capture program 0.3.4 (videodb 0.4.3) on a Mac. During the call VideoDB transcribes the audio live, so the live transcript, the coach and Ask stay real time. After Stop the recording processes for a few minutes and becomes a video in the account; that video is the recording. The call's page shows how far it is and then plays it.

| When | What happens | Tested in |
|---|---|---|
| A recording starts | Call.md asks the capture program how it records. If it records into a file, `info.json` gets `capture_local: true` | `recording-file.test.js`, `window.test.js` |
| Stop | The meeting is saved at once, as always. The capture process is kept until the recording is processed. The call's page opens and says "Processing the recording" | `recording-file.test.js`, `review.test.js`, Mac check O1 |
| The capture program asks for a token | Call.md makes a fresh one, for the session's end user (`call-md`), and hands it over. The token is never logged | `delivery.test.js` |
| The recording processes | The call's page and the menu say "Processing the recording" (with a percentage, and "about N min left" when the recorder estimates it), and to keep Call.md open until it is ready. `status` has a "Recording file:" line that says processing. `share` and `clip` say it is still processing | `recording-file.test.js`, `review.test.js`, `menus.test.js`, Mac check O1 |
| The recording is ready | The video is the recording: link, video id, the summary's Recording line, Ask ChatGPT. It is named after the meeting and its spoken words are indexed, once. The capture process is ended. The same video reported twice changes nothing | `recording-file.test.js`, `recorder.test.js`, `mixed-recording.test.js`, Mac check O1, O10 |
| Nothing is mixed | The mixed recording and "save as a video" never run for such a meeting | `recording-file.test.js` |
| A new recording is started right after Stop | "The last recording is still being saved. Try again in a few seconds." while the capture program closes the call | `recording-file.test.js`, Mac check O11 |
| A new recording is started while the last one processes | It starts. The kept capture process ends, because only one may run, and the new one carries on with the processing | `delivery.test.js`, `recording-file.test.js` |
| Quit while it saves or processes (also right after Stop) | The controls go and Call.md quits by itself once the recording is saved and ready (at most 15 minutes). Quitting gives the capture program up to ten seconds; at the next launch a capture process starts only to finish the processing, with no permission prompt | `recording-file.test.js`, Mac check O3, C25 |
| Call.md itself closed mid-call | At the next launch the meeting is finished, waits for its recording, and the page says the recording stopped early | `recording-file.test.js` |
| VideoDB cannot be reached | "Waiting for a connection" on the page and in the menu. It carries on by itself once VideoDB can be reached; nothing has to be clicked | `delivery.test.js`, `review.test.js`, Mac check O4 |
| The recording cannot be processed | "The recording could not be processed. The transcript and the notes are saved." | `recording-file.test.js`, `review.test.js` |
| The capture died and started again during the call | The call's earlier part gets no token while the call runs. After the call the longest is processed | `delivery.test.js`, `recording-file.test.js`, Mac check O6 |
| Another app's recording in the same capture program (Record.md) | Left alone | `delivery.test.js`, Mac check O8 |
| A capture program that records no file | Everything as before: the process ends at Stop and Call.md mixes the recording | `recording-file.test.js`, `mixed-recording.test.js` |

### VideoDB in Claude and ChatGPT

Call.md is an app. It has no plugin or connector of its own. People work with their recordings in Claude or ChatGPT by connecting VideoDB there, under the account they are signed in with in Call.md.

| When | What happens | Tested in |
|---|---|---|
| Connect Claude… and Connect ChatGPT…, any time | Open VideoDB's page in each, from the menu bar menu, the right-click menu, the ⋮ list or Settings, Ask. Call.md connects nothing itself | `menus.test.js`, Mac check P2, P3 |
| Copy MCP Server Address (menu bar menu only) | For Cursor, Claude Code and any other AI app: a click copies the VideoDB MCP server's address, and one notification confirms it: add it in the AI app as a remote MCP server, then sign in with the VideoDB account used in Call.md. A release adds How to Connect Other Apps…, which opens videodb.io/agents (also in Settings, Ask). Nothing about it shows on the floating controls or in their right-click menu | `menus.test.js`, Mac check P9 |
| Signing in | Sign in with VideoDB on the Connect card opens VideoDB's sign-in in the browser; Call.md carries on by itself once it is approved there. Sign in with VideoDB is the only way in the app: no API key in onboarding or Settings | `auth-control.test.js`, `prompts.test.js`, `release.test.mjs`, app check UI-W07, UI-W23, Mac check P10 |
| Right after signing in | On a Mac with the Claude app or the ChatGPT app, Call.md opens VideoDB's page in that one by itself. With both or neither the controls ask which | `assistants.test.js`, `prompts.test.js`, Mac check P10 |
| The two pages in the browser | The call's page and the signed-in page are in the VideoDB theme: paper, black type, one orange. They load nothing from the network but the embedded VideoDB player | `review.test.js`, `auth-control.test.js`, Mac check P11 |
| Right after signing in, with both apps or neither | The controls ask once: "Work with your recordings in Claude or ChatGPT. Connect VideoDB there, with the account you signed in with.", with a button for each and an x | `prompts.test.js`, app check UI-W21, Mac check P1 |
| The first recording is a video in the account | The controls ask once more, on the controls only (that moment already has the "Recording ready to play" notification). Never a third time, and never after one of the pages was opened | `recording-file.test.js`, `prompts.test.js`, Mac check P4, P5 |
| A recording starts while the question shows | The question goes away for the call | Mac check P6 |
| The call's page, once the recording is a video | "All your recordings in Claude and ChatGPT", with Connect VideoDB to Claude and Connect VideoDB to ChatGPT | `review.test.js`, Mac check P7 |
| No test build tag | The menu, Settings, the Connect card and the call's page never say "Test build" | `release.test.mjs`, app check UI-S25 |
