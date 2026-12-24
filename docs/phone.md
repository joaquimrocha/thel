# Browser access

thel can serve a page that shows its sessions and terminals in a web
browser: on your phone or another computer on your
[Tailscale](https://tailscale.com) network, and in a browser on thel's own
computer. Turn it on in **Settings > Remote**. The terminals keep running
in thel's window while you use them from the page.

The page shows one profile at a time; pick it at the top. On a phone, the
other screens have the profile's thel mark next to Back, to pick another
one and go to its list. Its sessions
are grouped by repo, as in thel's sidebar with grouping on. It lists the
sessions with a running terminal; **Show inactive** adds the others, such as
sessions not shown since thel restarted, whose terminals start only when
shown. **Start** asks the window to start one, without switching what the
window shows. A profile whose window is closed has **Open it in thel**,
which opens its window. The filter box keeps the sessions whose name, repo
or a tab's name matches.

Sessions on [other machines](remote-machines.md) show too, marked with their
machine. Their terminals open there, over thel's SSH connection to that
machine, so a linked device can type on it as thel's window can. While thel
has lost the machine, its tabs show as not started. The page sends no image
to such a terminal, and starts no new session beside it, since both would
use this computer's files.

- **On a wide screen with a mouse** (768 px and up), the page looks like
  thel's window, in its theme, terminal font and colours: the sessions in a
  sidebar, and the picked one with its panes and tabs, every pane live.
  **+** adds a tab to a pane, the arrow next to it adds one that runs a
  launcher you pick, the split buttons split it, a tab's **X**
  closes it (asking first while a command runs), and a double click renames
  a tab or a session. thel's window makes each change, so it shows there
  too. The session and tab you pick stay in the page, and the window keeps
  showing its own. Ctrl+Shift+C copies the selection, and Ctrl+Shift+V
  pastes.
- **On a phone**, the page goes a step at a time: the repo groups, a group's
  sessions, a session's tabs, then the terminal, full screen with two rows
  of keys a phone keyboard lacks or hides: Esc, Tab, Ctrl, Ctrl+C, the
  arrows (hold one to repeat it) and Enter. Ctrl applies to the next key,
  typed or on the bar; a second tap keeps it on until a third. **Fn** swaps
  the top row for Home, End, Page Up, Page Down, `|` and `~`. These keys
  scroll the terminal back to the bottom, as typing does. **Select** shows
  the terminal's text, scrollback included, as plain text: press and hold to
  select it and copy it with the phone's own menu, or **Copy all**. **Done**
  goes back to the terminal. **Cmds** lists thel's launchers that have a
  command, such as a `git status` launcher, to type into this terminal:
  **Run** types it and presses Enter, **Paste** only types it. Launchers
  whose command uses `__SESSION_DIR__` and the like are left out. While the
  page is open, a banner says when another tab finishes a command or needs
  attention; tap it to open that tab. For notifications while the page is
  closed or the phone is locked, see [Notifications](#notifications). The
  terminal's name at the top lists the session's other
  running tabs, to switch to one. **A−** and **A+** change the text size,
  kept by that browser. A tab's **⋯** renames or closes it. **New tab**,
  under a session's tabs, opens a tab that runs one of thel's launchers, and
  shows it. **+** at the top starts a new session beside the profile's
  others: in a repo, on a new branch in its own worktree as thel's New
  Session makes it, or in the repo's main checkout with no branch; or in the
  folder of a session in no repo. It runs the launcher you pick, and opens.
  thel's window keeps showing its own session.

## On the home screen

The page has a web app manifest, and a tip at the top says how to add it,
until you close the tip or open the page from its icon.

| Browser | What you get |
|---|---|
| Safari on iPhone or iPad | Share > **Add to Home Screen** opens it full screen with thel's icon |
| Chrome on Android | With [HTTPS](#https), Menu > **Install app** (Chrome 108 and later), or **Install thel** when the tip offers it. Without, Menu > **Add to Home screen** gives a shortcut that opens a Chrome tab |
| Chrome or Edge on this computer | **Install thel** in the tip, or the install icon in the address bar. 127.0.0.1 counts as secure |

## Notifications

**Turn on**, on the page's top screen, has thel send that device the
notifications thel shows, by the same settings in **Settings >
Notifications**: a finished command, an agent's question or permission
request, a bell. They come only while that device drives: it is the one
you last typed into a terminal on, in the last 15 minutes. Typing in a thel
window or on another device's page ends that at once, as do a passkey page
locking again and turning browser access off. A terminal open on that device's page sends
it none, as the page shows it. While a device
drives, a terminal on screen in thel's window notifies too, as you are not
looking at it. Tapping a notification opens its terminal on the page.

- They need [HTTPS](#https), and on an iPhone or iPad the page added to the
  Home Screen and opened from there (iOS 16.4 or later).
- They go through the push service of the device's browser: Google's for
  Chrome and Android, Apple's for Safari, Mozilla's for Firefox. thel
  encrypts each one for that browser (RFC 8291), so the push service sees
  when one goes and how big it is, not what it says. thel signs them with a
  key of its own, `web-push-key.p8` in its config folder, and sends them
  with `curl`. It sends only to those services' addresses.
- Unlinking the device, or **Turn off**, stops them.

## Opening it

| From | Address | Needs |
|---|---|---|
| Your phone or another device | `http://<machine>.<tailnet>.ts.net:7339/` (`https://` with [HTTPS](#https)) | Tailscale on both, signed in as the same user, and the device [linked](#linking-a-device) once |
| This computer | `http://127.0.0.1:7339/`, linked from **Open in this computer's browser** in Settings | The browser [linked](#linking-a-device) once |

The page is served by thel's app, not by its daemon, so it stops when you
quit thel. Run thel outside any container. Over Tailscale, MagicDNS must be
on for the tailnet (the default), and "Use Tailscale DNS" on in the phone's
Tailscale app. Without a connected Tailscale, only this computer can open
the page, and Settings shows only this computer.

## Linking a device

A device or a browser needs a key before it can see your sessions. To
link another device:

1. In thel, **Settings > Remote > Link a device**, tab **Another device**,
   shows a QR code and an eight-digit code. They work once, for two minutes.
2. Scan the QR with the device's camera, or open the page's address on the
   device and type the code. Type it on a computer without a camera, and in
   an app added to an iPhone's home screen, which doesn't share Safari's
   storage. The page then shows a six-digit match code.
3. thel's Settings shows the device's Tailscale name and its match code. If
   they match, press **Link**.

A browser on this computer links from thel: tab **This computer** of the
same dialog, or **Open in this computer's browser**, opens the page with a
one-time code. The page shows a match code, and thel's **Settings >
Remote** shows its name, such as "Firefox on this computer", with the same
code. Press **Link** there. Opened any other way, the page says to open it
from thel. Each browser links on its own, and one that links again with
the key it had replaces its old entry.

The device keeps its key in the page's storage, so it stays linked across
thel restarts. The key works only from where it linked, the Tailscale
device or this computer, and thel keeps only its hash, in its config
folder (`web-devices.json`).

Settings lists the linked devices, and so does the button next to the
profile name at the top of thel's window, which shows how many are
connected now: with a terminal open on the page, or a request in the
last 10 seconds. Its dialog also links new ones. **Remove** forgets a
device and ends its open terminals on the page. A device linked again
replaces its old entry.

A device or browser that asks to link opens the link dialog in the thel
window you use.

### With a passkey

On [HTTPS](#https), a phone that can keep a passkey behind its screen lock
offers **Link with a passkey** before step 3. It makes a passkey for this
machine's name, and the request shows in thel only after that, marked
"with a passkey".

On HTTPS, the **Link a device** dialog has **Require a passkey** above the
QR code, on by default. Its code then links a device only with a passkey,
and the phone doesn't offer to link without one. Turn it off for a device
whose browser can't make a passkey: thel makes a new code. thel trusts
the browser to keep the passkey behind the screen lock: it asks for no
proof of the hardware, so a program with the code can link a key of its
own. The code and the owner's click are what keep others out.

- The device gets no lasting key. Each time the page opens in a new tab,
  **Unlock** asks for the phone's face, fingerprint or PIN, signs a fresh
  challenge from thel, and gets a session key. That key works for 12
  hours, from that Tailscale device only, while the tab lives. Turning
  browser access off ends them all.
- A tab that comes back after 15 minutes in the background locks: thel
  ends its session key, and the page asks to unlock again. thel also ends
  any session key unused for 15 minutes, so it stops working even if the
  page never comes back to say so.
- A copy of the browser's data is no use after that, and someone holding
  the unlocked phone still needs its lock.
- iCloud Keychain and Google Password Manager sync passkeys to your other
  devices. That alone gets no one in: thel still checks the Tailscale
  device the phone linked from.
- A passkey device needs HTTPS. If the certificate expires, the page says
  so until you **Renew** it. A lost passkey: **Remove** the device and link
  it again.

The key belongs to the page's address: after a switch to [HTTPS](#https),
or opening it by IP address instead of by name, the device must link again.
So must a browser that clears the page's storage, such as Safari after
seven days without a visit.

## HTTPS

By default the page is plain HTTP. Tailscale encrypts the traffic between
your devices, but the browser treats the page as insecure and limits some
features, such as installing it as an app on Android.

**Use HTTPS…** in Settings gets a certificate for this machine's Tailscale
name with `tailscale cert`, run as root through `pkexec`, so the system asks
for your password. thel keeps it in its config folder (`web-certs/`),
readable by you only, and serves HTTPS on the Tailscale addresses from then
on. Loopback stays HTTP. Old `http://` bookmarks on other devices stop
working, and each device links again at the `https://` address.

- It needs **HTTPS Certificates** on in the Tailscale admin console (DNS
  page). That publishes this machine's name, `<machine>.<tailnet>.ts.net`,
  in the public Certificate Transparency logs.
- The certificate lasts 90 days. Settings shows its end date, in red in the
  last two weeks, and **Renew** gets a new one, with your password again. An
  expired one is not used: the page goes back to HTTP, and Settings says so.

## Who gets in

thel listens on port 7339 of loopback and of this machine's Tailscale
addresses only, so your local network and the internet never reach it. It
changes none of Tailscale's settings: it reads its state and, when you ask
for HTTPS, gets a certificate.

- **From another device**, it asks Tailscale who the source address belongs
  to (`tailscale whois`) and closes the connection unless it is the owner of
  this computer. Another tailnet user or a tagged device gets nothing. One
  address can stand for many devices, such as a subnet router's whole LAN,
  so the page's data and terminals also need a [linked](#linking-a-device)
  device's key, or with a [passkey](#with-a-passkey), a session key it
  signed for.
- **From this computer**, any program could connect, including a sandboxed
  agent that thel runs. So the page's data and terminals need a linked
  browser's key, and a browser asks to link only with the one-time code
  thel opened it with. On Linux, thel also closes a connection from another
  user's program, so another account on this computer gets nothing, even
  with a key it found. The browser keeps its key in the page's own storage
  (localStorage, for `127.0.0.1:7339` only), not in a cookie, which every
  server on 127.0.0.1 would get. A program of yours that can read your
  browser's profile can still find it, until you **Remove** that browser.
- **While thel is not serving the page**, another program can take port
  7339 and serve its own page at that address. With plain HTTP, a phone
  that opens thel then may give that page its key. With
  [HTTPS](#https), the page can't be faked: the program has no
  certificate. On this computer, a key taken that way is no use to another
  user on Linux (above).
- **For every action** (a terminal's connection, starting a terminal), the
  page itself must have made the request (its `Origin`), so another site
  open in the browser can't. A program on a linked device is not a browser
  and can send any `Origin`: with the device's key, it gets what the page
  gets.
- **Turning browser access off** ends every terminal open on the page.

In the page, a terminal follows the same rules as
[`thel attach`](attach.md): it takes the size of where you opened it or
typed last, the page or the window, and one client at a time answers the
program's terminal queries. A terminal sized for the other one says
"Sized for another screen", with **Use this size**. Coming back to thel's
window, or to the page, takes the size back on its own.

## What does not work from the page

- **Moving or resizing panes and tabs**, the menus of thel's window, and a
  new session in a folder no session of the profile uses. A split runs the
  session's default launcher. Launchers that start a program outside thel,
  with "Run in a login shell" off, can't be started from the page.
- **Questions thel asks in its window.** A sandboxed program's request to use
  `thel session`, and a request to close a terminal or a session, wait for an
  answer in a thel window and are refused after two minutes.
- **Restarting an ended terminal.** Start fails for one whose program ended.
- **A computer that sleeps** answers nothing.

On macOS this is untested.

## When it does not work

| What you see | Fix |
|---|---|
| `Tailscale is not connected; only this computer can open it` in Settings | `tailscale up`, then turn browser access off and on |
| `can't listen on ...:7339` in Settings | Another program uses port 7339 |
| The phone can't find the site | Turn on "Use Tailscale DNS" in the phone's Tailscale app, or open `http://<this machine's Tailscale IP>:7339/` |
| The connection closes with no page | The device is signed in as another Tailscale user |
| The page says to link this device | [Link it](#linking-a-device). After **Remove** in Settings, or in another browser, link it again |
| `This code is wrong, used or expired` | **Link a device** again for a new code |
| On this computer, the page shows a match code | Confirm it in **Settings > Remote**. Each browser links once |
| `Turn on HTTPS Certificates in the Tailscale admin console` | Do that (DNS page), then **Use HTTPS…** again |
| `The HTTPS certificate expired` | **Renew** in Settings |
