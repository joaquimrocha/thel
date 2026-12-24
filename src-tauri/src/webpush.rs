//! Web Push (RFC 8030) to the browser page's devices: a notification sent
//! through the push service of the device's browser (Google's for Chrome,
//! Apple's for Safari, Mozilla's for Firefox). The message is encrypted for
//! the browser (RFC 8291), so the push service sees only its size and when
//! it goes, and signed with thel's own key (VAPID, RFC 8292). thel only
//! makes outbound requests; nothing listens for the push services.

use ring::{agreement, hkdf, rand::SecureRandom, signature};
use serde::{Deserialize, Serialize};
use super::{base64url as b64, installed, now, random_hex, unhex};
use std::path::Path;

/// Where a device's browser takes pushes, as the page's
/// `PushManager.subscribe` gave it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Subscription {
    /// The push service's URL for this browser.
    pub endpoint: String,
    /// The browser's P-256 public key, the 65-byte uncompressed point, in hex.
    pub p256dh: String,
    /// The browser's 16-byte authentication secret, in hex.
    pub auth: String,
}

// The push services of the browsers thel's page runs in. Any other URL would
// let a page make thel post to a server of its choosing.
const PUSH_HOSTS: [&str; 3] = ["fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
const PUSH_DOMAINS: [&str; 2] = [".push.apple.com", ".notify.windows.com"];

impl Subscription {
    /// Err with why `self` is not a subscription thel sends to.
    pub fn check(&self) -> Result<(), String> {
        let host = self
            .endpoint
            .strip_prefix("https://")
            .and_then(|rest| rest.split('/').next())
            .filter(|h| !h.is_empty() && !h.contains(['@', ':', '?', '#']))
            .ok_or("the push endpoint is not an https URL")?;
        let known = PUSH_HOSTS.contains(&host) || PUSH_DOMAINS.iter().any(|d| host.ends_with(d));
        if !known || self.endpoint.len() > 1024 || self.endpoint.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"' || c == '\\') {
            return Err(format!("{host} is not a browser's push service thel knows"));
        }
        match (unhex(&self.p256dh), unhex(&self.auth)) {
            (Some(k), Some(a)) if k.len() == 65 && k[0] == 4 && a.len() == 16 => Ok(()),
            _ => Err("the browser's push keys are malformed".into()),
        }
    }
}

/// thel's VAPID key, which signs each push so a push service takes it only
/// for subscriptions made with its public half.
pub struct Vapid {
    pair: signature::EcdsaKeyPair,
}

const VAPID_FILE: &str = "web-push-key.p8";

impl Vapid {
    /// The key in `dir`, made there first if it has none. `write` saves a
    /// new one where only this user can read it.
    pub fn in_dir(dir: &Path, write: impl Fn(&Path, &[u8]) -> Result<(), String>) -> Result<Vapid, String> {
        let path = dir.join(VAPID_FILE);
        let pkcs8 = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let doc = signature::EcdsaKeyPair::generate_pkcs8(ALG, &ring::rand::SystemRandom::new())
                    .map_err(|_| "can't make a push key")?;
                write(&path, doc.as_ref())?;
                doc.as_ref().to_vec()
            }
            Err(e) => return Err(format!("can't read {}: {e}", path.display())),
        };
        let pair = signature::EcdsaKeyPair::from_pkcs8(ALG, &pkcs8, &ring::rand::SystemRandom::new())
            .map_err(|_| format!("{} is not a push key", path.display()))?;
        Ok(Vapid { pair })
    }

    /// The public key, the 65-byte uncompressed point, for the page's
    /// `applicationServerKey`.
    pub fn public(&self) -> Vec<u8> {
        signature::KeyPair::public_key(&self.pair).as_ref().to_vec()
    }

    /// The Authorization header for a push to `endpoint`, good for 12 hours.
    fn authorization(&self, endpoint: &str, now: u64) -> Result<String, String> {
        let origin = endpoint.splitn(4, '/').take(3).collect::<Vec<_>>().join("/");
        // Apple refuses a token without `sub`; it names who sends.
        let claims = serde_json::json!({ "aud": origin, "exp": now + 12 * 3600, "sub": "https://thel.dev" });
        let signed = format!("{}.{}", b64(br#"{"typ":"JWT","alg":"ES256"}"#), b64(claims.to_string().as_bytes()));
        let sig = self
            .pair
            .sign(&ring::rand::SystemRandom::new(), signed.as_bytes())
            .map_err(|_| "can't sign the push")?;
        Ok(format!("vapid t={signed}.{}, k={}", b64(sig.as_ref()), b64(&self.public())))
    }
}

const ALG: &signature::EcdsaSigningAlgorithm = &signature::ECDSA_P256_SHA256_FIXED_SIGNING;

/// What a push service answered.
#[derive(Debug, PartialEq)]
pub enum Sent {
    Ok,
    /// The browser dropped the subscription: forget it.
    Gone,
}

// Where curl is installed: never from PATH, as for tailscale.
const CURL: [&str; 5] = ["/usr/bin/curl", "/bin/curl", "/usr/local/bin/curl", "/opt/homebrew/bin/curl", "/run/current-system/sw/bin/curl"];

// How long a push service keeps a push for a phone that is off: past that,
// the phone may no longer be the one in use.
const TTL_SECS: u32 = 300;

/// Sends `payload` to `sub` through its push service. Runs `curl`, and
/// blocks until it answers, up to 15 s.
// ponytail: curl, as thel has no HTTP client of its own; reqwest if more
// outbound calls come.
pub fn send(vapid: &Vapid, sub: &Subscription, payload: &[u8]) -> Result<Sent, String> {
    sub.check()?;
    let curl = installed(&CURL).ok_or("thel needs curl to send notifications, and found none")?;
    let body = encrypt(sub, payload)?;
    let auth = vapid.authorization(&sub.endpoint, now())?;
    let out = post(&curl, &sub.endpoint, &auth, &body)?;
    match String::from_utf8_lossy(&out.stdout).trim() {
        "404" | "410" => Ok(Sent::Gone),
        c if c.starts_with('2') => Ok(Sent::Ok),
        c => Err(format!("the push service answered {c}: {}", String::from_utf8_lossy(&out.stderr).trim())),
    }
}

/// POSTs `body` to `endpoint` with `curl`, which prints the HTTP status.
fn post(curl: &Path, endpoint: &str, auth: &str, body: &[u8]) -> Result<std::process::Output, String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    // The body goes in a file of this user's alone, and the rest in curl's
    // config on stdin, so no other user reads the token from curl's arguments.
    let file = std::env::temp_dir().join(format!("thel-push-{}", random_hex(16)?));
    let wrote = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&file)
        .and_then(|mut f| f.write_all(&body));
    let sent = wrote.map_err(|e| format!("can't write the push: {e}")).and_then(|()| {
        let config = format!(
            "url = \"{}\"\nheader = \"Authorization: {auth}\"\nheader = \"TTL: {TTL_SECS}\"\ndata-binary = \"@{}\"\n",
            endpoint,
            file.display()
        );
        let mut child = std::process::Command::new(curl)
            .args(["-sS", "--globoff", "--max-time", "15", "--proto", "=https", "-o", "/dev/null", "-w", "%{http_code}"])
            .args(["-H", "Content-Type: application/octet-stream", "-H", "Content-Encoding: aes128gcm", "-H", "Urgency: high"])
            .args(["--config", "-"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| format!("can't run curl to send a push: {e}"))?;
        let _ = child.stdin.take().map(|mut i| i.write_all(config.as_bytes()));
        child.wait_with_output().map_err(|e| e.to_string())
    });
    let _ = std::fs::remove_file(&file);
    sent
}

/// `payload` encrypted for `sub` with a new key and salt.
fn encrypt(sub: &Subscription, payload: &[u8]) -> Result<Vec<u8>, String> {
    let rng = ring::rand::SystemRandom::new();
    let ua_public = unhex(&sub.p256dh).ok_or("bad push key")?;
    let auth = unhex(&sub.auth).ok_or("bad push secret")?;
    let mine = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).map_err(|_| "no push key")?;
    let as_public = mine.compute_public_key().map_err(|_| "no push key")?.as_ref().to_vec();
    let mut salt = [0u8; 16];
    rng.fill(&mut salt).map_err(|_| "no random salt")?;
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, &ua_public);
    let secret = agreement::agree_ephemeral(mine, &peer, |s| s.to_vec()).map_err(|_| "the browser's push key is not on P-256")?;
    seal(&secret, &auth, &ua_public, &as_public, &salt, payload)
}

/// RFC 8291's aes128gcm message from the ECDH secret and the rest of its
/// inputs: the header (salt, record size, sender key) and one record.
fn seal(ecdh: &[u8], auth: &[u8], ua_public: &[u8], as_public: &[u8], salt: &[u8], payload: &[u8]) -> Result<Vec<u8>, String> {
    let key_info = [b"WebPush: info\0".as_slice(), ua_public, as_public].concat();
    let ikm = expand(&hkdf::Salt::new(hkdf::HKDF_SHA256, auth).extract(ecdh), &key_info, 32);
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, salt).extract(&ikm);
    let cek = expand(&prk, b"Content-Encoding: aes128gcm\0", 16);
    let nonce = expand(&prk, b"Content-Encoding: nonce\0", 12);
    let key = ring::aead::LessSafeKey::new(ring::aead::UnboundKey::new(&ring::aead::AES_128_GCM, &cek).map_err(|_| "bad key")?);
    // 0x02: the last record, with no padding.
    let mut record = [payload, &[2]].concat();
    let nonce = ring::aead::Nonce::try_assume_unique_for_key(&nonce).map_err(|_| "bad nonce")?;
    key.seal_in_place_append_tag(nonce, ring::aead::Aad::empty(), &mut record).map_err(|_| "can't encrypt")?;
    let mut out = salt.to_vec();
    out.extend_from_slice(&4096u32.to_be_bytes());
    out.push(as_public.len() as u8);
    out.extend_from_slice(as_public);
    out.extend_from_slice(&record);
    Ok(out)
}

struct Len(usize);

impl hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

fn expand(prk: &hkdf::Prk, info: &[u8], len: usize) -> Vec<u8> {
    let mut out = vec![0u8; len];
    let infos = [info];
    // Lengths here are at most 32 bytes, far below HKDF's limit.
    prk.expand(&infos, Len(len)).and_then(|okm| okm.fill(&mut out)).expect("HKDF length in range");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(s: &str) -> Vec<u8> {
        unhex(s).unwrap()
    }

    #[test]
    fn seals_rfc_8291s_example() {
        let out = seal(
            &h("932acbd63208387133837b0cd995911c3441eb66000998614a592727aef6912b"),
            &h("05305932a1c7eabe13b6cec9fda48882"),
            &h("042571b2becdfde360551aaf1ed0f4cd366c11cebe555f89bcb7b186a53339173168ece2ebe018597bd30479b86e3c8f8eced577ca59187e9246990db682008b0e"),
            &h("04fe33f4ab0dea71914db55823f73b54948f41306d920732dbb9a59a53286482200e597a7b7bc260ba1c227998580992e93973002f3012a28ae8f06bbb78e5ec0f"),
            &h("0c6bfaadad67958803092d454676f397"),
            b"When I grow up, I want to be a watermelon",
        )
        .unwrap();
        assert_eq!(out, h("0c6bfaadad67958803092d454676f397000010004104fe33f4ab0dea71914db55823f73b54948f41306d920732dbb9a59a53286482200e597a7b7bc260ba1c227998580992e93973002f3012a28ae8f06bbb78e5ec0ff297de5b429bba7153d3a4ae0caa091fd425f3b4b5414add8ab37a19c1bbb05cf5cb5b2a2e0562d558635641ec52812c6c8ff42e95ccb86be7cd"));
    }

    #[test]
    fn encrypts_for_the_browsers_key() {
        // The browser's side of RFC 8291: its key agreement with the
        // sender's key in the header gives the same secret.
        let rng = ring::rand::SystemRandom::new();
        let ua = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).unwrap();
        let ua_public = ua.compute_public_key().unwrap().as_ref().to_vec();
        let sub = Subscription { endpoint: "https://fcm.googleapis.com/fcm/send/x".into(), p256dh: hexed(&ua_public), auth: "00".repeat(16) };
        let msg = encrypt(&sub, b"hello").unwrap();
        let (salt, as_public) = (&msg[..16], &msg[21..86]);
        assert_eq!(&msg[16..21], &[0, 0, 16, 0, 65]);
        let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, as_public);
        let secret = agreement::agree_ephemeral(ua, &peer, |s| s.to_vec()).unwrap();
        assert_eq!(seal(&secret, &[0; 16], &ua_public, as_public, salt, b"hello").unwrap(), msg);
    }

    fn hexed(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn sends_only_to_the_browsers_push_services() {
        let sub = |endpoint: &str| Subscription { endpoint: endpoint.into(), p256dh: format!("04{}", "11".repeat(64)), auth: "22".repeat(16) };
        for ok in ["https://fcm.googleapis.com/fcm/send/abc", "https://web.push.apple.com/QAB", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x"] {
            assert_eq!(sub(ok).check(), Ok(()), "{ok}");
        }
        for bad in ["http://fcm.googleapis.com/x", "https://evil.example/x", "https://fcm.googleapis.com.evil.example/x", "https://user@fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://127.0.0.1/x", "https://notify.windows.com.evil/x"] {
            assert!(sub(bad).check().is_err(), "{bad}");
        }
        let short = Subscription { p256dh: "04".into(), ..sub("https://fcm.googleapis.com/x") };
        assert!(short.check().is_err());
    }

    #[test]
    fn signs_a_vapid_token_for_the_push_services_origin() {
        let dir = crate::session::TestDir::new("thel-vapid");
        let write = |p: &Path, b: &[u8]| std::fs::write(p, b).map_err(|e| e.to_string());
        let vapid = Vapid::in_dir(&dir.0, write).unwrap();
        // The same key once saved.
        assert_eq!(Vapid::in_dir(&dir.0, write).unwrap().public(), vapid.public());
        let header = vapid.authorization("https://fcm.googleapis.com/fcm/send/abc", 1000).unwrap();
        let (t, k) = header.strip_prefix("vapid t=").unwrap().split_once(", k=").unwrap();
        assert_eq!(k, b64(&vapid.public()));
        let (signed, sig) = t.rsplit_once('.').unwrap();
        let claims = signed.split('.').nth(1).unwrap();
        assert_eq!(claims, b64(br#"{"aud":"https://fcm.googleapis.com","exp":44200,"sub":"https://thel.dev"}"#));
        let sig = unb64(sig);
        let key = signature::UnparsedPublicKey::new(&signature::ECDSA_P256_SHA256_FIXED, vapid.public());
        assert!(key.verify(signed.as_bytes(), &sig).is_ok());
        let _ = std::fs::remove_dir_all(&dir.0);
    }

    fn unb64(s: &str) -> Vec<u8> {
        const ABC: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let bits: Vec<u32> = s.chars().map(|c| ABC.find(c).unwrap() as u32).collect();
        let mut out = Vec::new();
        for chunk in bits.chunks(4) {
            let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | b << (18 - 6 * i));
            out.extend((0..chunk.len() - 1).map(|i| (n >> (16 - 8 * i)) as u8));
        }
        out
    }

    #[test]
    fn curl_reads_the_request_from_its_config() {
        let Some(curl) = installed(&CURL) else { return };
        // Nothing listens on port 9 here: curl got as far as connecting.
        let out = post(&curl, "https://127.0.0.1:9/push/[1-3]", "vapid t=a.b.c, k=d", b"body").unwrap();
        assert_eq!(out.status.code(), Some(7), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout), "000");
    }

    #[test]
    fn base64url_without_padding() {
        assert_eq!([b64(b"f"), b64(b"fo"), b64(b"foo"), b64(&[0xfb, 0xff])], ["Zg", "Zm8", "Zm9v", "-_8"]);
    }
}
