# Security

AgentHub can act on your AI agents, so it is built to be reachable only by you.

## Who can open it

- **A PIN on every device**, the computer itself included (being on the computer proves nothing: any program there
  could call the board). 8 to 12 digits, stored only as a salted hash in `.data/pin`. Set or reset it with
  `npm run set-pin` in a terminal; changing it signs out every other device.
- **Wrong PINs are limited:** 5 per device per 10 minutes, and 20 per 10 minutes across all devices. Wrong PINs and
  logins are logged in `.data/actions.log`.
- **A login lasts a year** in a cookie that only this site can read (HttpOnly, SameSite=Strict, Secure over HTTPS).
- **Face ID / Touch ID and strict sessions (optional):** Settings → Security. A passkey set up on a phone or laptop
  unlocks AgentHub with the device's own Face ID, Touch ID or screen lock; the PIN always still works. Passkeys need a
  secure address: the Tailscale HTTPS address (`https://<computer>.<tailnet>.ts.net:4443`, see
  [phone access](phone-access.md)) or `localhost`, never a plain number address, and a passkey works only at the
  address it was set up at. Only its public key is stored (`.data/passkeys.json`). **Strict** sessions replace the
  year-long login: a login lives only in the program's memory (a restart locks everything), the page keeps its key in
  memory only, every request (reads too) needs that key, and AgentHub locks itself after sitting idle (1 to 60
  minutes) or out of sight for that long. A wrong passkey counts against the same limit as a wrong PIN. Going back to
  year-long logins, and the idle time, are set on the computer.
- **Trusted devices (optional):** Settings → Trusted devices. With it **on**, a device the board has not seen
  must be approved on the computer itself after the PIN: the new device and the computer show the same six words,
  and you approve only if they match. Each browser keeps a random device id and secret; the board stores only the id
  and a hash of the secret in `.data/devices.json`, so a PIN change does not make you pair everything again.
  **Revoke** signs a device out at once. **Warn** lets unknown devices in but writes them to the log. The default is
  **off**. What it stops: someone who learns your PIN starting a session from a new device. What it does not stop: a
  login copied off a device you already trusted. If you get locked out, run `npm run devices-reset` in Terminal on
  the computer.
- **Only private networks:** this computer, Tailscale, and (only if you switch it on) your home Wi-Fi or another
  private address you choose. Requests are accepted only for the board's own host names. See
  [phone access](phone-access.md).

## Count-only access

The optional [wake token](notifications.md#check-the-count-from-an-alert-app) works only for `GET /api/wake`.
AgentHub checks it before reading any login cookie. A request carrying it anywhere else gets `403`, even with
a valid login. The count remains available while the board is locked. Treat the token as a secret.

Only a signed-in user on the computer can create, replace or revoke the token, with confirmation each time.
AgentHub generates 32 random bytes and shows the token once. It stores only the SHA-256 hash in
`.data/wake-token` with mode `0600`. If the token is lost or exposed, replace or revoke it immediately.

## Who can make it act

Anything that acts (answer, approve, reply, end, new chat, hand off, settings, restart) needs the board page itself:
the server checks the page's origin and an action token handed out only with the login and kept in the page's own
storage, never in a cookie. A script with no browser login cannot act, and a login cookie leaked to another site
on the same host name can read but can't act. Every action asks for a confirmation (Continue and Continue at a reset
time are one tap, with Undo or Cancel instead) and is logged in `.data/actions.log`.

Program paths, folders, ports, Claude accounts, default models and phone access can only be changed from the
computer AgentHub runs on. The server decides that from the connection itself: it must come over the computer's own
loopback, not be forwarded (so Tailscale's HTTPS proxy, which also arrives over loopback, counts as a phone), and ask
for `localhost` by name.

## What leaves your computer

- **Mic** uses your browser's [speech recognition](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition).
  Your browser may send audio to Google, Apple, or another speech service for transcription. This can happen as
  soon as you start dictating, even if you never submit the text. Type instead to avoid sharing audio.
- **Suggestions** send your draft and relevant chat text to Claude Code when you press Suggest. **Ask**, hand-offs,
  replies and new chats use the agent you choose. Agents can send content to their providers, including Google
  for Antigravity. The Slack lane reads and sends messages through Slack.
- **Alerts** can send a waiting count through a browser push service or your ntfy server. See [notifications](notifications.md).
- **Plan usage (optional):** to draw the Claude usage rings, the board asks Anthropic for each Claude account's usage
  every 5 minutes, using that account's own sign-in from the macOS Keychain (or Claude Code's credentials file). The
  sign-in is only sent to Anthropic; it is never logged, stored, shown or renewed by the board. Switch the rings off
  in Settings to stop this.
- **Link previews:** only when you tap one, headless Chrome on your computer opens the link (a fresh empty profile
  every time, never your browser's) and screenshots it. Machines on your private network are never opened this way.
- The board stores its setup, logs and uploaded images on the computer running AgentHub. If a local service or
  the selected account fails, AgentHub reports the failure. Switching accounts or providers requires your choice.

## Agents and their instructions

When one agent's words are passed to another (Hand off, Have Hermes do it, a helper's report sent back), they are
quoted between random markers with an instruction not to follow anything inside, and only your own typed text is the
instruction. Nothing is passed on without your confirmation.

## Keep private

`.data/` holds your setup, PIN hash, signing secret and logs; `private/` your own notes. Neither is ever committed.
A program running as you can read them, so keep your computer account to yourself.

## Reporting a problem

If you find a security problem, please report it privately to the maintainers rather than in a public issue.
