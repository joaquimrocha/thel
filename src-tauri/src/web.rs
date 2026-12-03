//! Browser access: a web page that lists thel's sessions and shows their
//! terminals, like `thel attach` in a browser, for the owner's other devices
//! on their tailnet and for a browser on this computer.
//!
//! The server listens on this machine's Tailscale addresses and on loopback
//! only, so other networks never reach it. From another device, it lets a
//! connection in only when `tailscale whois` names this machine's owner for
//! its source address: another tailnet user or a tagged device gets its
//! connection closed. A connection from this computer, by loopback or by
//! this machine's own Tailscale address, could be any local program,
//! including a sandboxed one, so its API calls need the secret thel makes at
//! each start and shows only in its window. thel changes none of
//! Tailscale's settings.
//!
//! With a certificate for this machine's Tailscale name, which the user gets
//! from Settings (get_cert), the Tailscale addresses serve HTTPS, so phone
//! browsers can install the page as an app. Loopback stays HTTP: browsers
//! count 127.0.0.1 as secure already.

use std::net::{IpAddr, SocketAddr};
use std::path::{Path as FsPath, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};

use crate::daemon::{self, AttachEvent};

/// Looks up a file of the built frontend by its path, without the leading
/// slash: its bytes and MIME type.
pub type Assets = Box<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>;

/// Sends an event to thel's windows: to the one labelled, or to all of
/// them. The page asks this way to start a terminal a window restored but
/// didn't start ("phone-start-terminals", the ids), or to open a profile's
/// window ("phone-open-profile", its id).
pub type Notify = Box<dyn Fn(Option<String>, &'static str, serde_json::Value) + Send + Sync>;

/// Whether browser access is on, and where to open it.
#[derive(Serialize, Clone, Default)]
pub struct WebStatus {
    /// The address for the owner's other devices, while it is on and
    /// Tailscale was connected when it started.
    pub url: Option<String>,
    /// The address for a browser on this computer, while it is on.
    pub local_url: Option<String>,
    /// What a browser on this computer must enter, while it is on.
    pub secret: Option<String>,
    /// Why the last start failed, or why other devices can't reach it.
    pub error: Option<String>,
    /// When the HTTPS certificate expires, in seconds since the epoch, while
    /// other devices get HTTPS.
    pub https_until: Option<u64>,
}

const PAGE: &str = "mobile.html";
const CSP: &str = "default-src 'self'; style-src 'self' 'unsafe-inline'; \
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
    secret: String,
    stop_server: oneshot::Sender<()>,
}

static RUNNING: Mutex<Option<Running>> = Mutex::new(None);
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
pub fn status() -> WebStatus {
    let running = RUNNING.lock();
    WebStatus {
        url: running.as_ref().and_then(|r| r.url.clone()),
        local_url: running.as_ref().map(|r| r.local_url.clone()),
        secret: running.as_ref().map(|r| r.secret.clone()),
        error: LAST_ERROR.lock().clone(),
        https_until: running.as_ref().and_then(|r| r.https_until),
    }
}

/// Starts the server and returns its status. Already running, returns that.
/// Without a connected Tailscale, it serves this computer only, and the
/// status says why. Must run inside the tokio runtime.
pub async fn start(assets: Assets, notify: Notify, cert_dir: PathBuf) -> Result<WebStatus, String> {
    static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one_at_a_time = STARTING.lock().await;
    if RUNNING.lock().is_none() {
        *LAST_ERROR.lock() = None;
        if let Err(e) = launch(assets, notify, &cert_dir).await {
            *LAST_ERROR.lock() = Some(e.clone());
            return Err(e);
        }
    }
    Ok(status())
}

async fn launch(assets: Assets, notify: Notify, cert_dir: &FsPath) -> Result<(), String> {
    let port = std::env::var("THEL_PHONE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(PORT);
    let tailnet = match blocking(|| parse_status(&tailscale(&["status", "--json"])?)).await {
        Ok(t) => Some(t),
        Err(e) => {
            *LAST_ERROR.lock() = Some(format!("{e}; only this computer can open it"));
            None
        }
    };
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
        Some(t) => load_tls(cert_dir, &t.host).unwrap_or_else(|e| {
            *LAST_ERROR.lock() = Some(e);
            None
        }),
        None => None,
    };
    let https_until = tls.as_ref().map(|(_, until)| *until);
    let scheme = if tls.is_some() { "https" } else { "http" };
    let url = tailnet.as_ref().map(|t| format!("{scheme}://{}:{port}/", t.host));
    let secret = new_secret()?;
    let state = Arc::new(Shared {
        tailnet,
        secret: secret.clone(),
        assets,
        notify,
        whois: Mutex::new(std::collections::HashMap::new()),
    });
    let (stop_server, stopped) = oneshot::channel::<()>();
    let (stop_each, _) = tokio::sync::broadcast::channel::<()>(1);
    for (listener, local) in listeners {
        let app = router(state.clone()).into_make_service_with_connect_info::<Peer>();
        let mut stop = stop_each.subscribe();
        let gated = Gate { listener, local, state: state.clone() };
        let stopped = async move {
            let _ = stop.recv().await;
        };
        match &tls {
            Some((acceptor, _)) if !local => {
                let gated = tls_gate(gated, acceptor.clone());
                tokio::spawn(async move { axum::serve(gated, app).with_graceful_shutdown(stopped).await });
            }
            _ => {
                tokio::spawn(async move { axum::serve(gated, app).with_graceful_shutdown(stopped).await });
            }
        }
    }
    tokio::spawn(async move {
        let _ = stopped.await;
        let _ = stop_each.send(());
    });
    *RUNNING.lock() = Some(Running { url, https_until, local_url: format!("http://127.0.0.1:{port}/"), secret, stop_server });
    Ok(())
}

/// 128 random bits as hex, from the kernel.
fn new_secret() -> Result<String, String> {
    use std::io::Read;
    let mut bytes = [0u8; 16];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .map_err(|e| format!("can't make a secret: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Stops the server.
pub fn stop() {
    if let Some(r) = RUNNING.lock().take() {
        let _ = r.stop_server.send(());
    }
    *LAST_ERROR.lock() = None;
}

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
/// password, and keeps it in `dir`, readable by the user only. Browser
/// access must restart to use it.
pub async fn get_cert(dir: PathBuf) -> Result<(), String> {
    blocking(move || {
        let host = parse_status(&tailscale(&["status", "--json"])?)?.host;
        let out = Command::new("pkexec")
            .args(["tailscale", "cert", "--cert-file", "-", "--key-file", "-", &host])
            .output()
            .map_err(|e| format!("can't run pkexec: {e}"))?;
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

fn tailscale(args: &[&str]) -> Result<String, String> {
    let out = Command::new("tailscale")
        .args(args)
        .output()
        .map_err(|e| format!("can't run tailscale: {e}"))?;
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
}

/// The login `tailscale whois --json` names for a peer, or None for a
/// tagged device, which has no user.
fn parse_whois(json: &str) -> Option<String> {
    let w: WhoisJson = serde_json::from_str(json).ok()?;
    w.node.tags.is_empty().then_some(w.user_profile.login_name)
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
    secret: String,
    assets: Assets,
    notify: Notify,
    whois: Mutex<std::collections::HashMap<IpAddr, (Option<String>, Instant)>>,
}

impl Shared {
    async fn login_of(&self, ip: IpAddr) -> Option<String> {
        if let Some((login, at)) = self.whois.lock().get(&ip) {
            if at.elapsed() < WHOIS_FOR {
                return login.clone();
            }
        }
        let login = blocking(move || Ok(tailscale(&["whois", "--json", &ip.to_string()]).ok().and_then(|j| parse_whois(&j))))
            .await
            .ok()
            .flatten();
        self.whois.lock().insert(ip, (login.clone(), Instant::now()));
        login
    }
}

/// Who a connection comes from, as the listener that took it judged.
#[derive(Clone, Debug)]
struct Peer {
    /// This computer: any local program, so the API asks for the secret.
    local: bool,
}

impl axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, Gate>> for Peer {
    fn connect_info(stream: axum::serve::IncomingStream<'_, Gate>) -> Self {
        stream.remote_addr().clone()
    }
}

impl axum::extract::connect_info::Connected<axum::serve::IncomingStream<'_, TlsGate>> for Peer {
    fn connect_info(stream: axum::serve::IncomingStream<'_, TlsGate>) -> Self {
        stream.remote_addr().clone()
    }
}

/// One listener. On loopback every connection is local. On a Tailscale
/// address, one from this machine's own address is local too, and any other
/// must be one of the owner's devices or is closed.
struct Gate {
    listener: TcpListener,
    local: bool,
    state: Arc<Shared>,
}

impl axum::serve::Listener for Gate {
    type Io = TcpStream;
    type Addr = Peer;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        loop {
            let (io, addr) = axum::serve::Listener::accept(&mut self.listener).await;
            if self.local {
                return (io, Peer { local: true });
            }
            let ip = addr.ip().to_canonical();
            let Some(tailnet) = &self.state.tailnet else { continue };
            if tailnet.own_ips.contains(&ip) {
                return (io, Peer { local: true });
            }
            if owner_device(self.state.login_of(ip).await.as_deref(), tailnet) {
                return (io, Peer { local: false });
            }
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(Peer { local: self.local })
    }
}

/// A Gate that serves TLS. Each connection the Gate lets in does its
/// handshake on its own task, so a client that stalls holds up no one.
struct TlsGate {
    incoming: mpsc::Receiver<(tokio_rustls::server::TlsStream<TcpStream>, Peer)>,
}

// How long a client gets to finish the TLS handshake.
const HANDSHAKE_WITHIN: Duration = Duration::from_secs(10);

fn tls_gate(mut gate: Gate, acceptor: tokio_rustls::TlsAcceptor) -> TlsGate {
    let (tx, incoming) = mpsc::channel(16);
    tokio::spawn(async move {
        loop {
            // The server dropping its TlsGate ends this loop, which frees the port.
            let (io, peer) = tokio::select! {
                c = axum::serve::Listener::accept(&mut gate) => c,
                _ = tx.closed() => return,
            };
            let (tx, acceptor) = (tx.clone(), acceptor.clone());
            tokio::spawn(async move {
                if let Ok(Ok(tls)) = tokio::time::timeout(HANDSHAKE_WITHIN, acceptor.accept(io)).await {
                    let _ = tx.send((tls, peer)).await;
                }
            });
        }
    });
    TlsGate { incoming }
}

impl axum::serve::Listener for TlsGate {
    type Io = tokio_rustls::server::TlsStream<TcpStream>;
    type Addr = Peer;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.incoming.recv().await {
            Some(c) => c,
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(Peer { local: false })
    }
}

fn router(state: Arc<Shared>) -> Router {
    Router::new()
        .route("/api/overview", get(overview))
        .route("/api/start", axum::routing::post(start_terminals))
        .route("/api/open-profile", axum::routing::post(open_profile))
        .route("/api/action", axum::routing::post(page_action))
        .route("/api/attach/{id}", get(attach))
        .route_layer(axum::middleware::from_fn_with_state(state.clone(), needs_secret))
        .fallback(get(asset))
        .with_state(state)
}

/// Lets an API call through only by one of this machine's names, so a site
/// whose DNS name was pointed at this machine can't read it from the owner's
/// browser, and, for a local connection, only with the secret: as a bearer
/// token, or in the `secret` query parameter where a browser can't set
/// headers (the WebSocket).
async fn needs_secret(
    State(s): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    if !host_is_ours(req.headers(), s.tailnet.as_ref(), peer.local) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if peer.local && !has_secret(req.headers(), req.uri(), &s.secret) {
        return (StatusCode::UNAUTHORIZED, "This computer needs the secret from thel's Settings.").into_response();
    }
    next.run(req).await
}

fn has_secret(headers: &HeaderMap, uri: &Uri, secret: &str) -> bool {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    let query = uri.query().into_iter().flat_map(|q| q.split('&')).find_map(|p| p.strip_prefix("secret="));
    bearer.or(query).is_some_and(|given| same(given.as_bytes(), secret.as_bytes()))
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
/// (src/lib/phone.ts PageAction). Only ids, a split direction and a name: a
/// new terminal runs the session's default, so the page can't name a program.
#[derive(Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
enum PageAction {
    NewTab { session: String, group: String },
    Split { session: String, group: String, dir: SplitDir },
    CloseTab { session: String, terminal: String },
    RenameTab { session: String, terminal: String, name: String },
    RenameSession { session: String, name: String },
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

#[derive(Deserialize)]
struct Size {
    cols: u16,
    rows: u16,
}

/// What the page sends as text: its new size.
#[derive(Deserialize)]
struct Resize {
    cols: u16,
    rows: u16,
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
    Path(id): Path<String>,
    Query(size): Query<Size>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !from_this_page(&headers, s.tailnet.as_ref(), peer.local) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |socket| bridge(socket, id, size))
}

/// Carries one terminal between the daemon and the page: output as binary
/// messages, typed bytes back as binary messages, each one INPUT frame so
/// the daemon tells a query reply from keys, and the size as text.
async fn bridge(mut socket: WebSocket, id: String, size: Size) {
    let attached = match blocking(move || daemon::attach(&id, size.cols, size.rows)).await {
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
        let more = matches!(ev, Ok(AttachEvent::Output(_)));
        if tx.blocking_send(ev).is_err() || !more {
            return;
        }
    });
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut heard = Instant::now();
    loop {
        tokio::select! {
            _ = ping.tick() => {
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
                Some(Ok(AttachEvent::Exited(code))) => return end(socket, End::Exited(code)).await,
                Some(Ok(AttachEvent::Error(e))) => return end(socket, End::Error(e)).await,
                Some(Err(e)) => return end(socket, End::Lost(e)).await,
                None => break,
            },
            msg = socket.recv() => {
                heard = Instant::now();
                if !forward(msg, &attached).await {
                    break;
                }
            }
        }
    }
}

/// Passes one message from the page to the terminal. False once the page is
/// gone or the daemon stops taking input.
async fn forward(msg: Option<Result<Message, axum::Error>>, attached: &Arc<Mutex<daemon::Attached>>) -> bool {
    let a = attached.clone();
    match msg {
        Some(Ok(Message::Binary(b))) => blocking(move || a.lock().input(&b).map_err(|e| e.to_string())).await.is_ok(),
        Some(Ok(Message::Text(t))) => {
            if let Ok(r) = serde_json::from_str::<Resize>(&t) {
                let _ = blocking(move || a.lock().resize(r.cols, r.rows).map_err(|e| e.to_string())).await;
            }
            true
        }
        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => false,
        Some(Ok(_)) => true,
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
    fn status_refuses_a_stopped_tailscale() {
        let err = parse_status(&STATUS.replace("\"Running\"", "\"Stopped\"")).unwrap_err();
        assert!(err.contains("not connected"), "{err}");
    }

    #[test]
    fn whois_names_a_user_but_not_a_tagged_device() {
        let user = r#"{"Node": {"Name": "phone."}, "UserProfile": {"LoginName": "me@example.com"}}"#;
        assert_eq!(parse_whois(user).as_deref(), Some("me@example.com"));
        let tagged = r#"{"Node": {"Tags": ["tag:server"]}, "UserProfile": {"LoginName": "tagged-devices"}}"#;
        assert_eq!(parse_whois(tagged), None);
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
    fn a_local_call_needs_the_secret() {
        let uri = |s: &str| s.parse::<Uri>().unwrap();
        let none = HeaderMap::new();
        assert!(!has_secret(&none, &uri("/api/sessions"), "abc123"));
        assert!(has_secret(&headers(&[("authorization", "Bearer abc123")]), &uri("/api/sessions"), "abc123"));
        assert!(!has_secret(&headers(&[("authorization", "Bearer abc124")]), &uri("/api/sessions"), "abc123"));
        assert!(!has_secret(&headers(&[("authorization", "Bearer abc12")]), &uri("/api/sessions"), "abc123"));
        assert!(has_secret(&none, &uri("/api/attach/t1?cols=80&rows=24&secret=abc123"), "abc123"));
        assert!(!has_secret(&none, &uri("/api/attach/t1?secret=nope"), "abc123"));
        assert_eq!(new_secret().unwrap().len(), 32);
        assert_ne!(new_secret().unwrap(), new_secret().unwrap());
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
        let mut template = std::env::temp_dir().join("thel-web-cert.XXXXXX").into_os_string().into_encoded_bytes();
        template.push(0);
        // SAFETY: template is a writable, NUL-terminated path ending in XXXXXX,
        // which mkdtemp replaces in place.
        assert!(!unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) }.is_null());
        template.pop();
        let dir = PathBuf::from(String::from_utf8(template).unwrap()).join("certs");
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
    fn a_page_action_names_ids_only() {
        let ok = r#"{"action":"split","session":"s","group":"g","dir":"col"}"#;
        let a: PageAction = serde_json::from_str(ok).unwrap();
        assert_eq!(serde_json::to_string(&a).unwrap(), ok);
        for bad in [
            r#"{"action":"new-tab","session":"s","group":"g","command":"rm"}"#,
            r#"{"action":"split","session":"s","group":"g","dir":"up"}"#,
            r#"{"action":"run","session":"s"}"#,
        ] {
            assert!(serde_json::from_str::<PageAction>(bad).is_err(), "{bad}");
        }
    }
}
