# Alerts when you are needed

AgentHub can tell you when an agent is waiting on you (an approval, a question, or a result to review), on your phone and on the computer it runs on. Open **Settings → Notifications**.

**What an alert says.** Only how many are waiting: "2 waiting on you". Never a chat title, a folder, or anything an agent wrote, so a lock screen or a push service learns nothing about your work. A restart announces nothing, and the same chat is announced at most once every 10 minutes.

## The ways to be told

| Way | Works with AgentHub closed | Sound | Needs |
|---|---|---|---|
| Chime in the page | No (the page must be open) | A two-note chime | Touch the page once after loading so the browser allows sound |
| Tab title and app badge | No | None | Nothing: the title shows `(2) AgentHub` |
| Mac notification | Yes | The "Glass" chime | AgentHub running on a Mac; allow notifications for the script runner in System Settings → Notifications |
| Push to a phone or browser | Yes | The device's own alert sound | The HTTPS address (see below) |
| Your own ntfy server | Yes | The ntfy app's sound | An ntfy server you run |

## Push to a phone

1. Open AgentHub at its HTTPS address (the Tailscale `…ts.net` one; see [phone access](phone-access.md)) or at `localhost`. Plain `http://` addresses cannot do push.
2. On an iPhone or iPad (iOS 16.4 or later), first use Share → Add to Home Screen and open AgentHub from the new icon. Safari tabs cannot receive push on iOS.
3. Settings → Notifications → **Turn on alerts to this device**, and allow notifications.
4. Press **Send a test alert**. The device should show "AgentHub: Test: 2 waiting on you".

Push is delivered through your browser maker's push service (Apple, Google, Mozilla or Microsoft). It sees that an alert was sent to a device, and never what it says: the text is encrypted for your device alone. If that is not acceptable, use your own ntfy server instead.

## Your own ntfy server

Run an [ntfy](https://ntfy.sh) server where only you can reach it (for example on your Tailscale network), then on the computer AgentHub runs on enter its address and a hard-to-guess topic. Anyone who knows the topic can read the alerts, so treat it like a password. Only the computer AgentHub runs on can set the Mac alert and ntfy; any logged-in device can add or remove itself for push.

## Turning it off

Each device has its own switch under Settings → Notifications: the chime checkbox, **Turn off alerts to this device**, the Mac checkbox and the ntfy checkbox. A device that stops accepting alerts is removed automatically.
