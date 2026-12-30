// Shows LatchScan alerts sent by push while the page is closed. It caches nothing and reads no pages.
self.addEventListener("push", (e) => {
  let d = {}; try { d = e.data.json(); } catch { /* an empty push still has to show something */ }
  e.waitUntil(self.registration.showNotification(String(d.title || "New alert"), { body: "LatchScan", tag: String(d.tag || "latchscan"), data: { url: String(d.url || "/alerts.html") } }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const u = new URL(e.notification.data?.url || "/alerts.html", self.location.origin);
  if (u.origin === self.location.origin) e.waitUntil(self.clients.openWindow(u.href));
});
