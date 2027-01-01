//! Browser access: a web page that lists thel's sessions and shows their
//! terminals, like `thel attach` in a browser, for the owner's other devices
//! on their tailnet and for a browser on this computer.
//!
//! The server listens on this machine's Tailscale addresses and on loopback
//! only, so other networks never reach it. From another device, it lets a
//! connection in only when `tailscale whois` names this machine's owner for
//! its source address: another tailnet user or a tagged device gets its
//! connection closed. That address may stand for more than one device, such
//! as a subnet router's whole LAN, so the API also needs the key of a device
//! the owner linked (link_start): a one-time code from a QR in thel's
//! window, then a match code the owner confirms there. A key works only from
//! the Tailscale node that linked it, and thel keeps only its hash.
//!
//! On HTTPS, a device can link with a passkey instead: a key pair kept
//! in the phone's secure hardware, behind its screen lock (passkey_made).
//! Such a device gets no lasting key. Each time the page opens, the phone
//! signs a fresh challenge (passkey_signed), and thel hands it a session
//! key good for SESSION_FOR, from that node only. The owner can make a
//! link code that takes a device with a passkey only (link_start).
//!
//! A connection from this computer, by loopback or by this machine's own
//! Tailscale address, could be any local program, including a sandboxed one,
//! so a browser here links too: it asks with no code, and the owner confirms
//! its match code in thel's window. thel changes none of Tailscale's
//! settings.
//!
//! With a certificate for this machine's Tailscale name, which the user gets
//! from Settings (get_cert), the Tailscale addresses serve HTTPS, so phone
//! browsers can install the page as an app. Loopback stays HTTP: browsers
//! count 127.0.0.1 as secure already.

use std::net::{IpAddr, SocketAddr};
use std::path::{Path as FsPath, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use crate::daemon::{self, AttachEvent};

#[path = "webpush.rs"]
mod push;

/// Looks up a file of the built frontend by its path, without the leading
/// slash: its bytes and MIME type.
pub type Assets = Box<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

/// Sends an event to thel's windows: to the one labelled, or to all of
/// them. The page asks this way to start a terminal a window restored but
/// didn't start ("phone-start-terminals", the ids), to open a profile's
/// window ("phone-open-profile", its id), or to change a session
/// ("phone-action", a PageAction).
pub type Notify = Box<dyn Fn(Option<String>, &'static str, serde_json::Value) + Send + Sync>;

/// Whether browser access is on, and where to open it.
#[derive(Serialize, Clone, Default)]
pub struct WebStatus {
    /// The address for the owner's other devices, while it is on and
    /// Tailscale was connected when it started.
    pub url: Option<String>,
    /// The address for a browser on this computer, while it is on.
    pub local_url: Option<String>,
    /// Why the last start failed, or why other devices can't reach it.
    pub error: Option<String>,
    /// When the HTTPS certificate expires, in seconds since the epoch, while
    /// other devices get HTTPS.
    pub https_until: Option<u64>,
    /// The devices the owner linked, while it is on.
    pub devices: Vec<LinkedDevice>,
    /// A device asking to link, from the QR of link_start, while the owner
    /// hasn't answered.
    pub link_request: Option<LinkAsk>,
}

/// A device that can use the page from another machine, for Settings.
#[derive(Serialize, Clone)]
pub struct LinkedDevice {
    pub id: String,
    /// Its Tailscale name when it linked, or its browser's on this computer.
    pub name: String,
    /// When it linked, in seconds since the epoch.
    pub linked: u64,
    /// Whether it uses the page now (connected).
    pub connected: bool,
    /// Whether it opens the page with a passkey.
    pub passkey: bool,
    /// Whether it is a browser on this computer.
    pub here: bool,
    /// Whether its page turned on thel's notifications.
    pub notifies: bool,
}

/// A device that scanned the link QR: the owner checks that it shows the
/// same `code`, then confirms (link_confirm).
#[derive(Serialize, Clone)]
pub struct LinkAsk {
    pub name: String,
    pub code: String,
    /// Whether it made a passkey to open the page with.
    pub passkey: bool,
}

const PAGE: &str = "mobile.html";
// The terminal's image addon decodes images in WebAssembly.
const CSP: &str = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; \
                   img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'";
/// The port on the Tailscale addresses. Fixed, so a bookmark on the phone
/// keeps working; above 1024, so thel needs no privilege to bind it, and
/// inside the range Fedora's default firewall zone lets in.
const PORT: u16 = 7339;
// How often the bridge pings the page, and how long it waits for an answer
// before it drops a phone that went away without closing, so the phone's
// size stops holding the terminal small.
const PING_EVERY: Duration = Duration::from_secs(15);
const PONG_WITHIN: Duration = Duration::from_secs(45);
// Output events waiting for a slow phone. A full queue stops reading the
// daemon, which then drops this client, and the page reconnects.
const QUEUE: usize = 64;

/// What the server knows about the tailnet, from `tailscale status --json`.
#[derive(Debug, PartialEq)]
struct Tailnet {
    /// The login of the user this machine belongs to.
    owner: String,
    /// The machine's MagicDNS name.
    host: String,
    /// The machine's own tailnet addresses.
    own_ips: Vec<IpAddr>,
}

struct Running {
    url: Option<String>,
    https_until: Option<u64>,
    local_url: String,
    state: Arc<Shared>,
    /// Where it keeps the linked devices (DEVICES_FILE).
    dir: PathBuf,
    /// The accept loops and servers, which hold the ports until they end.
    tasks: Vec<JoinHandle<()>>,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);

/// A device the owner linked, as kept on disk. Only its key's hash, so the
/// file is no use to a program that reads it.
#[derive(Serialize, Deserialize, Clone)]
struct Device {
    id: String,
    name: String,
    linked: u64,
    /// Its Tailscale node (StableID), or HERE_NODE for a browser on this
    /// computer: the key works only from there.
    node: String,
    /// SHA-256 of its key, in hex. Empty for a device with a passkey: no
    /// key hashes to it, so an older thel reading the file refuses it.
    key_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    passkey: Option<Passkey>,
    /// Where its browser takes notifications, once the page turned them on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    push: Option<push::Subscription>,
}

/// A device's passkey (WebAuthn, ES256 only).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
struct Passkey {
    /// The credential's id, in hex, which tells the phone which to use.
    id: String,
    /// Its P-256 public key, as the 65-byte uncompressed point, in hex.
    point: String,
}

const DEVICES_FILE: &str = "web-devices.json";

// A device is connected while it has a terminal open on the page, or made a
// request this recently. The page lists the sessions every few seconds.
const CONNECTED_WITHIN: Duration = Duration::from_secs(10);
/// Each device's last API request.
static SEEN: Mutex<Option<std::collections::HashMap<String, Instant>>> = Mutex::new(None);
/// Each device's terminals open on the page.
static OPEN: Mutex<Option<std::collections::HashMap<String, usize>>> = Mutex::new(None);

fn connected(id: &str) -> bool {
    let open = OPEN.lock().as_ref().and_then(|o| o.get(id).copied()).unwrap_or(0) > 0;
    open || SEEN.lock().as_ref().and_then(|s| s.get(id)).is_some_and(|t| t.elapsed() < CONNECTED_WITHIN)
}

/// Each device's open terminals on the page, by device and terminal.
static ATTACHED: Mutex<Option<std::collections::HashMap<(String, String), usize>>> = Mutex::new(None);

fn attached(device: &str, terminal: &str) -> bool {
    ATTACHED.lock().as_ref().and_then(|a| a.get(&(device.to_string(), terminal.to_string())).copied()).unwrap_or(0) > 0
}

/// Counts a device's terminal as open while it lives.
struct Open(String, String);

impl Open {
    fn new(device: &str, terminal: &str) -> Open {
        *OPEN.lock().get_or_insert_with(Default::default).entry(device.to_string()).or_default() += 1;
        let key = (device.to_string(), terminal.to_string());
        *ATTACHED.lock().get_or_insert_with(Default::default).entry(key).or_default() += 1;
        Open(device.to_string(), terminal.to_string())
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        if let Some(n) = OPEN.lock().as_mut().and_then(|o| o.get_mut(&self.0)) {
            *n -= 1;
        }
        let key = (self.0.clone(), self.1.clone());
        if let Some(a) = ATTACHED.lock().as_mut() {
            if let Some(n) = a.get_mut(&key) {
                *n -= 1;
                if *n == 0 {
                    a.remove(&key);
                }
            }
        }
    }
}
// The node of browsers on this computer. Tailscale's StableIDs never take it.
const HERE_NODE: &str = "here";
static DEVICES: Mutex<Vec<Device>> = Mutex::new(Vec::new());

/// A link in progress: from link_start's code, through the device that
/// scanned it, to the owner's answer.
struct Linking {
    /// The one-time code. None once a device used it, or too many guessed.
    code: Option<String>,
    /// Wrong codes so far: LINK_MISSES of them void the code.
    misses: u8,
    until: Instant,
    ask: Option<Ask>,
    /// The code links a device with a passkey only.
    passkey: bool,
    /// The code links a browser on this computer, not another device.
    here: bool,
}

// The code is short enough to type on a device without a camera. A device
// must already pass the owner check to try one, and these many wrong codes
// void it, so guessing gets nowhere.
const LINK_CODE_DIGITS: usize = 8;
const LINK_MISSES: u8 = 5;

struct Ask {
    /// What the asking device polls with (link_result).
    id: String,
    name: String,
    node: String,
    /// The match code both sides show.
    code: String,
    /// The device's key, once the owner confirmed, until it fetches it.
    /// A session key (SESSIONS) for a device with a passkey.
    key: Option<String>,
    /// What the device must sign to make its passkey, until it did. The
    /// owner sees the request only after.
    challenge: Option<Vec<u8>>,
    passkey: Option<Passkey>,
    /// For a browser here that had a key: its hash, so linking replaces
    /// that browser's own entry.
    replaces: Option<String>,
}

// How long the QR's code works, and then how long the owner has to confirm.
const LINK_FOR: Duration = Duration::from_secs(120);
static LINKING: Mutex<Option<Linking>> = Mutex::new(None);
/// What each open window reports for the page (src/lib/phone.ts
/// windowReport), by window label. Opaque here: the page reads it.
static WINDOWS: Mutex<Option<std::collections::BTreeMap<String, serde_json::Value>>> = Mutex::new(None);
static LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);

/// Records what `window` shows: its profile, and its sessions with their
/// groups, tabs and splits. None forgets the window.
pub fn report_window(window: String, report: Option<serde_json::Value>) {
    let mut all = WINDOWS.lock();
    let all = all.get_or_insert_with(Default::default);
    match report {
        Some(r) => all.insert(window, r),
        None => all.remove(&window),
    };
}

/// The current state, for the settings page.
fn listed(d: &Device) -> LinkedDevice {
    LinkedDevice {
        id: d.id.clone(),
        name: d.name.clone(),
        linked: d.linked,
        connected: connected(&d.id),
        passkey: d.passkey.is_some(),
        here: d.node == HERE_NODE,
        notifies: d.push.is_some(),
    }
}

pub fn status() -> WebStatus {
    let running = RUNNING.lock();
    let on = running.is_some();
    WebStatus {
        url: running.as_ref().and_then(|r| r.url.clone()),
        local_url: running.as_ref().map(|r| r.local_url.clone()),
        error: LAST_ERROR.lock().clone(),
        https_until: running.as_ref().and_then(|r| r.https_until),
        devices: if on {
            DEVICES.lock().iter().map(listed).collect()
        } else {
            Vec::new()
        },
        link_request: LINKING
            .lock()
            .as_ref()
            .filter(|l| l.until > Instant::now())
            .and_then(|l| l.ask.as_ref())
            .filter(|a| a.key.is_none() && a.challenge.is_none())
            .map(|a| LinkAsk { name: a.name.clone(), code: a.code.clone(), passkey: a.passkey.is_some() }),
    }
}

/// Starts the server and returns its status. Already running, returns that.
/// Without a connected Tailscale, it serves this computer only, and the
/// status says why. `dir` is where it keeps its certificate and the linked
/// devices. Must run inside the tokio runtime.
/// `notes` is the folder of the session notes the page may read.
pub async fn start(assets: Assets, notify: Notify, dir: PathBuf, notes: PathBuf) -> Result<WebStatus, String> {
    static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one_at_a_time = STARTING.lock().await;
    if RUNNING.lock().is_none() {
        *LAST_ERROR.lock() = None;
        if let Err(e) = launch(assets, notify, dir, notes).await {
            *LAST_ERROR.lock() = Some(e.clone());
            return Err(e);
        }
    }
    Ok(status())
}

async fn launch(assets: Assets, notify: Notify, dir: PathBuf, notes: PathBuf) -> Result<(), String> {
    let port = std::env::var("THEL_PHONE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(PORT);
    let tailnet = match blocking(|| parse_status(&tailscale(&["status", "--json"])?)).await {
        Ok(t) => Some(t),
        Err(e) if e == NO_TAILSCALE => None,
        Err(e) => {
            *LAST_ERROR.lock() = Some(format!("{e}; only this computer can open it"));
            None
        }
    };
    *DEVICES.lock() = load_devices(&dir)?;
    *VAPID.lock() = push::Vapid::in_dir(&dir, |path, data| write_private(&dir, path, data))
        .map(Arc::new)
        .inspect_err(|e| eprintln!("[thel] no notifications for the page: {e}"))
        .ok();
    let bind = |ip: IpAddr| async move {
        let addr = SocketAddr::new(ip, port);
        TcpListener::bind(addr).await.map_err(|e| format!("can't listen on {addr}: {e}"))
    };
    let mut listeners = vec![(bind(IpAddr::from([127, 0, 0, 1])).await?, true)];
    // A machine without IPv6 has no ::1, and 127.0.0.1 serves it. Any
    // other failure, such as another program on [::1]:port, would send a
    // browser that tries ::1 first to that program.
    let v6 = SocketAddr::new(IpAddr::from(std::net::Ipv6Addr::LOCALHOST), port);
    match TcpListener::bind(v6).await {
        Ok(l) => listeners.push((l, true)),
        Err(e) if e.kind() == std::io::ErrorKind::AddrNotAvailable || e.raw_os_error() == Some(libc::EAFNOSUPPORT) => {}
        Err(e) => return Err(format!("can't listen on {v6}: {e}")),
    }
    for ip in tailnet.iter().flat_map(|t| t.own_ips.clone()) {
        listeners.push((bind(ip).await?, false));
    }
    let tls = match &tailnet {
        Some(t) => load_tls(&dir.join(CERT_DIR), &t.host).unwrap_or_else(|e| {
            *LAST_ERROR.lock() = Some(e);
            None
        }),
        None => None,
    };
    let https_until = tls.as_ref().map(|(_, until)| *until);
    let scheme = if tls.is_some() { "https" } else { "http" };
    let url = tailnet.as_ref().map(|t| format!("{scheme}://{}:{port}/", t.host));
    let origin = tls.is_some().then(|| tailnet.as_ref().map(|t| format!("https://{}:{port}", t.host))).flatten();
    let state = Arc::new(Shared {
        tailnet,
        origin,
        assets,
        notify,
        notes,
        whois: Mutex::new(std::collections::HashMap::new()),
        whois_slots: tokio::sync::Semaphore::new(WHOIS_AT_ONCE),
        conns: Arc::new(tokio::sync::Semaphore::new(CONNECTIONS)),
        stop: watch::channel(false).0,
    });
    let mut tasks = Vec::new();
    for (listener, local) in listeners {
        let app = router(state.clone()).into_make_service_with_connect_info::<Peer>();
        let shutdown = stopped(state.stop.subscribe());
        match &tls {
            Some((acceptor, _)) if !local => {
                let acceptor = acceptor.clone();
                let handshake = move |io| {
                    let acceptor = acceptor.clone();
                    async move { tokio::time::timeout(HANDSHAKE_WITHIN, acceptor.accept(io)).await.ok()?.ok() }
                };
                let (incoming, accepting) = gate(listener, local, state.clone(), handshake);
                tasks.push(accepting);
                tasks.push(tokio::spawn(async move {
                    let _ = axum::serve(incoming, app).with_graceful_shutdown(shutdown).await;
                }));
            }
            _ => {
                let (incoming, accepting) = gate(listener, local, state.clone(), |io| async move { Some(io) });
                tasks.push(accepting);
                tasks.push(tokio::spawn(async move {
                    let _ = axum::serve(incoming, app).with_graceful_shutdown(shutdown).await;
                }));
            }
        }
    }
    *RUNNING.lock() = Some(Running { url, https_until, local_url: format!("http://127.0.0.1:{port}/"), state, dir, tasks });
    Ok(())
}

/// Resolves once `stop` says thel stopped serving.
async fn stopped(mut stop: watch::Receiver<bool>) {
    let _ = stop.wait_for(|s| *s).await;
}

/// `n` random bytes from the kernel.
fn random_bytes(n: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut bytes = vec![0u8; n];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .map_err(|e| format!("can't make a key: {e}"))?;
    Ok(bytes)
}

/// `n` random bytes, as hex.
fn random_hex(n: usize) -> Result<String, String> {
    Ok(hex(&random_bytes(n)?))
}

/// Stops the server and ends every open terminal on the page, as thel
/// quits, and deletes the page's uploads. The ports free up once its tasks
/// end: stop_and_wait waits for that.
pub fn stop() {
    halt();
    forget_uploads();
}

/// Stops the server, then waits a little for its ports to free up, so a
/// start right after can bind them again.
pub async fn stop_and_wait() {
    let tasks = halt();
    let _ = tokio::time::timeout(STOP_WITHIN, async {
        for t in tasks {
            let _ = t.await;
        }
    })
    .await;
}

// How long stop_and_wait waits for the server to let go of its ports.
const STOP_WITHIN: Duration = Duration::from_secs(3);

fn halt() -> Vec<JoinHandle<()>> {
    end_driving(|_| true);
    *LAST_ERROR.lock() = None;
    *LINKING.lock() = None;
    SESSIONS.lock().clear();
    UNLOCKING.lock().clear();
    match RUNNING.lock().take() {
        Some(r) => {
            r.state.stop.send_replace(true);
            r.tasks
        }
        None => Vec::new(),
    }
}

fn load_devices(dir: &FsPath) -> Result<Vec<Device>, String> {
    let path = dir.join(DEVICES_FILE);
    match std::fs::read(&path) {
        Ok(json) => serde_json::from_slice(&json).map_err(|e| format!("can't read {}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("can't read {}: {e}", path.display())),
    }
}

fn save_devices(dir: &FsPath, devices: &[Device]) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(devices).map_err(|e| e.to_string())?;
    write_private(dir, &dir.join(DEVICES_FILE), &json)
}

fn sha256_hex(data: &str) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, data.as_bytes()).as_ref())
}

fn hex(data: &[u8]) -> String {
    data.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

/// Base64url with no padding, as WebAuthn writes a challenge in its
/// client data.
fn base64url(data: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        // Up to 3 bytes as a 24-bit number, then 6 bits per character: 2,
        // 3 or 4 characters for 1, 2 or 3 bytes.
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(char::from(ABC[(n >> (18 - 6 * i)) as usize & 63]));
        }
    }
    out
}

/// Starts linking a device: returns a one-time code of LINK_CODE_DIGITS
/// digits, for the page's address (`#link=<code>`, as Settings' QR shows
/// it) or to type on the device. It works for LINK_FOR, and replaces any
/// link in progress. With `passkey`, the device must make a passkey, which
/// needs HTTPS.
pub fn link_start(passkey: bool) -> Result<String, String> {
    let running = RUNNING.lock();
    let Some(r) = running.as_ref().filter(|r| r.url.is_some()) else {
        return Err("Other devices can't reach thel: turn on browser access with Tailscale connected.".into());
    };
    if passkey && r.https_until.is_none() {
        return Err("A passkey needs HTTPS.".into());
    }
    let code = random_digits(LINK_CODE_DIGITS)?;
    *LINKING.lock() = Some(Linking { code: Some(code.clone()), misses: 0, until: Instant::now() + LINK_FOR, ask: None, passkey, here: false });
    Ok(code)
}

/// Starts linking a browser on this computer: returns the page's local
/// address with a one-time code (`#link=<code>&here`), for thel to open. Any
/// local program can reach the page, so only a browser thel opened links.
/// It works for LINK_FOR, and replaces any link in progress.
pub fn link_here() -> Result<String, String> {
    let running = RUNNING.lock();
    let r = running.as_ref().ok_or("Browser access is off.")?;
    let code = random_digits(LINK_CODE_DIGITS)?;
    *LINKING.lock() = Some(Linking { code: Some(code.clone()), misses: 0, until: Instant::now() + LINK_FOR, ask: None, passkey: false, here: true });
    Ok(format!("{}#link={code}&here", r.local_url))
}

/// `n` random decimal digits.
fn random_digits(n: usize) -> Result<String, String> {
    // Each byte mod 10: a bias of 6 in 256, which no attempt limit notices.
    Ok(random_bytes(n)?.iter().map(|b| char::from(b'0' + b % 10)).collect())
}

/// Links the device that asked (WebStatus.link_request) if its match code
/// is still `code`, the one the owner checked: saves its key's hash, and
/// hands the key to the device when it next asks. A device that links
/// again, e.g. from a new address of the page, replaces its old entry; a
/// browser here only when it sent its old key.
pub fn link_confirm(code: &str) -> Result<(), String> {
    let running = RUNNING.lock();
    let r = running.as_ref().ok_or("Browser access is off.")?;
    let mut linking = LINKING.lock();
    let l = linking
        .as_mut()
        .filter(|l| l.until > Instant::now() && l.ask.as_ref().is_some_and(|a| a.key.is_none() && a.challenge.is_none()))
        .ok_or("No device is asking to link, or it took too long. Make a new code.")?;
    // The device gets as long again to fetch its key.
    l.until = Instant::now() + LINK_FOR;
    let Some(ask) = l.ask.as_mut() else { unreachable!("checked above") };
    if !same(ask.code.as_bytes(), code.as_bytes()) {
        return Err("Another device asked to link in the meantime. Check its code.".into());
    }
    let key = random_hex(32)?;
    let device = Device {
        id: random_hex(8)?,
        name: ask.name.clone(),
        linked: now(),
        node: ask.node.clone(),
        key_hash: if ask.passkey.is_some() { String::new() } else { sha256_hex(&key) },
        passkey: ask.passkey.clone(),
        push: None,
    };
    if device.passkey.is_some() {
        add_session(&key, &device.id, &device.node);
    }
    let mut devices = DEVICES.lock();
    // Each browser here is a device of its own, and Chrome and Brave both
    // say Chrome; another node is one device.
    let replaced = |d: &Device| d.node == device.node && (d.node != HERE_NODE || ask.replaces.as_ref() == Some(&d.key_hash));
    let mut next: Vec<Device> = devices.iter().filter(|d| !replaced(d)).cloned().collect();
    next.push(device);
    save_devices(&r.dir, &next)?;
    *devices = next;
    ask.key = Some(key);
    // An old entry it replaced may have terminals open.
    r.state.stop.send_modify(|_| {});
    Ok(())
}

/// Ends linking: the asking device, if any, is refused.
pub fn link_cancel() {
    *LINKING.lock() = None;
}

/// Forgets a linked device, and ends its open terminals on the page.
pub fn unlink(id: &str) -> Result<(), String> {
    let running = RUNNING.lock();
    let r = running.as_ref().ok_or("Browser access is off.")?;
    let mut devices = DEVICES.lock();
    let next: Vec<Device> = devices.iter().filter(|d| d.id != id).cloned().collect();
    save_devices(&r.dir, &next)?;
    *devices = next;
    r.state.stop.send_modify(|_| {});
    Ok(())
}

// Where, in start's `dir`, the HTTPS certificate is kept.
const CERT_DIR: &str = "web-certs";

/// The file with the certificate chain and key for `host`, as `tailscale
/// cert` prints them.
fn cert_file(dir: &FsPath, host: &str) -> PathBuf {
    dir.join(format!("{host}.pem"))
}

/// The TLS setup for `host` from its certificate in `dir`, and when the
/// certificate expires. None without one; an error for one that expired or
/// that doesn't load.
fn load_tls(dir: &FsPath, host: &str) -> Result<Option<(tokio_rustls::TlsAcceptor, u64)>, String> {
    let pem = match std::fs::read(cert_file(dir, host)) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("can't read the HTTPS certificate: {e}")),
    };
    let (config, until) = tls_config(&pem)?;
    if until <= now() {
        return Err("The HTTPS certificate expired; renew it to use HTTPS again.".into());
    }
    Ok(Some((tokio_rustls::TlsAcceptor::from(Arc::new(config)), until)))
}

/// A server config from `tailscale cert`'s output, and when its certificate
/// expires.
fn tls_config(pem: &[u8]) -> Result<(tokio_rustls::rustls::ServerConfig, u64), String> {
    use tokio_rustls::rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
    use tokio_rustls::rustls::{crypto::ring, ServerConfig};
    let certs = CertificateDer::pem_slice_iter(pem).collect::<Result<Vec<_>, _>>().map_err(|e| format!("bad certificate: {e}"))?;
    let key = PrivateKeyDer::from_pem_slice(pem).map_err(|e| format!("bad certificate key: {e}"))?;
    let until = certs.first().and_then(|c| not_after(c)).ok_or("bad certificate: no expiry date")?;
    let mut config = ServerConfig::builder_with_provider(Arc::new(ring::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("bad certificate: {e}"))?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok((config, until))
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

/// Gets a certificate for this machine's Tailscale name with `tailscale
/// cert`, run as root through pkexec, so the system asks for the user's
/// password, and keeps it in `dir` (as for start), readable by the user
/// only. Browser access must restart to use it.
///
/// `on_authorized` runs once the password is accepted, while tailscale gets
/// the certificate.
pub async fn get_cert(dir: PathBuf, on_authorized: impl Fn() + Send + 'static) -> Result<(), String> {
    let tailscale = root_owned(TAILSCALE_AT).ok_or("Can't find a tailscale owned by root in /usr/bin, /usr/sbin or /usr/local/bin.")?;
    get_cert_with(dir.join(CERT_DIR), PathBuf::from(PKEXEC), tailscale, on_authorized).await
}

// pkexec runs tailscale as root, so both come from where only root can
// change them, never from PATH.
const PKEXEC: &str = "/usr/bin/pkexec";
const TAILSCALE_AT: &[&str] = &["/usr/bin/tailscale", "/usr/sbin/tailscale", "/usr/local/bin/tailscale"];

/// The first of `paths` that is a file root owns, in a folder root owns,
/// neither writable by anyone else.
fn root_owned(paths: &[&str]) -> Option<PathBuf> {
    owned_by(paths, &[0])
}

/// The first of `paths` that is a file root or this user owns, in such a
/// folder, neither writable by anyone else.
fn installed(paths: &[&str]) -> Option<PathBuf> {
    // SAFETY: getuid has no preconditions and cannot fail.
    owned_by(paths, &[0, unsafe { libc::getuid() }])
}

fn owned_by(paths: &[&str], owners: &[u32]) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let safe = |p: &FsPath| std::fs::metadata(p).is_ok_and(|m| owners.contains(&m.uid()) && m.mode() & 0o022 == 0);
    paths.iter().map(PathBuf::from).find(|p| p.is_file() && safe(p) && p.parent().is_some_and(safe))
}

// Where tailscale is installed, for its status and whois, which decide who
// gets in: never from PATH, where a program could put its own first.
// ponytail: a tailscale installed anywhere else reads as not installed.
const TAILSCALE_INSTALLED: &[&str] = &[
    "/usr/bin/tailscale",
    "/usr/sbin/tailscale",
    "/usr/local/bin/tailscale",
    "/run/current-system/sw/bin/tailscale",
    "/snap/bin/tailscale",
    "/opt/homebrew/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

async fn get_cert_with(dir: PathBuf, pkexec: PathBuf, tailscale_bin: PathBuf, on_authorized: impl Fn() + Send + 'static) -> Result<(), String> {
    blocking(move || {
        let host = parse_status(&tailscale(&["status", "--json"])?)?.host;
        let mut cmd = Command::new(&pkexec);
        cmd.arg(&tailscale_bin).args(["cert", "--cert-file", "-", "--key-file", "-", &host]);
        let out = run_authorized(cmd, on_authorized)?;
        let err = String::from_utf8_lossy(&out.stderr);
        // pkexec exits 126 when the password prompt is dismissed or refused.
        match out.status.code() {
            Some(0) => {}
            Some(126) => return Err("No certificate: the password was not given.".into()),
            _ if err.contains("not enabled") => {
                return Err("Turn on HTTPS Certificates in the Tailscale admin console (DNS page), then try again.".into())
            }
            _ => return Err(format!("tailscale cert failed: {}", err.trim())),
        }
        tls_config(&out.stdout)?;
        write_private(&dir, &cert_file(&dir, &host), &out.stdout)
    })
    .await
}

// How often to look whether pkexec has started its program.
const AUTH_POLL: Duration = Duration::from_millis(100);

/// Runs `cmd`, a pkexec, to the end, and calls `on_authorized` when it
/// starts its program. pkexec execs the program only after the password is
/// accepted, so the process's name changes then. Its /proc/<pid>/exe is root's
/// to read, but its name is public.
fn run_authorized(mut cmd: Command, on_authorized: impl Fn() + Send + 'static) -> Result<std::process::Output, String> {
    let child = cmd
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("can't run pkexec: {e}"))?;
    let comm = format!("/proc/{}/comm", child.id());
    // The kernel keeps the first 15 bytes of the file's name.
    let name: String = FsPath::new(cmd.get_program()).file_name().unwrap_or_default().to_string_lossy().chars().take(15).collect();
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let watch = {
        let done = done.clone();
        std::thread::spawn(move || {
            while !done.load(std::sync::atomic::Ordering::Relaxed) {
                match std::fs::read_to_string(&comm) {
                    Ok(now) if now.trim_end() != name => return on_authorized(),
                    Ok(_) => std::thread::sleep(AUTH_POLL),
                    Err(_) => return,
                }
            }
        })
    };
    let out = child.wait_with_output();
    done.store(true, std::sync::atomic::Ordering::Relaxed);
    let _ = watch.join();
    out.map_err(|e| format!("can't run pkexec: {e}"))
}

/// Writes `data` to `path` in `dir`, both readable by the user only.
fn write_private(dir: &FsPath, path: &FsPath, data: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir).map_err(|e| format!("can't create {}: {e}", dir.display()))?;
    let tmp = path.with_extension("tmp");
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| format!("can't write {}: {e}", tmp.display()))?;
    f.write_all(data).and_then(|_| f.sync_all()).map_err(|e| format!("can't write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("can't write {}: {e}", path.display()))
}

/// One DER element at the start of `d`: its tag, its contents, and the rest.
fn der(d: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, d) = d.split_first()?;
    let (&first, d) = d.split_first()?;
    let (len, d) = if first < 0x80 {
        (first as usize, d)
    } else {
        let n = (first & 0x7f) as usize;
        if n == 0 || n > 4 || d.len() < n {
            return None;
        }
        (d[..n].iter().fold(0, |a, &b| a << 8 | b as usize), &d[n..])
    };
    (d.len() >= len).then(|| (tag, &d[..len], &d[len..]))
}

/// When an X.509 certificate (DER) expires, in seconds since the epoch: the
/// end of its validity, after the optional version, serial number,
/// signature algorithm and issuer of its TBSCertificate (RFC 5280 4.1).
fn not_after(cert: &[u8]) -> Option<u64> {
    let (_, cert, _) = der(cert)?;
    let (_, mut tbs, _) = der(cert)?;
    if tbs.first() == Some(&0xa0) {
        tbs = der(tbs)?.2;
    }
    for _ in 0..3 {
        tbs = der(tbs)?.2;
    }
    let (_, validity, _) = der(tbs)?;
    let (tag, time, _) = der(der(validity)?.2)?;
    let time = std::str::from_utf8(time).ok()?;
    // UTCTime is YYMMDDHHMMSSZ, GeneralizedTime YYYYMMDDHHMMSSZ.
    let (year, rest) = match tag {
        0x17 => {
            let yy: u64 = time.get(..2)?.parse().ok()?;
            (if yy < 50 { 2000 + yy } else { 1900 + yy }, time.get(2..)?)
        }
        0x18 => (time.get(..4)?.parse().ok()?, time.get(4..)?),
        _ => return None,
    };
    let n = |i: usize| rest.get(i..i + 2)?.parse::<u64>().ok();
    Some(days_since_epoch(year, n(0)?, n(2)?) * 86400 + n(4)? * 3600 + n(6)? * 60 + n(8)?)
}

/// Days from 1970-01-01 to a date on or after it, by Howard Hinnant's
/// days_from_civil.
fn days_since_epoch(year: u64, month: u64, day: u64) -> u64 {
    let y = if month <= 2 { year - 1 } else { year };
    let (era, yoe) = (y / 400, y % 400);
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tokio::task::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

// A machine without Tailscale is served locally with no error to show.
const NO_TAILSCALE: &str = "Tailscale is not installed";

fn tailscale(args: &[&str]) -> Result<String, String> {
    let bin = installed(TAILSCALE_INSTALLED).ok_or(NO_TAILSCALE)?;
    let out = Command::new(bin).args(args).output().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => NO_TAILSCALE.to_string(),
        _ => format!("can't run tailscale: {e}"),
    })?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct StatusJson {
    backend_state: String,
    #[serde(rename = "Self")]
    me: Option<SelfJson>,
    #[serde(default)]
    user: std::collections::HashMap<String, UserJson>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SelfJson {
    #[serde(rename = "DNSName")]
    dns_name: String,
    #[serde(rename = "UserID")]
    user_id: u64,
    #[serde(default, rename = "TailscaleIPs")]
    tailscale_ips: Vec<IpAddr>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct UserJson {
    login_name: String,
}

fn parse_status(json: &str) -> Result<Tailnet, String> {
    let s: StatusJson = serde_json::from_str(json).map_err(|e| format!("tailscale status: {e}"))?;
    if s.backend_state != "Running" {
        return Err(format!("Tailscale is not connected ({})", s.backend_state));
    }
    let me = s.me.ok_or("tailscale status names no machine")?;
    let owner = s
        .user
        .get(&me.user_id.to_string())
        .map(|u| u.login_name.clone())
        .filter(|l| !l.is_empty())
        .ok_or("tailscale status names no owner for this machine")?;
    let host = me.dns_name.trim_end_matches('.').to_string();
    if host.is_empty() {
        return Err("this machine has no MagicDNS name; turn on MagicDNS for the tailnet".into());
    }
    if me.tailscale_ips.is_empty() {
        return Err("this machine has no Tailscale address".into());
    }
    Ok(Tailnet { owner, host, own_ips: me.tailscale_ips })
}

/// A computer on the tailnet that could run thel: what Settings > Machines
/// offers to add.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct TailnetMachine {
    /// Its MagicDNS name, which ssh takes as a host.
    pub host: String,
    /// The name its owner gave it.
    pub name: String,
    pub os: String,
    pub online: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct PeersJson {
    #[serde(default)]
    peer: Option<std::collections::HashMap<String, PeerJson>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct PeerJson {
    #[serde(default, rename = "DNSName")]
    dns_name: String,
    #[serde(default)]
    host_name: String,
    #[serde(default, rename = "OS")]
    os: String,
    #[serde(default)]
    online: bool,
}

/// The tailnet's Linux and macOS computers but this one, online ones first,
/// from `tailscale status --json`. Phones and Windows have no thel daemon.
fn parse_peers(json: &str) -> Result<Vec<TailnetMachine>, String> {
    let s: PeersJson = serde_json::from_str(json).map_err(|e| format!("tailscale status: {e}"))?;
    let mut list: Vec<TailnetMachine> = s
        .peer
        .unwrap_or_default()
        .into_values()
        .filter(|p| matches!(p.os.as_str(), "linux" | "macOS"))
        .map(|p| TailnetMachine {
            host: p.dns_name.trim_end_matches('.').to_string(),
            name: p.host_name,
            os: p.os,
            online: p.online,
        })
        .filter(|m| !m.host.is_empty())
        .collect();
    list.sort_by(|a, b| b.online.cmp(&a.online).then_with(|| a.host.cmp(&b.host)));
    Ok(list)
}

/// The computers on this machine's tailnet that could run thel (see
/// parse_peers). Fails when Tailscale is missing or not connected.
pub fn tailnet_machines() -> Result<Vec<TailnetMachine>, String> {
    let json = tailscale(&["status", "--json"])?;
    parse_status(&json)?;
    parse_peers(&json)
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct WhoisJson {
    node: NodeJson,
    user_profile: UserJson,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct NodeJson {
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default, rename = "StableID")]
    stable_id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    computed_name: String,
}

/// A device on the tailnet, as `tailscale whois` names it.
#[derive(Clone, Debug, PartialEq)]
struct Who {
    login: String,
    /// Its Tailscale node (StableID).
    node: String,
    /// Its short name, e.g. "pixel-7".
    name: String,
}

/// The device `tailscale whois --json` names for a peer, or None for a
/// tagged device, which has no user.
fn parse_whois(json: &str) -> Option<Who> {
    let w: WhoisJson = serde_json::from_str(json).ok()?;
    if !w.node.tags.is_empty() || w.node.stable_id.is_empty() {
        return None;
    }
    let short = w.node.name.split('.').next().unwrap_or_default().to_string();
    let name = if w.node.computed_name.is_empty() { short } else { w.node.computed_name };
    Some(Who { login: w.user_profile.login_name, node: w.node.stable_id, name })
}

/// Whether the owner's login lets a connection from another device in.
fn owner_device(login: Option<&str>, tailnet: &Tailnet) -> bool {
    login == Some(tailnet.owner.as_str())
}

// How long a whois answer stands for its address. A page opens several
// connections at once, one per pane among them.
const WHOIS_FOR: Duration = Duration::from_secs(60);

struct Shared {
    /// None when Tailscale was not connected at start: this computer only.
    tailnet: Option<Tailnet>,
    /// The page's origin on HTTPS (`https://<host>:<port>`), which a
    /// passkey signs for. None on plain HTTP, where passkeys don't work.
    origin: Option<String>,
    assets: Assets,
    notify: Notify,
    /// The folder of the session notes (session::note_file).
    notes: PathBuf,
    /// Each address's whois answer and when it came. Connections that come
    /// while one runs wait for its answer.
    whois: Mutex<std::collections::HashMap<IpAddr, Arc<tokio::sync::OnceCell<(Option<Who>, Instant)>>>>,
    /// Caps the whois processes at once, as for many addresses at once.
    whois_slots: tokio::sync::Semaphore,
    /// One permit per connection, from accept to close (CONNECTIONS).
    conns: Arc<tokio::sync::Semaphore>,
    /// True once the server stops. Also changes, with no new value, when a
    /// device is unlinked: the page's terminals check theirs is still linked.
    stop: watch::Sender<bool>,
}

// How long `tailscale whois` gets, so a hung tailscaled holds up no one for
// long.
const WHOIS_WITHIN: Duration = Duration::from_secs(5);

// How many `tailscale whois` run at once.
const WHOIS_AT_ONCE: usize = 4;

// How many connections thel keeps at once, being judged or open; it closes
// any more at once. A page opens a few per pane. ponytail: a cap, not a
// per-client limit, so a flood still locks the page out, but thel keeps its
// file descriptors.
const CONNECTIONS: usize = 256;

impl Shared {
    async fn who_is(&self, ip: IpAddr) -> Option<Who> {
        self.whois_cached(ip, whois).await
    }

    /// `lookup` for `ip`, run once per WHOIS_FOR however many ask.
    async fn whois_cached<F>(&self, ip: IpAddr, lookup: impl FnOnce(IpAddr) -> F) -> Option<Who>
    where
        F: std::future::Future<Output = Option<Who>>,
    {
        let cell = {
            let mut all = self.whois.lock();
            all.retain(|_, c| c.get().is_none_or(|(_, at)| at.elapsed() < WHOIS_FOR));
            let cell = all.entry(ip).or_default();
            if cell.get().is_some_and(|(_, at)| at.elapsed() >= WHOIS_FOR) {
                *cell = Arc::default();
            }
            cell.clone()
        };
        let (who, _) = cell
            .get_or_init(|| async {
                let _slot = self.whois_slots.acquire().await;
                (lookup(ip).await, Instant::now())
            })
            .await;
        who.clone()
    }
}

/// Runs `tailscale whois` for `ip`, killed after WHOIS_WITHIN.
async fn whois(ip: IpAddr) -> Option<Who> {
    blocking(move || {
        let bin = installed(TAILSCALE_INSTALLED).ok_or_else(|| NO_TAILSCALE.to_string())?;
        let mut child = Command::new(bin)
            .args(["whois", "--json", &ip.to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let end = Instant::now() + WHOIS_WITHIN;
        // Its answer is a few KB, well within a pipe's buffer, so it can end
        // before anyone reads it. One that didn't would time out: no entry.
        while child.try_wait().map_err(|e| e.to_string())?.is_none() {
            if Instant::now() > end {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        Ok(if out.status.success() { parse_whois(&String::from_utf8_lossy(&out.stdout)) } else { None })
    })
    .await
    .ok()
    .flatten()
}

/// Who a connection comes from, as the listener that took it judged.
#[derive(Clone, Debug)]
struct Peer {
    /// This computer: any local program, so it links as HERE_NODE.
    /// Otherwise one of the owner's devices, by `device`.
    local: bool,
    device: Option<Who>,
}

impl Peer {
    const HERE: Peer = Peer { local: true, device: None };
}

/// The connections a listener let in, as axum takes them.
struct Incoming<Io> {
    rx: mpsc::Receiver<(Io, Peer)>,
    local: bool,
}

impl<Io> axum::serve::Listener for Incoming<Io>
where
    Io: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    type Io = Io;
    type Addr = Peer;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.rx.recv().await {
            Some(c) => c,
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(Peer { local: self.local, device: None })
    }
}

impl<Io> axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, Incoming<Io>>> for Peer
where
    Io: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    fn connect_info(stream: axum::serve::IncomingStream<'_, Incoming<Io>>) -> Self {
        stream.remote_addr().clone()
    }
}

/// A connection, holding its place among CONNECTIONS until it closes.
struct Held<Io> {
    io: Io,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

impl<Io: tokio::io::AsyncRead + Unpin> tokio::io::AsyncRead for Held<Io> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.io).poll_read(cx, buf)
    }
}

impl<Io: tokio::io::AsyncWrite + Unpin> tokio::io::AsyncWrite for Held<Io> {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.io).poll_write(cx, buf)
    }
    fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.io).poll_flush(cx)
    }
    fn poll_shutdown(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

// How long a client gets to finish the TLS handshake.
const HANDSHAKE_WITHIN: Duration = Duration::from_secs(10);

/// Takes connections on `listener` until the server stops. Each one is
/// judged (admit), then set up (`open`, e.g. a TLS handshake), on its own
/// task, so a slow one holds up no other. The returned task holds the port.
fn gate<Io, F, Fut>(mut listener: TcpListener, local: bool, state: Arc<Shared>, open: F) -> (Incoming<Held<Io>>, JoinHandle<()>)
where
    Io: Send + 'static,
    F: Fn(TcpStream) -> Fut + Clone + Send + 'static,
    Fut: std::future::Future<Output = Option<Io>> + Send,
{
    let (tx, rx) = mpsc::channel(16);
    let shutdown = stopped(state.stop.subscribe());
    let ours = listener.local_addr().ok();
    let task = tokio::spawn(async move {
        tokio::pin!(shutdown);
        loop {
            // The server dropping its Incoming ends this loop too.
            let (io, addr) = tokio::select! {
                c = axum::serve::Listener::accept(&mut listener) => c,
                _ = &mut shutdown => return,
                _ = tx.closed() => return,
            };
            let Ok(permit) = state.conns.clone().try_acquire_owned() else { continue };
            let (tx, state, open) = (tx.clone(), state.clone(), open.clone());
            tokio::spawn(async move {
                let Some(ours) = ours else { return };
                if let Some(peer) = admit(&state, local, addr, ours).await {
                    if let Some(io) = open(io).await {
                        let _ = tx.send((Held { io, _permit: permit }, peer)).await;
                    }
                }
            });
        }
    });
    (Incoming { rx, local }, task)
}

/// Who the connection from `peer` to `ours` is, or None to close it. On
/// loopback every connection is local. On a Tailscale address, one from
/// this machine's own address is local too, and any other must be one of
/// the owner's devices. A local one must come from this user's programs.
async fn admit(state: &Shared, local: bool, peer: SocketAddr, ours: SocketAddr) -> Option<Peer> {
    let here = || this_user(peer, ours).then_some(Peer::HERE);
    if local {
        return here();
    }
    let ip = peer.ip().to_canonical();
    let tailnet = state.tailnet.as_ref()?;
    if tailnet.own_ips.contains(&ip) {
        return here();
    }
    let who = state.who_is(ip).await?;
    owner_device(Some(&who.login), tailnet).then_some(Peer { local: false, device: Some(who) })
}

/// Whether the connection from `peer` to `ours`, both on this machine,
/// comes from a program of this user, so another user on this computer
/// can't use a key it took, or ask to link. ponytail: Linux only, by
/// /proc/net/tcp; elsewhere any user here passes.
fn this_user(peer: SocketAddr, ours: SocketAddr) -> bool {
    #[cfg(target_os = "linux")]
    {
        let table = if peer.is_ipv4() { "/proc/net/tcp" } else { "/proc/net/tcp6" };
        // SAFETY: getuid has no preconditions and cannot fail.
        let me = unsafe { libc::getuid() };
        std::fs::read_to_string(table).ok().and_then(|t| uid_in(&t, peer, ours)) == Some(me)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (peer, ours);
        true
    }
}

/// The owner of the socket from `peer` to `ours` in `table`, a
/// /proc/net/tcp or tcp6. Its lines read "sl local remote st queues timer
/// retrnsmt uid ...", with each address as hex words in the host's byte
/// order, then ":" and the port in hex.
#[cfg(any(target_os = "linux", test))]
fn uid_in(table: &str, peer: SocketAddr, ours: SocketAddr) -> Option<u32> {
    let hex = |a: SocketAddr| {
        let words: String = match a.ip() {
            IpAddr::V4(ip) => format!("{:08X}", u32::from_ne_bytes(ip.octets())),
            IpAddr::V6(ip) => ip.octets().chunks(4).map(|w| format!("{:08X}", u32::from_ne_bytes([w[0], w[1], w[2], w[3]]))).collect(),
        };
        format!("{words}:{:04X}", a.port())
    };
    let (from, to) = (hex(peer), hex(ours));
    table.lines().find_map(|line| {
        let f: Vec<&str> = line.split_whitespace().collect();
        (f.get(1) == Some(&from.as_str()) && f.get(2) == Some(&to.as_str())).then(|| f.get(7)?.parse().ok()).flatten()
    })
}

fn router(state: Arc<Shared>) -> Router {
    // Everything under /api, an unknown path too, needs a linked key.
    let api = Router::new()
        .route("/overview", get(overview))
        .route("/start", axum::routing::post(start_terminals))
        .route("/open-profile", axum::routing::post(open_profile))
        .route("/action", axum::routing::post(page_action))
        .route("/attach/{id}", get(attach))
        .route("/notes/{session}", get(session_note))
        .route("/push", get(push_status).post(push_on).delete(push_off))
        .route("/lock", axum::routing::post(lock))
        .route(
            "/upload/{session}/{terminal}",
            axum::routing::post(upload).layer(axum::extract::DefaultBodyLimit::max(UPLOAD_MAX)),
        )
        .fallback(|| async { StatusCode::NOT_FOUND })
        .layer(axum::middleware::from_fn_with_state(state.clone(), needs_key));
    Router::new()
        .nest("/api", api)
        .route("/link", axum::routing::post(link))
        .route("/link/{id}", get(link_result))
        .route("/link/{id}/passkey", axum::routing::post(link_passkey))
        .route("/unlock", axum::routing::post(unlock_start))
        .route("/unlock/session", axum::routing::post(unlock))
        .fallback(get(asset))
        .with_state(state)
}

/// The linked device an API call came from, and for a device with a
/// passkey, the SHA-256 in hex of the session key it used (SESSIONS).
#[derive(Clone)]
struct Caller(String, Option<String>);

/// Lets an API call through only by one of this machine's names, so a site
/// whose DNS name was pointed at this machine can't read it from the owner's
/// browser, and only with the key of a device linked from where it comes.
/// As a bearer token, or in the `key` query parameter where a browser
/// can't set headers (the WebSocket). A refusal says how the page links:
/// "here" with no code, "link" with a code from Settings.
async fn needs_key(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    mut req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    if !host_is_ours(req.headers(), s.tailnet.as_ref(), peer.local) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let node = if peer.local { Some(HERE_NODE) } else { peer.device.as_ref().map(|d| d.node.as_str()) };
    let caller = node.zip(credential(req.headers(), req.uri())).and_then(|(node, g)| {
        session_device(g, node)
            .map(|id| Caller(id, Some(sha256_hex(g))))
            .or_else(|| linked_device(g, node).map(|id| Caller(id, None)))
    });
    let Some(caller) = caller else {
        let need = if peer.local {
            "here"
        } else if node.and_then(passkey_of).is_some() {
            "passkey"
        } else {
            "link"
        };
        return (StatusCode::UNAUTHORIZED, need).into_response();
    };
    SEEN.lock().get_or_insert_with(Default::default).insert(caller.0.clone(), Instant::now());
    req.extensions_mut().insert(caller);
    next.run(req).await
}

fn credential<'a>(headers: &'a HeaderMap, uri: &'a Uri) -> Option<&'a str> {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    bearer.or_else(|| uri.query().into_iter().flat_map(|q| q.split('&')).find_map(|p| p.strip_prefix("key=")))
}

/// The id of the linked device with `key`, if it linked from `node`. A
/// device with a passkey has no such key: it uses session keys.
fn linked_device(key: &str, node: &str) -> Option<String> {
    let hash = sha256_hex(key);
    DEVICES
        .lock()
        .iter()
        .find(|d| d.passkey.is_none() && same(d.key_hash.as_bytes(), hash.as_bytes()) && d.node == node)
        .map(|d| d.id.clone())
}

/// A session key a passkey got (unlock): good for its device, from its
/// node, until `until`.
struct Session {
    device: String,
    node: String,
    /// Wall clock, unlike Instant, so time the machine sleeps counts.
    until: SystemTime,
    /// When the page last called with it.
    used: SystemTime,
}

/// The session keys, by their SHA-256 in hex. In memory only: a restart of
/// browser access asks each phone for its passkey again.
static SESSIONS: Mutex<std::collections::BTreeMap<String, Session>> = Mutex::new(std::collections::BTreeMap::new());

// How long a session key works at most: a working day, so a copied
// session key soon stops working. The page keeps it per tab, so each new
// tab or app launch asks for the passkey anyway.
const SESSION_FOR: Duration = Duration::from_secs(12 * 3600);

// A session key unused this long stops working. A visible page lists the
// sessions every few seconds and a hidden one stops, so this ends the key
// of a tab left in the background, as the page's own relock does, even
// when the page can't tell thel.
const SESSION_IDLE: Duration = Duration::from_secs(15 * 60);

fn add_session(key: &str, device: &str, node: &str) {
    let mut sessions = SESSIONS.lock();
    let now = SystemTime::now();
    sessions.retain(|_, s| s.until > now);
    sessions.insert(sha256_hex(key), Session { device: device.into(), node: node.into(), until: now + SESSION_FOR, used: now });
}

/// The id of the device whose session key `key` is, if it is still good
/// and comes from that device's node, and marks the key used. Unlinking
/// or linking the device again ends its sessions: its id changes.
fn session_device(key: &str, node: &str) -> Option<String> {
    let hash = sha256_hex(key);
    let (id, from) = session_alive(&hash)?;
    if from != node {
        return None;
    }
    if let Some(s) = SESSIONS.lock().get_mut(&hash) {
        s.used = SystemTime::now();
    }
    Some(id)
}

/// The device and node of the session key with hash `hash`, while it is
/// good. Its node is the caller's to check.
fn session_alive(hash: &str) -> Option<(String, String)> {
    let sessions = SESSIONS.lock();
    let now = SystemTime::now();
    // A clock set back before the last use counts as expired.
    let s = sessions
        .get(hash)
        .filter(|s| s.until > now && now.duration_since(s.used).is_ok_and(|idle| idle < SESSION_IDLE))?;
    let linked = DEVICES.lock().iter().any(|d| d.id == s.device && d.passkey.is_some());
    linked.then(|| (s.device.clone(), s.node.clone()))
}

/// The page locked itself (src/mobile/api.ts): the session key it called
/// with stops working, and terminals open with it end.
async fn lock(State(s): State<Arc<Shared>>, axum::Extension(caller): axum::Extension<Caller>) -> StatusCode {
    if let Some(hash) = &caller.1 {
        SESSIONS.lock().remove(hash);
        s.stop.send_modify(|_| {});
    }
    end_driving(|id| id == caller.0);
    StatusCode::NO_CONTENT
}

/// The device linked from `node` with a passkey, if there is one: its id
/// and passkey.
fn passkey_of(node: &str) -> Option<(String, Passkey)> {
    DEVICES.lock().iter().find(|d| d.node == node).and_then(|d| Some((d.id.clone(), d.passkey.clone()?)))
}

fn is_linked(id: &str) -> bool {
    DEVICES.lock().iter().any(|d| d.id == id)
}

#[derive(Deserialize)]
struct LinkRequest {
    #[serde(default)]
    code: String,
    /// Whether the device makes a passkey to open the page with.
    #[serde(default)]
    passkey: bool,
    /// The key a browser here had, when it links again.
    #[serde(default)]
    old: String,
}

/// Who asks to link: another device by its Tailscale node, or a browser on
/// this computer, named by its User-Agent.
fn asker(peer: Peer, headers: &HeaderMap) -> Option<Who> {
    if !peer.local {
        return peer.device;
    }
    let agent = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or_default();
    // Edge and Opera say Chrome too, and Chrome says Safari: most specific first.
    let browser = [("Edg/", "Edge"), ("OPR/", "Opera"), ("Firefox/", "Firefox"), ("Chrome/", "Chrome"), ("Safari/", "Safari")]
        .into_iter()
        .find(|(mark, _)| agent.contains(mark))
        .map_or("A browser", |(_, name)| name);
    Some(Who { login: String::new(), node: HERE_NODE.into(), name: format!("{browser} on this computer") })
}

/// A device asks to link with the code thel made for it, which works
/// once: one elsewhere from Settings' QR, a browser on this computer from
/// the address thel opened it on (link_here). It gets the match code to
/// show, and an id to fetch its key with once the owner confirms
/// (link_result).
async fn link(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Json(req): Json<LinkRequest>,
) -> Response {
    let local = peer.local;
    let Some(who) = asker(peer, &headers).filter(|_| from_this_page(&headers, s.tailnet.as_ref(), local)) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    if req.passkey && (local || s.origin.is_none()) {
        return (StatusCode::BAD_REQUEST, "A passkey needs HTTPS. Turn it on in thel's Settings, Remote tab.").into_response();
    }
    let gone = (StatusCode::GONE, "This code is wrong, used or expired. Make a new one in thel.").into_response();
    let mut linking = LINKING.lock();
    let Some(l) = linking.as_mut().filter(|l| l.until > Instant::now() && l.here == local) else { return gone };
    if !l.code.as_ref().is_some_and(|c| same(c.as_bytes(), req.code.as_bytes())) {
        l.misses = l.misses.saturating_add(1);
        if l.misses >= LINK_MISSES {
            l.code = None;
        }
        return gone;
    }
    if l.passkey && !req.passkey {
        let why = "thel asks this device for a passkey. Link with a passkey, or turn off Require a passkey in thel and use the new code.";
        return (StatusCode::BAD_REQUEST, why).into_response();
    }
    let (Ok(id), Ok(code), Ok(challenge)) = (random_hex(16), match_code(), random_bytes(CHALLENGE_BYTES)) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let challenge = req.passkey.then_some(challenge);
    let mut reply = serde_json::json!({ "id": id, "code": code });
    if let Some(c) = &challenge {
        reply["challenge"] = hex(c).into();
    }
    let replaces = (local && !req.old.is_empty()).then(|| sha256_hex(&req.old));
    let ask = Ask { id: id.clone(), name: who.name, node: who.node, code: code.clone(), key: None, challenge, passkey: None, replaces };
    *linking = Some(Linking { code: None, misses: 0, until: Instant::now() + LINK_FOR, ask: Some(ask), passkey: req.passkey, here: local });
    Json(reply).into_response()
}

/// Six digits, for the owner to compare between the device and thel.
fn match_code() -> Result<String, String> {
    random_digits(6)
}

/// What became of a device's request to link: 202 while the owner hasn't
/// answered, its key once they confirmed (only to the device that asked,
/// once), 410 when refused or too late.
async fn link_result(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let local = peer.local;
    let Some(who) = asker(peer, &headers).filter(|_| host_is_ours(&headers, s.tailnet.as_ref(), local)) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let mut linking = LINKING.lock();
    let ask = linking.as_ref().filter(|l| l.until > Instant::now()).and_then(|l| l.ask.as_ref());
    match ask {
        Some(a) if same(a.id.as_bytes(), id.as_bytes()) && a.node == who.node => match a.key.clone() {
            Some(key) => {
                let field = if a.passkey.is_some() { "session" } else { "key" };
                *linking = None;
                Json(serde_json::json!({ field: key })).into_response()
            }
            None => StatusCode::ACCEPTED.into_response(),
        },
        _ => (StatusCode::GONE, "thel refused the link, or it took too long.").into_response(),
    }
}

// Bytes of a challenge for a passkey to sign.
const CHALLENGE_BYTES: usize = 32;

/// A passkey the device made while linking, as its browser hands it out,
/// each field in hex.
#[derive(Deserialize)]
struct NewPasskey {
    /// The credential's id (rawId).
    id: String,
    /// The clientDataJSON it signed for.
    client_data: String,
    /// Its authenticator data (getAuthenticatorData).
    auth_data: String,
    /// Its public key as a SubjectPublicKeyInfo (getPublicKey).
    public_key: String,
}

/// The device that asked to link with a passkey (link) hands it over. Its
/// request then shows in thel's window. A passkey that doesn't check out
/// ends the link.
async fn link_passkey(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(new): Json<NewPasskey>,
) -> Response {
    let ours = from_this_page(&headers, s.tailnet.as_ref(), peer.local);
    let (Some(who), Some(origin), Some(tailnet)) = (peer.device.filter(|_| ours), s.origin.as_deref(), s.tailnet.as_ref()) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let mut linking = LINKING.lock();
    let challenge = linking
        .as_mut()
        .filter(|l| l.until > Instant::now())
        .and_then(|l| l.ask.as_mut())
        .filter(|a| same(a.id.as_bytes(), id.as_bytes()) && a.node == who.node)
        .and_then(|a| a.challenge.take());
    let Some(challenge) = challenge else {
        return (StatusCode::GONE, "thel refused the link, or it took too long.").into_response();
    };
    match passkey_made(&new, &challenge, origin, &tailnet.host) {
        Ok(passkey) => {
            if let Some(l) = linking.as_mut() {
                // The owner gets the full time to confirm from when it shows.
                l.until = Instant::now() + LINK_FOR;
                if let Some(ask) = l.ask.as_mut() {
                    ask.passkey = Some(passkey);
                }
            }
            StatusCode::NO_CONTENT.into_response()
        }
        Err(why) => {
            *linking = None;
            (StatusCode::BAD_REQUEST, why).into_response()
        }
    }
}

/// The challenges for passkeys to sign (unlock_start), by node and the
/// challenge in base64url as the passkey signs it, each with when it
/// expires. One per tab that asked.
static UNLOCKING: Mutex<std::collections::BTreeMap<(String, String), (Vec<u8>, Instant)>> =
    Mutex::new(std::collections::BTreeMap::new());

/// The device's node, for a request from this page by one of the owner's
/// other devices.
fn remote_node(s: &Shared, peer: Peer, headers: &HeaderMap) -> Option<String> {
    let ours = from_this_page(headers, s.tailnet.as_ref(), peer.local);
    peer.device.filter(|_| ours && !peer.local).map(|d| d.node)
}

/// A device that links with a passkey starts opening the page: a challenge
/// for its passkey to sign, and the passkey's id.
async fn unlock_start(State(s): State<Arc<Shared>>, ConnectInfo(peer): ConnectInfo<Peer>, headers: HeaderMap) -> Response {
    let Some(node) = remote_node(&s, peer, &headers) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let Some((_, passkey)) = passkey_of(&node) else {
        return (StatusCode::UNAUTHORIZED, "link").into_response();
    };
    if s.origin.is_none() {
        let why = "This device opens thel with a passkey, which needs HTTPS. Turn it on again in thel's Settings, Remote tab.";
        return (StatusCode::CONFLICT, why).into_response();
    }
    let Ok(challenge) = random_bytes(CHALLENGE_BYTES) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let reply = serde_json::json!({ "challenge": hex(&challenge), "id": passkey.id });
    if !keep_challenge(node, challenge) {
        return (StatusCode::TOO_MANY_REQUESTS, "Too many tabs are opening thel. Try again in two minutes.").into_response();
    }
    Json(reply).into_response()
}

// How many challenges a node can have waiting at once: one per tab that
// opens the page, so a program on that device can't fill memory.
const UNLOCKS_AT_ONCE: usize = 16;

/// Keeps `challenge` for `node` to sign within LINK_FOR, unless the node
/// already has UNLOCKS_AT_ONCE waiting.
fn keep_challenge(node: String, challenge: Vec<u8>) -> bool {
    let mut unlocking = UNLOCKING.lock();
    unlocking.retain(|_, (_, until)| *until > Instant::now());
    if unlocking.keys().filter(|(n, _)| *n == node).count() >= UNLOCKS_AT_ONCE {
        return false;
    }
    unlocking.insert((node, base64url(&challenge)), (challenge, Instant::now() + LINK_FOR));
    true
}

/// What a passkey signed to open the page, as the browser hands it out,
/// each field in hex.
#[derive(Deserialize)]
struct Signed {
    /// The credential's id (rawId).
    id: String,
    client_data: String,
    auth_data: String,
    /// The ECDSA signature, DER encoded as WebAuthn gives it.
    signature: String,
}

/// The device hands back the challenge of unlock_start, signed by its
/// passkey, and gets a session key for SESSION_FOR. A challenge works
/// once.
async fn unlock(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Json(signed): Json<Signed>,
) -> Response {
    let Some(node) = remote_node(&s, peer, &headers) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let (Some(origin), Some(tailnet)) = (s.origin.as_deref(), s.tailnet.as_ref()) else {
        return StatusCode::CONFLICT.into_response();
    };
    let asked = unhex(&signed.client_data).and_then(|c| serde_json::from_slice::<ClientData>(&c).ok()).map(|c| c.challenge);
    let found = asked.and_then(|c| UNLOCKING.lock().remove(&(node.clone(), c)));
    let Some((challenge, _)) = found.filter(|(_, until)| *until > Instant::now()) else {
        return (StatusCode::GONE, "That took too long. Try again.").into_response();
    };
    let Some((device, passkey)) = passkey_of(&node) else {
        return (StatusCode::UNAUTHORIZED, "link").into_response();
    };
    if let Err(why) = passkey_signed(&passkey, &signed, &challenge, origin, &tailnet.host) {
        return (StatusCode::FORBIDDEN, why).into_response();
    }
    let Ok(key) = random_hex(32) else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    add_session(&key, &device, &node);
    Json(serde_json::json!({ "session": key })).into_response()
}

// The DER header of a P-256 public key's SubjectPublicKeyInfo, before its
// 65-byte uncompressed point.
const P256_SPKI: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d,
    0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

/// Checks a passkey made while linking and returns it. With no attestation
/// the browser's word is all there is about the key, as for the rest of
/// the page: the check is that it was made just now, for this page, behind
/// the phone's lock.
fn passkey_made(new: &NewPasskey, challenge: &[u8], origin: &str, rp_id: &str) -> Result<Passkey, &'static str> {
    let bad = "The passkey doesn't check out. Link again.";
    let (Some(id), Some(client_data), Some(auth_data), Some(spki)) =
        (unhex(&new.id), unhex(&new.client_data), unhex(&new.auth_data), unhex(&new.public_key))
    else {
        return Err(bad);
    };
    client_data_ok(&client_data, "webauthn.create", challenge, origin)?;
    auth_data_ok(&auth_data, rp_id)?;
    let point = spki
        .strip_prefix(&P256_SPKI[..])
        .filter(|p| p.len() == 65 && p[0] == 4)
        .ok_or("thel takes P-256 passkeys only, which this phone didn't make.")?;
    // WebAuthn caps a credential id at 1023 bytes.
    if id.is_empty() || id.len() > 1023 {
        return Err(bad);
    }
    Ok(Passkey { id: hex(&id), point: hex(point) })
}

/// Checks that `passkey` signed `challenge` for this page, behind the
/// phone's lock.
fn passkey_signed(passkey: &Passkey, signed: &Signed, challenge: &[u8], origin: &str, rp_id: &str) -> Result<(), &'static str> {
    let bad = "The passkey's signature doesn't check out.";
    let (Some(id), Some(client_data), Some(mut message), Some(signature), Some(point)) =
        (unhex(&signed.id), unhex(&signed.client_data), unhex(&signed.auth_data), unhex(&signed.signature), unhex(&passkey.point))
    else {
        return Err(bad);
    };
    if unhex(&passkey.id).is_none_or(|ours| ours != id) {
        return Err("That is another passkey than this device's.");
    }
    client_data_ok(&client_data, "webauthn.get", challenge, origin)?;
    auth_data_ok(&message, rp_id)?;
    // The signature covers the authenticator data, then the SHA-256 of the
    // client data.
    message.extend_from_slice(ring::digest::digest(&ring::digest::SHA256, &client_data).as_ref());
    ring::signature::UnparsedPublicKey::new(&ring::signature::ECDSA_P256_SHA256_ASN1, point)
        .verify(&message, &signature)
        .map_err(|_| bad)
}

/// A WebAuthn clientDataJSON: what the browser asked the passkey to sign.
#[derive(Deserialize)]
struct ClientData {
    #[serde(rename = "type")]
    kind: String,
    challenge: String,
    origin: String,
    #[serde(default, rename = "crossOrigin")]
    cross_origin: bool,
}

/// Checks that the browser asked for `kind` ("webauthn.create" or
/// "webauthn.get") with our challenge, from the page itself, not from a
/// frame in another site.
fn client_data_ok(json: &[u8], kind: &str, challenge: &[u8], origin: &str) -> Result<(), &'static str> {
    let c: ClientData = serde_json::from_slice(json).map_err(|_| "The passkey's answer doesn't read.")?;
    let ok = c.kind == kind && same(c.challenge.as_bytes(), base64url(challenge).as_bytes()) && c.origin == origin && !c.cross_origin;
    ok.then_some(()).ok_or("The passkey signed for something else.")
}

// Authenticator data flags: the user was there (a touch or a look), and the
// phone checked who (its screen lock, face or fingerprint).
const USER_PRESENT: u8 = 0x01;
const USER_VERIFIED: u8 = 0x04;

/// Checks WebAuthn authenticator data: for `rp_id`, this machine's name,
/// with the user there and checked.
fn auth_data_ok(data: &[u8], rp_id: &str) -> Result<(), &'static str> {
    // The SHA-256 of the RP ID (32 bytes), flags, a 4-byte counter, then
    // optional parts. thel ignores the counter: synced passkeys keep it at 0.
    if data.len() < 37 || data[..32] != *ring::digest::digest(&ring::digest::SHA256, rp_id.as_bytes()).as_ref() {
        return Err("The passkey is for another site.");
    }
    let both = USER_PRESENT | USER_VERIFIED;
    if data[32] & both != both {
        return Err("The phone didn't check it was you. Set a screen lock on it.");
    }
    Ok(())
}

/// Equal, in a time that doesn't depend on where they differ.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Whether the request names this machine (its Host): its Tailscale name or
/// one of its addresses, or a loopback name for a local connection.
fn host_is_ours(headers: &HeaderMap, tailnet: Option<&Tailnet>, local: bool) -> bool {
    let Some(authority) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let name = authority.rsplit_once(':').map_or(authority, |(name, _)| name);
    let ip = name.trim_start_matches('[').trim_end_matches(']').parse::<IpAddr>().ok();
    let tailnet_name = tailnet.is_some_and(|t| name == t.host || ip.is_some_and(|ip| t.own_ips.contains(&ip)));
    let loopback = local && (name == "localhost" || ip.is_some_and(|ip| ip.is_loopback()));
    tailnet_name || loopback
}

/// Whether the browser opened the request from this page, on one of this
/// machine's names. Another site open in the browser could call the API
/// too, but browsers send its real Origin.
fn from_this_page(headers: &HeaderMap, tailnet: Option<&Tailnet>, local: bool) -> bool {
    let get = |name| headers.get(name).and_then(|v| v.to_str().ok());
    let (Some(origin), Some(authority)) = (get(header::ORIGIN), get(header::HOST)) else {
        return false;
    };
    host_is_ours(headers, tailnet, local)
        && (origin == format!("http://{authority}") || origin == format!("https://{authority}"))
}

/// What the page shows: each open window's report, and the terminals the
/// daemon runs, with their titles and busy states. The page puts the two
/// together.
#[derive(Serialize)]
struct Overview {
    windows: Vec<serde_json::Value>,
    running: Vec<daemon::TerminalInfo>,
}

async fn overview() -> Response {
    match blocking(daemon::terminals).await {
        Ok(running) => {
            let windows = WINDOWS.lock().as_ref().map(|w| w.values().cloned().collect()).unwrap_or_default();
            Json(Overview { windows, running }).into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, e).into_response(),
    }
}

#[derive(Deserialize)]
struct StartRequest {
    terminals: Vec<String>,
}

async fn start_terminals(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Json(req): Json<StartRequest>,
) -> Response {
    if !from_this_page(&headers, s.tailnet.as_ref(), peer.local) {
        return StatusCode::FORBIDDEN.into_response();
    }
    (s.notify)(None, "phone-start-terminals", serde_json::json!(req.terminals));
    StatusCode::NO_CONTENT.into_response()
}

/// A change the page asks of the window that has the session
/// (src/mobile/sessions.ts PageAction). Only ids, a split direction, a name,
/// a branch name and a note's text: a new terminal runs one of the window's
/// launchers, by id, and a new session starts beside one that exists, so the
/// page can't name a program or a folder.
#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
enum PageAction {
    NewTab {
        session: String,
        group: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        launcher: Option<String>,
    },
    Split {
        session: String,
        group: String,
        dir: SplitDir,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        launcher: Option<String>,
    },
    /// A new session beside `session`: in its repo's main checkout, or in a
    /// new worktree on `branch`, or in its folder when it is in no repo.
    NewSession {
        session: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        branch: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        launcher: Option<String>,
    },
    CloseTab { session: String, terminal: String },
    RenameTab { session: String, terminal: String, name: String },
    RenameSession { session: String, name: String },
    /// New text for the session's notes, made only if they still read
    /// `base`, what the page last read.
    SetNote { session: String, text: String, base: String },
}

/// Whether a window reports session `id`.
fn reported<'a>(windows: impl IntoIterator<Item = &'a serde_json::Value>, id: &str) -> bool {
    windows.into_iter().flat_map(|w| w["sessions"].as_array().into_iter().flatten()).any(|s| s["id"] == id)
}

/// The SSH target of the machine whose session a window reports terminal
/// `id` in. None for this computer, as for a terminal no window shows.
fn machine_of<'a>(windows: impl IntoIterator<Item = &'a serde_json::Value>, id: &str) -> Option<String> {
    let sessions = windows.into_iter().flat_map(|w| w["sessions"].as_array().into_iter().flatten());
    let has = |s: &serde_json::Value| {
        s["groups"].as_array().into_iter().flatten().flat_map(|g| g["tabs"].as_array().into_iter().flatten()).any(|t| t["id"] == id)
    };
    sessions.filter(|s| has(s)).find_map(|s| s["machine"].as_str().map(String::from))
}

/// A session's notes, for the page's Notes screen. Only for a session a
/// window reports. The window makes the page's edits (PageAction::SetNote),
/// since it keeps the notes it shows and saves them itself.
async fn session_note(State(s): State<Arc<Shared>>, Path(session): Path<String>) -> Response {
    if !WINDOWS.lock().as_ref().is_some_and(|w| reported(w.values(), &session)) {
        return (StatusCode::NOT_FOUND, "This session is gone.").into_response();
    }
    let dir = s.notes.clone();
    match blocking(move || crate::session::read_note(&crate::session::note_file(&dir, &session)?)).await {
        Ok(text) => Json(serde_json::json!({ "text": text })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

// A phone photo at full size is 3 to 12 MB.
const UPLOAD_MAX: usize = 25 * 1024 * 1024;

/// The file name extension for an image the page sends, by its first bytes,
/// or None for anything else.
fn image_ext(data: &[u8]) -> Option<&'static str> {
    match data {
        [0x89, b'P', b'N', b'G', ..] => Some("png"),
        [0xff, 0xd8, 0xff, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        _ => None,
    }
}

/// This run's upload folder, made on first use, and how much went in it.
struct Uploads {
    dir: Option<PathBuf>,
    bytes: u64,
}
static UPLOADS: Mutex<Uploads> = Mutex::new(Uploads { dir: None, bytes: 0 });

// How much the page can upload in one run of thel. The files stay until
// thel quits: a program in the terminal may read one any time.
const UPLOADS_MAX: u64 = 256 << 20;

/// Saves an image under a new random name in this run's upload folder, one
/// only the user can open. Returns the file's path.
fn save_upload(data: &[u8], ext: &str) -> Result<PathBuf, String> {
    save_upload_within(data, ext, UPLOADS_MAX)
}

/// save_upload, refusing once this run's uploads would pass `max` bytes.
fn save_upload_within(data: &[u8], ext: &str, max: u64) -> Result<PathBuf, String> {
    use std::io::Write;
    let mut uploads = UPLOADS.lock();
    let total = uploads.bytes + data.len() as u64;
    if total > max {
        return Err("thel has taken all the uploads it will this run. Quit and start thel to free them.".into());
    }
    let dir = &mut uploads.dir;
    // Made again if the system's temp cleaner took it.
    if !dir.as_ref().is_some_and(|d| d.is_dir()) {
        let mut template = std::env::temp_dir().join("thel-uploads.XXXXXX").into_os_string().into_encoded_bytes();
        template.push(0);
        // SAFETY: template is a writable, NUL-terminated path ending in XXXXXX,
        // which mkdtemp replaces in place. It makes the folder 0700.
        if unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) }.is_null() {
            return Err(format!("can't make a folder for uploads: {}", std::io::Error::last_os_error()));
        }
        template.pop();
        use std::os::unix::ffi::OsStringExt;
        *dir = Some(PathBuf::from(std::ffi::OsString::from_vec(template)));
    }
    let path = dir.as_ref().expect("made above").join(format!("{}.{ext}", random_hex(8)?));
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .and_then(|mut f| f.write_all(data))
        .map_err(|e| format!("can't save the upload: {e}"))?;
    uploads.bytes = total;
    Ok(path)
}

/// Deletes this run's uploads.
fn forget_uploads() {
    let mut uploads = UPLOADS.lock();
    if let Some(dir) = uploads.dir.take() {
        // Gone already when the system's temp cleaner took it.
        let _ = std::fs::remove_dir_all(dir);
    }
    uploads.bytes = 0;
}

/// Saves an image the page sends for a terminal and asks the window that has
/// it to type the file's path there ("phone-upload"). Images only, so the
/// page can't leave a script or any other file on this machine.
async fn upload(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Path((session, terminal)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> Response {
    if !from_this_page(&headers, s.tailnet.as_ref(), peer.local) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(ext) = image_ext(&body) else {
        return (StatusCode::UNSUPPORTED_MEDIA_TYPE, "only images can be sent").into_response();
    };
    match tokio::task::spawn_blocking(move || save_upload(&body, ext)).await {
        Ok(Ok(path)) => {
            (s.notify)(None, "phone-upload", serde_json::json!({ "session": session, "terminal": terminal, "path": path }));
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(Err(e)) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum SplitDir {
    Row,
    Col,
}

async fn page_action(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Json(action): Json<PageAction>,
) -> Response {
    if !from_this_page(&headers, s.tailnet.as_ref(), peer.local) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match serde_json::to_value(&action) {
        Ok(v) => {
            (s.notify)(None, "phone-action", v);
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
struct OpenProfileRequest {
    profile: String,
}

/// Asks one open window to open a profile's window, which then reports its
/// sessions. One window, or each would open it.
async fn open_profile(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    headers: HeaderMap,
    Json(req): Json<OpenProfileRequest>,
) -> Response {
    if !from_this_page(&headers, s.tailnet.as_ref(), peer.local) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(window) = WINDOWS.lock().as_ref().and_then(|w| w.keys().next().cloned()) else {
        return (StatusCode::CONFLICT, "No thel window is open.").into_response();
    };
    (s.notify)(Some(window), "phone-open-profile", serde_json::json!(req.profile));
    StatusCode::NO_CONTENT.into_response()
}

async fn asset(State(s): State<Arc<Shared>>, uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    let path = if path.is_empty() { PAGE } else { path };
    if path.split('/').any(|p| p == ".." || p.is_empty()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some((bytes, mime)) = (s.assets)(path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    // Tauri answers a missing path with index.html, the desktop app.
    if mime.starts_with("text/html") && !path.ends_with(".html") {
        return StatusCode::NOT_FOUND.into_response();
    }
    (
        [
            (header::CONTENT_TYPE, mime),
            (header::CONTENT_SECURITY_POLICY, CSP.to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (header::REFERRER_POLICY, "no-referrer".to_string()),
            (header::CACHE_CONTROL, "no-cache".to_string()),
        ],
        bytes,
    )
        .into_response()
}

/// The page's terminal size: in the query that opens the socket, then as
/// text whenever it changes.
#[derive(Deserialize)]
struct Size {
    cols: u16,
    rows: u16,
}

/// What the page sends as text to give the terminal its size again.
#[derive(Deserialize)]
struct Claim {
    r#use: bool,
}

/// What the server sends as text while the terminal runs: whether it has
/// the page's size, or another screen's.
#[derive(Serialize)]
struct Fit {
    fits: bool,
}

/// What the server sends as text, after which it closes the socket.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum End {
    /// The program ended, with its exit status if it had one.
    Exited(Option<i32>),
    /// The daemon refused, e.g. for a terminal it doesn't run.
    Error(String),
    /// The daemon hung up, e.g. on a client that read too slowly.
    Lost(String),
}

async fn attach(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    axum::Extension(caller): axum::Extension<Caller>,
    Path(id): Path<String>,
    Query(size): Query<Size>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !from_this_page(&headers, s.tailnet.as_ref(), peer.local) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let stop = s.stop.subscribe();
    ws.on_upgrade(move |socket| bridge(socket, id, size, stop, caller))
}

/// Why the page's terminal for `caller` must end, if it must: the server
/// stopped, its device was unlinked, or its session key expired or was
/// locked.
fn cut_off(stop: &watch::Receiver<bool>, caller: &Caller) -> Option<&'static str> {
    if *stop.borrow() {
        Some("thel turned off browser access.")
    } else if !is_linked(&caller.0) {
        Some("This device was unlinked in thel.")
    } else if caller.1.as_ref().is_some_and(|h| session_alive(h).is_none()) {
        Some("The passkey's session ended. Reload the page to unlock it again.")
    } else {
        None
    }
}

/// Carries one terminal between the daemon and the page: output as binary
/// messages, typed bytes back as binary messages, each one INPUT frame so
/// the daemon tells a query reply from keys, and the size as text.
async fn bridge(mut socket: WebSocket, id: String, size: Size, mut stop: watch::Receiver<bool>, caller: Caller) {
    if let Some(why) = cut_off(&stop, &caller) {
        return end(socket, End::Error(why.into())).await;
    }
    let _open = Open::new(&caller.0, &id);
    // The machine comes from the window, never the page, which so picks no SSH host.
    let machine = WINDOWS.lock().as_ref().and_then(|w| machine_of(w.values(), &id));
    let mut attached = match blocking(move || daemon::attach(machine.as_deref(), &id, size.cols, size.rows)).await {
        Ok(a) => a,
        Err(e) => return end(socket, End::Error(e)).await,
    };
    let mut reader = match attached.reader() {
        Ok(r) => r,
        Err(e) => return end(socket, End::Error(e.to_string())).await,
    };
    let attached = Arc::new(Mutex::new(attached));
    let (tx, mut rx) = mpsc::channel(QUEUE);
    tokio::task::spawn_blocking(move || loop {
        let ev = reader.next();
        let more = matches!(ev, Ok(AttachEvent::Output(_) | AttachEvent::Fit(_)));
        if tx.blocking_send(ev).is_err() || !more {
            return;
        }
    });
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            _ = ping.tick() => {
                if let Some(why) = cut_off(&stop, &caller) {
                    return end(socket, End::Error(why.into())).await;
                }
                if heard.elapsed() > PONG_WITHIN || socket.send(Message::Ping(Default::default())).await.is_err() {
                    break;
                }
            }
            ev = rx.recv() => match ev {
                Some(Ok(AttachEvent::Output(b))) => {
                    if socket.send(Message::Binary(b.into())).await.is_err() {
                        break;
                    }
                }
                Some(Ok(AttachEvent::Fit(fits))) => {
                    let text = serde_json::to_string(&Fit { fits }).unwrap_or_default();
                    if socket.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                Some(Ok(AttachEvent::Exited(code))) => return end(socket, End::Exited(code)).await,
                Some(Ok(AttachEvent::Error(e))) => return end(socket, End::Error(e)).await,
                Some(Err(e)) => return end(socket, End::Lost(e)).await,
                None => break,
            },
            _ = stop.changed() => {
                if let Some(why) = cut_off(&stop, &caller) {
                    return end(socket, End::Error(why.into())).await;
                }
            }
            msg = socket.recv() => {
                heard = Instant::now();
                if !forward(msg, &attached, &caller.0).await {
                    break;
                }
            }
        }
    }
}

/// Passes one message from the page to the terminal. False once the page is
/// gone or the daemon stops taking input.
async fn forward(msg: Option<Result<Message, axum::Error>>, attached: &Arc<Mutex<daemon::Attached>>, device: &str) -> bool {
    let a = attached.clone();
    match msg {
        Some(Ok(Message::Binary(b))) => {
            if daemon::is_typing(&b) {
                drove(Driver::Device(device.to_string()));
            }
            blocking(move || a.lock().input(&b).map_err(|e| e.to_string())).await.is_ok()
        }
        Some(Ok(Message::Text(t))) => {
            if let Ok(r) = serde_json::from_str::<Size>(&t) {
                let _ = blocking(move || a.lock().resize(r.cols, r.rows).map_err(|e| e.to_string())).await;
            } else if serde_json::from_str::<Claim>(&t).is_ok_and(|c| c.r#use) {
                drove(Driver::Device(device.to_string()));
                let _ = blocking(move || a.lock().use_size().map_err(|e| e.to_string())).await;
            }
            true
        }
        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => false,
        Some(Ok(_)) => true,
    }
}

/// thel's key for the page's notifications, once browser access started.
static VAPID: Mutex<Option<Arc<push::Vapid>>> = Mutex::new(None);

/// Where the user types: a thel window, or a linked device's page.
#[derive(Clone, PartialEq, Debug)]
enum Driver {
    Window,
    Device(String),
}

/// Who typed into a terminal last, when, and when the windows last heard
/// that a device drives.
struct Drive {
    by: Driver,
    at: Instant,
    told: Instant,
}

static DRIVER: Mutex<Option<Drive>> = Mutex::new(None);

/// How long a device keeps getting notifications after it last typed,
/// unless a window or another device types first.
const DRIVES_FOR: Duration = Duration::from_secs(15 * 60);

// How often the windows hear again that a device still drives, which moves
// its end along. Each keystroke would be an event to every window.
const RETELL_DRIVING: Duration = Duration::from_secs(60);

/// Notes that `by` typed into a terminal. The windows hear when a device
/// starts or keeps driving, as an end time in milliseconds since the epoch,
/// and 0 once a window takes over: while a device drives, a terminal on
/// screen in a focused window still notifies.
fn drove(by: Driver) {
    let now = Instant::now();
    let tell = {
        let mut drive = DRIVER.lock();
        let was = drive.take();
        let tell = match (&by, &was) {
            (Driver::Device(_), Some(w)) if w.by == by && w.told.elapsed() < RETELL_DRIVING => None,
            (Driver::Device(_), _) => Some(now_ms() + DRIVES_FOR.as_millis() as u64),
            (Driver::Window, Some(w)) if w.by != Driver::Window => Some(0),
            (Driver::Window, _) => None,
        };
        let told = if tell.is_some() { now } else { was.map_or(now, |w| w.told) };
        *drive = Some(Drive { by, at: now, told });
        tell
    };
    if let Some(until) = tell {
        if let Some(r) = RUNNING.lock().as_ref() {
            (r.state.notify)(None, "page-driving", serde_json::json!({ "until": until }));
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// The device that drives, if one does, as `drive` tells.
fn driving(drive: Option<&Drive>) -> Option<String> {
    match drive? {
        Drive { by: Driver::Device(id), at, .. } if at.elapsed() < DRIVES_FOR => Some(id.clone()),
        _ => None,
    }
}

/// The user typed into a terminal in a thel window.
pub fn window_typed() {
    drove(Driver::Window);
}

/// Ends a device's drive when `ends` says so of its id: it gets no more
/// notifications, and the windows hear it.
fn end_driving(ends: impl Fn(&str) -> bool) {
    let ended = {
        let mut drive = DRIVER.lock();
        let ends = matches!(drive.as_ref(), Some(Drive { by: Driver::Device(id), .. }) if ends(id));
        if ends {
            *drive = None;
        }
        ends
    };
    if let (true, Some(r)) = (ended, RUNNING.lock().as_ref()) {
        (r.state.notify)(None, "page-driving", serde_json::json!({ "until": 0 }));
    }
}

/// Sends a notification to the device that drives, when one does and its
/// page turned notifications on. `terminal` is the tab it is about, which
/// the notification opens. Returns at once; the push goes in the background.
pub fn push_notification(title: &str, body: &str, terminal: &str) {
    let Some(id) = driving(DRIVER.lock().as_ref()) else { return };
    // The device shows that terminal already, with its own banner for others.
    if attached(&id, terminal) {
        return;
    }
    let Some(sub) = DEVICES.lock().iter().find(|d| d.id == id).and_then(|d| d.push.clone()) else { return };
    let Some(vapid) = VAPID.lock().clone() else { return };
    // A push carries at most 4 KB, of which JSON may double what it quotes.
    let cut = |s: &str, max: usize| {
        let mut out = String::new();
        for c in s.chars().filter(|c| !c.is_control()) {
            if out.len() + c.len_utf8() > max {
                break;
            }
            out.push(c);
        }
        out
    };
    let payload = serde_json::json!({ "title": cut(title, 300), "body": cut(body, 1200), "terminal": cut(terminal, 100) }).to_string();
    std::thread::spawn(move || match push::send(&vapid, &sub, payload.as_bytes()) {
        Ok(push::Sent::Ok) => {}
        Ok(push::Sent::Gone) => {
            let _ = set_push(&id, None);
        }
        Err(e) => eprintln!("[thel] a notification to a linked device failed: {e}"),
    });
}

/// Sets or clears device `id`'s push subscription, and saves it.
fn set_push(id: &str, sub: Option<push::Subscription>) -> Result<(), String> {
    let running = RUNNING.lock();
    let mut devices = DEVICES.lock();
    let mut next = devices.clone();
    let device = next.iter_mut().find(|d| d.id == id).ok_or("This device is no longer linked.")?;
    device.push = sub;
    // Tests call the routes with no server running, so nothing to save to.
    if let Some(r) = running.as_ref() {
        save_devices(&r.dir, &next)?;
    }
    *devices = next;
    Ok(())
}

/// The key the page subscribes with, and whether this device gets
/// notifications.
async fn push_status(axum::Extension(caller): axum::Extension<Caller>) -> Response {
    let Some(vapid) = VAPID.lock().clone() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "thel can't send notifications: it has no key for them.").into_response();
    };
    let on = DEVICES.lock().iter().any(|d| d.id == caller.0 && d.push.is_some());
    Json(serde_json::json!({ "key": base64url(&vapid.public()), "on": on })).into_response()
}

async fn push_on(axum::Extension(caller): axum::Extension<Caller>, Json(sub): Json<push::Subscription>) -> Response {
    if let Err(e) = sub.check() {
        return (StatusCode::BAD_REQUEST, e).into_response();
    }
    match set_push(&caller.0, Some(sub)) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

async fn push_off(axum::Extension(caller): axum::Extension<Caller>) -> Response {
    match set_push(&caller.0, None) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

async fn end(mut socket: WebSocket, why: End) {
    let text = serde_json::to_string(&why).unwrap_or_default();
    let _ = socket.send(Message::Text(text.into())).await;
    let _ = socket.send(Message::Close(None)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATUS: &str = r#"{
        "BackendState": "Running",
        "Self": {"DNSName": "box.tail1234.ts.net.", "UserID": 42,
                 "TailscaleIPs": ["100.64.0.1", "fd7a::1"]},
        "User": {"42": {"LoginName": "me@example.com"},
                 "7": {"LoginName": "friend@example.com"}}
    }"#;

    fn tailnet() -> Tailnet {
        parse_status(STATUS).unwrap()
    }

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.insert(*k, v.parse().unwrap());
        }
        h
    }

    #[test]
    fn the_page_hears_whose_size_a_terminal_has_and_can_take_it() {
        assert_eq!(serde_json::to_string(&Fit { fits: false }).unwrap(), r#"{"fits":false}"#);
        assert!(serde_json::from_str::<Claim>(r#"{"use":true}"#).unwrap().r#use);
        assert!(serde_json::from_str::<Size>(r#"{"use":true}"#).is_err());
    }

    #[test]
    fn status_names_the_owner_host_and_addresses() {
        assert_eq!(
            tailnet(),
            Tailnet {
                owner: "me@example.com".into(),
                host: "box.tail1234.ts.net".into(),
                own_ips: vec!["100.64.0.1".parse().unwrap(), "fd7a::1".parse().unwrap()],
            }
        );
    }

    #[test]
    fn peers_are_the_linux_and_mac_computers_online_first() {
        let json = r#"{"Peer": {
            "a": {"DNSName": "phone.tail1234.ts.net.", "HostName": "phone", "OS": "android", "Online": true},
            "b": {"DNSName": "zbox.tail1234.ts.net.", "HostName": "zbox", "OS": "linux", "Online": false},
            "c": {"DNSName": "laptop.tail1234.ts.net.", "HostName": "My Laptop", "OS": "macOS", "Online": true},
            "d": {"DNSName": "abox.tail1234.ts.net.", "HostName": "abox", "OS": "linux", "Online": false},
            "e": {"DNSName": "", "HostName": "nodns", "OS": "linux", "Online": true}
        }}"#;
        let hosts: Vec<_> = parse_peers(json).unwrap().into_iter().map(|m| (m.host, m.online)).collect();
        assert_eq!(
            hosts,
            [("laptop.tail1234.ts.net".into(), true), ("abox.tail1234.ts.net".into(), false), ("zbox.tail1234.ts.net".into(), false)]
        );
        assert_eq!(parse_peers(r#"{"Peer": null}"#).unwrap(), []);
        assert_eq!(parse_peers("{}").unwrap(), []);
    }

    #[test]
    fn status_refuses_a_stopped_tailscale() {
        let err = parse_status(&STATUS.replace("\"Running\"", "\"Stopped\"")).unwrap_err();
        assert!(err.contains("not connected"), "{err}");
    }

    #[test]
    fn whois_names_a_user_and_device_but_not_a_tagged_device() {
        let user = r#"{"Node": {"StableID": "nP1", "Name": "pixel-7.tail1234.ts.net."}, "UserProfile": {"LoginName": "me@example.com"}}"#;
        let who = Who { login: "me@example.com".into(), node: "nP1".into(), name: "pixel-7".into() };
        assert_eq!(parse_whois(user), Some(who));
        let named = r#"{"Node": {"StableID": "nP1", "Name": "x.", "ComputedName": "Pixel 7"}, "UserProfile": {"LoginName": "me@example.com"}}"#;
        assert_eq!(parse_whois(named).unwrap().name, "Pixel 7");
        let tagged = r#"{"Node": {"StableID": "nS", "Tags": ["tag:server"]}, "UserProfile": {"LoginName": "tagged-devices"}}"#;
        assert_eq!(parse_whois(tagged), None);
        assert_eq!(parse_whois(r#"{"Node": {}, "UserProfile": {"LoginName": "me@example.com"}}"#), None);
        assert_eq!(parse_whois("not json"), None);
    }

    #[test]
    fn only_the_owner_gets_in_from_another_device() {
        let t = tailnet();
        assert!(owner_device(Some("me@example.com"), &t));
        assert!(!owner_device(Some("friend@example.com"), &t));
        assert!(!owner_device(None, &t));
    }

    #[test]
    fn a_credential_comes_as_a_bearer_token_or_in_the_query() {
        let uri = |s: &str| s.parse::<Uri>().unwrap();
        let none = HeaderMap::new();
        assert_eq!(credential(&none, &uri("/api/overview")), None);
        assert_eq!(credential(&headers(&[("authorization", "Bearer abc123")]), &uri("/api/overview")), Some("abc123"));
        assert_eq!(credential(&none, &uri("/api/attach/t1?cols=80&rows=24&key=abc123")), Some("abc123"));
        assert!(same(b"abc123", b"abc123") && !same(b"abc123", b"abc124") && !same(b"abc12", b"abc123"));
        assert_eq!(random_hex(16).unwrap().len(), 32);
        assert_ne!(random_hex(16).unwrap(), random_hex(16).unwrap());
        assert_eq!(match_code().unwrap().len(), 6);
    }

    fn temp_dir(name: &str) -> PathBuf {
        let mut template = std::env::temp_dir().join(format!("{name}.XXXXXX")).into_os_string().into_encoded_bytes();
        template.push(0);
        // SAFETY: template is a writable, NUL-terminated path ending in XXXXXX,
        // which mkdtemp replaces in place.
        assert!(!unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) }.is_null());
        template.pop();
        PathBuf::from(String::from_utf8(template).unwrap())
    }

    fn shared() -> Arc<Shared> {
        Arc::new(Shared {
            tailnet: Some(tailnet()),
            origin: None,
            assets: Box::new(|_| None),
            notify: Box::new(|_, _, _| {}),
            notes: PathBuf::from("/nonexistent"),
            whois: Mutex::new(std::collections::HashMap::new()),
            whois_slots: tokio::sync::Semaphore::new(WHOIS_AT_ONCE),
            conns: Arc::new(tokio::sync::Semaphore::new(CONNECTIONS)),
            stop: watch::channel(false).0,
        })
    }

    fn device(node: &str) -> Peer {
        Peer { local: false, device: Some(Who { login: "me@example.com".into(), node: node.into(), name: node.into() }) }
    }

    async fn call(app: &Router, method: &str, path: &str, peer: &Peer, key: Option<&str>, body: &str) -> (StatusCode, String) {
        call_from(app, "Mozilla/5.0 Firefox/140.0", method, path, peer, key, body).await
    }

    async fn call_from(
        app: &Router,
        agent: &str,
        method: &str,
        path: &str,
        peer: &Peer,
        key: Option<&str>,
        body: &str,
    ) -> (StatusCode, String) {
        use tower::ServiceExt;
        let mut req = axum::http::Request::builder()
            .method(method)
            .uri(path)
            .header("user-agent", agent)
            .header("host", "box.tail1234.ts.net:7339")
            .header("origin", "http://box.tail1234.ts.net:7339")
            .header("content-type", "application/json");
        if let Some(k) = key {
            req = req.header("authorization", format!("Bearer {k}"));
        }
        let mut req = req.body(axum::body::Body::from(body.to_string())).unwrap();
        req.extensions_mut().insert(ConnectInfo(peer.clone()));
        let res = app.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let bytes = axum::body::to_bytes(res.into_body(), 1 << 16).await.unwrap();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }

    fn rt() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap()
    }

    #[test]
    fn connections_from_one_address_share_one_whois() {
        let state = shared();
        let runs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ip: IpAddr = "100.64.0.9".parse().unwrap();
        let ask = |state: Arc<Shared>, runs: Arc<std::sync::atomic::AtomicUsize>| async move {
            state
                .whois_cached(ip, |_| async move {
                    runs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    None
                })
                .await
        };
        rt().block_on(async {
            let mut all = tokio::task::JoinSet::new();
            for _ in 0..20 {
                all.spawn(ask(state.clone(), runs.clone()));
            }
            all.join_all().await;
            ask(state.clone(), runs.clone()).await;
        });
        assert_eq!(runs.load(std::sync::atomic::Ordering::SeqCst), 1, "one whois, cached after");
    }

    #[test]
    fn a_device_keeps_a_few_unlock_challenges_at_once() {
        let _one = LINK_TESTS.lock();
        for i in 0..UNLOCKS_AT_ONCE {
            assert!(keep_challenge("nMANY".into(), vec![i as u8]));
        }
        assert!(!keep_challenge("nMANY".into(), vec![255]), "one too many");
        assert!(keep_challenge("nOTHER".into(), vec![0]), "another device's own");
        UNLOCKING.lock().clear();
    }

    #[test]
    fn old_whois_answers_are_dropped() {
        let state = shared();
        let old: IpAddr = "100.64.0.1".parse().unwrap();
        let long_ago = Instant::now().checked_sub(WHOIS_FOR * 2).unwrap();
        state.whois.lock().insert(old, Arc::new(tokio::sync::OnceCell::new_with(Some((None, long_ago)))));
        rt().block_on(state.whois_cached("100.64.0.2".parse().unwrap(), |_| async { None }));
        assert!(!state.whois.lock().contains_key(&old));
    }

    #[test]
    fn a_connection_past_the_cap_is_closed() {
        use tokio::io::AsyncReadExt;
        let mut state = shared();
        Arc::get_mut(&mut state).unwrap().conns = Arc::new(tokio::sync::Semaphore::new(1));
        rt().block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let (mut incoming, _task) = gate(listener, true, state, |io| async move { Some(io) });
            let _first = TcpStream::connect(addr).await.unwrap();
            let held = axum::serve::Listener::accept(&mut incoming).await;
            let mut second = TcpStream::connect(addr).await.unwrap();
            let read = tokio::time::timeout(Duration::from_secs(5), second.read(&mut [0u8; 1])).await;
            assert!(matches!(read, Ok(Ok(0)) | Ok(Err(_))), "closed");
            drop(held);
        });
    }

    #[test]
    fn the_device_that_typed_last_drives_for_15_minutes() {
        let drive = |by: Driver, ago: u64| Drive { by, at: Instant::now() - Duration::from_secs(ago), told: Instant::now() };
        assert_eq!(driving(Some(&drive(Driver::Device("phone".into()), 0))).as_deref(), Some("phone"));
        assert_eq!(driving(Some(&drive(Driver::Device("phone".into()), 14 * 60))).as_deref(), Some("phone"));
        assert_eq!(driving(Some(&drive(Driver::Device("phone".into()), 15 * 60))), None);
        assert_eq!(driving(Some(&drive(Driver::Window, 0))), None);
        assert_eq!(driving(None), None);

        let _one = LINK_TESTS.lock();
        drove(Driver::Device("phone".into()));
        assert_eq!(driving(DRIVER.lock().as_ref()).as_deref(), Some("phone"));
        window_typed();
        assert_eq!(driving(DRIVER.lock().as_ref()), None);
        drove(Driver::Device("tablet".into()));
        assert_eq!(driving(DRIVER.lock().as_ref()).as_deref(), Some("tablet"));
        // Locking the phone's page ends only the phone's drive.
        end_driving(|id| id == "phone");
        assert_eq!(driving(DRIVER.lock().as_ref()).as_deref(), Some("tablet"));
        end_driving(|id| id == "tablet");
        assert_eq!(driving(DRIVER.lock().as_ref()), None);
    }

    #[test]
    fn a_device_turns_its_notifications_on_and_off() {
        let _one = LINK_TESTS.lock();
        let dir = crate::session::TestDir::new("thel-push");
        *VAPID.lock() = Some(Arc::new(push::Vapid::in_dir(&dir.0, |p, b| std::fs::write(p, b).map_err(|e| e.to_string())).unwrap()));
        let app = router(shared());
        DEVICES.lock().push(Device {
            id: "dev-push".into(),
            name: "phone".into(),
            linked: 0,
            node: "nPUSH".into(),
            key_hash: sha256_hex("push-key"),
            passkey: None,
            push: None,
        });
        let push_of = || DEVICES.lock().iter().find(|d| d.id == "dev-push").and_then(|d| d.push.clone());
        let phone = device("nPUSH");
        rt().block_on(async {
            let (status, body) = call(&app, "GET", "/api/push", &phone, Some("push-key"), "").await;
            assert_eq!(status, StatusCode::OK);
            assert!(body.contains(r#""on":false"#) && body.contains(r#""key":"B"#), "{body}");
            let sub = |endpoint: &str| format!(r#"{{"endpoint":"{endpoint}","p256dh":"04{}","auth":"{}"}}"#, "11".repeat(64), "22".repeat(16));
            let bad = call(&app, "POST", "/api/push", &phone, Some("push-key"), &sub("https://evil.example/x")).await;
            assert_eq!(bad.0, StatusCode::BAD_REQUEST);
            assert_eq!(push_of(), None);
            let ok = call(&app, "POST", "/api/push", &phone, Some("push-key"), &sub("https://fcm.googleapis.com/fcm/send/x")).await;
            assert_eq!(ok.0, StatusCode::NO_CONTENT);
            assert_eq!(push_of().unwrap().endpoint, "https://fcm.googleapis.com/fcm/send/x");
            assert!(call(&app, "GET", "/api/push", &phone, Some("push-key"), "").await.1.contains(r#""on":true"#));
            let listed_push = || DEVICES.lock().iter().find(|d| d.id == "dev-push").map(listed).unwrap();
            assert!(listed_push().notifies && !listed_push().here);
            assert_eq!(call(&app, "DELETE", "/api/push", &phone, Some("push-key"), "").await.0, StatusCode::NO_CONTENT);
            assert_eq!(push_of(), None);
            assert!(!listed_push().notifies);
            assert_eq!(call(&app, "POST", "/api/push", &phone, None, &sub("https://fcm.googleapis.com/x")).await.0, StatusCode::UNAUTHORIZED);
        });
        DEVICES.lock().retain(|d| d.id != "dev-push");
        let _ = std::fs::remove_dir_all(&dir.0);
    }

    #[test]
    fn every_api_call_needs_a_key_linked_from_where_it_comes() {
        let _one = LINK_TESTS.lock();
        let app = router(shared());
        let linked = |id: &str, node: &str, key: &str| Device {
            id: id.into(),
            name: id.into(),
            linked: 0,
            node: node.into(),
            key_hash: sha256_hex(key),
            passkey: None,
            push: None,
        };
        DEVICES.lock().extend([linked("dev-routes", "nROUTES", "routes-key"), linked("dev-here", HERE_NODE, "here-key")]);
        let routes = [
            ("GET", "/api/overview"),
            ("POST", "/api/start"),
            ("POST", "/api/open-profile"),
            ("POST", "/api/action"),
            ("GET", "/api/attach/t1?cols=80&rows=24"),
            ("POST", "/api/upload/s1/t1"),
            ("GET", "/api/notes/s1"),
            ("GET", "/api/not-a-route"),
        ];
        rt().block_on(async {
            for (method, path) in routes {
                let refused = |who: &Peer, key: Option<&'static str>| {
                    let app = app.clone();
                    let who = who.clone();
                    async move { call(&app, method, path, &who, key, "{}").await }
                };
                assert_eq!(refused(&Peer::HERE, None).await, (StatusCode::UNAUTHORIZED, "here".into()), "{path}");
                assert_eq!(refused(&Peer::HERE, Some("routes-key")).await.0, StatusCode::UNAUTHORIZED, "{path}");
                assert_eq!(refused(&device("nROUTES"), None).await, (StatusCode::UNAUTHORIZED, "link".into()), "{path}");
                assert_eq!(refused(&device("nROUTES"), Some("here-key")).await.0, StatusCode::UNAUTHORIZED, "{path}");
                assert_eq!(refused(&device("nOTHER"), Some("routes-key")).await.0, StatusCode::UNAUTHORIZED, "{path}: a key from another node");
                assert_ne!(refused(&Peer::HERE, Some("here-key")).await.0, StatusCode::UNAUTHORIZED, "{path}");
                assert_ne!(refused(&device("nROUTES"), Some("routes-key")).await.0, StatusCode::UNAUTHORIZED, "{path}");
            }
        });
        DEVICES.lock().retain(|d| d.id != "dev-routes" && d.id != "dev-here");
    }

    // The tests that link share DEVICES, LINKING and RUNNING.
    static LINK_TESTS: Mutex<()> = Mutex::new(());

    #[test]
    fn a_device_links_once_with_the_code_after_the_owner_confirms() {
        let _one = LINK_TESTS.lock();
        let dir = temp_dir("thel-web-link");
        let state = shared();
        let app = router(state.clone());
        *RUNNING.lock() = Some(Running {
            url: Some("http://box.tail1234.ts.net:7339/".into()),
            https_until: None,
            local_url: String::new(),
            state,
            dir: dir.clone(),
            tasks: Vec::new(),
        });
        let (phone, other) = (device("nLINK"), device("nLINK-OTHER"));
        rt().block_on(async {
            assert!(link_start(true).is_err(), "a passkey needs HTTPS");
            let code = link_start(false).unwrap();
            assert_eq!(code.len(), LINK_CODE_DIGITS);
            assert!(code.bytes().all(|b| b.is_ascii_digit()), "{code}");
            assert_eq!(call(&app, "POST", "/link", &phone, None, r#"{"code":"wrong"}"#).await.0, StatusCode::GONE);
            let (st, body) = call(&app, "POST", "/link", &phone, None, &format!(r#"{{"code":"{code}"}}"#)).await;
            assert_eq!(st, StatusCode::OK, "{body}");
            let asked: serde_json::Value = serde_json::from_str(&body).unwrap();
            let id = asked["id"].as_str().unwrap().to_string();
            let shown = status().link_request.unwrap();
            assert_eq!((shown.name.as_str(), Some(shown.code.as_str())), ("nLINK", asked["code"].as_str()));
            assert_eq!(call(&app, "POST", "/link", &other, None, &format!(r#"{{"code":"{code}"}}"#)).await.0, StatusCode::GONE, "the code works once");

            let result = format!("/link/{id}");
            assert_eq!(call(&app, "GET", &result, &phone, None, "").await.0, StatusCode::ACCEPTED);
            assert!(link_confirm("x").is_err(), "only the request the owner checked");
            link_confirm(&status().link_request.unwrap().code).unwrap();
            assert_eq!(call(&app, "GET", &result, &other, None, "").await.0, StatusCode::GONE, "only the device that asked");
            let (st, body) = call(&app, "GET", &result, &phone, None, "").await;
            assert_eq!(st, StatusCode::OK);
            let key = serde_json::from_str::<serde_json::Value>(&body).unwrap()["key"].as_str().unwrap().to_string();
            assert_eq!(call(&app, "GET", &result, &phone, None, "").await.0, StatusCode::GONE, "the key comes once");

            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&key), "").await.0, StatusCode::NOT_FOUND);
            assert_eq!(call(&app, "GET", "/api/not-a-route", &other, Some(&key), "").await.0, StatusCode::UNAUTHORIZED);
            let saved = std::fs::read_to_string(dir.join(DEVICES_FILE)).unwrap();
            assert!(saved.contains(&sha256_hex(&key)) && !saved.contains(&key), "only the key's hash is saved");
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(dir.join(DEVICES_FILE)).unwrap().permissions().mode() & 0o777, 0o600);

            // Linking again from the same device replaces its entry.
            let again = link_start(false).unwrap();
            let (_, body) = call(&app, "POST", "/link", &phone, None, &format!(r#"{{"code":"{again}"}}"#)).await;
            let id2 = serde_json::from_str::<serde_json::Value>(&body).unwrap()["id"].as_str().unwrap().to_string();
            link_confirm(&status().link_request.unwrap().code).unwrap();
            let (_, body) = call(&app, "GET", &format!("/link/{id2}"), &phone, None, "").await;
            let key2 = serde_json::from_str::<serde_json::Value>(&body).unwrap()["key"].as_str().unwrap().to_string();
            assert_eq!(status().devices.iter().filter(|d| d.name == "nLINK").count(), 1);
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&key), "").await.0, StatusCode::UNAUTHORIZED, "the old key");
            let key = key2;
            let linked = status().devices.into_iter().find(|d| d.name == "nLINK").unwrap();
            let mut stop = RUNNING.lock().as_ref().unwrap().state.stop.subscribe();
            unlink(&linked.id).unwrap();
            assert!(stop.has_changed().unwrap(), "open terminals check whether they're still linked");
            assert_eq!(cut_off(&stop, &Caller(linked.id.clone(), None)), Some("This device was unlinked in thel."));
            stop.mark_unchanged();
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&key), "").await.0, StatusCode::UNAUTHORIZED);
        });
        *RUNNING.lock() = None;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_browser_here_links_with_a_code_from_thel_and_each_browser_is_a_device() {
        let _one = LINK_TESTS.lock();
        let dir = temp_dir("thel-web-here");
        let state = shared();
        let app = router(state.clone());
        *RUNNING.lock() = Some(Running { url: None, https_until: None, local_url: String::new(), state, dir: dir.clone(), tasks: Vec::new() });
        let here_code = || link_here().unwrap().rsplit_once("#link=").unwrap().1.trim_end_matches("&here").to_string();
        let link = |agent: &'static str, req: String| {
            let app = app.clone();
            async move {
                let req = req.replacen('{', &format!(r#"{{"code":"{}","#, here_code()), 1).replace(",}", "}");
                let (st, body) = call_from(&app, agent, "POST", "/link", &Peer::HERE, None, &req).await;
                assert_eq!(st, StatusCode::OK, "{body}");
                let id = serde_json::from_str::<serde_json::Value>(&body).unwrap()["id"].as_str().unwrap().to_string();
                let name = status().link_request.unwrap().name;
                link_confirm(&status().link_request.unwrap().code).unwrap();
                let (_, body) = call(&app, "GET", &format!("/link/{id}"), &Peer::HERE, None, "").await;
                let key = serde_json::from_str::<serde_json::Value>(&body).unwrap()["key"].as_str().unwrap().to_string();
                (name, key)
            }
        };
        let names = || {
            let mut n: Vec<String> = status().devices.into_iter().map(|d| d.name).collect();
            n.sort();
            n
        };
        rt().block_on(async {
            let firefox_ua = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
            assert_eq!(call_from(&app, firefox_ua, "POST", "/link", &Peer::HERE, None, "{}").await.0, StatusCode::GONE, "a code from thel");
            let code = here_code();
            let ask = format!(r#"{{"code":"{code}"}}"#);
            assert_eq!(call(&app, "POST", "/link", &device("nHERE"), None, &ask).await.0, StatusCode::GONE, "a code for this computer");
            assert_eq!(call_from(&app, firefox_ua, "POST", "/link", &Peer::HERE, None, &ask).await.0, StatusCode::OK);
            let asking = status().link_request.unwrap().code;
            assert_eq!(call_from(&app, firefox_ua, "POST", "/link", &Peer::HERE, None, &ask).await.0, StatusCode::GONE, "it works once");
            assert_eq!(status().link_request.unwrap().code, asking, "another program can't replace the request");
            link_cancel();
            let (name, firefox) = link("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", "{}".into()).await;
            assert_eq!(name, "Firefox on this computer");
            let is_connected = || status().devices.iter().any(|d| d.name == "Firefox on this computer" && d.connected);
            assert!(status().devices.iter().all(|d| d.here == (d.name == "Firefox on this computer")));
            assert!(!is_connected(), "linked but not using the page yet");
            assert_ne!(call(&app, "GET", "/api/not-a-route", &Peer::HERE, Some(&firefox), "").await.0, StatusCode::UNAUTHORIZED);
            assert!(is_connected(), "an API call counts");
            let id = status().devices.into_iter().find(|d| d.name == "Firefox on this computer").unwrap().id;
            SEEN.lock().as_mut().unwrap().remove(&id);
            let open = Open::new(&id, "t1");
            assert!(is_connected(), "an open terminal counts");
            drop(open);
            assert!(!is_connected());
            assert_eq!(call(&app, "GET", "/api/not-a-route", &device("nHERE"), Some(&firefox), "").await.0, StatusCode::UNAUTHORIZED);
            let (_, _edge) = link("Mozilla/5.0 Chrome/140.0 Safari/537.36 Edg/140.0", "{}".into()).await;
            assert_eq!(names(), ["Edge on this computer", "Firefox on this computer"]);
            let works = |key: String| {
                let app = app.clone();
                async move { call(&app, "GET", "/api/not-a-route", &Peer::HERE, Some(&key), "").await.0 != StatusCode::UNAUTHORIZED }
            };
            let (_, other) = link("Mozilla/5.0 Firefox/141.0", "{}".into()).await;
            let firefoxes = ["Edge on this computer", "Firefox on this computer", "Firefox on this computer"];
            assert_eq!(names(), firefoxes, "another profile of the same browser is a device of its own");
            assert!(works(firefox.clone()).await && works(other.clone()).await);
            let (_, again) = link("Mozilla/5.0 Firefox/141.0", format!(r#"{{"old":"{firefox}"}}"#)).await;
            assert_eq!(names(), firefoxes, "a browser that links again replaces its own entry");
            assert!(!works(firefox).await && works(again).await && works(other).await);
        });
        DEVICES.lock().clear();
        *RUNNING.lock() = None;
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn reads_whose_socket_a_connection_is_from_the_kernel_table() {
        let table = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1CAB 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1
   1: 0100007F:D431 0100007F:1CAB 01 00000000:00000000 00:00000000 00000000  1001        0 2 1
   2: 0100007F:1CAB 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 3 1
";
        let (peer, ours) = ("127.0.0.1:54321".parse().unwrap(), "127.0.0.1:7339".parse().unwrap());
        assert_eq!(uid_in(table, peer, ours), Some(1001));
        assert_eq!(uid_in(table, "127.0.0.1:1".parse().unwrap(), ours), None);
        let v6 = "   0: 00000000000000000000000001000000:D431 00000000000000000000000001000000:1CAB 01 00000000:00000000 00:00000000 00000000  1002 0 4 1\n";
        assert_eq!(uid_in(v6, "[::1]:54321".parse().unwrap(), "[::1]:7339".parse().unwrap()), Some(1002));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_connection_from_this_user_is_its_own() {
        for ip in ["127.0.0.1:0", "[::1]:0"] {
            let Ok(l) = std::net::TcpListener::bind(ip) else { continue };
            let _c = std::net::TcpStream::connect(l.local_addr().unwrap()).unwrap();
            let (_s, peer) = l.accept().unwrap();
            assert!(this_user(peer, l.local_addr().unwrap()), "{ip}");
        }
    }

    #[test]
    fn a_code_for_other_devices_does_not_link_a_browser_here() {
        let _one = LINK_TESTS.lock();
        let app = router(shared());
        *LINKING.lock() = Some(Linking { code: Some("12345678".into()), misses: 0, until: Instant::now() + LINK_FOR, ask: None, passkey: false, here: false });
        rt().block_on(async {
            assert_eq!(call(&app, "POST", "/link", &Peer::HERE, None, r#"{"code":"12345678"}"#).await.0, StatusCode::GONE);
        });
        *LINKING.lock() = None;
    }

    #[test]
    fn wrong_codes_void_the_link_code() {
        let _one = LINK_TESTS.lock();
        let state = shared();
        let app = router(state.clone());
        *LINKING.lock() = Some(Linking { code: Some("12345678".into()), misses: 0, until: Instant::now() + LINK_FOR, ask: None, passkey: false, here: false });
        rt().block_on(async {
            for _ in 0..LINK_MISSES {
                assert_eq!(call(&app, "POST", "/link", &device("nGUESS"), None, r#"{"code":"00000000"}"#).await.0, StatusCode::GONE);
            }
            assert_eq!(call(&app, "POST", "/link", &device("nGUESS"), None, r#"{"code":"12345678"}"#).await.0, StatusCode::GONE);
        });
    }

    /// Linux only, like pkexec: run_authorized watches /proc.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_password_counts_as_given_once_pkexec_starts_its_program() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = temp_dir("thel-web-auth");
        let script = |name: &str, body: &str| {
            use std::os::unix::fs::PermissionsExt;
            let p = dir.join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };
        let pkexec = script("pkexec", "sleep 0.3; exec \"$@\"");
        let refused = script("refusing", "sleep 0.3; exit 126");
        let program = script("tailscale", "sleep 0.3; echo cert");
        let run = |bin: &PathBuf| {
            let seen = Arc::new(AtomicUsize::new(0));
            let s = seen.clone();
            let mut cmd = Command::new(bin);
            cmd.arg(&program);
            let out = run_authorized(cmd, move || {
                s.fetch_add(1, Ordering::Relaxed);
            })
            .unwrap();
            (out, seen.load(Ordering::Relaxed))
        };
        let (out, seen) = run(&pkexec);
        assert_eq!((out.stdout.as_slice(), seen), (&b"cert\n"[..], 1));
        let (out, seen) = run(&refused);
        assert_eq!((out.status.code(), seen), (Some(126), 0));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn runs_a_tailscale_only_root_or_this_user_can_change() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("thel-web-own-bin");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        let bin = dir.join("tailscale");
        std::fs::write(&bin, "").unwrap();
        let path = bin.to_str().unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(installed(&["/nonexistent/tailscale", path]), Some(bin.clone()));
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(installed(&[path]), None, "anyone can change it");
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(installed(&[path]), None, "anyone can replace it");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pkexec_runs_a_tailscale_only_root_can_change() {
        let dir = temp_dir("thel-web-bin");
        let mine = dir.join("tailscale");
        std::fs::write(&mine, "").unwrap();
        assert_eq!(root_owned(&[mine.to_str().unwrap()]), None, "a file the user owns");
        assert_eq!(root_owned(&["/nonexistent/tailscale", dir.to_str().unwrap()]), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_page_opens_the_terminal_from_its_own_address_only() {
        let t = tailnet();
        let from = |origin: &str, authority: &str| {
            from_this_page(&headers(&[("origin", origin), ("host", authority)]), Some(&t), false)
        };
        assert!(from("http://box.tail1234.ts.net:7339", "box.tail1234.ts.net:7339"));
        assert!(from("http://100.64.0.1:7339", "100.64.0.1:7339"));
        assert!(from("http://[fd7a::1]:7339", "[fd7a::1]:7339"));
        assert!(!from("http://100.64.0.7:7339", "100.64.0.7:7339"));
        assert!(!from("http://box.tail1234.ts.net:9000", "box.tail1234.ts.net:7339"));
        assert!(!from("https://evil.example", "box.tail1234.ts.net:7339"));
        assert!(!from("http://evil.example:7339", "evil.example:7339"));
        assert!(!from_this_page(&headers(&[("host", "box.tail1234.ts.net:7339")]), Some(&t), false));
        assert!(!from("http://127.0.0.1:7339", "127.0.0.1:7339"), "loopback names are for local connections");
        let local = |origin: &str, authority: &str, t: Option<&Tailnet>| {
            from_this_page(&headers(&[("origin", origin), ("host", authority)]), t, true)
        };
        assert!(local("http://127.0.0.1:7339", "127.0.0.1:7339", None));
        assert!(local("http://localhost:7339", "localhost:7339", None));
        assert!(local("http://[::1]:7339", "[::1]:7339", None));
        assert!(local("http://box.tail1234.ts.net:7339", "box.tail1234.ts.net:7339", Some(&t)));
        assert!(!local("http://evil.example:7339", "evil.example:7339", None));
        assert!(!local("http://evil.example", "127.0.0.1:7339", None));
    }

    // Shaped like `tailscale cert` output: a throwaway certificate for
    // box.ts.net valid until 2027-03-02 10:11:12 UTC, the test CA that signed
    // it, and its EC key.
    const TEST_PEM: &str = "-----BEGIN CERTIFICATE-----
MIIBrDCCAVKgAwIBAgIUMEEUzXlsKArPPaSne6sXrxBQHvUwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMdGhlbC10ZXN0LWNhMB4XDTI2MTIwMjE2MTg0MVoXDTI3MDMw
MjEwMTExMlowFTETMBEGA1UEAwwKYm94LnRzLm5ldDBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABFmQpvU5r9MOHYj306otXN+vIP2HtnaqK6iVOrYpYBhix0wHfQgo
1nKReRhpPwlk4QabF9zG/pStzu/9F2ztoSGjfjB8MBUGA1UdEQQOMAyCCmJveC50
cy5uZXQwDgYDVR0PAQH/BAQDAgeAMBMGA1UdJQQMMAoGCCsGAQUFBwMBMB8GA1Ud
IwQYMBaAFJ3xJDBP0X7KfaYbHt4YxWZaiPeHMB0GA1UdDgQWBBSTA/W8ssQdc0dO
cC3Gjn5JHri1jzAKBggqhkjOPQQDAgNIADBFAiAx0Auqy8mGD3Zew/jpWj2Tr1uX
f8p9JMlMSdYflKDi8AIhAJ9tSTXIoxJr2OTaXlulKsJs3oJQvfHAYnEjO0FQRB47
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
MIIBlDCCATmgAwIBAgIUAVL0S/MPWImUxA+hePL3STo+CIUwCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMdGhlbC10ZXN0LWNhMB4XDTI2MTIwMjE2MTg0MVoXDTM2MTEy
OTE2MTg0MVowFzEVMBMGA1UEAwwMdGhlbC10ZXN0LWNhMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEI08ELXqMSyhLpiMbndcNT70t6KM2CDhXCx91ZYJPldsnukDW
fmftehVfDE3wHAzlBNp7lCxCbD4K12sI98EytqNjMGEwHQYDVR0OBBYEFJ3xJDBP
0X7KfaYbHt4YxWZaiPeHMB8GA1UdIwQYMBaAFJ3xJDBP0X7KfaYbHt4YxWZaiPeH
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMCA0kA
MEYCIQD6j3oVjFHgsqejeIyPLC9MEkEQXV6FselOlUzzhA6IJgIhAM79a3zbImUN
gkO99y/lGfXfhWGLDyEL1lOv9RtFDXWx
-----END CERTIFICATE-----
-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIMe0HfhWcmhhPIkNPoGlsGhP7399xrxSsc0/NPZPv3FFoAoGCCqGSM49
AwEHoUQDQgAEWZCm9Tmv0w4diPfTqi1c368g/Ye2dqorqJU6tilgGGLHTAd9CCjW
cpF5GGk/CWThBpsX3Mb+lK3O7/0XbO2hIQ==
-----END EC PRIVATE KEY-----
";

    #[test]
    fn reads_when_a_certificate_expires() {
        assert_eq!(days_since_epoch(1970, 1, 1), 0);
        assert_eq!(days_since_epoch(2000, 3, 1), 11017);
        let (_, until) = tls_config(TEST_PEM.as_bytes()).unwrap();
        assert_eq!(until, 1803982272);
    }

    #[test]
    fn refuses_a_certificate_without_its_key_or_an_expired_one() {
        let cert_only = &TEST_PEM[..TEST_PEM.find("-----BEGIN EC PRIVATE KEY").unwrap()];
        assert!(tls_config(cert_only.as_bytes()).is_err());
        assert!(tls_config(b"junk").is_err());
        let dir = temp_dir("thel-web-cert").join("certs");
        assert!(load_tls(&dir, "box.ts.net").unwrap().is_none());
        write_private(&dir, &cert_file(&dir, "box.ts.net"), TEST_PEM.as_bytes()).unwrap();
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(cert_file(&dir, "box.ts.net")).unwrap().permissions().mode() & 0o777, 0o600);
        let loaded = load_tls(&dir, "box.ts.net");
        std::fs::remove_dir_all(dir.parent().unwrap()).unwrap();
        // Until 2027-03-02 it loads; after, it is refused.
        match loaded {
            Ok(Some((_, until))) => assert!(now() < until),
            Err(e) => assert!(now() >= 1803982272 && e.contains("expired"), "{e}"),
            Ok(None) => panic!("the certificate was not found"),
        }
    }

    #[test]
    fn a_terminal_opens_on_the_machine_its_window_reports() {
        let tabs = |id: &str| serde_json::json!([{ "tabs": [{ "id": id }] }]);
        let windows = [serde_json::json!({ "sessions": [
            { "id": "s1", "groups": tabs("here") },
            { "id": "s2", "machine": "mac", "groups": tabs("there") },
        ] })];
        assert_eq!(machine_of(&windows, "there").as_deref(), Some("mac"));
        assert_eq!(machine_of(&windows, "here"), None);
        assert_eq!(machine_of(&windows, "loose"), None);
    }

    #[test]
    fn a_note_is_read_only_for_a_session_a_window_reports() {
        let windows = [serde_json::json!({ "sessions": [{ "id": "s1" }] })];
        assert!(reported(&windows, "s1"));
        assert!(!reported(&windows, "s2"));
    }

    #[test]
    fn an_upload_is_an_image_saved_under_a_new_name() {
        assert_eq!(image_ext(b"\x89PNG\r\n\x1a\n"), Some("png"));
        assert_eq!(image_ext(b"\xff\xd8\xff\xe0"), Some("jpg"));
        assert_eq!(image_ext(b"RIFF\0\0\0\0WEBPVP8 "), Some("webp"));
        assert_eq!(image_ext(b"#!/bin/sh\nrm -rf ~"), None);
        assert_eq!(image_ext(b"RIFF\0\0\0\0WAVE"), None);
        let _one = UPLOAD_TESTS.lock();
        let a = save_upload(b"one", "png").unwrap();
        let b = save_upload(b"two", "png").unwrap();
        assert_ne!(a, b);
        assert_eq!(a.parent(), b.parent());
        assert_eq!(std::fs::read(&b).unwrap(), b"two");
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(a.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        forget_uploads();
        assert!(!a.parent().unwrap().exists(), "gone when thel quits");
    }

    static UPLOAD_TESTS: Mutex<()> = Mutex::new(());

    #[test]
    fn uploads_stop_at_a_total_per_run() {
        let _one = UPLOAD_TESTS.lock();
        let big = [0u8; 6];
        let first = save_upload_within(&big, "png", 10).unwrap();
        assert!(save_upload_within(&big, "png", 10).is_err(), "past the total");
        assert!(save_upload_within(b"ab", "png", 10).is_ok());
        forget_uploads();
        assert!(!first.exists());
        assert!(save_upload_within(&big, "png", 10).is_ok(), "a new run starts over");
        forget_uploads();
    }

    #[test]
    fn a_page_action_names_ids_only() {
        let ok = r#"{"action":"split","session":"s","group":"g","dir":"col"}"#;
        let a: PageAction = serde_json::from_str(ok).unwrap();
        assert_eq!(serde_json::to_string(&a).unwrap(), ok);
        for named in [
            r#"{"action":"new-tab","session":"s","group":"g","launcher":"l1"}"#,
            r#"{"action":"split","session":"s","group":"g","dir":"row","launcher":"l1"}"#,
            r#"{"action":"new-session","session":"s"}"#,
            r#"{"action":"new-session","session":"s","branch":"fix-login","launcher":"l1"}"#,
            r#"{"action":"set-note","session":"s","text":"- try again","base":""}"#,
        ] {
            let a: PageAction = serde_json::from_str(named).unwrap();
            assert_eq!(serde_json::to_string(&a).unwrap(), named);
        }
        // A null launcher is the default, as a missing one.
        let a: PageAction = serde_json::from_str(r#"{"action":"new-tab","session":"s","group":"g","launcher":null}"#).unwrap();
        assert_eq!(serde_json::to_string(&a).unwrap(), r#"{"action":"new-tab","session":"s","group":"g"}"#);
        for bad in [
            r#"{"action":"new-tab","session":"s","group":"g","launcher":{"command":"rm"}}"#,
            r#"{"action":"new-tab","session":"s","group":"g","command":"rm"}"#,
            r#"{"action":"split","session":"s","group":"g","dir":"up"}"#,
            r#"{"action":"run","session":"s"}"#,
            r#"{"action":"new-session","session":"s","cwd":"/etc"}"#,
        ] {
            assert!(serde_json::from_str::<PageAction>(bad).is_err(), "{bad}");
        }
    }

    // A passkey Chromium's virtual authenticator made, then signed with, on
    // http://localhost:38591: challenges 0..32 and 32..64.
    const REAL_ORIGIN: &str = "http://localhost:38591";
    fn real_passkey() -> NewPasskey {
        NewPasskey {
            id: "62dc9c86f979623d6141d555bd46a43ca08b9842ade819229e952870205f47bc".into(),
            client_data: "7b2274797065223a22776562617574686e2e637265617465222c226368616c6c656e6765223a2241414543417751464267634943516f4c4441304f4478415245684d554652595847426b6147787764486838222c226f726967696e223a22687474703a2f2f6c6f63616c686f73743a3338353931222c2263726f73734f726967696e223a66616c73657d".into(),
            auth_data: "49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d9763450000000101020304050607080102030405060708002062dc9c86f979623d6141d555bd46a43ca08b9842ade819229e952870205f47bca5010203262001215820ff07af49ba75d4659e9f16f2675037fecb9efe0af38caa37c4a9af29920aa9fe2258206f1137fe5819c60b020b536b8b02f7a2fb61c1646f5ce6fa886015b8d9aba6aa".into(),
            public_key: "3059301306072a8648ce3d020106082a8648ce3d03010703420004ff07af49ba75d4659e9f16f2675037fecb9efe0af38caa37c4a9af29920aa9fe6f1137fe5819c60b020b536b8b02f7a2fb61c1646f5ce6fa886015b8d9aba6aa".into(),
        }
    }
    fn real_signed() -> Signed {
        Signed {
            id: "62dc9c86f979623d6141d555bd46a43ca08b9842ade819229e952870205f47bc".into(),
            client_data: "7b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a22494345694979516c4a69636f4b536f724c4330754c7a41784d6a4d304e5459334f446b364f7a7739506a38222c226f726967696e223a22687474703a2f2f6c6f63616c686f73743a3338353931222c2263726f73734f726967696e223a66616c73652c226f746865725f6b6579735f63616e5f62655f61646465645f68657265223a22646f206e6f7420636f6d7061726520636c69656e74446174614a534f4e20616761696e737420612074656d706c6174652e205365652068747470733a2f2f676f6f2e676c2f796162506578227d".into(),
            auth_data: "49960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d97630500000002".into(),
            signature: "3046022100eed0472d7b1f7dce3baed05bf8d255546a2af119329c1dd779160a92c3d857b7022100c1b515b25a0d843d43b456aa8f3d6c6fb206adbfa7f43929de521845e7067d73".into(),
        }
    }

    #[test]
    fn a_real_passkey_checks_out_and_a_changed_one_does_not() {
        let made: Vec<u8> = (0..32).collect();
        let asked: Vec<u8> = (32..64).collect();
        let passkey = passkey_made(&real_passkey(), &made, REAL_ORIGIN, "localhost").unwrap();
        assert_eq!(passkey.point.len(), 130);
        assert_eq!(passkey_signed(&passkey, &real_signed(), &asked, REAL_ORIGIN, "localhost"), Ok(()));

        assert!(passkey_made(&real_passkey(), &asked, REAL_ORIGIN, "localhost").is_err(), "another challenge");
        assert!(passkey_made(&real_passkey(), &made, "http://localhost:1", "localhost").is_err(), "another origin");
        assert!(passkey_made(&real_passkey(), &made, REAL_ORIGIN, "evil.example").is_err(), "another site");
        let mut rsa = real_passkey();
        rsa.public_key = rsa.public_key.replacen("2a8648ce3d0201", "2a864886f70d01", 1);
        assert!(passkey_made(&rsa, &made, REAL_ORIGIN, "localhost").is_err(), "not P-256");

        let check = |change: &dyn Fn(&mut Signed)| {
            let mut s = real_signed();
            change(&mut s);
            passkey_signed(&passkey, &s, &asked, REAL_ORIGIN, "localhost")
        };
        assert!(passkey_signed(&passkey, &real_signed(), &made, REAL_ORIGIN, "localhost").is_err(), "another challenge");
        assert!(passkey_signed(&passkey, &real_signed(), &asked, "https://localhost:38591", "localhost").is_err(), "another origin");
        assert!(check(&|s| s.signature = s.signature.replacen("ee", "ef", 1)).is_err(), "a changed signature");
        assert!(check(&|s| s.auth_data = s.auth_data.replacen("6305", "6301", 1)).is_err(), "not verified");
        assert!(check(&|s| s.auth_data = s.auth_data.replacen("00000002", "00000003", 1)).is_err(), "signed data changed");
        assert!(check(&|s| s.id = "00".into()).is_err(), "another credential");
    }

    #[test]
    fn base64url_matches_the_browser() {
        let c: Vec<u8> = (0..32).collect();
        assert_eq!(base64url(&c), "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
        assert_eq!([base64url(b"f"), base64url(b"fo"), base64url(b"foo")], ["Zg", "Zm8", "Zm9v"]);
        assert_eq!(base64url(&[0xfb, 0xff]), "-_8");
    }

    /// A phone's authenticator, for the server's side of the passkey steps.
    struct Phone {
        key: ring::signature::EcdsaKeyPair,
        rng: ring::rand::SystemRandom,
    }

    const PAGE_ORIGIN: &str = "https://box.tail1234.ts.net:7339";
    const RP: &str = "box.tail1234.ts.net";

    impl Phone {
        fn new() -> Phone {
            use ring::signature::{EcdsaKeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};
            let rng = ring::rand::SystemRandom::new();
            let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap();
            Phone { key: EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng).unwrap(), rng }
        }

        fn client_data(kind: &str, challenge: &str) -> String {
            let c = base64url(&unhex(challenge).unwrap());
            hex(serde_json::json!({ "type": kind, "challenge": c, "origin": PAGE_ORIGIN, "crossOrigin": false }).to_string().as_bytes())
        }

        fn auth_data(flags: u8) -> Vec<u8> {
            let mut d = ring::digest::digest(&ring::digest::SHA256, RP.as_bytes()).as_ref().to_vec();
            d.push(flags);
            d.extend([0, 0, 0, 0]);
            d
        }

        fn make(&self, challenge: &str) -> String {
            use ring::signature::KeyPair;
            let mut spki = P256_SPKI.to_vec();
            spki.extend_from_slice(self.key.public_key().as_ref());
            serde_json::json!({
                "id": "c0ffee",
                "client_data": Phone::client_data("webauthn.create", challenge),
                "auth_data": hex(&Phone::auth_data(0x45)),
                "public_key": hex(&spki),
            })
            .to_string()
        }

        fn sign(&self, challenge: &str, flags: u8) -> String {
            let client_data = Phone::client_data("webauthn.get", challenge);
            let auth = Phone::auth_data(flags);
            let mut message = auth.clone();
            message.extend_from_slice(ring::digest::digest(&ring::digest::SHA256, &unhex(&client_data).unwrap()).as_ref());
            let signature = self.key.sign(&self.rng, &message).unwrap();
            serde_json::json!({ "id": "c0ffee", "client_data": client_data, "auth_data": hex(&auth), "signature": hex(signature.as_ref()) })
                .to_string()
        }
    }

    fn json(body: &str) -> serde_json::Value {
        serde_json::from_str(body).unwrap_or_else(|_| panic!("{body}"))
    }

    #[test]
    fn a_device_with_a_passkey_opens_the_page_with_session_keys_only() {
        let _one = LINK_TESTS.lock();
        let dir = temp_dir("thel-web-passkey");
        let state = Arc::new(Shared { origin: Some(PAGE_ORIGIN.into()), ..Arc::into_inner(shared()).unwrap() });
        let app = router(state.clone());
        *RUNNING.lock() = Some(Running {
            url: Some(format!("{PAGE_ORIGIN}/")),
            https_until: Some(u64::MAX),
            local_url: String::new(),
            state,
            dir: dir.clone(),
            tasks: Vec::new(),
        });
        let (phone, other) = (device("nPASS"), device("nPASS-OTHER"));
        let authenticator = Phone::new();
        rt().block_on(async {
            let code = link_start(true).unwrap();
            let without = call(&app, "POST", "/link", &phone, None, &format!(r#"{{"code":"{code}"}}"#)).await;
            assert_eq!(without.0, StatusCode::BAD_REQUEST, "this code takes a passkey only");
            let (st, body) = call(&app, "POST", "/link", &phone, None, &format!(r#"{{"code":"{code}","passkey":true}}"#)).await;
            assert_eq!(st, StatusCode::OK, "{body}");
            let asked = json(&body);
            let (id, challenge) = (asked["id"].as_str().unwrap().to_string(), asked["challenge"].as_str().unwrap().to_string());
            assert!(status().link_request.is_none(), "the owner sees it once the passkey is made");
            assert!(link_confirm("").is_err());
            let made = authenticator.make(&challenge);
            assert_eq!(call(&app, "POST", &format!("/link/{id}/passkey"), &other, None, &made).await.0, StatusCode::GONE, "another node");
            assert_eq!(call(&app, "POST", &format!("/link/{id}/passkey"), &phone, None, &made).await.0, StatusCode::NO_CONTENT);
            assert_eq!(call(&app, "POST", &format!("/link/{id}/passkey"), &phone, None, &made).await.0, StatusCode::GONE, "once");
            assert!(status().link_request.unwrap().passkey);
            link_confirm(&status().link_request.unwrap().code).unwrap();
            let (_, body) = call(&app, "GET", &format!("/link/{id}"), &phone, None, "").await;
            let first = json(&body)["session"].as_str().unwrap().to_string();
            let saved = std::fs::read_to_string(dir.join(DEVICES_FILE)).unwrap();
            assert!(saved.contains(r#""key_hash": """#) && saved.contains(r#""point""#), "{saved}");
            assert!(status().devices.iter().any(|d| d.name == "nPASS" && d.passkey));

            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&first), "").await.0, StatusCode::NOT_FOUND);
            assert_eq!(call(&app, "GET", "/api/not-a-route", &other, Some(&first), "").await.0, StatusCode::UNAUTHORIZED, "another node");
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, None, "").await, (StatusCode::UNAUTHORIZED, "passkey".into()));
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(""), "").await.0, StatusCode::UNAUTHORIZED, "no key of an empty hash");

            let unlock = |flags: u8| {
                let (app, phone) = (app.clone(), phone.clone());
                let authenticator = &authenticator;
                async move {
                    let (st, body) = call(&app, "POST", "/unlock", &phone, None, "").await;
                    assert_eq!(st, StatusCode::OK, "{body}");
                    let asked = json(&body);
                    assert_eq!(asked["id"], "c0ffee");
                    let signed = authenticator.sign(asked["challenge"].as_str().unwrap(), flags);
                    let answer = call(&app, "POST", "/unlock/session", &phone, None, &signed).await;
                    (answer, signed)
                }
            };
            let ((st, body), signed) = unlock(0x05).await;
            assert_eq!(st, StatusCode::OK, "{body}");
            let session = json(&body)["session"].as_str().unwrap().to_string();
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&session), "").await.0, StatusCode::NOT_FOUND);
            assert_eq!(call(&app, "POST", "/unlock/session", &phone, None, &signed).await.0, StatusCode::GONE, "a challenge works once");
            let ask = || async { json(&call(&app, "POST", "/unlock", &phone, None, "").await.1)["challenge"].as_str().unwrap().to_string() };
            let (first_tab, second_tab) = (ask().await, ask().await);
            for challenge in [first_tab, second_tab] {
                let signed = authenticator.sign(&challenge, 0x05);
                let st = call(&app, "POST", "/unlock/session", &phone, None, &signed).await.0;
                assert_eq!(st, StatusCode::OK, "a second tab's challenge leaves the first one's working");
            }
            let ((st, _), _) = unlock(0x01).await;
            assert_eq!(st, StatusCode::FORBIDDEN, "the phone must check who it is");
            assert_eq!(call(&app, "POST", "/unlock", &other, None, "").await.0, StatusCode::UNAUTHORIZED, "no passkey there");
            assert_eq!(call(&app, "POST", "/unlock", &Peer::HERE, None, "").await.0, StatusCode::FORBIDDEN);

            let id = status().devices.into_iter().find(|d| d.name == "nPASS").unwrap().id;
            let stop = watch::channel(false).1;
            let open = Caller(id, Some(sha256_hex(&session)));
            assert_eq!(cut_off(&stop, &open), None);
            for s in SESSIONS.lock().values_mut() {
                s.until = SystemTime::now();
            }
            assert!(cut_off(&stop, &open).is_some(), "a terminal ends with its session");
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&session), "").await, (StatusCode::UNAUTHORIZED, "passkey".into()), "expired");

            let ((_, body), _) = unlock(0x05).await;
            let idle = json(&body)["session"].as_str().unwrap().to_string();
            let back = |by: Duration| {
                for s in SESSIONS.lock().values_mut() {
                    s.used = SystemTime::now() - by;
                }
            };
            back(SESSION_IDLE - Duration::from_secs(5));
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&idle), "").await.0, StatusCode::NOT_FOUND, "used just in time");
            back(SESSION_IDLE - Duration::from_secs(5));
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&idle), "").await.0, StatusCode::NOT_FOUND, "each call counts");
            back(SESSION_IDLE);
            assert!(cut_off(&stop, &Caller(open.0.clone(), Some(sha256_hex(&idle)))).is_some(), "an idle key's terminal ends");
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&idle), "").await, (StatusCode::UNAUTHORIZED, "passkey".into()), "idle");

            let ((_, body), _) = unlock(0x05).await;
            let locked = json(&body)["session"].as_str().unwrap().to_string();
            let ((_, body), _) = unlock(0x05).await;
            let session = json(&body)["session"].as_str().unwrap().to_string();
            assert_eq!(call(&app, "POST", "/api/lock", &phone, Some(&locked), "").await.0, StatusCode::NO_CONTENT);
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&locked), "").await, (StatusCode::UNAUTHORIZED, "passkey".into()), "locked");
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&session), "").await.0, StatusCode::NOT_FOUND, "another tab's");
            let linked = status().devices.into_iter().find(|d| d.name == "nPASS").unwrap();
            unlink(&linked.id).unwrap();
            assert_eq!(call(&app, "GET", "/api/not-a-route", &phone, Some(&session), "").await, (StatusCode::UNAUTHORIZED, "link".into()));
        });
        *RUNNING.lock() = None;
        SESSIONS.lock().clear();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_passkey_needs_https_and_another_device() {
        let _one = LINK_TESTS.lock();
        let app = router(shared());
        rt().block_on(async {
            *LINKING.lock() = Some(Linking { code: Some("12345678".into()), misses: 0, until: Instant::now() + LINK_FOR, ask: None, passkey: false, here: false });
            let asked = call(&app, "POST", "/link", &device("nHTTP"), None, r#"{"code":"12345678","passkey":true}"#).await;
            assert_eq!(asked.0, StatusCode::BAD_REQUEST, "plain HTTP");
            assert_eq!(call(&app, "POST", "/link", &Peer::HERE, None, r#"{"passkey":true}"#).await.0, StatusCode::BAD_REQUEST);
            DEVICES.lock().push(Device {
                id: "dev-http".into(),
                name: "nHTTP".into(),
                linked: 0,
                node: "nHTTP".into(),
                key_hash: String::new(),
                passkey: Some(Passkey { id: "c0ffee".into(), point: "04".into() }),
                push: None,
            });
            assert_eq!(call(&app, "POST", "/unlock", &device("nHTTP"), None, "").await.0, StatusCode::CONFLICT);
        });
        *LINKING.lock() = None;
        DEVICES.lock().retain(|d| d.id != "dev-http");
    }
}
