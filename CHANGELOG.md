# Changelog

The standalone app updates itself from 2.0.5 onwards. For earlier versions, install the latest [download](README.md#download) by hand.

## 2.2.1

- Mute and Pause stop recording even when a call file is busy.
- Calls no longer stay in processing when another call's recording file is damaged.
- Updates install even when a call is stuck in processing.
- Late summaries and coach insights stay with the call they came from.
- Transcripts no longer start with words from the middle of the call.
- Clicks and clips in a paused call land on the right moment.
- Your meeting index keeps earlier calls when its file is briefly unavailable.
- Codex starts in read-only mode for everything Call.md asks it.
- Codex summaries and meetings run without your Codex hooks and memories.
- Automatic recording now catches calls that start right after another ends.
- Shared call pages stay complete when another program has a call's file open.
- **Windows:** The first screen recording after an install or update no longer fails to start.
- **Windows:** Call.md tells you when picture and sound aren't being recorded.
- **Windows:** The plugin installs when your user name has accented or non-Latin letters.
- **Windows:** The plugin sets up without the Microsoft Visual C++ Redistributable.
- **Windows:** Call.md asks you to restart ChatGPT yourself.
- Reopening Call.md while it quits cancels the restart you had queued.
- Turning off Claude also removes its local extension copy.
- Settings hides Check for updates when updates are unavailable.
- Ask no longer repeats the sharing countdown to screen readers every minute.
- Long email addresses no longer widen the sidebar.
- The speaker button's tooltip is shorter.

## 2.2.0

- Call.md warns of low battery, then stops and saves at 5% or less.
- ChatGPT and Codex can read a call you allow, for 15 minutes.
- The Claude app can read a call you allow, for 15 minutes.
- **Mac:** Move to Applications now quits and reopens Call.md from Applications at once.
- Recognize detected calls by app icon and dismiss the card without hovering.
- Call.md records while another VideoDB recorder, like Record.md, is running.
- **Mac, Windows, X11 and XWayland:** The transcript pop-out stays on top without taking focus.
- A processing call no longer shows a stuck “100%” while it finishes.
- Settings search now announces the result count once to screen readers.
- Slow recordings stay processing instead of being marked failed too early.
- Stopping a recording while it is starting now cancels it right away.
- Starting on a disk Call.md can't save to now says to check the disk.
- Choose one language for new summaries, even when speakers switch languages.
- A window recording that can't see the window now says what to do.
- Rename calls and copy page links from the Calls list.
- Switch themes and see your next meeting above calls grouped by day.
- See your current recording and each call’s status in the Calls list.
- Dictation tools such as Offrun no longer show up as meetings.
- A wave follows live speech, and call lengths and times line up.
- Track update progress in the sidebar and restart after your call finishes processing.
- ChatGPT and Codex stay connected to the copy of Call.md you chose.
- Call.md tells you when ChatGPT needs a restart after connecting.
- Conductor’s dictation no longer shows up as a meeting.

## 2.1.2

- **Ask on a call's page.** Changing the chat engine or the default AI app in Settings clears any unsent question, so pressing Enter cannot send it to a different assistant.
- **Ask on a call's page.** With no default AI app chosen, the Ask switcher shows the Ask sparkle and “AI app” instead of Claude, so it no longer suggests a choice you haven't made.
- **Meeting detected** shows only its title and **Record**. The line naming the app and the microphone or camera is gone, and a screen reader still hears it.
- **A summary cut short by Quit or a crash is written when Call.md opens again.** The call page no longer stays on "Call.md closed before the summary finished" with the overview not written. Call.md finishes the summary and coach insights quietly in the background, once.
- **The × on a Saved card** is white on its dark badge in the light theme too, so it stays readable when you point at the card.
- **Search in Settings.** Screen readers now hear how many results a search found, or that no settings match, once you stop typing. Nothing changes on screen.
- **Shrink controls.** The ⋮ item and the shortcut in Settings › Shortcuts now say **Shrink**, like **Shrink while recording**. Searching Settings for "minimise" still finds them. For recorders started from the plugin, the Windows Start Menu shortcut now says “meeting workflow for Claude”.
- **Transcripts** now include the first seconds of a call, said before the live transcript started.

## 2.1.1

- **A new Settings.** Preferences sit in eight sections in a sidebar, named for what you change. Seven rows have clearer names, and each row has one action. **Upcoming meetings** shows its status on one line, with **Set up again** in the **⋯** menu. **Version**, **Updates** and **Update when quitting** each have their own row, and shortcuts show as key caps.
- **Search Settings.** Type in the sidebar search to filter every section. Matching labels are highlighted, and matching Advanced rows appear in place. Press **Esc** or **Clear search** to show everything again.
- **A calmer call page.** **Share**, **Open in VideoDB** and **⋯** sit in the call header beside the title. One status line shows while the summary and coach insights are written, and the player shows the recording's progress. Pinned moments sit under the recording, **Who spoke** is one section, and **Ask** is one field for your AI app and **Chat with the meeting**.
- **Ask on a call's page.** Signing out or turning off **Chat with the meeting** clears an unsent question when Ask switches assistant, so Enter cannot send it to a different one.
- **One look for Settings and the Call.md window**, with heavier type and bold icons. On screens that are not Retina, headings, tabs and small labels are a little lighter.
- **The same icons everywhere.** Setup, the pop-out, banners, alerts and menus use the bar's Phosphor icons. Ask and the during-call banner use a sparkle instead of a robot.
- **Recording controls.** Bar icons have bolder outlines on displays below 150% scale. Moving the bar between displays updates the icons without changing the size of the controls.
- **The shrunk bar's wave.** It moves when either unmuted side speaks, breathes slowly in silence and stays still while paused or with Reduce Motion on. Its bars stay sharp at every display scale.
- **Calendar reminders and Coming up** stay in place when a calendar check fails briefly and through the first five minutes of a meeting.
- **Meeting detection** ignores screen recorders and voice assistants that use the microphone.
- **Call names.** A recording and its video in VideoDB get the same name, and a name that does not apply the first time is applied again.
- **Check** in Settings › Assistants and **Try it** during setup now ask for recent processed calls without sharing your email or listing raw captures a second time.
- **ChatGPT** opens Check and recent call lists as drafts on supported desktops. Review the prompt before sending it. If Call.md copies it instead, paste it in ChatGPT.
- **All Calls** now appears at the end of Recent Calls when you right-click the recording controls.
- **Copying a call page link checks the page again.** Two copies at once can no longer make two replacement pages. If the page or account changes while you copy, Call.md leaves your clipboard alone.
- **Ubuntu.** Installing or reinstalling the package repairs the folder permissions that could keep Call.md from starting after an update.
- **Ubuntu.** The recording controls stay above other windows on the default Wayland desktop.

## 2.1.0

- **Calls and Settings on Linux X11** keep the keyboard in the app you switched to while the window was opening. Bringing the window forward again requests focus immediately.
- **Settings opens faster.** Tabs and labels appear immediately, and cards stay in place as your preferences load. Returning to Settings refreshes the values.

- **Settings.** Recording no longer has a separate window explanation. On Linux, Screen shows **Audio only**. About no longer lists the meetings folder. In Calls, choose **Show files** from a call’s menu to open its folder.

- **Hindi and English together.** The app includes a Devanagari font for mixed-language summaries and transcripts. Shared pages use local fonts for Indic scripts.
- **Windows taskbar.** Calls keeps the same taskbar icon while you record or pause. Right-click to record, open Settings or quit.
- **Recording controls.** The spinner stays centred on the button as a recording starts and saves.

- **Recording controls.** The bar uses Phosphor icons, including a monitor for displays and a window for single-window capture. The chooser uses the same window icon and a speaker for Audio only. On the bar, Audio only shows a slashed monitor both before and during a call.
- **The ⋮ menu.** Recent calls opens beside the menu when the display has room for both columns. Hover over an assistant choice or its during-call switch for an explanation. Settings keeps its ⓘ buttons. On Mac the Help submenu uses text only.

- **Copy last call link** in Recent calls always targets the newest call. Page removal is no longer in the menus. The separate **Copy page link** in Calls still appears only for page recovery.

- **Shorter menu and Settings names.** Hover over ⓘ or focus it for an explanation. Current values stay visible beside their controls.

- **Calls explains when only the video stopped early.** The note under the player says “The video stopped partway. The audio runs to the end.”
- **Windows recordings keep their audio and video** when the video format changes mid-recording (recorder 0.3.9).
- **Clips and automatic titles stay with the recording account.** If you switch accounts, sign back in with the account that recorded the call to make a clip. The call keeps its original title if naming was still in progress.
- **Call pages without an in-page player link to the recording.** When a recording can't play on its page in VideoDB, the page shows **Watch the recording** (or **Listen to the recording**). Where VideoDB doesn't let the page open a new tab, choosing it shows the player link under the button, already selected: copy it into a new tab to watch.
- **The call page's section tabs show when there are more.** On a narrow screen, the row of tabs under the recording fades at the edge where more tabs are hidden, and the tab you're reading moves clear of the fade. Swipe the row to see the rest.
- **Recordings stay with the account that made them.** If you switch accounts while a call is processing, sign back in to the original account to continue. A busy disk no longer makes Call.md spend credits twice on the same work.
- **Choosing a screen on Mac no longer interrupts processing.** The chooser shows its last list of windows and displays and refreshes when the recording is ready.
- **New call pages start private.** The page Call.md creates at Stop is now visible only to you. To open it up, choose **Share** on the page in VideoDB and add viewers by email or allow anyone with the link. Copying the link doesn't change who can open it. As the transcript, recording and summary arrive, the same page updates without changing its access, and an open page shows the newer version by itself. Pages made by earlier versions keep the access they had.
- **A smaller, calmer floating bar.** The bar is shorter, with rounder shapes and softer colours, and the time and Stop are now one button: click the time to stop. Minimising reveals the bar from the time and folds it back the same way.
- **Recent calls keeps the ⋮ menu in place.** The menu keeps its height and scroll position. On short screens you can scroll to reach every action.
- **Choose a display on Windows.** Before recording, click the screen button on the floating bar to choose a connected display or Audio only. During the call, the same button pauses and resumes the display while audio keeps recording.
- **The bar shrinks by default.** A moment into each recording, the bar shrinks to ■ time. It waits while you use the controls, point at the transcript or have a menu, picker or card open. This also applies after upgrading. The live transcript stays attached when the bar shrinks or expands. A transcript you pop out stays separate. Turn off Minimise while recording in Settings › General to keep it full.
- **Cards line up with the bar.** The inline transcript and cards match the full controls and keep their width when you peek or hover over the screen icon. Short bars give the text a little extra room.
- **Your calendar in Calls.** Coming up, at the top of Calls, shows your next meetings with who's invited. Join and record from the row when your reminder is due, or two minutes before the meeting if reminders are off. Call.md also checks your calendar before each meeting, and when you open the window or a recording ends if the last successful check was at least 15 minutes ago. ↻ asks for a check now. With no calendar connected, choose Set up.
- **A cleaner Windows setup.** Call.md installs in one step, with its own icon and progress, and opens when it's done. If Call.md is open, setup asks you to quit or offers to close it for you. It never closes Call.md while you record.
- **A roomier Call.md window.** It opens at 1344 × 880, or smaller on smaller screens, leaving a margin around it where space allows.
- **The Call.md window opens on the screen you're using.** With more than one display, it opens centred on the display your pointer is on, sized to fit it, instead of sometimes opening oversized on another screen. On Linux under Wayland, the desktop chooses where it opens.
- **Quit waits for your recordings.** The bar hides while processing continues. Call.md waits for recordings to appear on their call pages before closing, for up to 30 minutes. If a recording cannot be processed, Call.md stays open. If only the page needs attention, Call.md lets you know and closes. If Call.md couldn’t confirm the page was created, choose **Copy page link** from that call’s ⋯ menu in Calls.
- **A missing call page can be replaced.** If a call's page is gone and still missing the next time you open Call.md, choose **Copy page link** in that call's ⋯ menu in Calls to make a new private page and copy its link. Pages you took down stay down.
- **The stop countdown ticks.** When the bar says a recording stops in a set time, that time now counts down every second instead of standing still, and holds while you pause.
- **A quieter meeting reminder.** The reminder card no longer shows a countdown beside the title. It appears shortly before the meeting, and its time range says when. Reminder cards receive no invitee names.
- **Windows call cards go away after you point at them.** The card that offers to record a call, or to stop after one ends, stays while the pointer is on it, then goes away as usual once you move away. Clicks in the clear space around the card reach the window underneath from the moment it appears.
- **Summaries name the meeting.** For a call recorded from a calendar meeting, the summary gets the meeting's title, never who was invited.
- **The pop-out transcript is a resizable window.** It fills the right side of the display and remembers its last size and position. The new 400 × 440 DIP minimum leaves room for three short turns and the controls, and adapts to smaller screens. On Windows, reopening the transcript keeps its content size at fractional display scales. On X11, clicking Pop out brings it forward without taking keyboard focus. Other windows can cover it.
- **A quicker peek.** Resting the pointer on the minimised bar now opens the full bar after a quarter second instead of more than half a second. Moving across the bar still never opens it.
- **Silence no longer stops a recording by default.** By default, five quiet minutes prompt “Meeting over?” An optional timer in Settings › Recording starts only after Call.md also detects the end of a recognized call, and sound returning cancels it. If you used the old 2-minute timer, select it again; other timer choices stay as they were.
- **Recording ends are based on audio, not the transcript.** Call.md decides a meeting may be over from the audio it records and the call app's microphone use, never from the transcript.
- **Summaries generate when the draft has Windows line endings.** If summary.md was saved by an editor with Windows line endings, the automatic summary now still writes it, and any notes you added below the draft are kept.
- **Check the recording source on Windows.** Before recording, hover over the screen button. The hint shows the display number or says “Screen off” for audio only. Click the button to change the source.
- **Calls stays on the Windows taskbar.** Closing the Calls window minimises it. Recording and pausing leave the icon unchanged, with no red dot. Right-click for the jump list. **Stop Recording** replaces **New Recording** while recording or paused. **Settings** and **Quit Call.md** stay available.
- **The pop-out transcript behaves like a regular window.** Drag it next to the bar without changing its size. Calls, Settings and other apps can cover it. Switching apps no longer brings the transcript back to the front.
- **Every Settings tab fits on small screens.** When the window is very narrow, the tabs show their icons, and the open tab keeps its name.
- **No empty divider in Settings.** The Default AI app card no longer starts with a stray line when no apps are listed.
- **Call pages no longer list who was invited.** Viewers still see the title, recording, transcript, summary and coach's take, but not the meeting's invitees. They stay in the Call.md window. Speaker names from the transcript are unchanged.
- **The ⋯ menu in Connect opens again after you close it.** Choose **Connect again** without leaving the page.
- **Windows floating controls take the first click.** Record, Stop, ⋮ and the buttons on the bar's cards work on the first click, even right after you hide and show the controls, and you can drag the bar. Clicks around the controls still reach the window behind.
- **The floating bar responds to the first click on Linux with X11.** Record, Stop and ⋮ work on the first click, and clicks around the bar still reach the app behind it.
- **Minimise the bar takes effect mid-call.** Turning on Minimise while recording during a recording now shrinks the bar to the pill at once, and turning it off brings the full bar back.
- **Dictation no longer looks like a call.** Wispr Flow and other recognized voice input apps no longer trigger a recording offer or stop a call when dictation ends.
- **Meeting setup shows when Continue is ready.** In the Upcoming meetings setup, Continue stays faded until you choose Claude Code or Codex.
- **Required updates try again.** If an intermediate version fails to install twice, Call.md waits four hours and tries it again on the next check. If your Mac is already stuck on 2.0.8 or earlier, install the latest [download](README.md#download) by hand.
- **Safer dependencies.** Call.md now uses `tar` 8.1.8 and `ws` 8.23.2, which fix published security advisories in the versions it used before.
- **Linux startup fixed.** If Call.md won’t open on Ubuntu after installing or updating to 2.0.10, remove the package first. Installing 2.1.0 over it can leave the old folder permissions in place. Follow both steps even if you already tried that upgrade.

  1. Remove the installed package with `sudo apt remove call-md`. Your settings are kept.
  2. [Download the latest Ubuntu package (.deb)](https://artifacts.videodb.io/call.md/v2.1.0/call.md-2.1.0-linux-x64.deb). In the folder containing the download, run `sudo apt install ./call.md-2.1.0-linux-x64.deb`.

## 2.0.10

- **Every call gets a VideoDB page at Stop.** By default it opens in your browser while the recording processes. Anyone with the link can see the title, date and length, then the player, transcript and notes as they become ready. Call.md still publishes the page if you choose Call.md app or turn off automatic opening.
- **Call pages stay with the recording account.** Pending changes wait for that account. For an older call with neither an owner nor a link, the first account to publish it becomes its owner. Older links without a known owner are read-only. If a new page may already exist, Call.md waits. Choosing Copy link can create another public page. The earlier copy may stay online.
- **Sign in with VideoDB.** After sign-in your browser opens the Call.md welcome page on VideoDB. Access lasts up to an hour. Call.md renews it in the background as needed. Sign Out clears your sign-in on this computer and asks VideoDB to revoke access.
- **Mac permissions after the update.** VideoDB signs Call.md with its Apple Developer ID and Apple notarises it. macOS may ask for microphone or screen access again. Call.md keeps existing grants. If screen access is missing, it resets its Screen & System Audio Recording entry once.
- **Older Mac copies.** If you still have a separate copy of 2.0.9 or earlier, drag it to the Trash yourself.
- **Smaller recording controls.** The bar stays full by default. Double-click a gap to minimise it, or turn on Minimise while recording in Settings › General. The bar then shrinks about two seconds into each recording. Hover or click Expand to peek at the controls. Click the timer to stop.
- **The live transcript pops out with the pill.** If the transcript is on, it moves to its own window when the bar shrinks. It stays there during a peek and returns with the full bar. A window you opened yourself or moved to the other edge stays separate.
- **Ask during a call.** When you’re signed in, Ask on the full bar opens Claude or ChatGPT and asks it to show VideoDB’s live transcript in the chat. After Stop, use Ask in the Call.md window.
- **Cards stay on screen.** Cards open below the bar near the top of the screen and above it near the bottom. Near a side edge, they shift just enough to stay on screen. Dragging closes the ⋮ menu. The bar stays under the pointer as cards switch sides at full size.
- **Choose a display on Mac.** If you’re on Audio only, opening the Display tab keeps screen recording off until you pick a display. The note reminds you that notifications on that display will be recorded too.
- **Usage data.** Call.md can send [usage data](docs/guide.md#usage-data) to Amplitude from first launch. Sharing is on by default and can be turned off in Settings › About.
- **Choose a default AI app.** Pick Claude or ChatGPT during setup, or skip this step and record right away. Until you choose, the ⋮ menu shows both apps side by side.
- **Chat with the meeting.** In Settings › Assistants, choose Claude Code or Codex for answers in Call.md. Call.md asks once per assistant before sending call text to Anthropic under your Claude account or OpenAI under your Codex account.
- **Choose who writes your summaries.** Under Summary after each call, choose VideoDB or an installed Claude Code or Codex. It switches at once, and a short message says whose plan your summaries now use. VideoDB is the default. If Call.md can't use the app you chose, VideoDB writes the summary using your VideoDB credits.
- **Where Ask opens.** In Settings › Assistants › Default AI app, change your default and choose App or Web for each assistant.
- **Ask keeps your default.** Ask shows which app it opens. Asking the other assistant once leaves your default alone. If you need to connect first, Ask walks you through it. Opening the setup page alone won’t mark it complete. Check asks which VideoDB account your assistant sees. Ask and Connect are hidden when you sign out.
- **Chat and upcoming meetings now work on Windows too.** After recording, open the call in the Call.md window and choose "Or answer here with Claude Code" or "Or answer here with Codex" below Ask. If an answer fails and you're signed in, choose "Ask Claude instead" or "Ask ChatGPT instead" to send the same question to your usual app. Call.md waits for your choice before sending the question to that app.
- **Meeting integration.** Turn on Upcoming meetings in Settings › Assistants. The setup sheet lets you choose Claude Code or Codex, confirm the account and see meetings for the next 48 hours. If no calendar appears, choose Switch account or connect a calendar and come back. Settings shows the calendar owner when known, separately from the account that read it.
- **A steadier ⋮ menu.** The shorter menu opens above or below the bar without jumping. Messages wait until you close it. A card that needs an answer closes it. Open at login is in Settings › General and About Call.md is in Settings › About. Hover over × to see whether it means Skip, Not now, Later or Don't open.
- **Let your assistant follow a call.** Once you’ve set it up, the ⋮ menu names the assistant you can open during each call. If you turn this on, the chat can open after a few minutes even if you’re just listening. A green dot on Ask means the assistant is following. Windows and Linux ask before opening. During a call, this opens ChatGPT on the web so your clipboard stays untouched.
- **Switch accounts.** If you run out of credit, Add credit opens billing. Once the recording is ready, Switch account signs you out and starts sign-in again. Signing out clears the old balance.
- **Help with recording.** If you’ve added the Call.md skill to Claude Code or Codex, it checks that the Call.md app is installed before suggesting it when you ask to record a meeting or ask how. You open Call.md and start the recording yourself.

## 2.0.9

- **Calls open in your browser.** After you stop, and from Recent Calls, a call opens in your browser. To keep it in the Call.md window, choose Settings › General › Open calls in › Call.md app.
- **A cleaner call page in your browser.** A simpler header with Copy link, Ask and Connect under the video, tabs that follow you as you scroll, and cleaner sections.
- **See and pause what's recorded.** While recording, the bar shows a small screen icon that names the display or window on hover. Click a display to pause it while your microphone and their audio keep recording, or choose another window.
- **Answer in Call.md (preview).** Turn it on in Settings › Assistants and Ask on a call's page in the Call.md window is answered right there by Codex on your computer, reading only that call; the browser page still opens Claude or ChatGPT. Off by default; on Mac and Linux for now.
- **Claude during the call (optional).** Turn on During each call › Open Claude in the ⋮ list or Settings › Assistants, and a few minutes into a call, once both sides have spoken, Claude (or ChatGPT) opens a chat that follows the call and tells you where it stands. On a Mac a short countdown comes first, with Don't open, and the chat opens behind your call with a Show button; it waits while you share your screen in Zoom, Meet, Teams or Slack. On Windows and Linux, where Call.md can't tell whether you're sharing, it asks first, with Open and Not now. Once a call at most, and never if you've already used Ask on it. Off by default; if you'd turned on Open Claude after each call in an earlier 2.0.9 build, it stays on.
- **Tips, now and then.** A short tip about something Call.md can do, one at a time: on the controls as a small card that goes after about 10 seconds, or at the foot of the Call.md window's sidebar until you use it or close it. At most one per call (never in its first minute), one a day on the controls between calls, and none while you share your screen or have paused cards and reminders. Each tip shows at most six times, and not again once you've used what it's about or closed it twice. Some are for one platform: pausing just the screen is on Mac and Windows, Answer in Call.md on Mac and Linux, and the record-shortcut tip doesn't show on GNOME with Wayland. Turn them off in Settings › General › Show tips.
- **Your meetings from your assistant.** Turn on Settings › Assistants › Meetings and Call.md asks your own Codex, every few hours, to read the calendar you connected there, for its reminders and call names. Read only; off until you turn it on.
- **Your credit balance in the Call.md window.** Signed in, the foot of the sidebar shows what is left, for example "$12.40 credit", with a small Add credit button beside it. Under $1 the amount turns amber and Add credit becomes a full-width ember button.
- **A shorter Who spoke.** On a call's page in the Call.md window, Who spoke is one bar of everyone's share and a line with the top three, for example "Speaker A 36% · Speaker B 26% · Speaker D 13% · +5 more". Click it for every speaker, largest share first; it opens short each time.
- **Who answered, said once.** With Answer in Call.md on, a finished answer's line says who answered and has Change; the line under Ask no longer repeats it.
- **Your calls carry their dates in VideoDB.** Each call's video is named with its date in your computer's date format (for example "Acme pricing · 9 Dec 2026"), and earlier ones get theirs once, unless you renamed them. Claude, ChatGPT and you can tell your calls apart.
- **Open windows only in the chooser.** Its tabs read Audio only, Window, Display, and the Window list leaves out minimized windows and windows on other desktops.
- **Settings tabs match a call's page.** Settings now has the same plain tabs with icons, with a line under the one you picked that slides as you switch.
- **A softer popped-out transcript.** The speaker's name at the top of the popped-out transcript now fades into the lines scrolling under it instead of cutting them off.
- **A quieter microphone.** The ring round the microphone while you speak gives way to a very faint wave behind it, which stays still when reduced motion is on (Reduce Motion on a Mac, Show animations off on Windows, your desktop's reduce-animations setting on Linux).
- **A plain line when the computer's sound can't start.** If Call.md can't record the computer's own sound (no speaker or headset, a driver), the card says so in one line instead of the capture program's error.
- **Ready for Apple's notarisation.** Call.md now accepts updates signed with VideoDB's Apple Developer ID. A later version moves to that signature, so a downloaded Call.md opens on a Mac without the Open Anyway step; copies on 2.0.9 or newer take that update by themselves.
- **Quitting during a recording asks on the controls.** It used to ask with a system alert that could open behind other apps and leave Call.md looking frozen. Now a card above the bar asks "Stop the recording and quit?" with Stop and quit and Cancel, whichever way you quit (the ⋮ list, the menu bar, the Dock or ⌘Q); the controls show for it, and the recording carries on until you answer. Quitting again while the recording processes asks on the controls too.
- **Opening Call.md while it waits to close keeps it open.** After Quit, while the last recording processes, opening Call.md again or clicking its Dock icon calls the quit off, so it no longer disappears later.
- **Send feedback saves without asking.** Send feedback and Help ▸ Export Diagnostics put the zip in your Downloads folder and show it, instead of a save dialog that could open behind other apps during a call. Settings, About still asks where to save.
- **Check for Updates answers on the Call.md window.** Its answer opens as a sheet on the window, which comes to the front, instead of an alert of its own that could open behind other apps; the floating controls keep working meanwhile.
- **Tidier Record and Stop buttons.** The 3, 2, 1 on Record now sits on the same line as "Starting…" beside it, and while you record, Stop is only as wide as its square and its word.
- **A fuller Mac menu bar.** Call.md now has the menus a Mac app has: Check for Updates under Call.md, File with New Recording and Close Window, View with Calls, Connect and Settings, Window, and Help with VideoDB Docs, Report an Issue, Export Diagnostics and Restart Call.md.

## 2.0.8

- **Record with the permission you have.** On a Mac, the microphone alone is enough: the screen button says "Mic only" and Call.md records your side. With Screen & System Audio Recording and no microphone, it records their side and your screen. A card says which side is recording, with Allow for the other.
- **Allow puts Call.md in the list.** Every Allow for the microphone or Screen & System Audio Recording asks macOS first, so Call.md is already in System Settings: no more adding it with +.
- **Fixed: stuck on permissions after moving from an earlier 2.0.** An old Call.md entry left switched on in System Settings no longer hides that this one is not allowed: Call.md lists its own entry and asks for it, and clears the old one when it can.
- **Clearer cards.** Each question shows an icon, a short title and its button on one line; the × to skip appears when you point at the card. When macOS needs Call.md reopened, the same card offers Reopen. Show me draws where Call.md's switch is in System Settings.
- **Sign in from the first card.** The Welcome card signs you in with VideoDB straight away, and setup never gets stuck: Record appears as soon as a permission is allowed.
- **An older Call.md left open is closed for you.** Opening Call.md while an older 2.x copy runs asks to quit it, then moves it to the Trash. Older copies that are not running go to the Trash quietly, as before.
- **Recording starts cleanly.** Pressing Record no longer makes the bar spill past its edges for a moment, and a microphone you decline while the recording starts no longer stops it.
- **Windows: a PC whose microphone cannot start still records** their side and the screen, and says so; that failure is no longer reported as VideoDB refusing the recording.
- **New record shortcut: ⌥⇧C** (Ctrl+Alt+Shift+C on Windows and Linux). A shortcut you set yourself in Settings stays.
- **A calmer look, in light or dark.** Record, Stop and the main buttons use a deeper orange that no longer glares on a dark screen, card buttons are quieter, and coaching tips have a colour of their own. The floating controls now follow the Theme in Settings, so they can be light too, and every control on the bar is the same height.
- **Easier to read.** Larger, calmer text, warm greys, and softer groups in the Call.md window and Settings. A call's page has plain tabs with a line under the one you picked, its times are quiet grey chips, and orange is kept for Record, Stop and the main buttons.
- **Clearer start and end of a call.** The bar says "Listening…" until the first words arrive. When a call app's call ends, the bar counts down "Stopping in 9…" with Keep recording instead of showing a card. After Stop, the Saved card names the call, its length and who was heard, with Open. On a Mac, "Nothing heard yet" now shows even when both permissions are allowed.
- **A live transcript you can work with.** During a call the transcript sits in a taller panel above the bar, grouped by speaker. Drag its top edge to make it taller, point at it to scroll back (Live ↓ returns to now), click a line to pin that moment, and pop it out into a side panel at the edge of the screen. Until the other side is heard it says "Waiting to hear them…".
- **A better popped-out transcript.** The transcript's own window has Transcript and Coach tabs, search, pins you can also unpin, and Copy, keeps the whole call, and has Stop and Ask with suggested questions at the bottom.
- **The coach in the live transcript.** Each coaching tip also appears in the transcript at the moment it applies and stays there after its card goes; a question left unanswered has Go to the question. The lightbulb on the bar counts the tips you have not looked at, pointing at it lists the tips so far, and a tip you act on says Nice.
- **A bar that settles where you put it.** Drag the floating controls and they glide to the nearest bottom (or top) left, centre or right of the screen, and stay there. Pointing at a button shows its name after a moment, with the shortcut for Record and Stop. Muting your microphone draws a slash across it, and the live transcript says "You're muted" until you unmute.
- **Your calls in one window.** Open Call.md shows calls by day, with search. After Stop, the call opens with Summary, Transcript and Coach beside the player, Ask, who spoke and moments. Connect brings the assistant setup links together.
- **A clearer call page.** The outcome first, with its reading time, chips that jump to decisions, action items and key points, owners at a glance and action items you can tick. A bigger player with your pinned moments under it, Ask with suggested questions, the transcript in bubbles, Coach opening with your numbers, and Copy link and Copy summary at the top.
- **Smoother on a Mac.** Opening a call and switching between Summary, Transcript and Coach no longer stutter: the Call.md window draws with the graphics card.
- **Settings in the Call.md window.** The gear beside your account and Settings in any menu show Settings in the window, with the same tabs, and open the window if it was closed; ⌘, does too (Ctrl+, in the Call.md window on Windows and Linux).
- **A summary after each call.** Decisions, action items and key points are written automatically, with references to the transcript; it uses your VideoDB credits. Hover a reference for the source words and click to play that moment. Settings, Assistants has a separate switch and an optional summary prompt; a summary you or Claude wrote is kept.
- **A safer call-end countdown.** The default countdown waits for the other side to be quiet, cancels if their words return, and checks again before stopping. The explicit Stop when calls end setting still stops immediately.
- **Assistants and the summary in one place.** Settings has an Assistants tab (it was Ask): Claude and ChatGPT side by side, each saying whether its app is installed and whether VideoDB was added there, with a choice of which one Ask opens. The summary switch, its prompt and Written by (VideoDB; Claude is coming soon) moved there from Coach.
- **Claude and ChatGPT, honestly.** Once you set one up it says Added, not Connected, since Call.md can't see inside it; Check opens a chat that tests it. Within an hour of a call, Ask is about that call; after that, it opens a chat that lists your recent calls. The card on the controls asks "Ask about your calls in Claude or ChatGPT.", and after your first call "Your call is saved. Ask about it in Claude or ChatGPT."
- **Claude Code and Codex find your calls.** On the Connect page, Add puts a small Call.md skill in Claude Code or Codex, so asking either about "my calls" reads them; Remove takes it out, and so does uninstalling Call.md on Windows. Nothing is written until you click Add.
- **Ask knows which apps you have.** Call.md finds the Claude and ChatGPT apps on Mac, Windows and Linux. Without one, Ask opens the web and Settings offers Get the app. Settings also shows who writes your summaries: VideoDB, using your VideoDB credits, with Claude coming soon.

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

- **Settings, tidied.** Five tabs: General, Coach, Recording, Account and About, with a theme (System, Light or Dark), Open at login, and Start and stop sounds.
- **When a call starts:** ask to record, record automatically, or do nothing. Stop when calls end, and pause cards and reminders for an hour or until tomorrow.
- **Fewer call cards for apps that are not calls.** Dictation, recorders and voice assistants get a card only after holding the microphone for 30 seconds, and are not asked about again for 3 hours once you pass.
- **No timer in the menu bar.** The icon alone turns red while recording, so a shared screen does not show the running time.
- **One font on every system**, so Call.md looks the same on macOS, Windows and Linux.
- **The display you chose last is remembered** across recordings and restarts.
- **Windows:** the controls and the call card always take clicks, also after a lock, sleep or a remote desktop reconnect, and Settings looks at home there.
- **Updates come from Call.md's own download address**; earlier 2.0 versions move across by themselves.
- Export Diagnostics removes more kinds of keys and tokens.

## 2.0.3

- **The Mac app updates itself.** Help ▸ Check for Updates, the update settings and Open at Login now work on a Mac. A Mac on 2.0.0, 2.0.1 or 2.0.2 needs this version, or a later one, installed once by hand.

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
- **Call detection and reminders.** A card offers to record When a call starts, or before a meeting on your calendar.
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
