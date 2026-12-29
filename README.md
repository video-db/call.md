<!-- videodb-agents-badges:start -->
[![Add to Claude](https://img.shields.io/badge/Add%20to%20Claude-VideoDB-D97757?style=for-the-badge&logo=claude&logoColor=white)](https://videodb.io/claude?ref=call-md)
[![Add to ChatGPT](https://img.shields.io/badge/Add%20to%20ChatGPT-VideoDB-10A37F?style=for-the-badge)](https://videodb.io/chatgpt?ref=call-md)
<!-- videodb-agents-badges:end -->
[![Discord][discord-shield]][discord-url]
[![Website][website-shield]][website-url]
[![Stargazers][stars-shield]][stars-url]

<p align="center"><img src="docs/images/wordmark.png" alt="Call.md" width="300"></p>

<h1 align="center">Call.md</h1>

<p align="center">Record your meetings with one click. A live transcript and coaching during the call, a page for every call after it, and every recording in your own VideoDB account, ready for Claude and ChatGPT. No bot joins the call.</p>

<p align="center"><a href="https://videodb.io/call-md"><strong>Website</strong></a> · <a href="#download"><strong>Download</strong></a> · <a href="docs/guide.md">Guide</a> · <a href="https://github.com/video-db/call.md/issues">Report a bug</a></p>

<p align="center">
  <a href="https://trendshift.io/repositories/24583" target="_blank"><img src="https://trendshift.io/api/badge/repositories/24583" alt="video-db/call.md on GitHub Trending" width="250" height="55"/></a>
  <a href="https://trendshift.io/repositories/24583" target="_blank"><img src="https://trendshift.io/api/badge/trendshift/repositories/24583/daily?language=TypeScript" alt="video-db/call.md on Trendshift, TypeScript" width="250" height="55"/></a>
  <a href="https://trendshift.io/repositories/24583" target="_blank"><img src="https://trendshift.io/api/badge/trendshift/repositories/24583/daily" alt="video-db/call.md on Trendshift" width="250" height="55"/></a>
</p>

<p align="center"><img src="docs/images/recording.png" alt="Call.md's floating controls during a call, with the live transcript" width="620"></p>

## Download

| System | Download |
|---|---|
| Mac, Apple silicon (macOS 13 or later) | [Call.md for Apple silicon](https://artifacts.videodb.io/call.md/v2.2.0/call.md-2.2.0-mac-arm64.dmg) |
| Mac, Intel (macOS 13 or later) | [Call.md for Intel](https://artifacts.videodb.io/call.md/v2.2.0/call.md-2.2.0-mac-x64.dmg) |
| Windows 10 or later, x64 | [Call.md for Windows](https://artifacts.videodb.io/call.md/v2.2.0/call.md-2.2.0-win-x64.exe) |
| Linux, Ubuntu x64 | [Call.md for Linux](https://artifacts.videodb.io/call.md/v2.2.0/call.md-2.2.0-linux-x64.deb) |

- **On Mac**, open the disk image and drag Call.md to Applications. VideoDB signs the app with its Apple Developer ID and Apple notarises it.
- **Windows:** open the installer; Call.md installs for you alone and opens. The installer is not code-signed yet, so Windows may say "Windows protected your PC"; choose More info, then Run anyway.
- **Linux (Ubuntu x64).** For a fresh install, go straight to step 2. If Call.md won’t open after installing or updating to 2.0.10, follow both steps, even if you already installed 2.1.0 over it.

  1. Remove the installed package with `sudo apt remove call-md`. Your settings are kept.
  2. [Download the latest Ubuntu package (.deb)](https://artifacts.videodb.io/call.md/v2.2.0/call.md-2.2.0-linux-x64.deb). In the folder containing the download, run `sudo apt install ./call.md-2.2.0-linux-x64.deb`.

The standalone app updates itself from 2.0.5 onwards. If you have an earlier version, install the latest download by hand. See the [guide](docs/guide.md#install) for details and the Claude Code plugin.

## What it does

- **Records with one click.** Floating controls at the bottom of your screen, or a keyboard shortcut. It records your microphone and your computer's audio, so it works with Zoom, Google Meet, Microsoft Teams or any other call app.
- **Record your screen on Mac and Windows.** Both record the main display by default. Click the screen icon during a call to pause the picture while audio continues. Before recording, click the screen button to choose a display or Audio only. On Mac you can also choose a window. Linux records audio only.
- **Shrink the controls.** The bar shrinks to ■ time a moment into each recording. It stays full while you use the controls, read the transcript or have a menu, picker or card open. Turn off **Shrink while recording** in Settings › Appearance to keep it full. You can still double-click a gap to shrink it. Hover over the pill to see the controls or click the time to stop.
- **Live transcript.** The latest lines appear above the controls. The transcript stays visible when the bar shrinks, whether it shrinks automatically or you shrink it yourself. Use the corner button to keep it in a separate window.
- **Live coaching.** Short tips when you talk too much, run a long monologue or ask few questions, plus an AI coach you can steer in plain words.
- **Review your calls.** At Stop, Call.md creates a private VideoDB page and opens it in your browser by default. Use **Share** in VideoDB to add viewers by email or enable access for anyone with the link. Viewers can see the title, date, length and current step, then play the recording and read the transcript and notes as they become ready. Choose **Recent Calls › Copy Last Call Link** to copy the newest call’s page link. Choosing **Settings › General › Open finished calls in › Call.md app** or turning off automatic opening still publishes the page.
- **Your meetings in Claude and ChatGPT.** Connect VideoDB to ask about calls saved in your account.

<p><img src="docs/images/chooser.png" alt="Choose what to record: audio only, a display, or one window, with call windows first" width="38%"></p>

<sub>The windows in the recording chooser are examples.</sub>

## Quick start

1. Download and install Call.md (above).
2. Click **Sign in with VideoDB** on the card above the controls, and sign in or sign up with Google, GitHub or email. Your browser opens the Call.md welcome page on VideoDB. VideoDB is free to start, no credit card needed.
3. Allow microphone access. On a Mac, allow Screen & System Audio Recording to capture the other side and your screen, then click **Reopen Call.md**. macOS may ask again after this update.
4. Choose Claude or ChatGPT as your default AI app, or skip this step.
5. In your next call, click the round button. Let the other people on the call know you are recording.

## Find your meetings in Claude and ChatGPT

Call.md saves finished videos in your VideoDB account. Connect VideoDB once, and you can find your meeting recordings in Claude or ChatGPT and continue your work there: ask what was decided, pull up the moment someone named a number, or draft the follow-up. It works from any chat and any device, also when Call.md is not running.

VideoDB is the common place between the two. Call.md writes each call into your VideoDB account. Claude and ChatGPT read that same account through VideoDB's connector. Ask passes your question and call identifiers to the assistant. You can connect or disconnect either side on its own.

| Where | Setting it up |
|---|---|
| Claude (web, desktop, mobile) | Open [VideoDB in Claude](https://claude.ai/directory/videodb), connect it, and sign in with the same VideoDB account you use in Call.md. Call.md's connect card opens this page too: **Connect Claude** in the menu when Claude needs connecting |
| ChatGPT | Open [VideoDB in ChatGPT](https://chatgpt.com/plugins/videodb) and connect it with the same account. Choose **Connect ChatGPT** in the menu when ChatGPT needs connecting |
| Cursor, Claude Code and any other MCP app | Add `https://mcp.videodb.io/mcp` in the app as a remote MCP server, then sign in with the same account. In the Call.md menu, **Assistants ▸ Copy MCP Address** copies it, and **Set Up Other Apps** opens [VideoDB's guide for each app](https://videodb.io/agents). |

Then ask, for example: "Find my pricing call from Tuesday and list what we agreed."

Call.md has no plugin or connector of its own for this. It uses VideoDB's, and you are already signed in to VideoDB in Call.md. During setup, **Which AI app is your default?** offers Claude and ChatGPT. If you click **Skip**, the first Saved card has **Ask** beside Open. Ask keeps your question while you set a default. The first app you use becomes your default, even if both apps already have access to VideoDB, and the other stays one click away.

Open **Settings › AI & summaries**. Under **Default AI app**, click Claude or ChatGPT to make it the default, and set App or Web separately for each. A ring around its logo marks the default. To connect an app, click its faded logo and follow the steps, then choose **I've done it** and **Try it**. **Check** asks the assistant to find your Call.md recordings and list recent processed calls. A new account may have no recordings yet.

While signed in, use **Ask** on the full bar while recording or paused. It asks your assistant to show VideoDB’s live transcript in the chat. After Stop, use the Saved card, the ⋮ list, the menu bar or the call in the Call.md window. The browser page has no Ask. With Claude set up as your default, **Ask Claude** uses the last call for an hour.

For answers inside Call.md, turn on **Settings › AI & summaries › Chat with the meeting** (preview). Choose Claude Code or Codex. In a saved call, choose **Or answer here with Claude Code** or **Or answer here with Codex**. Call.md asks once per assistant before sharing call text with Anthropic or OpenAI under your account.

In **Settings › Calendar & reminders**, turn on **Upcoming meetings** to read your calendar through Claude Code or Codex. Your next meetings then show under **Coming up** at the top of Calls, where you can join and record them. Under **Settings › AI & summaries › Summary after each call**, choose VideoDB, Claude Code or Codex. VideoDB writes summaries by default and steps in if your chosen assistant can’t. It uses your VideoDB credits. See the [guide](docs/guide.md#use-it).

## Privacy

Recordings and transcripts go to your VideoDB account. At Stop, Call.md also creates a private page that you can share from the console. See [Privacy and data](docs/guide.md#privacy-and-data) for what each service receives and how to take down a page.

**Usage data.** Call.md shares usage events with Amplitude from first launch by default. Turn sharing off in **Settings › Account & about › Share usage data**. See [Usage data](docs/guide.md#usage-data) for what is sent and how to disable sharing before launch.

## More

- [The guide](docs/guide.md): the controls, shortcuts and settings, the tools, when a recording stops by itself, where files live, uninstalling, platforms and limits, troubleshooting and development.
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md), the [Code of Conduct](CODE_OF_CONDUCT.md) and the [security policy](SECURITY.md)
- Support: [docs.videodb.io](https://docs.videodb.io), [GitHub Issues](https://github.com/video-db/call.md/issues), [Discord](https://discord.gg/py9P639jGz)

## License

[MIT](LICENSE). Call.md is made by [VideoDB](https://videodb.io).

[discord-shield]: https://img.shields.io/badge/dynamic/json?style=for-the-badge&url=https://discord.com/api/invites/py9P639jGz?with_counts=true&query=$.approximate_member_count&logo=discord&logoColor=blue&color=green&label=discord
[discord-url]: https://discord.com/invite/py9P639jGz
[stars-shield]: https://img.shields.io/github/stars/video-db/call.md.svg?style=for-the-badge
[stars-url]: https://github.com/video-db/call.md/stargazers
[website-shield]: https://img.shields.io/website?url=https%3A%2F%2Fvideodb.io%2F&style=for-the-badge&label=videodb.io
[website-url]: https://videodb.io/
