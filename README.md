<p align="center">
  <img src="public/brand/mark.png" width="96" height="96" alt="AgentHub logo">
</p>

<h1 align="center">AgentHub</h1>

<p align="center">
  <b>See which coding agents need you. Answer from your desk or your phone.</b><br>
  Review a command, answer a question or start a chat without hunting through terminal windows.
</p>

<p align="center">
  <a href="https://github.com/jalywebops-code/agenthub/releases/latest"><img src="https://img.shields.io/badge/release-v0.2.0-5fc95f" alt="AgentHub v0.2.0"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2020-4cc38a" alt="Node 20 or newer">
  <img src="https://img.shields.io/badge/npm_dependencies-0-a460c4" alt="Zero npm dependencies">
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux-supported-9aa3b2" alt="macOS and Linux">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6aa6ff" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#try-the-demo">Try the demo</a> ·
  <a href="#install">Install</a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="#use-your-phone">Phone access</a> ·
  <a href="https://github.com/jalywebops-code/agenthub/releases">Release notes</a>
</p>

<p align="center">
  <img src="docs/images/board-tactile.png" alt="The demo board shows a Claude Code deployment awaiting approval beside a question from Codex. Both cards identify Hermes as the agent that launched the work." width="920">
</p>

**Needs you** brings approvals, questions and work ready for review to the top. Each card shows the
project, account and session source when known. A small overlapping icon tells you when one agent
started work in another. The board runs on your computer, with no AgentHub account or build step.

**New in 0.2.0** · Add OpenCode and DeepSeek Harness from Settings, see which sessions are running
under each account, and tell terminal chats apart from desktop and Slack conversations.
[Read the release notes](https://github.com/jalywebops-code/agenthub/releases/tag/v0.2.0).

<details>
<summary><b>Watch a sample approval and a multiple-choice reply</b></summary>

<img src="docs/images/demo.gif" alt="A user reviews and approves a sample deployment, then chooses how Codex should handle duplicate records. Both cards leave Needs you after confirmation." width="920">

</details>

## Try the demo

With Node.js 20 or newer, run these commands on macOS or Linux.

```bash
git clone https://github.com/jalywebops-code/agenthub.git
cd agenthub
npm run demo
```

Open [localhost:4410](http://localhost:4410/). Try approving the sample deployment, then answer the
question about duplicate rows. The demo uses fictional conversations and temporary data. It needs
no PIN, installed agents or provider credentials. No deployment runs.

## Install

Use the same checkout as the demo, or clone the repository above. Install and sign in to at least
one supported agent. Install **tmux** for interactive Claude Code and Codex terminals.

```bash
npm start
```

1. Open [localhost:4400](http://localhost:4400/) on the computer running AgentHub. Choose an 8–12 digit PIN.
2. Review the agents the welcome screen found. Open **Settings → Agents → Detect agents** to check again.
3. Start a **New chat**, pick an agent and select a project folder if prompted. You can send the same
   first message to several agents, each in its own chat.

To run at login, stop a manually started board first, then run `npm run install-service`.
See [setup and service management](docs/setup.md) for headless Linux, restarts and file locations.

**Upgrading an existing install?** In a clean checkout of the public `main` branch, run
`git pull --ff-only`. Restart the board from **Settings → AgentHub** if installed as a service,
or stop the old process and run `npm start` again. Refresh your browser or reopen the installed app.
Keep the existing `.data/` directory. You don't need to reinstall the phone app.

## Supported agents

| Agent | What appears on the board | Where to start |
| --- | --- | --- |
| **Claude Code** and **Codex** | Local session logs and matching tmux terminals. Recognized desktop chats are read-only. Each Claude account can have its own tag. | [New chat or the terminal helper](docs/agents.md#claude-code-and-codex-chats-in-tmux) |
| **Hermes** and **OpenClaw** | Chats from the local dashboard or gateway. Labels show the source channel when available. | [Hermes](docs/agents.md#hermes) · [OpenClaw](docs/agents.md#openclaw) |
| **Muse Code** | CLI sessions in trusted folders. A chat open in another terminal may be read-only. | [Locate and check the CLI](docs/agents.md#muse-code) |
| **OpenCode**, **DeepSeek Harness**, **Antigravity**, **Gemini CLI**, **Cursor** and **Goose** | Chats managed through the Agent Client Protocol (ACP). Saved conversations depend on the agent’s list, load and resume support. | [Detect, add and test an ACP agent](docs/agents.md#cursor-goose-antigravity-and-other-agents-that-speak-acp) |
| **Slack** | Threads involving the bots and channels you choose. Replies are posted as you. Interactive Slack buttons stay in Slack. | [Connect Slack](docs/agents.md#slack-agents-that-live-in-slack) |

**OpenCode** can replay saved messages. **DeepSeek Harness** can resume a listed session when you
reply, without replaying earlier messages. Check that `dsh` points to DeepSeek Harness before
connecting it. Both integrations have been tested with protocol simulators. Signed-in sessions
with those two agents still need verification.

<p align="center">
  <img src="docs/images/new-chat.png" alt="New chat with OpenCode and DeepSeek Harness selected for separate reviews of a sample project" width="720">
</p>

### Which terminals can I answer?

AgentHub reads supported session logs. It can send a reply to Claude Code or Codex when it can
match the chat to a live tmux pane. **New chat** handles that for you. To start from a terminal,
run one of these commands in the AgentHub checkout.

```bash
bin/ah claude ~/projects/example
bin/ah codex ~/projects/example
bin/ah ls
```

A log can appear even when AgentHub can't send to the session. For a card marked **App**, reply
in the desktop app. Ordinary Claude Chat and Cowork conversations are outside the Claude Code feed.
See [session sources and controller badges](docs/agents.md) for the difference between **via Hermes**,
**Hermes builder** and **Task from Hermes**.

## Working from a card

- **Review a request.** See the command or tool details, approve once when offered, request changes
  or answer a question. AgentHub checks the waiting request again before acting.
- **Reply in context.** Read earlier turns, attach screenshots, dictate, or ask a configured Claude
  account to draft a reply. You can edit the draft before sending. If the selected account is
  unavailable, drafting stops.
- **Keep work moving.** Defer a decision, continue a stalled chat or schedule a continuation after
  a usage limit resets. Ask a supported agent a side question, hand off a task or assign a helper.
- **Find a session.** Filter by agent, status, time or project. Press <kbd>/</kbd> to search.
  Switch between cards, compact rows and desktop columns.

<table>
  <tr>
    <td width="50%"><img src="docs/images/approve.png" alt="The approval dialog shows the sample command and an option to approve once"></td>
    <td width="50%"><img src="docs/images/reply.png" alt="A draft reply about an offline sync test, with image, microphone and suggestion controls"></td>
  </tr>
  <tr>
    <td><b>Approve</b> after reviewing the request.</td>
    <td><b>Reply</b> with the next step you want.</td>
  </tr>
</table>

### Reading the indicators

The **health light** reports the last connection check. For Claude Code and Codex, green means
AgentHub found a terminal it can answer. A grey light can mean an idle agent with read-only history.
Open the arrow menu for the reason behind a light.

**Teal dots** count running chats on that account. Four or more show a number. **Usage rings**
show plan usage for Claude Code accounts and Codex when readings are available.
[See all indicator states](docs/agents.md#lights).

## Use your phone

<table>
  <tr>
    <td width="35%"><img src="docs/images/phone.png" width="300" alt="Phone layout with two rows of agent buttons and a sample approval card"></td>
    <td valign="top">
      <p><b>1. Connect privately.</b> Sign in to Tailscale on your computer and phone with the same account. Keep the computer awake and AgentHub running.</p>
      <p><b>2. Open the board.</b> In <b>Settings → Phone access</b>, find the private HTTPS address. Open that link on the phone and sign in.</p>
      <p><b>3. Add it to your Home Screen.</b> Use the browser’s install or Add to Home Screen command. Pull down to refresh.</p>
      <p><b>4. Choose alerts.</b> Get a chime, a Mac notification, or a push showing how many chats need you. Chat text stays out of the alert.</p>
      <p><a href="docs/phone-access.md">Phone setup</a> · <a href="docs/notifications.md">Notifications</a></p>
    </td>
  </tr>
</table>

If the installed app stops at its icon, check that the phone has internet access and Tailscale
shows **Connected**. Try the same private link in the phone browser before reinstalling.

### Make it yours

Use **Settings → Board → On this device** to pick a light, dark or system theme and the Classic or
Tactile style. The logo bounces when you refresh. Uncheck **Playful logo** for a spin on that device.
Both choices respect reduced motion. You can also hide individual agents on that screen.

<table>
  <tr>
    <td width="50%"><img src="docs/images/board-light.png" alt="Tactile board in light mode"></td>
    <td width="50%"><img src="docs/images/board-dark.png" alt="Classic board in dark mode"></td>
  </tr>
</table>

## Privacy and access

AgentHub runs on plain Node.js with zero npm dependencies. The server keeps setup, login data and
action logs in `.data/`. Keep that directory private. **Never expose the board to the public internet.**

- Choose a PIN on the host computer. Optional passkeys, strict sessions and trusted-device approval
  give you more control over who can open the board.
- The optional [wake token](docs/notifications.md#check-the-count-from-an-alert-app) lets an alert
  app read a count of waiting chats. It cannot read messages, send replies or approve requests.
- Your agents, Slack, usage checks, dictation and notifications can use external services. AgentHub
  has no telemetry. Read [what leaves your computer](docs/security.md#what-leaves-your-computer)
  before enabling integrations.

If you maintain a private AgentHub fork, [Approve & Promote](docs/agents.md#approve--promote-a-private-agenthub-release)
can test and install a reviewed private build through GitHub pull requests. It requires explicit host
configuration and leaves public publishing separate.

## Guides

[Setup](docs/setup.md) · [Agent connections](docs/agents.md) · [Phone access](docs/phone-access.md) ·
[Alerts](docs/notifications.md) · [Security](docs/security.md)

<details>
<summary><b>Why I built AgentHub</b></summary>

I saw [SlashVibe](https://kicktraq.com/projects/loda/slashvibe/) on Kickstarter, a little desk
display for keeping an eye on AI agents. I liked the idea. Then I realized the screen I needed was
already in my pocket. I built AgentHub so I could answer a question from the couch without opening
a laptop or buying another gadget.

</details>

## Development

```bash
AGENTHUB_DATA_DIR="$(mktemp -d)" npm test
npm run privacy-check -- --all
npm run demo
```

The tests use temporary boards, simulated agents and recorded terminal menus. Each integration
lives in `lib/lanes/`. Issues and pull requests are welcome. Please keep the project dependency-free
and run the tests and privacy check before sending a change.

## License

[MIT](LICENSE) © 2026 Jaly Web Studio. AgentHub is an independent project. Product names and marks
identify compatible software. Their owners do not sponsor or endorse this project.
