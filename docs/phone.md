# Browser access

thel can serve a page that shows its sessions and terminals in a web
browser: on your phone or another computer on your
[Tailscale](https://tailscale.com) network, and in a browser on thel's own
computer. Turn it on in **Settings > Remote**. The terminals keep running
in thel's window while you use them from the page.

The page shows one profile at a time; pick it at the top. Its sessions
are grouped by repo, as in thel's sidebar with grouping on. It lists the
sessions with a running terminal; **Show inactive** adds the others, such as
sessions not shown since thel restarted, whose terminals start only when
shown. **Start** asks the window to start one, without switching what the
window shows. A profile whose window is closed has **Open it in thel**,
which opens its window. The filter box keeps the sessions whose name, repo
or a tab's name matches.

- **On a wide screen with a mouse** (768 px and up), the page looks like
  thel's window, in its theme, terminal font and colours: the sessions in a
  sidebar, and the picked one with its panes and tabs, every pane live.
  **+** adds a tab to a pane, the split buttons split it, a tab's **X**
  closes it (asking first while a command runs), and a double click renames
  a tab or a session. thel's window makes each change, so it shows there
  too. The session and tab you pick stay in the page, and the window keeps
  showing its own. Ctrl+Shift+C copies the selection, and Ctrl+Shift+V
  pastes.
- **On a phone**, the page goes a step at a time: the repo groups, a
  group's sessions, a session's tabs, then the terminal, full screen with
  two rows of keys a phone keyboard lacks or hides: Esc, Tab, Ctrl (applies
  to the next key), Ctrl+C, the arrows and Enter. These keys scroll the
  terminal back to the bottom, as typing does. **Select** shows the
  terminal's text, scrollback included, as plain text: press and hold to
  select it and copy it with the phone's own menu. **Done** goes back to the
  terminal.

## On the home screen

The page has a web app manifest, and a tip at the top says how to add it,
until you close the tip or open the page from its icon.

| Browser | What you get |
|---|---|
| Safari on iPhone or iPad | Share > **Add to Home Screen** opens it full screen with thel's icon |
| Chrome on Android | With [HTTPS](#https), Menu > **Install app** (Chrome 108 and later), or **Install thel** when the tip offers it. Without, Menu > **Add to Home screen** gives a shortcut that opens a Chrome tab |
| Chrome or Edge on this computer | **Install thel** in the tip, or the install icon in the address bar. 127.0.0.1 counts as secure |

## Opening it

| From | Address | Needs |
|---|---|---|
| Your phone or another device | `http://<machine>.<tailnet>.ts.net:7339/` (`https://` with [HTTPS](#https)), or scan the QR code in Settings | Tailscale on both, signed in as the same user |
| This computer | `http://127.0.0.1:7339/` (**Open** in Settings) | The secret shown in Settings |

The page is served by thel's app, not by its daemon, so it stops when you
quit thel. Run thel outside any container. Over Tailscale, MagicDNS must be
on for the tailnet (the default), and "Use Tailscale DNS" on in the phone's
Tailscale app. Without a connected Tailscale, only this computer can open
the page.

## HTTPS

By default the page is plain HTTP. Tailscale encrypts the traffic between
your devices, but the browser treats the page as insecure and limits some
features, such as installing it as an app on Android.

**Use HTTPS…** in Settings gets a certificate for this machine's Tailscale
name with `tailscale cert`, run as root through `pkexec`, so the system asks
for your password. thel keeps it in its config folder (`web-certs/`),
readable by you only, and serves HTTPS on the Tailscale addresses from then
on. Loopback stays HTTP. Old `http://` bookmarks on other devices stop
working.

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
  this computer. Another tailnet user or a tagged device gets nothing.
- **From this computer**, any program could connect, including a sandboxed
  agent that thel runs. So the page's data and terminals need the secret
  thel makes each time it starts and shows only in its Settings. The
  browser keeps it in the page's own storage (localStorage, for
  `127.0.0.1:7339` only), not in a cookie, which every server on 127.0.0.1
  would get. A program that can read your browser's profile or your
  clipboard can still find it, until thel restarts.
- **For every action** (a terminal's connection, starting a terminal), the
  page itself must have made the request (its `Origin`), so another site
  open in the browser can't.

In the page, a terminal follows the same rules as
[`thel attach`](attach.md): it takes the size of where you opened it or
typed last, the page or the window, and one client at a time answers the
program's terminal queries.

## What does not work from the page

- **Moving or resizing panes and tabs**, a new session, and the menus of
  thel's window. A new tab or split runs the default launcher.
- **Questions thel asks in its window.** A sandboxed program's request to use
  `thel session`, and a request to close a terminal or a session, wait for an
  answer in a thel window and are refused after two minutes.
- **New terminals or sessions.** The page starts only terminals a window
  already has. Start fails for one whose program ended.
- **A computer that sleeps** answers nothing.

On macOS this is untested.

## When it does not work

| What you see | Fix |
|---|---|
| `Tailscale is not connected; only this computer can open it` in Settings | `tailscale up`, then turn browser access off and on |
| `can't listen on ...:7339` in Settings | Another program uses port 7339 |
| The phone can't find the site | Turn on "Use Tailscale DNS" in the phone's Tailscale app, or open `http://<this machine's Tailscale IP>:7339/` |
| The connection closes with no page | The device is signed in as another Tailscale user |
| The page asks for the secret again | thel restarted and made a new one, or this is another browser |
| `Turn on HTTPS Certificates in the Tailscale admin console` | Do that (DNS page), then **Use HTTPS…** again |
| `The HTTPS certificate expired` | **Renew** in Settings |
