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

<p align="center"><a href="#download"><strong>Download</strong></a> · <a href="docs/guide.md">Guide</a> · <a href="https://github.com/video-db/call.md/issues">Report a bug</a></p>

<p align="center">
  <a href="https://trendshift.io/repositories/24583" target="_blank"><img src="https://trendshift.io/api/badge/repositories/24583" alt="video-db/call.md on GitHub Trending" width="250" height="55"/></a>
  <a href="https://trendshift.io/repositories/24583" target="_blank"><img src="https://trendshift.io/api/badge/trendshift/repositories/24583/daily?language=TypeScript" alt="video-db/call.md on Trendshift, TypeScript" width="250" height="55"/></a>
  <a href="https://trendshift.io/repositories/24583" target="_blank"><img src="https://trendshift.io/api/badge/trendshift/repositories/24583/daily" alt="video-db/call.md on Trendshift" width="250" height="55"/></a>
</p>

<p align="center"><img src="docs/images/recording.png" alt="Call.md's floating controls during a call, with the live transcript" width="620"></p>

## Download

| System | Download |
|---|---|
| Mac, Apple silicon (macOS 13 or later) | [Call.md for Apple silicon](https://artifacts.videodb.io/call.md/v2.0.7/call.md-2.0.7-mac-arm64.dmg) |
| Mac, Intel (macOS 13 or later) | [Call.md for Intel](https://artifacts.videodb.io/call.md/v2.0.7/call.md-2.0.7-mac-x64.dmg) |
| Windows 10 or later, x64 | [Call.md for Windows](https://artifacts.videodb.io/call.md/v2.0.7/call.md-2.0.7-win-x64.exe) |
| Linux, Ubuntu x64 | [Call.md for Linux](https://artifacts.videodb.io/call.md/v2.0.7/call.md-2.0.7-linux-x64.deb) |

- **Mac:** open the disk image and drag Call.md to Applications. The first time, macOS may hold it back: open System Settings › Privacy & Security and click Open Anyway.
- **Windows:** open the installer; Call.md installs for you alone and opens. The installer is not code-signed yet, so Windows may say "Windows protected your PC"; choose More info, then Run anyway.
- **Linux:** `sudo apt install ./call.md-2.0.7-linux-x64.deb`.

Call.md then updates itself. More in the [guide](docs/guide.md#install), including Call.md as a Claude Code plugin.

## What it does

- **Records with one click.** Floating controls at the bottom of your screen, or a keyboard shortcut. It records your microphone and your computer's audio, so it works with Zoom, Google Meet, Microsoft Teams or any other call app.
- **Records your screen too.** The main display by default; on a Mac you can pick one window instead, or record audio only.
- **Live transcript.** The latest lines show above the controls while you talk.
- **Live coaching.** Short tips when you talk too much, run a long monologue or ask few questions, plus an AI coach you can steer in plain words.
- **A page for every call.** It opens in your browser when you stop: the recording, who spoke when, the coach's take, talking time and the transcript.
- **Your meetings in Claude and ChatGPT.** Every recording is a video in your own VideoDB account, so you can ask about any call from any chat.

<p><img src="docs/images/chooser.png" alt="Choose what to record: audio only, a display, or one window, with call windows first" width="38%"> <img src="docs/images/review.png" alt="The call's page: who spoke when, the coach's take and the call's numbers" width="60%"></p>

<sub>The people, call and windows in these pictures are made up.</sub>

## Quick start

1. Download and install Call.md (above).
2. Click **Sign in with VideoDB** on the card above the controls, and sign in or sign up with Google, GitHub or email. A new VideoDB account comes with free credits.
3. Allow the microphone and screen recording. On a Mac, turn Call.md on in System Settings, then click **Reopen Call.md**.
4. In your next call, click the round button. Let the other people on the call know you are recording.

## Find your meetings in Claude and ChatGPT

Call.md saves every recording as a video in your VideoDB account. Connect VideoDB once, and you can find your meeting recordings in Claude or ChatGPT and continue your work there: ask what was decided, pull up the moment someone named a number, or draft the follow-up. It works from any chat and any device, also when Call.md is not running.

VideoDB is the common place between the two. Call.md writes each call into your VideoDB account. Claude and ChatGPT read that same account through VideoDB's connector. Nothing passes between Call.md and the assistant directly, and you can connect or disconnect either side on its own.

| Where | How to connect |
|---|---|
| Claude (web, desktop, mobile) | Open [VideoDB in Claude](https://claude.ai/directory/videodb), connect it, and sign in with the same VideoDB account you use in Call.md. The Call.md menu opens this page too: **Connect Claude…**, at the top until one assistant is connected |
| ChatGPT | Open [VideoDB in ChatGPT](https://chatgpt.com/plugins/videodb) and connect it with the same account. In the Call.md menu: **Connect ChatGPT…** |
| Cursor, Claude Code and any other MCP app | Add `https://mcp.videodb.io/mcp` in the app as a remote MCP server, then sign in with the same account. In the Call.md menu, **Other AI Apps ▸ Copy MCP Server Address** copies it, and **How to Connect Other Apps…** opens [VideoDB's guide for each app](https://videodb.io/agents). |

Then ask, for example: "Find my pricing call from Tuesday and list what we agreed."

Call.md has no plugin or connector of its own for this. It uses VideoDB's, and you are already signed in to VideoDB in Call.md, so there is no second account. Right after you sign in, Call.md opens VideoDB's page in the assistant whose app is on your Mac, or asks on its controls which one you use. It asks once more on the controls when your first recording lands in your account, unless you have opened one of the two pages by then. After that it never asks again. The menu and the ⋮ list on the controls start with Claude and ChatGPT: **Connect Claude…** and **Connect ChatGPT…** until you connect one, then **Ask Claude About the Last Call** (or ChatGPT); the other one and the MCP server address are in the menu under **AI Apps**, and in Settings, Ask.

## Privacy

Recordings and transcripts go to your own VideoDB account. What reaches VideoDB, Claude and the AI coach, and how to turn each off, is in [Privacy and data](docs/guide.md#privacy-and-data).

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
