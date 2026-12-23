import { test, expect, devices, type Page } from "@playwright/test";

// The phone page linking with a passkey, then unlocking with it, against
// Chromium's virtual authenticator and a faked thel server.
test.use({ ...devices["Pixel 5"], defaultBrowserType: undefined });

const listed = (page: Page) => page.getByRole("banner").getByRole("heading", { name: "thel" });
const CHALLENGE = "00".repeat(16) + "ff".repeat(16);

async function withAuthenticator(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
}

const fromHex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
const text = (h: string) => JSON.parse(new TextDecoder().decode(fromHex(h)));
const base64url = (h: string) => btoa(String.fromCharCode(...fromHex(h))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

test("a device links with a passkey, then unlocks with it in a new tab", async ({ page }) => {
  await withAuthenticator(page);
  let session = "s1";
  const sent: Record<string, Record<string, string>> = {};
  let polls = 0;
  await page.route("**/api/**", (r) =>
    r.request().headers()["authorization"] === `Bearer ${session}`
      ? r.fulfill({ json: { windows: [], running: [] } })
      : r.fulfill({ status: 401, body: "passkey" }),
  );
  await page.route("**/link", (r) => {
    sent.link = r.request().postDataJSON();
    return r.fulfill({ json: { id: "L1", code: "123456", challenge: CHALLENGE } });
  });
  await page.route("**/link/L1/passkey", (r) => {
    sent.passkey = r.request().postDataJSON();
    return r.fulfill({ status: 204 });
  });
  await page.route("**/link/L1", (r) =>
    ++polls < 2 ? r.fulfill({ status: 202 }) : r.fulfill({ json: { session: "s1" } }),
  );
  let challenges = 0;
  let refusedAt = 0;
  await page.route("**/unlock", (r) => {
    challenges++;
    return r.fulfill({ json: { challenge: CHALLENGE, id: sent.passkey.id } });
  });
  await page.route("**/unlock/session", (r) => {
    sent.unlock = r.request().postDataJSON();
    // The first challenge ran out before the tap.
    if (!refusedAt) {
      refusedAt = challenges;
      return r.fulfill({ status: 410, body: "That took too long. Try again." });
    }
    return r.fulfill({ json: { session: "s2" } });
  });

  await page.goto("/mobile.html#link=12345678&passkey");
  await expect(page.getByRole("button", { name: "Link without" })).toHaveCount(0);
  await page.getByRole("button", { name: "Link with a passkey" }).click();
  await expect(page.getByLabel("Match code")).toHaveText("123 456");
  expect(sent.link).toEqual({ code: "12345678", passkey: true });
  expect(text(sent.passkey.client_data)).toMatchObject({ type: "webauthn.create", challenge: base64url(CHALLENGE) });
  // A P-256 SubjectPublicKeyInfo, as web.rs passkey_made takes.
  expect(sent.passkey.public_key).toMatch(/^3059301306072a8648ce3d020106082a8648ce3d03010703420004[0-9a-f]{128}$/);
  await expect(listed(page)).toBeVisible();
  expect(await page.evaluate(() => [sessionStorage.getItem("thel.session"), localStorage.getItem("thel.key")])).toEqual(["s1", null]);

  await page.evaluate(() => sessionStorage.clear());
  session = "s2";
  await page.reload();
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect.poll(() => refusedAt > 0 && challenges > refusedAt).toBe(true);
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(listed(page)).toBeVisible();
  expect(text(sent.unlock.client_data)).toMatchObject({ type: "webauthn.get", challenge: base64url(CHALLENGE) });
  expect(sent.unlock.id).toBe(sent.passkey.id);
  // Flags: the user was there and the phone checked who.
  expect(fromHex(sent.unlock.auth_data)[32] & 0x05).toBe(0x05);

  const locked: string[] = [];
  await page.route("**/api/lock", (r) => {
    locked.push(r.request().headers()["authorization"]);
    return r.fulfill({ status: 204 });
  });
  // Back after 16 minutes in the background.
  await page.evaluate(() => {
    sessionStorage.setItem("thel.hiddenAt", String(Date.now() - 16 * 60_000));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByRole("button", { name: "Unlock" })).toBeVisible();
  expect(locked).toEqual(["Bearer s2"]);
  expect(await page.evaluate(() => sessionStorage.getItem("thel.session"))).toBeNull();
});

test("a tab reloaded while hidden keeps the time it was first hidden", async ({ page }) => {
  await page.route("**/api/**", (r) =>
    r.request().headers()["authorization"] === "Bearer s1"
      ? r.fulfill({ json: { windows: [], running: [] } })
      : r.fulfill({ status: 401, body: "passkey" }),
  );
  await page.route("**/api/lock", (r) => r.fulfill({ status: 204 }));
  await page.addInitScript(() => sessionStorage.setItem("thel.session", "s1"));
  await page.goto("/mobile.html");
  await expect(listed(page)).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.setItem("thel.hiddenAt", String(Date.now() - 16 * 60_000));
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByRole("button", { name: "Unlock" })).toBeVisible();
});

test("a tab back from a short time in the background stays unlocked", async ({ page }) => {
  await page.route("**/api/**", (r) =>
    r.request().headers()["authorization"] === "Bearer s1"
      ? r.fulfill({ json: { windows: [], running: [] } })
      : r.fulfill({ status: 401, body: "passkey" }),
  );
  await page.addInitScript(() => sessionStorage.setItem("thel.session", "s1"));
  await page.goto("/mobile.html");
  await expect(listed(page)).toBeVisible();
  await page.evaluate(() => {
    sessionStorage.setItem("thel.hiddenAt", String(Date.now() - 60_000));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.waitForTimeout(300);
  await expect(listed(page)).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("thel.session"))).toBe("s1");
});

test("a browser that can't make a passkey links with a key as before", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential = undefined;
  });
  let body: unknown;
  await page.route("**/api/**", (r) => r.fulfill({ status: 401, body: "link" }));
  await page.route("**/link", (r) => {
    body = r.request().postDataJSON();
    return r.fulfill({ json: { id: "L2", code: "654321" } });
  });
  await page.route("**/link/L2", (r) => r.fulfill({ status: 202 }));
  await page.goto("/mobile.html#link=12345678");
  await expect(page.getByLabel("Match code")).toHaveText("654 321");
  expect(body).toEqual({ code: "12345678", passkey: false });
});

test("a browser here that thel opened links with its code and the key it had", async ({ page }) => {
  await withAuthenticator(page);
  await page.addInitScript(() => localStorage.setItem("thel.key", "k-old"));
  let body: unknown;
  await page.route("**/api/**", (r) => r.fulfill({ status: 401, body: "here" }));
  await page.route("**/link", (r) => {
    body = r.request().postDataJSON();
    return r.fulfill({ json: { id: "L3", code: "111222" } });
  });
  await page.route("**/link/L3", (r) => r.fulfill({ status: 202 }));
  await page.goto("/mobile.html#link=12345678&here");
  await expect(page.getByLabel("Match code")).toHaveText("111 222");
  expect(body).toEqual({ code: "12345678", passkey: false, old: "k-old" });
});

test("a browser here that thel did not open says to open it from thel", async ({ page }) => {
  let asked = false;
  await page.route("**/api/**", (r) => r.fulfill({ status: 401, body: "here" }));
  await page.route("**/link", (r) => {
    asked = true;
    return r.fulfill({ status: 410 });
  });
  await page.goto("/mobile.html");
  await expect(page.getByText("Open in this computer's browser", { exact: false })).toBeVisible();
  expect(asked).toBe(false);
});

test("a code that takes a passkey only tells a browser that can't make one", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { PublicKeyCredential?: unknown }).PublicKeyCredential = undefined;
  });
  let asked = false;
  await page.route("**/api/**", (r) => r.fulfill({ status: 401, body: "link" }));
  await page.route("**/link", (r) => {
    asked = true;
    return r.fulfill({ status: 400 });
  });
  await page.goto("/mobile.html#link=12345678&passkey");
  await expect(page.getByText("thel asks this device for a passkey, which this browser can't make.", { exact: false })).toBeVisible();
  expect(asked).toBe(false);
});

test("a typed code refused for want of a passkey offers to make one", async ({ page }) => {
  await withAuthenticator(page);
  await page.route("**/api/**", (r) => r.fulfill({ status: 401, body: "link" }));
  await page.route("**/link", (r) =>
    r.request().postDataJSON().passkey
      ? r.fulfill({ json: { id: "L4", code: "333444", challenge: CHALLENGE } })
      : r.fulfill({ status: 400, body: "thel asks this device for a passkey." }),
  );
  await page.route("**/link/L4/passkey", (r) => r.fulfill({ status: 204 }));
  await page.route("**/link/L4", (r) => r.fulfill({ status: 202 }));
  await page.goto("/mobile.html");
  await page.getByLabel("Link code").fill("12345678");
  await page.getByLabel("Link code").press("Enter");
  await page.getByRole("button", { name: "Link without" }).click();
  await expect(page.getByText("thel asks this device for a passkey.")).toBeVisible();
  await page.getByRole("button", { name: "Link with a passkey" }).click();
  await expect(page.getByLabel("Match code")).toHaveText("333 444");
});

test("a broken address shows the wide page instead of failing", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.key", "k"));
  const win = {
    profile: { id: "p", name: "Default" },
    profiles: [{ id: "p", name: "Default" }],
    sessions: [{ id: "s1", name: "api", group: null, layout: { type: "leaf", groupId: "g" }, groups: [{ id: "g", active: "a", tabs: [{ id: "a", name: "claude", state: "live" }] }] }],
  };
  await page.route("**/api/**", (r) => r.fulfill({ json: { windows: [win], running: [{ id: "a", title: "claude", busy: false }] } }));
  await page.goto("/mobile.html#/s/%E0");
  await expect(page.getByText("api", { exact: true }).first()).toBeVisible();
});
