# Agents on the board

Each agent gets a button in the top bar and a lane of cards. A card is one chat. Its status says what it needs:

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
- **Suggest a reply**: in the reply box, asks for the reply you'd most likely send. Only when you press it.

Nothing is sent to an agent without a confirmation, except Continue (one tap, with Undo) and Continue at a reset time
(one tap, with Cancel until it goes).

## Claude Code and Codex: chats in tmux

The board reads every Claude Code and Codex chat on your computer, but it can only type into chats running inside
tmux. Start them with **New chat** on the board, or in a terminal with the `ah` helper:

```bash
bin/ah claude ~/projects/example     # Claude Code in that folder, inside tmux
bin/ah codex .                       # Codex in the current folder
bin/ah ls                            # list running sessions
bin/ah attach <name>                 # reattach (detach again with Ctrl-b, then d)
```

Chats started any other way are read-only on the board; their cards say so.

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

To tell the accounts apart, give each one a short **tag** and a **colour** (Edit… on the account): its button then
reads "Claude" with the tag as a small coloured badge (e.g. a green JWS and a blue WORK), and its cards carry the same
badge by the folder. The default account (the plain `claude` command) is always just "Claude".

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
so a retry never runs twice. Chats from other channels (Slack, Telegram, kanban) are read-only.

## OpenClaw

The board talks to the OpenClaw gateway (port 18789 unless OpenClaw's own settings say otherwise) with OpenClaw's own
command: it lists sessions, reads their history and sends messages.

## Muse Code

The board talks to Muse Code (Meta's command-line agent) through its own `muse serve` mode: it lists sessions, reads
them, sends replies and answers approvals and questions. Detect switches the lane on when it finds the `muse` command;
sign in once by running `muse` in a terminal.

- **Approvals** show what is asked (the command, file or address) with Muse Code's own choices. **Approve** sends its
  "allow once"; **Answer** picks any of the choices, such as allowing for the session; **Changes** refuses and hands
  it your words. Nothing is sent unless the request is still the one you saw.
- **One program at a time.** A Muse Code session can be held by one program. To send something the board takes the
  session, and lets it go when the turn ends. A chat that is open in Muse Code's terminal right now can be read on
  the board but not answered: answer it there, or close it there first.
- **New chat** needs a folder. Muse Code only works in folders it trusts: open a folder once with `muse` and accept it.
- **Ask** uses Muse Code's plain model call, which has no tools; answers are short (Muse Code caps them).
- The board shows Muse Code sessions only. Chats in Meta's desktop app are not on your computer.

This lane is new. Listing, reading, starting and releasing sessions were checked against Muse Code 1.4.25. Replies,
approvals and questions were checked only against a stand-in built from Muse Code's published protocol, not yet with
a signed-in account. If one of them fails for you, the card says why and nothing is sent twice.

## Cursor, Goose, Antigravity and other agents that speak ACP

Many coding agents can be driven by a program through the open [Agent Client Protocol](https://agentclientprotocol.com):
Cursor's command-line agent (`agent acp`), Goose (`goose acp`), Gemini CLI (`gemini --acp`), Google Antigravity (`agy acp`), and others such as
OpenCode (see each one's own docs for its ACP mode). Add one in Settings → Agent settings → **Add another agent…**: a
name, its command and its arguments. Detect offers Cursor, Goose, Gemini CLI and Antigravity when it finds them. Each agent you add
gets its own button and cards.

- **The board starts the agent itself** and works with it in the folder you pick in **New chat**. Every permission it asks
  for (run a command, change a file, …) comes to you as a card; **Approve** picks its "allow once", **Answer** any choice
  it offers, **Changes** refuses once and sends your words as the next reply. Nothing is answered unless the request is
  still the one you saw, and a request the board can't show in full (an unknown kind of content, or a command or edit
  with no command or file named) is never answered from here.
- **Chats it started come back after a restart** (the board remembers their ids and asks the agent to load them).
- **Older chats appear only if the agent can list them.** Cursor's ACP mode can't, so Cursor shows the chats started
  from the board; its desktop chats and terminal chats don't appear. An agent that does offer a list shows its chats.
- **Not answerable here:** an approval waiting in a terminal session someone else is running. The agent only asks the
  program that started the turn.
- **Sign in first.** The board does not log in for you. For Cursor run `agent login` in a terminal, for Gemini CLI run
  `gemini` once; the agent's own message is shown if it isn't signed in.
- The agent runs with your environment minus AgentHub's own secrets, and with no file or terminal access granted to it
  through the board.
- Ask isn't offered for these agents (the protocol has no read-only question).

Checked against Cursor's real `agent acp`: it starts, reports what it can do, and refuses a new chat with its own sign-in
message when signed out. Replies, approvals and history were checked only against a stand-in built from the protocol,
not yet with a signed-in agent. Gemini CLI's `--acp` flag is the one its own docs give; it was not run here (older
versions called it `--experimental-acp`). If one fails for you, the card says why.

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

The light on each agent button says whether the board can act on that agent right now: green ready, grey nothing
running, orange restarting, red down (the agent isn't running, or the board can't find or reach it). Hover or press
and hold the button for the reason.
