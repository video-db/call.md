# Release checklist on a real Mac

Everything else is covered by the automated tests and the app check (see `docs/qa/README.md`). These steps need a real Mac, real permissions, a real VideoDB account and a real call. Run them before every release, on a Mac that has never had Call.md, and again on one that has the previous version. Tick each line; write down anything that differs from "Expect".

Use a second device (a phone in the call, or a YouTube video playing) as "Them".

## A. Fresh install

| # | Do | Expect |
|---|---|---|
| A1 | Remove any old copy: quit Call.md from the menu bar, then delete `~/.claude/plugins/data/call-md*`, `~/Applications/Call.md.app` and `~/Call.md` (move the meetings somewhere else first if you want to keep them) | Nothing left running |
| A2 | In Claude Code: `/plugin marketplace add video-db/call.md`, `/plugin install call-md@call-md`, then start a new session | The session starts at once; no error from the hook; one line says Call.md is setting up |
| A3 | Wait a few minutes (the first install downloads about 150 MB and uses about 500 MB of disk) | The Call.md icon appears in the menu bar, and the floating controls show at the bottom centre |
| A4 | Open Finder at `~/Applications` | `Call.md.app` is there; nothing else from Call.md (no build folder) |
| A4b | Quit Call.md, move `~/Applications/Call.md.app` to the Trash, then ask Claude "Call.md status" and "record this call" | The app is built again in `~/Applications` and recording starts. No macOS message that an app "was prevented from modifying apps" |
| A5 | Search Spotlight for "Call.md", then look in Launchpad | Call.md is found in both. If VideoDB's separate call.md desktop app is installed too, both are listed; opening ours from Spotlight shows our controls, never the desktop app |
| A6 | Ask Claude "Call.md status" | Recorder running, the right version, not signed in |
| A7 | On the Connect card on the controls, click Sign in with VideoDB and approve it in the browser | The card says "Opening your browser…" with Cancel alone for five seconds, then "Finish signing in in your browser" with Open again and Cancel, then moves on by itself. The menu bar menu's first line says "Call.md · Ready to record" and your email is the account submenu |
| A8 | Close the sign-in tab without signing in (on a second fresh install) | Nothing breaks; Open again on the card opens the page again, and Cancel says so on the card |
| A9 | Look at the Connect card; then sign out and open Settings, Account & about | The card offers only Sign in with VideoDB. Settings offers only Sign in with VideoDB, with no API key field |
| A10 | Ask Claude to sign you in | Claude runs `signin`, which opens Sign in with VideoDB in the browser; Claude never asks for a key in the chat |

## B. First recording and permissions

| # | Do | Expect |
|---|---|---|
| B1 | Click the round button | macOS asks for Microphone access for Call.md (the prompt says "Call.md records your side of the meeting."); allow |
| B2 | Continue | macOS asks for Screen & System Audio Recording for Call.md; allow, then choose Quit & Reopen. Call.md comes back by itself (no blank Electron window) and the controls show |
| B3 | Click the round button again | Recording starts; the timer runs; the menu bar icon turns red, with no time beside it. If macOS asks to "bypass the system private window picker", allow |
| B4 | Speak, and play audio from the other device | Your words show as You, theirs as Them, within a second or two; "Listening…" shows briefly first |
| B5 | Deny Microphone on a second test Mac | Record records their side; the controls say "Only their side is recording." with Allow (the corner × skips it) |
| B6 | System Settings, Privacy & Security, Microphone | The entry is named Call.md |
| B7 | Quit Call.md, run `tccutil reset ScreenCapture com.videodb.call-md`, open Call.md, then Allow on the screen row of the Permissions card | Screen & System Audio Recording lists Call.md (switched off) without adding it with + |

## C. During a recording

| # | Do | Expect |
|---|---|---|
| C1 | Click the microphone icon | It shows a red slash; your words stop showing; theirs continue |
| C2 | Click it again | "Listening…", then your words again within a few seconds |
| C3 | Mute both sides | The message "Both sides are muted…"; the transcript keeps the lines so far, with no "Listening…" |
| C4 | Unmute one side after 30 seconds | "Listening…", then that side's words |
| C5 | Pause with ⌥⇧C (Option+Shift+C), wait a minute, resume with ⌥⇧C | The timer stops and continues; the transcript comes back after resume |
| C6 | Talk without pause for more than a minute | A coach tip in the warm card |
| C7 | Choose Hide controls in the ⋮ list, then start a new recording from Claude ("record this call") | The controls come back. Show Floating Controls in the menu bar menu also brings them back |
| C8 | Right-click the controls; open the menu bar menu | Both menus are in Title Case with submenus; Microphone and Computer Audio are checkmarks showing their state; Help ▸ has Set Up Call.md, Export Diagnostics and Restart Call.md |
| C9 | Unplug or plug in an external display | The controls stay on screen at the bottom centre of a visible display |
| C10 | Share your screen in Zoom, then in Google Meet, and record the screen with QuickTime, while recording with Call.md | The other side and the QuickTime movie do not show the controls, the live transcript (docked or in its side panel) or tips. With "Show in screen shares" on in Settings, they do. Note the macOS version and app if they show anyway |
| C11 | Stop with ⌥⇧. (Option+Shift+Period) | Saving, then idle |
| C12 | Start a recording in a Zoom or Google Meet call, click Copy on "Let people know you're recording", then paste in the meeting chat | The toast shows right after the start, before any coach tip. The chat gets exactly "I'm recording this call and my screen with Call.md for notes." (the main display is recorded by default; with Audio only, "I'm recording this call with Call.md for notes.") and the toast says Copied, then goes. Start again and do nothing: it goes by itself after 10 seconds |
| C13 | In a Google Meet call with someone else talking, present your screen in Meet, keep presenting for two minutes while they talk, then stop presenting | Their words keep showing the whole time. recorder.log (in the data folder's logs) has "capture" lines from the capture program around the moment you started presenting; note any error or warn lines and send them with the meeting time |
| C14 | During a call, mute the headset's own microphone (not Call.md's button) for a minute | "Microphone: Silent. Check the input…" on the controls, and an amber dot on the mic button until sound comes back. Not shown while muted in Call.md or paused |
| C15 | Record for five minutes without sound, then play audio | “Meeting over?” offers Stop and Keep recording. The question disappears when sound returns |
| C16 | Record with only a few GB free | "Your disk is almost full: about N minutes of recording left" once, and an "N min" badge inside ■ time on both bar sizes. The badge clears when storage recovers. When the disk is full: "Recording stopped: the disk is full. What was recorded is kept." and the call's page says the recording stopped early |
| C17 | Start a recording with almost no free space | "Recording did not start. Not enough disk space to record. Free some space, then try again." Nothing records |
| C18 | Stop, and watch the menu while the recording processes | "Processing the last recording: N% · about N min left" when the recorder estimates it; the call's page says "Processing: N% · about N min left" |
| C19 | Click the ⋮ at the end of the bar, before a call, during one, and while a card or toast shows, over a window full of text | A solid list opens above the bar, with no headings or helper lines, and the card or toast is not drawn over it: Ask Claude (or Claude and ChatGPT side by side), Open Claude or Open ChatGPT during calls only with that assistant set up. Minimise controls only while recording or paused, Show controls (Always, Recording), Show in screen shares; Recent calls, Settings ⌘,, Send feedback, Hide controls, Quit Call.md ⌘Q. No text from the window behind shows through. Each switch changes at once and matches Settings. With five calls, open Recent calls at each dock. The main column stays in place. The chevron points toward the pane. Scroll to the fifth call and check that the menu keeps its height and Copy last call link and All calls stay visible when there is room. Try again above the live transcript with the bar halfway up the screen. As space runs out, scroll to reach Copy last call link, then All calls at the shortest heights. Check that only edges with more content fade. Back stays visible in the overlay. Click Recent calls again or Back and check that the main menu kept its scroll position. Send feedback is Export Diagnostics. Open at login is in Settings › General, and About Call.md in the menu bar menu's Help and the Mac app menu. It closes when dragged, with the ⋮, after an action, when a new question arrives, or a moment after the pointer leaves it, and what the panel showed comes back |
| C20 | In the installed app, turn Open at login on in Settings › General, log out of macOS and in again; then turn it off. Then run a copy from source (`npm start`) and open Settings › General | Installed: Call.md opens at login while it is on, and System Settings, General, Login Items lists it; off removes it. From source: there is no Open at login row |
| C21 | In the ⋮ list set Show controls to Recording. Wait, then start and stop a recording | With nothing recording the controls go after a moment. They come up when the recording starts and go a few seconds after it is saved. A question (a reminder, a permission) still brings them up. Quit and reopen Call.md: they stay away until a recording. Set it back to Always |
| C22 | Click Record and watch the bar during startup | The spinner and ■ Starting… appear. After 10 seconds it reads ■ Still starting…. The tooltip says Cancel. Click the button once to cancel, or use the Stop shortcut. Nothing records and "Recording cancelled." shows |
| C23 | Check the timer before, during and after a call, including a pause | The time appears only during the call. The Stop button shows ■ and the time in tabular digits. It turns amber while paused. Near the limit an "N min" badge appears inside the button. At the right dock the hour digits and badge grow left. At the left dock and centre they grow right. Rest on the square, digits or badge until the full bar opens, wait another second, then click without moving. Recording stops once. Repeat as a warning clears during a peek. Its text disappears and the former badge area still stops recording. On a narrow display check the actions in ⋮, the amber dot with the minutes in its tooltip and one-click audio restore |
| C24 | Make toasts happen: mute both sides, click the mic before a call, start a recording (the notice), and let a coach tip show | Each is one line above the bar, as wide as its words, with no label and no x, and a thin line drains under it. A confirmation goes after 4 s, a tip after 6 s, the recording notice after 10 s, a warning (both sides muted) after 8 s with an amber dot; one with a button stays at least 8 s. The pointer over a toast holds it; a click closes it. Questions (Meeting over?, a reminder) are cards with buttons and an x |
| C25 | Stop a recording, and while the menu says "Processing…" choose Quit Call.md (menu bar menu, then the ⋮ list) | No dialog: the controls go at once and a notification says "Call.md closes once your recording is ready."; the menu bar icon stays until processing ends, then Call.md quits by itself. Open it again: the call is Ready |
| C26 | With Claude connected, turn on Open Claude during calls in the ⋮ list. Record a real call in Zoom or Meet in Chrome where you stay quiet and the other side talks; after at least 12 transcript lines, about two minutes in, share your screen and keep sharing past the three-minute mark, then stop sharing | While you share, no card. Within a few seconds of stopping, "Opening Claude in 4…" with Don't open counts down (your silence doesn't hold it), then Claude opens a chat on this call. Note whether Claude stays behind the call (it should; a one-line notice says "Claude is following this call" with Show, and Show brings it forward) or comes in front. Ask on the bar then has a green dot; switch to another app and click Ask: Claude comes forward, and no new chat opens. The dot goes when you stop. No second card later in the call |
| C27 | Start a recording with the default settings and wait for the bar to shrink. Drag the time, rest the pointer to peek, then move away. When the small bar returns, click its waves (Expand). Pause and try ⋮ › Minimise controls and ⌥⇧M. Pop out the transcript. Check that the call keeps focus, open Calls, Settings and another app over it, and that it stays above them, then click it and type in Search and Ask while another app was in front (its menu bar stays). Pause, and check it stays on top. Start another app full screen and switch Spaces. Drag beside the tabs, resize from a corner, pop in and reopen | The small bar shows waves and ■ time. The inline transcript stays visible at the same width through automatic and manual shrink, peek and Expand. Drag its grip on the small bar and check that the new height holds. The pop-out starts 460 DIP wide at the right edge, fills the work-area height and stays above other apps, over full-screen apps and on every Space, under the controls and call cards, while recording or paused, and closes at Stop; it never takes focus until clicked and the app in front stays active. Reopening restores its last frame. Dragging moves it without stopping. Peek and Expand show the full bar with the same Stop button. Expand focuses Pause. The first two Expands say "Keep the bar full?". Moving away restores the small bar. Enter and Space on ■ time each stop once |
| C28 | Click Expand, click Stop, then start another recording. Turn off Shrink while recording in Settings › Appearance, stop, restart Call.md and record once more | Stop restores the full bar without Ask. Idle ⋮ has no Minimise controls and ⌥⇧M is released. By default the next recording starts full at 0:00. Hover over a control past two seconds, pause display capture, then open ⋮. The bar stays full. Close the menu and leave the bar and transcript. Returning within 1.2 seconds restarts the delay. Leaving again lets it shrink. Turning the switch off restores the full bar immediately and keeps it full after restart |
| C29 | With a card and the inline transcript visible, hover over the screen icon and try a peek. Drag the bar with ⋮ open. Repeat with a card open, dropping just past the middle, then farther across. After a flip, close a card with × and let another expire. Repeat with Reduce Motion | The card and transcript line up with the full bar above or below it and keep their width through hover and peek. Short bars give them extra room for text. Dragging closes ⋮. At the screen edge the card keeps its size and switches sides while the bar stays under the pointer. Closing the card leaves the bar still and clicks pass through the empty space. On release it settles on the other side if you crossed the middle by more than a tenth of the screen. Reduce Motion removes the fade |

## D. When a recording stops by itself

| # | Do | Expect |
|---|---|---|
| D1 | Leave Settings › Recording at Never (default) and Stop when calls end off. Record a call, leave it, then stay silent for at least seven minutes | Capture reports five minutes without sound (`AUDIO_IDLE`). “Meeting over?” only asks. No timer or stop, even after `meeting-ended` |
| D1b | On macOS 14 or later, record both sides with a one-minute timer selected and immediate stop off. Stay silent while the call holds the mic for six minutes, then leave the call | `AUDIO_IDLE` alone only asks. After `meeting-ended` the timer runs for one minute. Only if both still hold at zero does the recording stop |
| D1c | Repeat D1b and play audio or rejoin the call before zero. Restore Never after testing | The timer cancels. The recording continues even if the transcript is late |
| D2 | Record, pause, and wait 20 minutes | "Still need this recording?"; with no answer, it stops 10 minutes later and says why |
| D3 | In Settings, set the longest length to 1 hour; record for 55 minutes (talk now and then) | A question with Keep going; click it, and the recording runs 30 more minutes. In a Claude session following the meeting, a line says it stops in five minutes; "keep recording" there adds 30 minutes too |
| D4 | Record, close the lid for 15 minutes or more, then open it | The recording has stopped, with a message that the computer was asleep; everything before is saved |
| D5 | Record a calendar meeting past its end time | A call end or five minutes without sound prompts a question. Another comes 30 minutes after the scheduled end |

## E. After the meeting

| # | Do | Expect |
|---|---|---|
| E1 | Stop a short test call with VideoDB selected. Click Open while processing. | The Saved card has Open. Processing appears until the recording and page are ready. One VideoDB page opens and the first publication explains who can see it. |
| E2 | Click Watch and the recording notification. Let a pending summary finish. | Each opens the same link. The summary and coach update in place. Automatic reloading ends once both arrive. |
| E3 | Play the recording while notes are pending, seek and go full screen. | The recording plays without interruption through the next 20-second check. |
| E4 | Menu bar: Recent Calls ▸, the newest call | The same page opens; the line says when and how long |
| E5 | Menu bar › Recent Calls › All Calls then ⋯ › Show files on a saved call | Finder opens that call’s folder. Settings › Account & about has no folder shortcut. |
| E5a | Set General › Open finished calls in to Call.md app. Stop a test call and reopen it from Recent Calls. Switch back to VideoDB and repeat. | Each action opens the selected destination. All Calls continues to open the list in the app. |
| E5b | With Codex ready, turn on Settings › AI & summaries › Chat with the meeting. Open a synthetic saved call in the app. Try Ask, then Or answer here with Codex. Choose Not now, retry, approve and stop the answer. Repeat on Windows | Ask opens Claude or ChatGPT or its setup. The separate field explains what goes to OpenAI under the Codex account. Not now cancels. After consent the answer streams on the page and Stop ends it. During recording it says Available after the call. Browser review has no Codex field |
| E6 | Ask Claude "recap the meeting" | summary.md is written and the review page shows the summary after `review --refresh` |
| E7 | Sign in and check the idle bar, then record, pause and click Ask. Repeat with Reduce Motion on. Stop and check the bar and ⋮ list | No Ask when idle. During recording before choosing an assistant Ask shows the sparkle icon. Ask shows on the full bar while recording or paused and opens the chosen assistant or its setup. It folds away on Stop. With an assistant set up, the ⋮ list still offers Ask about the last call for an hour |
| E8 | Record a call with both sides talking. Mute your microphone for about 30 seconds in the middle, later pause for about 30 seconds, then stop | Within a few minutes the page plays the recording. In the player your side is silent while it was muted, the pause is left out, and the two sides stay in step to the end |
| E9 | In the player, go to a time shown on the review page next to a line of the transcript | The same words are heard there |
| E10 | Open `recorder.log` in the plugin's data folder, under `logs/` | One "mix track" line for each side, with chosen "gaps" or "concat" (not "fallback"), the expected lengths and the export's field names, and no meeting words. Copy those lines into the release notes |
| E11 | Ask Claude to clip one minute of that call | Within two minutes Claude gives a link. The clip plays both sides of that minute under the same card. If Claude says it is still being made, ask again a minute later and you get the link |
| E12 | Record a call while the Mac sleeps for about a minute in the middle (close the lid), then stop | The recording leaves the sleep out, and both sides stay in step after it |

## F. Settings

| # | Do | Expect |
|---|---|---|
| F1 | Menu bar: Settings | The window opens and takes focus; the first click on a switch works |
| F2 | Toggle any switch | "Saved" in the footer; the change applies at once |
| F3 | With ChatGPT or Raycast running, click Use ⌥ Space (Option+Space) to record | Either it saves and works, or the footer says it is taken and the old shortcut stays |
| F4 | Edit the coach prompt, close the window, reopen Settings | The new prompt is there |
| F5 | Turn off "Recording notice", then start a recording | No "Let people know you're recording" card. Turn it on again for the rest of the checklist |
| F6 | Click each section: General, Appearance, Recording, Transcript & coaching, AI & summaries, Calendar & reminders, Shortcuts, Account & about | Each shows its settings; switches are orange when on; Up and Down arrows move between sections |
| F7 | Recording: Video quality 1080p, record a minute of slides | The recording is 1080p. Back to 720p for the rest |
| F8 | Recording: Capture, Audio only. Look at the screen button | It shows audio only; a recording has no picture. Back to Main display |
| F9 | Account & about: Export Diagnostics; then Help ▸ Export Diagnostics and Send feedback in the ⋮ list, during a recording | From Account & about, a save sheet on the Call.md window; from Help ▸ and the ⋮ list, no dialog: the zip is in Downloads and the controls say so. Each time Finder shows the zip: README.txt, report.json, logs/. No API key, token, email or meeting name inside |
| F10 | Open Settings › AI & summaries and Settings › Calendar & reminders signed in and signed out. Try the faded logos and Summary | Default AI app shows Claude and ChatGPT or a sign-in prompt. Chat with the meeting, Summary after each call and Upcoming meetings show their engine switches. A missing or signed-out Codex turns chat off or falls back for summary. Hover and focus show the fix. The focus field grows as you type and hides when Summary is off |
| F11 | Use a fresh profile and an isolated analytics receiver. Launch twice, switch off Settings › Account & about › Share usage data and restart. Repeat with a fresh profile and `CALL_MD_ANALYTICS=0` | One install and two opens before opt-out. The queue and install ID are cleared on opt-out. The preference stays off after restart. No sends after opt-out or with the environment switch set |
| F12 | Under Settings › AI & summaries › Default AI app, choose different App or Web settings for Claude and ChatGPT with both installed. Ask the other assistant once from the menu, then reopen Settings | Each choice persists. The ring stays on the default. Check under ⋯ asks for recent processed calls without an email. With ChatGPT selected, verify the unsent draft on Web and in a compatible app, without changing the clipboard. On a manual fallback, verify the copied prompt before pasting with ⌘V. Completing setup restores the logo to full contrast |

## G. Update from a previous version

| # | Do | Expect |
|---|---|---|
| G1 | With an earlier version running and idle: `claude plugin marketplace update call-md`, `claude plugin update call-md@call-md`, start a new session | The recorder restarts on the new version within a few seconds; the controls show; `~/Applications/Call.md.app` exists. No macOS message that Terminal or Claude "was prevented from modifying apps" |
| G6 | Same update, but while recording | The recording is not interrupted. The recorder moves to the new version the next time a session starts or a Call.md command runs after the recording ends |
| G7 | After the update, Quit & Reopen from a permission prompt | Call.md reopens on the new version, from `~/Applications` |
| G9 | On a Mac with 0.5.1 and meetings from the last few days whose review page never showed Listen to the recording, update to 0.5.2 and start a session | Each of those pages says "Preparing the recording" again and, within a few minutes, shows Listen to the recording. A meeting older than a week stays as it was |
| G11 | After G1, sign in again if the controls ask, and record once. Then quit Call.md from its menu and record again | The keychain asks nothing at any point. The second recording starts with no prompt of any kind: no permission dialog, no keychain dialog, and the other side is transcribed |
| G12 | After G11, force a rebuild: in the data folder's `app.json` set `built.version` to 5, then start a new session and record | The app is rebuilt (its modification time changes) and macOS asks for nothing: Microphone and Screen & System Audio Recording keep their answers, the keychain is not asked, and you are still signed in. This is what every later update does |
| G13 | On a Mac signed in with a version that kept the sign-in with the keychain (2.0.4 or earlier): lock the login keychain (`security lock-keychain`), update, and open Call.md | No keychain dialog, at launch or later. The controls say "Sign in again. Call.md could not read the sign-in it saved on this computer." once. After signing in, the data folder has `auth.enc` and `credentials.key`, both `-rw-------`; quit and open Call.md again: still signed in, and still no keychain dialog |
| G14 | In a separate test login, use the published 2.0.5 app to record the screen, then take the signed standalone update directly to 2.0.7 | If macOS requests access, allow it and reopen. Make a short recording, stop, play it and check that it shows the test window. Quit and reopen again. The permission card stays closed and the grant still works |
| G15 | In a separate test login where the 2.0.5 to 2.0.6 update left Call.md enabled in Settings but denied screen permission, take the signed update to 2.0.7 | Allow screen permission when prompted. If the enabled row still blocks recording, the card explains how to remove it and add the installed app. Follow the card, reopen and repeat G14's recording and relaunch checks |
| G16 | With working screen permission on 2.0.6, take the signed update to 2.0.7 | Call.md keeps the grant. Repeat G14's recording and relaunch checks without changing permissions |

## H. Claude sessions

| # | Do | Expect |
|---|---|---|
| H1 | In a project folder, ask Claude "record this call" | Recording starts; Claude says so in a few lines and reminds you to tell the others on the call; transcript lines arrive in that session about once a minute |
| H2 | While it records, open a second Claude Code session in the parent folder | That session gets no transcript lines |
| H3 | In the first session, ask Claude to stop following the meeting | No more lines arrive there; the recording carries on |
| H4 | Stop the recording with the square button | Only the session that started it offers a recap, once, and writes it only after you say yes |
| H5 | With one Claude Code session open, start a recording with the round button | That session says it is following, because it is the only session open |
| H6 | Close every session, then open a new one five minutes into a recording started with the round button | One line with how many lines were said so far, then only new lines |
| H7 | Turn Meeting reminders off in Settings, then start a new session | Claude does not read the calendar |
| H8 | Quit Call.md from its menu, ask Claude to pause, then ask it to share the last recording | Pause: Claude says nothing is recording, and Call.md stays closed. Share: Call.md opens again and Claude gives the link |
| H9 | With a Google or Outlook calendar connector connected in Claude and a test event that has a meeting link, let the reminder record it (or ask Claude to record it). Say yes when Claude offers the note, then open the event | Claude asks once, in one line, before changing anything, and Claude Code asks to allow the calendar tool call (unless that tool was allowed before). The event's description ends with "This call is recorded with Call.md for notes." Nothing else in the event changed: title, time, guests, location and the rest of the description. Record the same event again and say yes: Claude says the line is already there and changes nothing. With no calendar connector, Claude says nothing about it |
| H10 | Set "Note in calendar invites" to Never in Settings, then record a calendar meeting from Claude | Claude does not offer the note. Set it back to Ask each time, record again, and say no: the event is unchanged and Claude does not ask again for that meeting |

## I. Uninstall

| # | Do | Expect |
|---|---|---|
| I1 | Quit Call.md, then `claude plugin uninstall call-md` | The data folder is gone; `~/Call.md` with your meetings and `~/Applications/Call.md.app` stay |
| I2 | Open Call.md from Spotlight or Applications | A message: "Call.md was removed from Claude Code. Reinstall the plugin to use it." Then it quits |
| I3 | Follow the README's Uninstall section | The app, the meetings, Electron's download cache, the permission entries and the keychain item an earlier version left can all be removed as it says |

## J. Recording a window

Recording the screen is on in 2.0 (`window_recording` in `recorder/lib/release.json`), with the pinned capture program, which records displays and windows. A recording records the main display unless a window or Audio Only is chosen (Settings, Recording, Capture).

The capture program comes with the SDK and is checked by its checksum; nothing is copied in by hand.

| # | Do | Expect |
|---|---|---|
| J1 | Look at the floating controls before recording, then open Settings, Recording | A screen button next to the microphone and speaker, showing Display 1. Settings has Capture (Main display or Audio only) and Video quality. Choose a window on the bar |
| J2 | Open the call window, then click the screen button, and choose the Window tab | macOS may ask for Screen & System Audio Recording. The chooser opens at once on the display tab. A window lists call windows first, marked Call, then the others grouped by app; the Call.md controls are not listed. The meeting app keeps keyboard focus when the chooser opens. The screen button or × closes it. Click search, type, then press Esc to close. The bar stays visible throughout. Choose two displays in succession, reactivate the meeting app after each choice and check that the first click on the microphone works. Repeat with Audio only and on each display |
| J3 | Click the call window's row (one click, no button), then click the round button | The icon turns on ("Records the <App> window when you start"); recording starts with no picker, and the tooltip says "Recording the <App> window" |
| J4 | Cover the window with another one for 20 seconds. Then minimize it for 20 seconds and bring it back. Then hide its app with Cmd-H and bring it back | Covered: still recorded as it is. Minimized or hidden: the controls say the recording shows a gray card, and the icon dims. Back: "<App> is back.", and the icon is bright again |
| J5 | Close the call window (or leave the call so it closes) | "The <App> window closed." With a capture build that can switch windows the video shows the gray card and the controls offer Pick another window and Keep audio only; without it, "Audio keeps recording." Either way the timer and the audio carry on, and pause and resume still work. Leave the question unanswered: after 30 seconds it goes, as Keep audio only, and the screen button shows slashed |
| J6 | Stop, and watch the recording on the call's page once it is ready | The embedded player shows the window with the audio, and a gray card where it was minimized or hidden; the tape marks those stretches. The screen button shows the main display again |
| J7 | Ask Claude to record with a window (`start --window`) | The picker opens on the controls, and the app picked last time is selected |
| J8 | Pick a window with the screen icon, close that window, then click the round button | The picker opens: "That window is gone. Choose it again, or record audio only." |
| J9 | During a recording with a window, quit the VideoDB capture process in Activity Monitor | The recording carries on, and the same window comes back by itself: "The capture stopped for a moment and is running again, with the <App> window. A few seconds may be missing." Nobody is asked |
| J10 | Resize the window, move it to another display and to another Space, then sleep and wake the Mac | The window is still recorded (it keeps its shape inside the video); note anything else |
| J11 | Open the meeting's folder in `~/Call.md` and run `status --json` from Claude | No window title anywhere; info.json has app names only (`screen.apps`) |
| J12 | With Call.md 0.5.0's capture program, record once, then ask Claude to record with a window | No screen icon after the first recording. The second says "This recorder can't record a window yet. Audio only."; Settings says so too |
| J13 | With a capture build that can switch windows, record with the icon off, click the icon during the call and pick the call window, then switch to another window, then choose Stop recording the screen | The video is a gray card until the pick, then that window, then the other one, all in one recording; Stop recording the screen returns it to the gray card (not a frozen picture), and picking a window again turns it back on. The review says Watch and marks where the window changed; info.json lists both apps |
| J14 | With a capture build that can switch windows, pause, pick another window while paused, wait 20 seconds, then resume | Nothing of that window is recorded while paused; it records after Resume |
| J15 | With a capture build that can switch windows, open two Chrome windows on the same page (the same title), record one of them, then quit the capture process in Activity Monitor | After the restart the controls ask "Call.md could not tell which Google Chrome window to record. Pick one, or keep audio only." (no guess), and Pick a window records the one you pick |

## K. The tools (local MCP server)

| # | Do | Expect |
|---|---|---|
| K1 | In Claude Code, run `/mcp` | The Call.md server is listed as connected, with its tools (`start_recording`, `read_transcript` and the rest) |
| K2 | In Claude Code, with two sessions open, ask one to call the `start_recording` tool directly, then stop with the square button | Recording starts. Note whether that session says it follows the meeting and gets transcript lines: it does only if Claude Code names the session folder to the server |
| K3 | In a Cowork session that runs on this Mac, with the plugin added and Call.md never installed here, ask Claude to record this call | Claude uses the Call.md tools, not a shell command. The first setup installs the recorder on the Mac (a few minutes), the sign-in page opens, and recording starts. Note how Claude asks to approve each tool |
| K4 | In the same session, ask "what did they just say?", then ask Claude to stop | The last lines come back through `read_transcript`; the recording stops and is saved in `~/Call.md` |
| K5 | On a Mac where Node.js is installed with nvm or Homebrew only, open the desktop app from the Dock (not from a terminal) and check the Call.md tools | The tools are there. If the app could not find `node`, write down what it shows |
| K6 | With the plugin in Claude Code and in Cowork on the same Mac, record once from each, then open Call.md Settings | One Call.md.app, one sign-in, and both recordings in `~/Call.md`. Write down any second sign-in, a second set of permission prompts, or an app that is rebuilt each time |

## L. The standalone app

| # | Do | Expect |
|---|---|---|
| L1 | On an Apple silicon Mac, run `node scripts/build-standalone.mjs --out dist` | It ends with "Built .../Call.md-<version>-mac-arm64.zip", its size and checksum. Write down the size and how long it took |
| L2 | The same on an Intel Mac, into the same `dist` folder. Then unzip one build and run `codesign --verify --verbose Call.md.app`, `codesign -dr - Call.md.app`, `spctl -a -vv Call.md.app` and `xcrun stapler validate Call.md.app` | The signature is valid. Built with the Developer ID: the designated requirement is `identifier "com.videodb.call-md" and anchor apple generic and … certificate leaf[subject.OU] = "24AGXWZ3H4"`, `spctl` says `source=Notarized Developer ID`, the ticket is stapled, and `codesign -dv` on `Contents/Resources/app/runtime/node_modules/videodb/bin/VideoDBCapture.app` shows `TeamIdentifier=24AGXWZ3H4`, not adhoc. Built without it: `identifier "com.videodb.call-md"` alone |
| L3 | On a Mac that never had Call.md, download the disk image in a browser, open it, drag Call.md to Applications and open it | The controls appear and the menu bar has the Call.md icon. macOS shows no "cannot be opened", "damaged" or Open Anyway step, only the usual "downloaded from the Internet" question |
| L4 | Press the record button, allow the Microphone and Screen & System Audio Recording when asked, sign in, record two minutes of a call, turn on the screen icon and pick a window, then stop | Both prompts name Call.md. Both sides are transcribed live, the window is in the recording, and the meeting is in `~/Call.md` |
| L5 | Build again with a higher version, quit Call.md, drag the new one from its disk image over the installed app, open it, then record | macOS asks for no permission again, and the sign-in and settings are kept |
| L7 | With the app installed and the plugin, start a new Claude Code session and ask for the Call.md doctor | The session note says the recorder runs from the Call.md app. The doctor shows the app, its version, a fixed identity and a running recorder, and no install |
| L8 | In that session, ask Claude to record, speak for a minute, ask what was said, then stop and ask for a recap | Everything works as with the plugin's own recorder, the live transcript reaches the session, and `~/.claude/plugins/data/call-md-*` gets no `runtimes` folder |

## M. Ask about this call in the Call.md app

M4 and M5, like E10 and E11, follow Call.md's own mixed recording, which is made only with a capture program that records no file. With the pinned capture build on a Mac the recording is a video in the account as soon as it is ready (section O), so there M3 is the one to run.

| # | Do | Expect |
|---|---|---|
| M1 | With the Claude desktop app installed and App selected, record a two-minute call, stop, and in the Call.md window choose Ask Claude (a paid Claude plan) | The browser asks to open Claude. Claude opens a new session and asks you to confirm the meeting's folder. The question is typed in and not sent. Send it: Claude reads `transcript.md` and gives decisions, owners and next steps |
| M2 | Without the Claude desktop app, open the call in the app before and after the video is ready | No folder link. Once the video is ready, Ask Claude opens a web chat about that video |
| M2a | With Claude set to Web and VideoDB connected in Claude, once the recording is a video (ChatGPT shows in the row), click Ask Claude | Claude opens a new chat, not Cowork, with the question typed in naming the video; sent, VideoDB reads its transcript and answers |
| M3 | Record a call (no window is needed since 2.0.0: wait for ChatGPT to appear in the row, see M4). In Call.md click Ask ChatGPT, once with the VideoDB app connected in ChatGPT and once in a browser profile without it | The row shows Claude and ChatGPT. Connected: ChatGPT reads the recording's transcript through VideoDB and answers. Not connected: it says to add VideoDB and gives the link `https://chatgpt.com/plugins/videodb`. Write down whether ChatGPT sent the question by itself or waited |
| M4 | Record a five-minute call without a window. Stop, and keep the review page open | The recording link is ready first. One or two minutes later ChatGPT appears in the "Ask about this call" row by itself. In console.videodb.io, the "call.md Recordings" collection has one new video named after the meeting, and it plays with both sides. `info.json` has `export.video_id` and `export.save.status` "done". Write down how long the saving took |
| M5 | Record again, and quit Call.md as soon as the recording link is ready. Open it again a few minutes later | The video is saved after the second launch, and the collection has one video for that meeting, not two. `recorder.log` says "the recording is saved as a video" once |

## N. The release switches

| # | Do | Expect |
|---|---|---|
| N1 | Install Call.md with `window_recording` off and no pinned capture program. Look at the controls, the menu bar menu and Settings, then record a two-minute call | No screen icon and no window entries in the menus. Settings has no row about recording a window. The first permission prompt for Screen & System Audio Recording says "Call.md uses this to record computer audio. It does not record your screen." The recording is audio only, and the review page says Listen |
| N2 | In a copy of the plugin, pin a capture build that records windows (`capture` in `recorder/lib/release.json`: its version and the sha256 of each Mac download) and set `window_recording` to `true`. Install from that copy on a Mac that has Call.md already | A new runtime is installed beside the old one, the download passes its checksum, and the recorder restarts on it once nothing is recording. The screen icon shows. `Call.md status` names the pinned capture version. Then run section J |

## O. The recording as a file from this Mac

For a build on VideoDB's production servers (`"servers": null` in `recorder/lib/release.json`), with the SDK `videodb` and the capture program that `recorder/package.json` and `release.json` name. Test the app by itself, built from the release's code and installed with its installer, without a Call.md plugin. Sign in with VideoDB on the Connect card. The app never says "Test build"; Help ▸ Export Diagnostics writes the versions into `report.json`. `Call.md status` in O1 is for a Mac that has the plugin too.

| # | Do | Expect |
|---|---|---|
| O1 | Record a three-minute call with the screen icon off. Speak, and play something as "Them". Once, talk for a minute without a pause. Stop | During the call the live transcript shows "You" and "Them" a few seconds after the words, and the coach shows its tip after about 45 seconds of talking without a pause: everything live works as with the old capture program. After Stop the call's page opens. The player's place says "Processing the recording" (with a percentage on a slow line, and the time left when there is an estimate), then the player takes its place by itself, within a few minutes. The recording plays both sides. The menu shows one line, "Processing the last recording…", while it lasts. `Call.md status` has a "Recording file:" line that says processing meanwhile |
| O2 | Record a call with a window: pick a window before you start, switch to another window after a minute, then choose Stop recording the screen for a while, then pick a window again | The recording on the call's page and shows the first window, the second, the gray card, then the last window, in step with the audio |
| O3 | Record two minutes, stop, quit Call.md from the menu within five seconds, then force it to quit (Activity Monitor) before it closes by itself. Wait a minute, then open Call.md again and do nothing | No recording starts. Recent Calls ▸ shows the call as "<title> · Processing", and within a few minutes of the second launch it is ready. No permission prompt appears |
| O4 | Record five minutes, stop, and turn Wi-Fi off while the page says "Processing". Wait two minutes, turn it on again | The page and the menu say "Waiting for a connection". The recording is ready after the network is back. Nothing has to be clicked |
| O5 | Record a call of an hour or more, with a window for part of it | The recording is whole. Write down how long processing took, and the length of the video against the meeting's length |
| O6 | During a call, end the capture program in Activity Monitor (the process named `capture`) | The controls say the capture stopped for a moment and is running again, and the call goes on. After Stop, one recording is ready. Write down what it holds: the part before the kill, the part after, or both |
| O7 | In a ten-minute call, say a word you will recognise at about minute 2 and minute 8, and pause the recording for a minute in between. Afterwards find both words in the transcript and play the recording at those times. Then ask Claude for a clip of the second one | Both words are at their transcript times in the recording (a second or two either way), and the clip shows that moment |
| O8 | Start a recording in another VideoDB recorder (Record.md, or Pair Programmer), then start one in Call.md | Call.md names the app ("Record.md is using the VideoDB recorder. Quit Record.md, then record.") or says "Another VideoDB recorder is already using the microphone" and what to quit. Nothing hangs, and the other app's recording is not disturbed. Then stop the other one, and check that its recording is still ready in that app after Call.md was used |
| O9 | Install and record on an Intel Mac | Export Diagnostics names the capture version pinned in `recorder/lib/release.json`, and O1 passes |
| O10 | After a recording is ready, look into `~/Library/Application Support/videodb-recorder/recordings` | No video file is left for that meeting. A small record of it may stay for a week |
| O11 | Start a new recording within ten seconds of stopping the last one | If the last one is still being finished, Call.md says "The last recording is still being saved. Try again in a few seconds." A few seconds later it starts. Both recordings become ready |
| O12 | Sign out while a recording is processing, then sign in again | Nothing is lost. The recording is ready after signing in |

## P. VideoDB in Claude and ChatGPT

Call.md has no plugin of its own. To work with recordings in Claude or ChatGPT, people connect VideoDB there, with the account they are signed in with in Call.md.

| # | Do | Expect |
|---|---|---|
| P1 | On a fresh install, sign in, allow permissions, click Skip, then sign out and back in. Record a call | Connect your AI app offers Claude and ChatGPT side by side with the recommendation in ⓘ. Skip goes to Ready. Signing in again skips the choice. The Saved card has Ask Claude beside Open |
| P2 | Open the menu bar menu and the right-click menu on the controls, signed in and signed out, idle and while recording | Signed out, neither names Claude, ChatGPT or other apps. Until one is chosen, both start with Connect Claude and Connect ChatGPT with their logos; after, "Ask Claude" or "Ask ChatGPT" both before and during recording |
| P3 | While signed in, choose each Connect item and click Open on its card | In a release: the browser opens VideoDB in Claude's directory, or VideoDB in ChatGPT, and the controls say to connect it with the account used in Call.md. A development run on the development servers (`CALL_MD_DEV=1 CALL_MD_SERVERS=dev` with a servers file): Claude copies those servers' connector address, says so, and opens Claude's connectors page; ChatGPT says that VideoDB in ChatGPT does not read those servers |
| P4 | Click Ask Claude on that Saved card | The connect card: Ask about this call in Claude, three steps (Open, your email, I've done it), "Use the same Claude account as your Claude app.", Not now and the small print. Open opens VideoDB in Claude's directory in the browser; connect it there, then I've done it: Try it asks about the call |
| P5 | On another fresh install with neither app (or both), sign in, start recording and click Ask on the full bar before stopping | The connect card asks Claude or ChatGPT first, with the recommendation in ⓘ. Without the Claude app it says once "Claude works best in its app. Get Claude" |
| P6 | Start a recording while the connect card shows | The card goes away for the call |
| P7 | Check Recent Calls with five calls, with and without a confirmed page on the last call. Choose Copy Last Call Link and open the link signed out. Then choose Share on the page in VideoDB, allow anyone with the link and try again. | Copy Last Call Link appears just before All Calls in both cases. It always targets the newest call. A new page is private until shared. |
| P9 | Menu bar: Assistants ▸ Copy MCP Address, then paste somewhere. In a release also click Set Up Other Apps (opens videodb.io/agents). Then right-click the controls | The address is on the clipboard (`https://mcp.videodb.io/mcp`, or the development servers' connector in a development run on those), and one notification says it is copied. The floating controls and their right-click menu show nothing about it |
| P10 | With a release build, on a Mac with the Claude app, one with both apps and one with neither: Sign Out, then click Sign in with VideoDB on the Connect card and approve it in the browser | The card says to finish in the browser and moves on by itself once you approve. Call.md comes to the front and the browser tab opens the Call.md welcome page in the VideoDB console, whichever apps are installed |
| P11 | Open the local sign-in error page and a call's page in Safari and in Chrome, with the Mac in light and in dark appearance. Print the review page | Both are in the VideoDB theme: white paper (night grey in dark), black type, one orange, square buttons in small capitals. On the review page "You" is orange and "Them" grey in every chart, the coach's take is the one dark band, nothing overlaps at a narrow window, and the page prints on white |
| P8 | In Claude, connect VideoDB with the same account. In a new chat ask: "Find my last Call.md meeting and tell me what was decided". In a release, do the same in ChatGPT | The assistant finds the recording in the collection "call.md Recordings" and answers from it |
