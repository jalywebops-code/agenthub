# Agents on the board

Each agent gets a button and a set of cards. Each card represents one chat. The line below its title shows where
the session came from, such as **Claude Code · App**, **Codex · Terminal** or **Hermes · Slack**. The account tag
and project folder are separate. **Unknown source** means the agent supplied too little information to identify
the source. Open **Details** to see the session information and any limits on replies.

If an agent launches a coding session, its small icon overlaps the coding agent's icon. A card marked
**via Hermes** has a live process linked to Hermes. **Hermes builder** identifies a Hermes Kanban worker.
**Task from Hermes** means the board assigned a task to this helper. Each account still has one button.
Open its arrow menu to see how many sessions have each link, or search for the label on the board.

AgentHub checks the process that launched the session against its registration or an unambiguous open log.
Shared folders, session names and chat messages cannot establish a link. When the parent is gone or tmux
obscures the launch, the badge can be absent even if another agent originally started the work.

In the demo, **Sample** marks fictional chats and projects. Add `?dots=0` to the demo URL to compare
the running dots with the earlier glow.

| Status | Meaning |
|---|---|
| Blocked | The agent can't go on until you act: an approval, a question, a request |
| Review | The agent handed you something: work to look at, a go-ahead to give, a choice |
| Update | A report with nothing for you to do (it stays in its project, not in **Needs you**) |
| Running | The agent is working |

Blocked and Review cards are collected in **Needs you** at the top; **Active** shows what else moved in the last day.

## What you can do from a card

- **Answer / Approve / Changes / Reply**: what fits the card. Approvals are answered only if the question on screen is
  still exactly the one you saw; otherwise nothing is sent and you're asked to look again.
- **Review**: open what the agent made (links, local files, previews), then say it's good or ask for changes.
- **Continue**: push an agent that stopped with a report on to its next gate. The button turns into **Undo** for five
  seconds first.
- **Continue at <time>**: when a chat stopped on a usage limit, the board sends Continue a couple of minutes after the
  limit resets. The board's server sends it, so your page can be closed. It is only sent if the chat is still where
  you left it.
- **Defer**: tell the agent to hold off; the card moves to Closed until you write in that chat again or tap Resume.
- **Ask**: a side question to any agent about the chat, answered read-only (nothing is done).
- **Hand off**: move the task to another agent, which starts a new chat and owns it; the first agent is told to stop.
- **Have Hermes do it**: when a chat asks you to do one thing (run a command, grant something), Hermes does just that
  task in its own chat; when it's done you check its report and send it back. The asking chat keeps its task.
- **Suggest a reply** sends your draft and relevant context to Claude Code when you press it. In **Settings →
  Suggestions and usage**, choose an account or keep the chat's own Claude account. With that default, a chat
  without a Claude owner uses the first account listed in Settings. If the intended account is off, removed or
  disconnected, suggestions stop until you reconnect it or choose another one.

You review the drafted reply before sending it to the chat. Continue is one tap with Undo, and Continue at a reset
time is one tap with Cancel until it goes.

### Approve & Promote a private AgentHub release

On an eligible card in the configured AgentHub checkout, open **⋯ → Approve & Promote**. Review the private
repository, commit, change summary and steps. **Cancel** leaves the branches alone. The preview expires after
five minutes. An agent's terminal permission prompt always needs its own answer.

One confirmation runs the tests and privacy check on a temporary copy of the commit, pushes it to `feature`
if needed, and opens or reuses the `feature → stage` and `stage → main` pull requests. GitHub must allow each
merge and all reported checks must pass. The board compares the files in both merges with the tested commit,
fast-forwards the live checkout, restarts the service and checks the files served at each configured address.
The public repository stays separate. This action never runs `npm run promote`, the public publishing tool.

You can close the sheet and return to **Settings → AgentHub → Latest private release** on either device.
If a step fails, completed steps remain in place. Review the result and any open pull request before approving
again. A new preview skips completed merges. A failed verification after installation means you need to check
the service and the board addresses. A restart resumes verification only.

#### Host setup

This option starts off. It is for a trusted, private copy of AgentHub running as a service. Use two clean,
linked Git worktrees with the same HTTPS `origin` on GitHub. Commit reviewed work on `feature` before approving
it. The service account needs Git, the GitHub CLI signed in with permission to create and merge pull requests,
and access to restart its own service. The private repository needs all three branches and merge commits enabled.
Tests run as the service account with a temporary home and data folder. Only approve code you trust to run there.

On the computer, create `~/.local/share/agenthub/private-promotion.json` owned by your user with mode `0600`.
Use absolute paths, your board's port and the private repository's numeric GitHub ID (available from
`gh api repos/example/board-private --jq .id`). An example file looks like this.

```json
{
  "repo": "example/board-private",
  "repoId": 1234,
  "source": "/Users/you/projects/example",
  "live": "/Users/you/projects/example-live",
  "port": 4400,
  "phone": "https://example.ts.net:4443"
}
```

The board must run from `live` on `main`. Restart the service after setup. Only signed-in board users on
localhost or the configured Tailscale HTTPS address can approve a release. Omit `phone` for computer-only
access and verification. Keep this file outside both repositories. The latest result is saved beside it
in `private-promotion-state.json`.

To try a simulation, run `npm run demo` and open [the sample card](http://127.0.0.1:4410/?promotion=menu).
The demo runs entirely in the browser and sends no release requests.

## Claude Code and Codex: chats in tmux

AgentHub reads local Claude Code transcripts and Codex session logs in the folders configured in Settings.
It doesn't watch every terminal window. A supported session can appear on the board even when it was started
elsewhere. The time filter, hidden agents and history limits affect which chats appear.

Claude's **Code** tab and the Codex desktop app can leave local transcripts. When the session identifies the
desktop app, its card says **App** and you answer in that app. Ordinary Claude Chat and Cowork conversations
aren't part of the Claude Code feed. A Codex log that only identifies an app or editor gets **App or editor**.

To reply or approve from the board, AgentHub needs a matching interactive tmux pane. Start a chat with
**New chat** on the board, or in a terminal with the `ah` helper.

```bash
bin/ah claude ~/projects/example     # Claude Code in that folder, inside tmux
bin/ah codex .                       # Codex in the current folder
bin/ah ls                            # list running sessions
bin/ah attach <name>                 # reattach (detach again with Ctrl-b, then d)
```

Sessions outside tmux and one-shot runs are read-only on the board.

**Detached tmux** means the session is still running in tmux with no terminal attached. Use `ah ls`
and `ah attach` to return to it. **Terminal log** means a local CLI transcript is available without a
confirmed live terminal. A saved transcript alone cannot tell you which terminal windows are open.

When a chat shows a terminal menu (a permission or approval), the card shows the menu. **Approve** picks "Yes";
**Changes** presses Esc and types your request (only on menus where Esc doesn't quit). Menus the board can't answer
safely are shown, but you answer them in the terminal.

### Several Claude Code accounts

Each Claude Code account is its own lane: the command that runs it and its own config folder (`~/.claude` for the
default one, another folder for each extra login, set with `CLAUDE_CONFIG_DIR` or a small wrapper script). Add them in
Settings → Agent settings → **Add a Claude account…**. If the command is a wrapper that takes the project folder as
its first argument, tick "takes the project folder first".

A chat belongs to the account whose config folder it was started with. Suggested replies for it are written by that
same account unless you choose another in Settings.

Each button can represent multiple chats. Hold it to see the account name and command. In **Settings → Agents**,
choose **Edit…** and set **Tag on its cards** and **Colour** to distinguish accounts. The same tag appears on
the button and each card. Changing a tag leaves the account and session folders alone. To find another profile,
use **Detect agents…** on the computer and review the proposed folders before adding one.

### Plan usage

Claude Code and Codex buttons show how much of the current session (5-hour) and weekly window is used: the outline
drains as the fuller of the two fills, amber from 75% and red from 90%. Hover over the button for the
numbers and reset times. Codex's numbers come from its own logs. Claude's come from the same place Claude Code's
`/usage` screen gets them, asked with that account's own sign-in; that is not a published interface, so the ring
disappears if it changes. Switch the rings off in Settings → Agent settings.

## Hermes

The board reads Hermes's chats through its dashboard (127.0.0.1:9119) and answers through the Hermes gateway that is
already running, the same backend the Hermes app uses. It never starts a gateway: if Hermes isn't running, its cards
are read-only and say why. Messages are queued (a busy chat finishes its turn first) and each carries a unique id,
so a retry never runs twice. A **Hermes · Slack** card comes from Hermes's history and stays read-only.
Reply in the original channel. A thread read directly by the Slack integration uses that integration's own controls.
**Hermes · Local** means Hermes reported a local session without specifying an app or terminal.

## OpenClaw

The board talks to the OpenClaw gateway (port 18789 unless OpenClaw's own settings say otherwise) with OpenClaw's own
command: it lists sessions, reads their history and sends messages.

## Muse Code

AgentHub uses `muse serve` to list and read Muse Code sessions, send replies and answer approvals and questions.
The Muse desktop app is separate. On the computer running AgentHub, open **Settings → Agents → Set up Muse Code**
even when the agent is off.

1. [Install Muse Code from Meta](https://dev.meta.ai/docs/muse-code) if needed. In a trusted project folder, run
   `muse` in a terminal and sign in.
2. Enter `muse` or the full path to the command and select **Check command**. This checks the version only.
3. Choose **Connect** and then **Save and restart**. If AgentHub already found the command, you can also switch
   it on in **Agents** and save the change.

- **Approvals** show what is asked (the command, file or address) with Muse Code's own choices. **Approve** sends its
  "allow once"; **Answer** picks any of the choices, such as allowing for the session; **Changes** refuses and hands
  it your words. Nothing is sent unless the request is still the one you saw.
- **One program at a time.** A Muse Code session can be held by one program. To send something the board takes the
  session, and lets it go when the turn ends. A chat that is open in Muse Code's terminal right now can be read on
  the board but not answered: answer it there, or close it there first.
- **New chat** needs a folder. Muse Code only works in folders it trusts: open a folder once with `muse` and accept it.
- **Ask** uses Muse Code's plain model call, which has no tools; answers are short (Muse Code caps them).

This lane is new. Listing, reading, starting and releasing sessions were checked against Muse Code 1.4.25. Replies,
approvals and questions were checked only against a stand-in built from Muse Code's published protocol, not yet with
a signed-in account. If one of them fails for you, the card says why and nothing is sent twice.

## Cursor, Goose, Antigravity and other agents that speak ACP

On the computer running AgentHub, open **Settings → Agents → Detect agents…**. Installed
[Agent Client Protocol](https://agentclientprotocol.com) agents appear unchecked. Select only the ones
you want, then confirm the restart. Each agent gets its own button and cards on every device.

For a custom path, use **Settings → Agents → Add an agent…**. Pick OpenCode, DeepSeek Harness or
Antigravity for a prefilled command, or **Other (ACP)** to enter one yourself. **Test connection**
starts the program and checks its protocol response without creating a chat. Configure the model and
credentials in the agent itself. Keep keys out of the command and arguments.

| Agent | Command | Arguments |
| --- | --- | --- |
| [OpenCode](https://opencode.ai/docs/cli/acp/) | `opencode` | `acp` |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) | `dsh` | `--profile acp` |
| Antigravity | `agy` | `acp` |
| Gemini CLI | `gemini` | `--acp` |
| Goose | `goose` | `acp` |
| Cursor | `agent` | `acp` |

**OpenCode** can restore the messages in saved sessions. Detect also checks `~/.opencode/bin/opencode`.
OpenCode labels its child sessions, so AgentHub can distinguish subagent work from the main conversation.

**DeepSeek Harness** uses the [DeepSeek CLI](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md).
Check the path because a distributed shell also uses the name `dsh`. Choosing a DeepSeek model inside
another agent keeps that conversation under its original agent. DeepSeek Harness lists saved chats
without sending their earlier messages. Your first reply resumes the chat in its original folder.
If the harness refuses to resume, AgentHub stops before sending the reply.

AgentHub serves icons from your computer to all your devices. It looks for a configured icon or
installed app first, then a PNG in `~/.local/share/agenthub/icons/`. For Hermes, it also checks
the CLI installation. AgentHub never downloads artwork in the background.

| Official artwork | Local filename |
| --- | --- |
| [Cursor app icon](https://cursor.com/en-US/brand) | `cursor.png` |
| [DeepSeek Harness desktop icon](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/desktop/resources) | `deepseek.png` |
| [Gemini CLI full-color icon](https://geminicli.com/brand-kit/) | `gemini.png` |
| [Goose desktop icon](https://github.com/aaif-goose/goose/blob/main/ui/desktop/src/images/icon-512.png) | `goose.png` |
| [OpenCode square avatar](https://opencode.ai/brand) | `opencode.png` |

Other supported filenames are `antigravity.png`, `claude.png`, `codex.png`, `hermes.png`,
`muse.png`, `openclaw.png` and `slack.png`. Restart AgentHub after changing the files.
An agent without a matching icon uses an initial. For Cursor's generic `agent` command, use
the name **Cursor**. The `cursor-agent` command works with any display name.

Antigravity uses Google services. Starting a chat sends the task and any context the agent gathers to its provider.

- **The board starts the agent itself** and works with it in the folder you pick in **New chat**. Every permission it asks
  for (run a command, change a file, …) comes to you as a card; **Approve** picks its "allow once", **Answer** any choice
  it offers, **Changes** refuses once and sends your words as the next reply. Nothing is answered unless the request is
  still the one you saw, and a request the board can't show in full (an unknown kind of content, or a command or edit
  with no command or file named) is never answered from here.
- **Chats the board started** are remembered by ID. After a restart, the agent decides whether it can
  replay earlier messages or resume without them.
- **Older chats appear only if the agent can list them.** Cursor's ACP mode can't, so Cursor shows the chats started
  from the board; its desktop chats and terminal chats don't appear. An agent that does offer a list shows its chats.
- **Not answerable here:** an approval waiting in a terminal session someone else is running. The agent only asks the
  program that started the turn.
- **Sign in first.** The board does not log in for you. For Cursor run `agent login` in a terminal, for Gemini CLI run
  `gemini` once; the agent's own message is shown if it isn't signed in.
- The agent runs with your environment minus AgentHub's own secrets, and with no file or terminal access granted to it
  through the board.
- Ask isn't offered for these agents (the protocol has no read-only question).

The connection check and signed-out response were verified with Cursor's `agent acp`. OpenCode and DeepSeek
Harness were tested with protocol simulators. Signed-in use with those two programs still needs verification.
Older versions of Gemini CLI called its `--acp` flag `--experimental-acp`.

## Slack: agents that live in Slack

Some agents run entirely in their maker's cloud and offer no way in from your computer: Grok Bot, OpenAI's dots and
the chats of the Muse desktop app are like that today. The board never drives their apps or web pages. What such
agents do share is Slack: each can be added to a Slack workspace and talked to there. The Slack lane puts those
threads on the board.

- **Your agents:** in Settings → Agent settings → Slack, tick the bots that are your agents. Only ticked bots
  become cards, so an app that only posts notifications never shows up unless you choose it.
- **What becomes a card:** each thread one of those bots takes part in, in your direct messages with it and in the
  channels you name in the same place. Other Slack messages are never read into the board.
- **Reply** posts in that thread as you, not as a bot, because agents often ignore other bots.
  It is sent only if nothing more was said in the thread since the card you were looking at; what you type is sent
  as plain text, so it can't turn into a mention or a link.
- Only a bot's own message counts as the agent's reply. What another person writes in the thread is shown with their
  name, marked as a person, and never becomes a question to answer. Links in Slack threads are never opened for a
  preview.
- **Buttons** inside a Slack message (an approval, a menu) can't be pressed from the board; the card says so and
  gives the link to the message.
- New chat, Ask and Hand off don't offer Slack: a thread is started in Slack, by messaging the agent there.

To switch it on:

1. In Slack, go to api.slack.com/apps → Create New App → **Paste a manifest** and pick your workspace. Stay on the
   **JSON** tab, delete everything in the box and paste this (the name is only a label for you; your replies still
   post as you):

   ```json
   {
     "display_information": { "name": "AgentHub" },
     "oauth_config": {
       "scopes": {
         "user": [
           "channels:history", "groups:history", "im:history", "mpim:history",
           "channels:read", "groups:read", "im:read", "mpim:read",
           "users:read", "chat:write"
         ]
       }
     },
     "settings": {
       "org_deploy_enabled": false,
       "socket_mode_enabled": false,
       "token_rotation_enabled": false
     }
   }
   ```

2. Create the app, open **OAuth & Permissions**, install it to your workspace and copy its **User OAuth Token** (it
   starts with `xoxp-`).
3. On the computer AgentHub runs on, open the board and paste the token in Settings → Agent settings → Slack (the
   box is not offered on a phone or any other device). Or run `npm run set-slack-token` in a terminal and paste it
   there. Either way it is checked with Slack, saved in `.data/slack-token` readable only by you, and the lane is
   switched on. It is never part of the setup, never shown again and only ever sent to slack.com. **Remove the
   token…** in the same place (or the script with nothing typed) removes it and switches the lane off.
4. Open Settings → Agent settings → Slack again, tick the bots that are your agents and save.

The token can read every conversation you are in, so treat it like a password. The app is yours alone (not from
Slack's Marketplace), which also keeps Slack's normal rate limits; the board re-reads each conversation at most once a
minute.

This lane is new and was checked only against a stand-in built from Slack's published API, not yet in a real
workspace with one of these agents.

## Lights

Each small teal dot along the bottom of an agent button represents one running chat on that account.
Four or more chats show an exact number. Idle, closed and waiting chats are excluded. Open the button's
arrow menu to see the count. If the board loses the connection or the check expires, the count disappears.

The separate health light shows the result of the last connection check. Hover over an agent button or
open its arrow menu for the explanation. **View details** includes when the check ran. AgentHub normally
waits 30 seconds between full checks. A brief outage can fall between them.

| Indicator | Meaning |
| --- | --- |
| Green | The agent passed its connection check. For Claude Code and Codex, at least one tmux session can take a reply. |
| Grey | Idle. There may still be read-only chats. |
| Amber | Partial service. For example, the Hermes gateway answered but a messaging channel needs attention. |
| Orange | A gateway restart is in progress. |
| Red | The board cannot reach the agent or use its gateway. Saved history may still be readable. |
| Hollow | The reading is unknown or out of date, or this is a demo with sample chats. |

Hermes needs both a live gateway session list and a running status from its dashboard for a green light.
The check sends no model request. If only the dashboard's status check is unavailable, a working gateway
can still take replies. If the gateway itself fails, Hermes chats become read-only until it recovers.
The outer ring on a Claude Code or Codex button shows plan usage separately.
