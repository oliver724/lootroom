self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { title: "Lootroom", body: "You have a new notification." };
  }

  const isCall = payload.kind === "call";
  const icon = new URL("assets/lootroom-icon.svg", self.registration.scope).href;
  const options = {
    body: payload.body || "Open Lootroom to catch up.",
    icon,
    badge: icon,
    tag: payload.tag || `lootroom-${payload.kind || "notice"}-${payload.id || "new"}`,
    renotify: false,
    data: payload
  };
  if (isCall) options.requireInteraction = true;
  event.waitUntil(self.registration.showNotification(payload.title || "Lootroom", options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const payload = event.notification.data || {};
  const base = new URL(self.registration.scope);
  if (payload.spaceId) base.searchParams.set("space", payload.spaceId);
  if (payload.channelName) base.searchParams.set("channel", payload.channelName);
  if (payload.kind === "call" && payload.callEventId) {
    base.searchParams.set("call", payload.callEventId);
  }
  const targetPath = base.pathname;
  const message = { type: "lootroom-notification-click", payload };

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      const clientUrl = new URL(client.url);
      if (clientUrl.origin === base.origin && clientUrl.pathname.startsWith(targetPath)) {
        client.postMessage(message);
        return client.focus();
      }
    }
    return self.clients.openWindow(base.href);
  })());
});
