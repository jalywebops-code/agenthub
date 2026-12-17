# Setting up AgentHub

AgentHub shows what your [connected agents](agents.md) are doing and which chats need your attention.
You can answer from a browser on your computer or phone. The board runs on plain Node.js with no npm
dependencies and stores its data locally.
See [what leaves your computer](security.md#what-leaves-your-computer) before using dictation or connected services.

## Requirements

- macOS or Linux.
- Node.js 20 or newer.
- tmux, so the board can answer Claude Code and Codex chats (`brew install tmux`, or `sudo apt install tmux`).
- At least one supported agent for the live board. The [demo](../README.md#try-the-demo) works without one.
- Optional: Google Chrome or Chromium, for link previews (found by itself on Linux; without it, previews say so).
- Optional: Tailscale, to open the board from your phone ([phone access](phone-access.md)).

## Install

```bash
git clone https://github.com/jalywebops-code/agenthub.git
cd agenthub
npm start
```

Open http://localhost:4400 on the same computer. A short welcome takes it from there:

1. **Choose your PIN** (8 to 12 digits). Every device logs in with it once. It can only be created like this on the
   computer AgentHub runs on; elsewhere, or over SSH, use `npm run set-pin`.
2. **Your agents.** The welcome screen shows the state of each built-in agent and the next step to take.
   Tick the ones you use. **Check again** after you fix something. tmux is checked too.
   To add OpenCode, DeepSeek Harness or another ACP agent, use **Settings → Agents → Detect agents**.
3. **Your phone** (optional): AgentHub already works on this computer; see [phone access](phone-access.md).
4. **Start with your computer:** one button, the same as `npm run install-service`.

You can open the welcome again any time: Settings → Agents → Setup guide. Behind it, AgentHub keeps its setup in
`.data/setup.json`; the first start already ran **Detect**, which fills in what it finds and switches off agents it
doesn't find.

## Start at login

```bash
npm run install-service      # start at login and restart after a crash
npm run uninstall-service    # remove it again
```

On macOS this is a launchd agent called `local.agenthub`; on Linux a systemd user service called `agenthub`
(`systemctl --user status agenthub`). Pass `-- --label <name>` for another name (it must end in `agenthub`). When
Hermes is on, a second helper keeps Hermes's dashboard running on 127.0.0.1:9119 for the board. Don't run `npm start`
as well while the service is installed: both would want port 4400.

## On a server

AgentHub runs on a Linux server too (a cloud droplet, a home server), with your agents installed there. Over SSH:

```bash
sudo apt install tmux                     # plus Node.js 20 or newer
git clone https://github.com/jalywebops-code/agenthub.git && cd agenthub
npm run set-pin
npm run setup                             # finds your agents and asks before saving each finding
npm run install-service
loginctl enable-linger $USER              # keep it running when you're not logged in
```

Everything else is in Settings. Open them from your own computer through an SSH tunnel, which makes your browser count
as the server itself (so computer-only settings can be changed):

```bash
ssh -L 4400:localhost:4400 <your server>    # then open http://localhost:4400
```

From your phone, use Tailscale on the server ([phone access](phone-access.md)). Never open port 4400 to the internet.

## Settings

Everything else is in **Settings** (the gear):

- **Board** sets the default time window and which projects start folded. Under **On this device**, choose
  a theme and style. Tap the logo to refresh with a bounce, or turn off **Playful logo** for a spin.
  The choice takes effect immediately on that phone or computer. Reduced motion keeps the logo still.
- **Suggestions and usage** lets you choose the Claude account and model for drafts and switch off plan-usage rings.
- **Optional features** lists switches that start off. Only the computer running AgentHub can change them.
  The [wake token](notifications.md#check-the-count-from-an-alert-app) lets an alert app read the waiting count.
  Creating, replacing or revoking it takes effect immediately.
- **Agents** lets you turn agents on or off and pick a model for new Claude Code and Codex chats. **Detect** finds agents again later and
  proposes fixes for anything missing or broken (it never replaces a path that works).
  - **Paths…** per agent and **Edit…** per Claude account: program commands, folders, ports.
  - **Add a Claude account…** for a second (or third) Claude Code login: its command and its own config folder
    (see [agents](agents.md#several-claude-code-accounts)).
- **Projects:** how chats group into projects. Every folder in your projects folder is a project unless you put
  several in a group or leave some out.
- **Phone access:** where the board can be opened, and how to reach it from your phone.
- **On this device** (under Board) lets you choose **Appearance** (match this device, light or dark) and **Style**
  (classic or tactile). The sun/moon button is in the **All**, agent and **Settings** menus and in the computer header.
  Use the padlock beside the sun/moon button in a menu to lock the board on this device.
  You can also hide an agent on this device before sharing a screenshot. To set the appearance or style from
  the address, use `?theme=light|dark` or `?style=classic|tactile`.
- **PIN:** change it (every other device is signed out).

Program paths, folders, ports, Claude accounts, default models and phone access can only be changed on the computer
AgentHub runs on, never from a phone. Changes to these settings ask for confirmation, appear in `.data/actions.log`
and restart the board to apply them. The page reconnects by itself after a few seconds.

## Files

| Where | What | Shared? |
|---|---|---|
| `.data/` | Your setup, PIN hash, settings, logs of actions, caches | Never: keep it private |
| `logs/` | The server's log | Never |
| `private/` | Your own notes, specs and plans (git ignores it) | Never |
| `setup.local.json` | Optional: a starting setup for a brand-new install, read once (git ignores it) | Never |
| everything else | The board itself | Yes |

## Updating

Pull the new version and restart the board (Settings → Restart AgentHub, or `npm start` again). Your setup in
`.data/` is kept; new settings get their defaults.
