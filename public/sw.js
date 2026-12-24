// thel's page: shows the notifications thel pushes (web.rs push_notification)
// and opens their terminal on a tap.
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  const m = e.data ? e.data.json() : {};
  const url = m.terminal ? `/#/t/${encodeURIComponent(m.terminal)}` : "/";
  // One notification per terminal: a newer one replaces it and buzzes again.
  const tag = m.terminal ? { tag: m.terminal, renotify: true } : {};
  e.waitUntil(self.registration.showNotification(m.title || "thel", { body: m.body || "", icon: "/icon-192.png", data: { url }, ...tag }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = e.notification.data?.url || "/";
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((open) => {
      const page = open[0];
      if (!page) return self.clients.openWindow(url);
      page.postMessage({ open: url });
      return page.focus();
    }),
  );
});
