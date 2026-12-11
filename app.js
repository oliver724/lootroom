const seedSpaces = [
  { id: "guild", name: "The Guild", short: "G", color: "linear-gradient(145deg,#cbb6ff,#8a6dea)", channels: ["general", "looking-for-group", "clips-and-memes", "loadouts"], topic: "The lobby for all things gaming ✨" },
  { id: "valorant", name: "VALORANT", short: "V", color: "linear-gradient(145deg,#ff9b9d,#de626b)", channels: ["general", "ranked-queue", "strats"], topic: "One more game? You know it." },
  { id: "cozy", name: "Cozy Corner", short: "C", color: "linear-gradient(145deg,#ffd69d,#ec9c74)", channels: ["general", "farm-plans"], topic: "A little corner to unwind 🌿" },
  { id: "indies", name: "Indie Arcade", short: "I", color: "linear-gradient(145deg,#8fe3d0,#42aa9d)", channels: ["general", "what-to-play"], topic: "Good games, made with heart." }
];

const storeKey = "lootroom-state-v1";
const reactionEmojis = ["👍", "❤️", "😂", "🎮"];
const $ = (selector) => document.querySelector(selector);
const serverList = $("#server-list");
const channelList = $("#channel-list");
const feed = $("#chat-feed");
const state = loadState();
const startupRoute = new URLSearchParams(window.location.search);
const startupSpace = state.spaces.find((space) => space.id === startupRoute.get("space"));
if (startupSpace) {
  state.activeSpace = startupSpace.id;
  const requestedChannel = startupRoute.get("channel");
  state.activeChannel = startupSpace.channels.includes(requestedChannel) ? requestedChannel : startupSpace.channels[0];
}
let pendingCallEventId = startupRoute.get("call");
if (startupRoute.has("space") || startupRoute.has("channel") || startupRoute.has("call")) {
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.hash}`);
}
let supabaseClient = null;
let currentUserId = null;
let currentUser = null;
let authMode = "login";
let activeView = "chat";
let toastTimer;
let modalAction = "space";
let liveMessages = [];
let messageSubscription = null;
let messageLoadVersion = 0;
let presenceChannel = null;
let presenceVersion = 0;
let members = [];
let voiceMembers = new Map();
let jitsiApi = null;
let jitsiApiLoad = null;
let voiceJoinInProgress = false;
let pushSubscription = null;
let pendingIncomingCall = null;

function loadState() {
  try {
    const saved = JSON.parse(localStorage.getItem(storeKey) || "{}");
    const spaces = Array.isArray(saved.spaces) && saved.spaces.length ? saved.spaces : seedSpaces;
    const activeSpace = spaces.some((space) => space.id === saved.activeSpace) ? saved.activeSpace : spaces[0].id;
    const space = spaces.find((item) => item.id === activeSpace);
    const activeChannel = space.channels.includes(saved.activeChannel) ? saved.activeChannel : space.channels[0];
    return { spaces, activeSpace, activeChannel };
  } catch {
    return { spaces: seedSpaces, activeSpace: seedSpaces[0].id, activeChannel: "general" };
  }
}

function saveState() {
  try {
    localStorage.setItem(storeKey, JSON.stringify(state));
  } catch {
    showToast("Your browser couldn’t save this change. Check your storage settings.");
  }
}

function currentSpace() {
  return state.spaces.find((space) => space.id === state.activeSpace);
}

function getSupabaseClient() {
  const config = window.LOOTROOM_CONFIG;
  if (!config?.supabaseUrl || !config?.supabaseAnonKey) {
    throw new Error("Connect Supabase first: add the project URL and publishable key to config.js.");
  }
  if (!window.supabase?.createClient) {
    throw new Error("Supabase didn’t load. Check your internet connection and reload.");
  }
  if (!supabaseClient) {
    supabaseClient = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
      auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: false }
    });
  }
  return supabaseClient;
}

function usernameEmail(username) {
  return `${username.toLowerCase()}@accounts.lootroom.invalid`;
}

function appScopeUrl() {
  return new URL("./", document.baseURI);
}

function decodeVapidKey(value) {
  const padding = "=".repeat((4 - value.length % 4) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
}

function updateNotificationButton(enabled) {
  const button = $("#notification-button");
  button.classList.toggle("selected", enabled);
  button.title = enabled ? "Disable push notifications" : "Enable push notifications";
  button.setAttribute("aria-label", button.title);
}

async function savePushSubscription(subscription) {
  const { error } = await getSupabaseClient()
    .from("push_subscriptions")
    .upsert({
      user_id: currentUserId,
      endpoint: subscription.endpoint,
      space_id: state.activeSpace,
      subscription: subscription.toJSON(),
      updated_at: new Date().toISOString()
    }, { onConflict: "user_id,endpoint" });
  if (error) throw error;
  pushSubscription = subscription;
  updateNotificationButton(true);
}

async function restorePushSubscription() {
  if (!("Notification" in window) || Notification.permission !== "granted" || !("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration(appScopeUrl().href);
  const subscription = await registration?.pushManager.getSubscription();
  if (subscription) await savePushSubscription(subscription);
}

async function enablePushNotifications() {
  if (!window.isSecureContext || !("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) {
    throw new Error("Push notifications need HTTPS and a browser that supports web push.");
  }
  const permission = Notification.permission === "granted"
    ? "granted"
    : await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Allow notifications in your browser or device settings, then try again.");
  const vapidPublicKey = window.LOOTROOM_CONFIG?.vapidPublicKey;
  if (!vapidPublicKey) throw new Error("Add the VAPID public key to config.js before enabling notifications.");

  const scope = appScopeUrl();
  const registration = await navigator.serviceWorker.register(new URL("sw.js", scope), { scope: scope.pathname });
  await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeVapidKey(vapidPublicKey)
    });
  }
  await savePushSubscription(subscription);
  showToast("Push notifications enabled for this space.");
}

async function disablePushNotifications(announce = true) {
  const scope = appScopeUrl();
  const registration = await navigator.serviceWorker.getRegistration(scope.href);
  const subscription = pushSubscription || await registration?.pushManager.getSubscription();
  if (subscription) {
    const { error } = await getSupabaseClient()
      .from("push_subscriptions")
      .delete()
      .eq("user_id", currentUserId)
      .eq("endpoint", subscription.endpoint);
    if (error) throw error;
    await subscription.unsubscribe();
  }
  pushSubscription = null;
  updateNotificationButton(false);
  if (announce) showToast("Push notifications disabled.");
}

async function syncPushSpace() {
  if (pushSubscription) await savePushSubscription(pushSubscription);
}

async function dispatchPush(body) {
  if (!window.LOOTROOM_CONFIG?.vapidPublicKey) return;
  const { error } = await getSupabaseClient().functions.invoke("send-push", { body });
  if (error) throw error;
}

function setAuthError(message) {
  const error = $("#auth-error");
  error.textContent = message;
  error.hidden = !message;
}

function setAuthMode(mode) {
  authMode = mode;
  const signup = mode === "signup";
  $("#auth-title").textContent = signup ? "Create your account" : "Welcome back";
  $("#auth-description").textContent = signup
    ? "Choose a gamer tag and password to get your crew together."
    : "Sign in with your username and password to jump back in.";
  $("#password-hint").textContent = signup ? "Use at least 8 characters" : "At least 8 characters";
  $("#auth-password").autocomplete = signup ? "new-password" : "current-password";
  $("#confirm-password-field").hidden = !signup;
  $("#auth-confirm-password").required = signup;
  $("#auth-submit").textContent = signup ? "Create account →" : "Log in →";
  $("#auth-switch-prompt").textContent = signup ? "Already have an account?" : "New around here?";
  $("#auth-switch").textContent = signup ? "Log in" : "Create an account";
  setAuthError("");
}

async function showApp(user, username) {
  currentUserId = user.id;
  currentUser = username;
  $("#profile-name").textContent = username;
  $("#rail-avatar-initial").textContent = Array.from(username)[0].toUpperCase();
  $("#card-avatar-initial").textContent = Array.from(username)[0].toUpperCase();
  $("#auth-screen").hidden = true;
  $("#app-shell").hidden = false;
  members = [{ name: username, initial: Array.from(username)[0].toUpperCase(), color: "linear-gradient(140deg,#e1ccff,#a68aff)", status: "online", activity: "Here now" }];
  render();
  trackSpacePresence().catch((error) => showToast(error.message || "Could not load online members."));
  try {
    await loadChannelMessages();
  } catch (error) {
    showToast(error.message || "Could not load this channel.");
  }
  restorePushSubscription().catch((error) => showToast(error.message || "Could not restore push notifications."));
  if (pendingCallEventId) {
    const callEventId = pendingCallEventId;
    pendingCallEventId = null;
    openIncomingCall(callEventId).catch((error) => showToast(error.message || "Could not open this call."));
  }
}

async function restoreSession() {
  try {
    const client = getSupabaseClient();
    const { data, error } = await client.auth.getSession();
    if (error) throw error;
    if (!data.session) return;
    const username = data.session.user.user_metadata?.username;
    if (typeof username !== "string" || !username) {
      throw new Error("Your account is missing its Lootroom username. Sign out and sign in again.");
    }
    await showApp(data.session.user, username);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Connect Supabase first:")) {
      $("#auth-setup-hint").textContent = "Add your Supabase project URL and publishable key to config.js to enable accounts, shared chat, and voice.";
      $("#auth-setup-hint").hidden = false;
    } else {
      setAuthError(error instanceof Error ? error.message : "Could not restore your session.");
    }
  }
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function safeText(value) {
  return escapeHTML(value).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
}

function formatLiveMessage(row) {
  return {
    id: row.id,
    userId: row.user_id,
    author: row.author_username,
    text: row.content,
    createdAt: row.created_at,
    time: new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" }).format(new Date(row.created_at)),
    isOwn: row.user_id === currentUserId,
    reactionEntries: []
  };
}

function appendLiveMessage(row) {
  if (row.space_id !== state.activeSpace || row.channel_name !== state.activeChannel) return;
  if (liveMessages.some((message) => message.id === row.id)) return;
  liveMessages.push(formatLiveMessage(row));
  liveMessages.sort((first, second) => first.createdAt.localeCompare(second.createdAt));
  if (liveMessages.length > 100) liveMessages.shift();
  renderMessages();
}

function applyReactionRow(row, added) {
  const message = liveMessages.find((item) => item.id === row.message_id);
  if (!message) return;
  const existingIndex = message.reactionEntries.findIndex((entry) =>
    entry.user_id === row.user_id && entry.emoji === row.emoji
  );
  if (added && existingIndex === -1) message.reactionEntries.push(row);
  if (!added && existingIndex !== -1) message.reactionEntries.splice(existingIndex, 1);
  renderMessages();
}

async function trackSpacePresence() {
  const requestId = ++presenceVersion;
  const client = getSupabaseClient();
  if (presenceChannel) {
    await client.removeChannel(presenceChannel);
    presenceChannel = null;
  }
  if (requestId !== presenceVersion) return;

  const channel = client.channel(`presence:${state.activeSpace}`, {
    config: { presence: { key: currentUserId } }
  });
  presenceChannel = channel;
  channel
    .on("presence", { event: "sync" }, () => {
      if (requestId !== presenceVersion) return;
      const users = new Map();
      for (const entries of Object.values(channel.presenceState())) {
        for (const entry of entries) {
          if (entry.user_id && entry.username) users.set(entry.user_id, entry.username);
        }
      }
      members = Array.from(users, ([userId, username], index) => ({
        userId,
        name: username,
        initial: Array.from(username)[0].toUpperCase(),
        color: ["linear-gradient(140deg,#e1ccff,#a68aff)", "linear-gradient(140deg,#b8c6ff,#778de5)", "linear-gradient(140deg,#b5e9bb,#6ab985)", "linear-gradient(140deg,#ffb6d5,#e078a4)"][index % 4],
        status: "online",
        activity: "Here now"
      }));
      renderMembers();
    })
    .subscribe(async (status) => {
      if (requestId !== presenceVersion) return;
      if (status === "SUBSCRIBED") {
        try {
          const result = await channel.track({ user_id: currentUserId, username: currentUser });
          if (result !== "ok") showToast("Could not publish online status.");
        } catch (error) {
          showToast(error.message || "Could not publish online status.");
        }
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        showToast("Online status disconnected. Check the Supabase Realtime setup.");
      }
    });
}

async function loadChannelMessages() {
  const requestId = ++messageLoadVersion;
  const client = getSupabaseClient();
  const spaceId = state.activeSpace;
  const channelName = state.activeChannel;
  liveMessages = [];
  renderMessages();
  if (messageSubscription) {
    await client.removeChannel(messageSubscription);
    messageSubscription = null;
  }

  messageSubscription = client
    .channel(`lootroom:${spaceId}:${channelName}`)
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "call_events",
      filter: `space_id=eq.${spaceId}`
    }, ({ new: callEvent }) => {
      if (requestId === messageLoadVersion) showIncomingCall(callEvent);
    })
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "messages",
      filter: `space_id=eq.${spaceId}`
    }, ({ new: row }) => {
      if (requestId === messageLoadVersion) appendLiveMessage(row);
    })
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "message_reactions"
    }, (payload) => {
      if (requestId === messageLoadVersion) {
        applyReactionRow(payload.eventType === "DELETE" ? payload.old : payload.new, payload.eventType !== "DELETE");
      }
    })
    .subscribe((status) => {
      if (requestId === messageLoadVersion && (status === "CHANNEL_ERROR" || status === "TIMED_OUT")) {
        showToast("Live updates disconnected. Check the Supabase Realtime setup.");
      }
    });

  const { data: rows, error } = await client
    .from("messages")
    .select("id, space_id, channel_name, user_id, author_username, content, created_at")
    .eq("space_id", spaceId)
    .eq("channel_name", channelName)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  if (requestId !== messageLoadVersion) return;
  const realtimeRows = liveMessages;
  liveMessages = rows.reverse().map(formatLiveMessage);
  for (const realtimeMessage of realtimeRows) {
    if (!liveMessages.some((message) => message.id === realtimeMessage.id)) liveMessages.push(realtimeMessage);
  }
  liveMessages.sort((first, second) => first.createdAt.localeCompare(second.createdAt));

  if (liveMessages.length) {
    const messageIds = liveMessages.map((message) => message.id);
    const { data: reactions, error: reactionError } = await client
      .from("message_reactions")
      .select("message_id, user_id, emoji")
      .in("message_id", messageIds);
    if (reactionError) throw reactionError;
    if (requestId !== messageLoadVersion) return;
    for (const reaction of reactions) {
      const message = liveMessages.find((item) => item.id === reaction.message_id);
      if (message && !message.reactionEntries.some((entry) =>
        entry.user_id === reaction.user_id && entry.emoji === reaction.emoji
      )) message.reactionEntries.push(reaction);
    }
  }
  renderMessages();
}

function renderSpaces() {
  serverList.innerHTML = state.spaces.map((space) => `
    <button class="server-button ${space.id === state.activeSpace ? "active" : ""}" data-space="${escapeHTML(space.id)}" style="background:${escapeHTML(space.color)}" aria-label="${escapeHTML(space.name)}" title="${escapeHTML(space.name)}">
      <span class="server-initial">${escapeHTML(space.short)}</span>
    </button>`).join("");
  serverList.querySelectorAll("[data-space]").forEach((button) => {
    button.addEventListener("click", () => {
      state.activeSpace = button.dataset.space;
      state.activeChannel = currentSpace().channels[0];
      document.body.classList.remove("mobile-nav-open");
      saveState();
      render();
      trackSpacePresence().catch((error) => showToast(error.message || "Could not load online members."));
      loadChannelMessages().catch((error) => showToast(error.message || "Could not load this channel."));
      syncPushSpace().catch((error) => showToast(error.message || "Could not update notification space."));
    });
  });
}

function renderChannels() {
  const space = currentSpace();
  $("#space-name").textContent = space.name;
  $("#channel-title").textContent = state.activeChannel;
  $("#channel-topic").textContent = space.topic;
  $("#message-input").placeholder = `Message #${state.activeChannel}`;
  channelList.innerHTML = space.channels.map((channel) => `
    <button class="channel ${channel === state.activeChannel ? "active" : ""}" data-channel="${escapeHTML(channel)}">
      <span class="channel-hash">#</span>${escapeHTML(channel)}${channel === "looking-for-group" ? '<span class="channel-unread"></span>' : ""}
    </button>`).join("");
  channelList.querySelectorAll("[data-channel]").forEach((button) => {
    button.addEventListener("click", () => {
      state.activeChannel = button.dataset.channel;
      document.body.classList.remove("mobile-nav-open");
      saveState();
      render();
      loadChannelMessages().catch((error) => showToast(error.message || "Could not load this channel."));
    });
  });
}

function renderMembers() {
  const groupMarkup = (people) => `
    <section class="member-group">
      <h2 class="member-heading">ONLINE — ${people.length}</h2>
      ${people.map((member) => `
        <div class="member-row" title="${escapeHTML(member.activity)}">
          <span class="member-avatar" style="background:${member.color}">${escapeHTML(member.initial)}<i class="status-dot"></i></span>
          <span><span class="member-name">${escapeHTML(member.name)}</span><br><span class="member-activity">${escapeHTML(member.activity)}</span></span>
        </div>`).join("")}
    </section>`;
  $("#member-panel").innerHTML = members.length ? groupMarkup(members) : '<p class="member-activity">Nobody’s here yet.</p>';
  renderVoiceParticipants();
}

function renderVoiceParticipants() {
  $("#voice-participants").innerHTML = Array.from(voiceMembers.values()).slice(0, 4)
    .map((name) => `<span class="mini-avatar" style="background:linear-gradient(140deg,#cbb6ff,#8a6dea)" title="${escapeHTML(name)}">${escapeHTML(Array.from(name)[0].toUpperCase())}</span>`)
    .join("");
}

function renderMessages() {
  const messages = liveMessages;
  const query = $("#search-input").value.trim().toLowerCase();
  const filtered = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => !query || `${message.author} ${message.text}`.toLowerCase().includes(query));
  const welcome = state.activeSpace === "guild" && state.activeChannel === "general" && !query ? `
    <div class="welcome-card">
      <span class="welcome-label">✦ &nbsp; WELCOME TO THE GUILD</span>
      <h1>Your people. Your next great game.</h1>
      <p>This is the start of <strong>#${escapeHTML(state.activeChannel)}</strong>. Say hi, find a squad, and make yourself at home.</p>
      <div class="welcome-tags"><span>🎮 Find your next game</span><span>💬 Meet your people</span><span>✨ Make memories</span></div>
    </div>
    <div class="day-divider">TODAY</div>` : "";
  const markup = filtered.map(({ message }) => {
    const own = message.isOwn;
    const avatar = own ? { initial: Array.from(currentUser)[0].toUpperCase(), color: "linear-gradient(140deg,#e1ccff,#a68aff)" } : members.find((item) => item.name === message.author) || { initial: message.author.charAt(0).toUpperCase(), color: "linear-gradient(140deg,#d9c2ff,#9676db)" };
    const reactions = reactionEmojis.map((emoji) => {
      const count = message.reactionEntries.filter((entry) => entry.emoji === emoji).length;
      const reacted = message.reactionEntries.some((entry) => entry.emoji === emoji && entry.user_id === currentUserId);
      return `<button class="reaction ${reacted ? "reacted" : ""}" data-message-id="${escapeHTML(message.id)}" data-reaction="${escapeHTML(emoji)}" aria-label="React with ${escapeHTML(emoji)}" aria-pressed="${reacted}">${escapeHTML(emoji)}${count ? ` ${count}` : ""}</button>`;
    }).join("");
    return `<article class="chat-message">
      <div class="message-avatar" style="background:${avatar.color}">${escapeHTML(avatar.initial)}</div>
      <div class="message-content">
        <div class="message-meta"><span class="message-author">${escapeHTML(message.author)}</span>${own ? "" : '<span class="message-badge">GAMER</span>'}<time class="message-time">${escapeHTML(message.time)}</time></div>
        <div class="message-text">${safeText(message.text)}</div>
        <div class="reactions">${reactions}</div>
      </div>
    </article>`;
  }).join("");
  feed.innerHTML = `${welcome}${markup || `<p class="message-text">${query ? "No messages match that search." : "It’s quiet here. Start the conversation!"}</p>`}`;
  feed.querySelectorAll("[data-message-id]").forEach((button) => {
    button.addEventListener("click", async () => {
      const messageId = button.dataset.messageId;
      const emoji = button.dataset.reaction;
      const ownReaction = liveMessages
        .find((message) => message.id === messageId)
        ?.reactionEntries.find((entry) => entry.user_id === currentUserId && entry.emoji === emoji);
      try {
        const client = getSupabaseClient();
        const query = ownReaction
          ? client.from("message_reactions").delete().eq("message_id", messageId).eq("user_id", currentUserId).eq("emoji", emoji)
          : client.from("message_reactions").insert({ message_id: messageId, user_id: currentUserId, emoji });
        const { data, error } = await query.select("message_id, user_id, emoji").single();
        if (error) throw error;
        if (data) applyReactionRow(data, !ownReaction);
      } catch (error) {
        showToast(error.message || "Could not save your reaction.");
      }
    });
  });
  if (!query) feed.scrollTop = feed.scrollHeight;
}

async function getVoiceRoomName(spaceId, channelName) {
  const client = getSupabaseClient();
  const lookup = () => client
    .from("voice_rooms")
    .select("room_name")
    .eq("space_id", spaceId)
    .eq("channel_name", channelName)
    .maybeSingle();
  const { data, error } = await lookup();
  if (error) throw error;
  if (data) return data.room_name;

  const roomName = `lootroom-${window.crypto.randomUUID().replaceAll("-", "")}`;
  const { data: created, error: insertError } = await client
    .from("voice_rooms")
    .insert({ space_id: spaceId, channel_name: channelName, room_name: roomName })
    .select("room_name")
    .single();
  if (!insertError) return created.room_name;
  if (insertError.code !== "23505") throw insertError;

  const { data: racedRoom, error: retryError } = await lookup();
  if (retryError) throw retryError;
  if (!racedRoom) throw insertError;
  return racedRoom.room_name;
}

async function announceCall(roomName, channelName, spaceId) {
  const { data, error } = await getSupabaseClient()
    .from("call_events")
    .insert({
      space_id: spaceId,
      channel_name: channelName,
      room_name: roomName,
      caller_id: currentUserId,
      caller_username: currentUser,
      expires_at: new Date(Date.now() + 120_000).toISOString()
    })
    .select("id")
    .single();
  if (error) throw error;
  await dispatchPush({ kind: "call", callEventId: data.id });
}

function showIncomingCall(callEvent) {
  if (!callEvent || callEvent.caller_id === currentUserId || Date.parse(callEvent.expires_at) <= Date.now()) return;
  if (pendingIncomingCall?.id === callEvent.id) return;
  pendingIncomingCall = callEvent;
  const space = state.spaces.find((item) => item.id === callEvent.space_id);
  $("#incoming-call-title").textContent = `${callEvent.caller_username} is calling`;
  $("#incoming-call-description").textContent = `Join ${space?.name || "your space"} · Squad voice`;
  $("#incoming-call-banner").hidden = false;
  loadJitsiApi().catch((error) => showToast(error.message || "Could not prepare the call."));
}

async function openIncomingCall(callEventId) {
  if (!currentUserId) {
    pendingCallEventId = callEventId;
    return;
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callEventId)) {
    throw new Error("This call link is invalid.");
  }
  const { data, error } = await getSupabaseClient()
    .from("call_events")
    .select("id, space_id, channel_name, room_name, caller_id, caller_username, expires_at")
    .eq("id", callEventId)
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    showToast("This call has ended or expired.");
    return;
  }
  const space = state.spaces.find((item) => item.id === data.space_id);
  if (space && state.activeSpace !== space.id) {
    state.activeSpace = space.id;
    if (!space.channels.includes(state.activeChannel)) state.activeChannel = space.channels[0];
    saveState();
    render();
    await trackSpacePresence();
    await loadChannelMessages();
  }
  showIncomingCall(data);
}

function loadJitsiApi() {
  if (window.JitsiMeetExternalAPI) return Promise.resolve();
  if (!jitsiApiLoad) {
    jitsiApiLoad = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://meet.jit.si/external_api.js";
      script.dataset.jitsiApi = "true";
      script.addEventListener("load", resolve, { once: true });
      script.addEventListener("error", () => reject(new Error("Could not load Jitsi. Check your internet connection and try again.")), { once: true });
      document.head.appendChild(script);
    }).then(() => {
      if (!window.JitsiMeetExternalAPI) throw new Error("Jitsi didn’t initialize. Please try again.");
    }).catch((error) => {
      document.querySelector("[data-jitsi-api]")?.remove();
      jitsiApiLoad = null;
      throw error;
    });
  }
  return jitsiApiLoad;
}

async function joinVoice(channelName, title, existingRoomName = null) {
  if (voiceJoinInProgress) return;
  voiceJoinInProgress = true;
  const modal = $("#call-modal");
  if (jitsiApi) closeCallModal();
  $("#call-title").textContent = title;
  $("#jitsi-container").innerHTML = '<div class="call-loading">Connecting to voice…</div>';
  modal.showModal();
  try {
    const spaceId = state.activeSpace;
    const roomName = existingRoomName || await getVoiceRoomName(spaceId, channelName);
    await loadJitsiApi();
    if (!modal.open) return;
    if (!existingRoomName) {
      try {
        await announceCall(roomName, channelName, spaceId);
      } catch (error) {
        showToast(`Call started, but mobile alerts failed: ${error.message || "check the push setup."}`);
      }
    }
    $("#jitsi-container").replaceChildren();
    jitsiApi = new window.JitsiMeetExternalAPI("meet.jit.si", {
      roomName,
      parentNode: $("#jitsi-container"),
      width: "100%",
      height: "100%",
      userInfo: { displayName: currentUser },
      configOverwrite: {
        prejoinPageEnabled: false,
        startWithAudioMuted: false,
        startWithVideoMuted: true,
        disableDeepLinking: true,
        toolbarButtons: ["microphone", "hangup", "chat", "participants-pane", "settings"]
      }
    });
    jitsiApi.addListener("videoConferenceJoined", ({ id, displayName }) => {
      voiceMembers.set(id, displayName || currentUser);
      $("#voice-lounge .voice-live").classList.add("connected");
      renderVoiceParticipants();
    });
    jitsiApi.addListener("participantJoined", ({ id, displayName }) => {
      voiceMembers.set(id, displayName || "Player");
      renderVoiceParticipants();
    });
    jitsiApi.addListener("participantLeft", ({ id }) => {
      voiceMembers.delete(id);
      renderVoiceParticipants();
    });
    jitsiApi.addListener("audioMuteStatusChanged", ({ muted }) => {
      $("#mute-button").classList.toggle("toggled", muted);
      $("#mute-button").title = muted ? "Unmute microphone" : "Mute microphone";
    });
    jitsiApi.addListener("videoConferenceLeft", () => closeCallModal());
    jitsiApi.addListener("readyToClose", () => {
      if (modal.open) modal.close();
    });
  } catch (error) {
    if (modal.open) modal.close();
    showToast(error.message || "Could not join this voice lounge.");
  } finally {
    voiceJoinInProgress = false;
  }
}

function closeCallModal() {
  const modal = $("#call-modal");
  if (modal.open) modal.close();
  if (jitsiApi) {
    jitsiApi.dispose();
    jitsiApi = null;
  }
  voiceMembers.clear();
  $("#voice-lounge .voice-live").classList.remove("connected");
  $("#mute-button").classList.remove("toggled");
  $("#mute-button").title = "Toggle microphone";
  renderVoiceParticipants();
  $("#jitsi-container").replaceChildren();
}

function render() {
  renderSpaces();
  renderChannels();
  renderMembers();
  renderMessages();
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2800);
}

function showModal(action) {
  modalAction = action;
  const channel = action === "channel";
  $("#modal-title").textContent = channel ? "Add a channel" : "Make a space";
  $("#modal-copy").textContent = channel ? "Give your crew a new place to talk." : "Gather your crew somewhere that feels like yours.";
  $("#modal-label").textContent = channel ? "Channel name" : "Space name";
  $("#modal-input").placeholder = channel ? "e.g. boss-fights" : "e.g. Cozy Questers";
  $("#modal-submit").textContent = channel ? "Add channel" : "Create space";
  $("#modal-input").value = "";
  $("#modal").showModal();
  $("#modal-input").focus();
}

$("#modal-form").addEventListener("submit", (event) => {
  if (event.submitter?.classList.contains("modal-close")) return;
  event.preventDefault();
  const name = $("#modal-input").value.trim().replace(/\s+/g, "-").toLowerCase();
  if (!name) {
    $("#modal-input").focus();
    return;
  }
  if (modalAction === "channel") {
    const space = currentSpace();
    if (space.channels.includes(name)) {
      showToast("That channel already exists.");
      return;
    }
    space.channels.push(name);
    state.activeChannel = name;
  } else {
    const id = `space-${Date.now()}`;
    const palette = ["linear-gradient(145deg,#cbb6ff,#8a6dea)", "linear-gradient(145deg,#8fe3d0,#42aa9d)", "linear-gradient(145deg,#ffd69d,#ec9c74)"];
    state.spaces.push({ id, name: $("#modal-input").value.trim(), short: $("#modal-input").value.trim().charAt(0).toUpperCase(), color: palette[state.spaces.length % palette.length], channels: ["general"], topic: "A new space for your crew ✨" });
    state.activeSpace = id;
    state.activeChannel = "general";
  }
  saveState();
  $("#modal").close();
  render();
  showToast(modalAction === "channel" ? `#${name} is ready.` : "Your new space is ready!");
});

$("#add-server").addEventListener("click", () => showModal("space"));
$("#add-channel").addEventListener("click", () => showModal("channel"));
$("#mobile-nav-toggle").addEventListener("click", () => document.body.classList.toggle("mobile-nav-open"));
$("#space-heading").addEventListener("click", () => showToast("Your space is looking good."));
$("#auth-switch").addEventListener("click", () => {
  setAuthMode(authMode === "login" ? "signup" : "login");
  $("#auth-username").focus();
});
$("#auth-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  setAuthError("");
  if (!event.currentTarget.reportValidity()) return;
  const enteredName = $("#auth-username").value.trim();
  const password = $("#auth-password").value;

  try {
    const client = getSupabaseClient();
    const email = usernameEmail(enteredName);
    if (authMode === "signup") {
      if ($("#auth-confirm-password").value !== password) {
        setAuthError("Those passwords don’t match.");
        $("#auth-confirm-password").focus();
        return;
      }
      const { data, error } = await client.auth.signUp({
        email,
        password,
        options: { data: { username: enteredName } }
      });
      if (error) throw error;
      if (!data.session || !data.user) {
        throw new Error("Supabase requires email confirmation. Turn off Confirm email in Supabase Auth settings, then try again.");
      }
      $("#auth-password").value = "";
      $("#auth-confirm-password").value = "";
      await showApp(data.user, enteredName);
      return;
    }

    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error) throw error;
    const username = data.user.user_metadata?.username;
    if (typeof username !== "string" || !username) throw new Error("This account is missing its Lootroom username.");
    $("#auth-password").value = "";
    await showApp(data.user, username);
  } catch (error) {
    setAuthError(error instanceof Error ? error.message : "Could not connect to your account.");
  }
});
$("#search-input").addEventListener("input", renderMessages);
$("#message-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#message-input");
  const text = input.value.trim();
  if (!text) return;
  input.disabled = true;
  try {
    const { data, error } = await getSupabaseClient()
      .from("messages")
      .insert({
        space_id: state.activeSpace,
        channel_name: state.activeChannel,
        user_id: currentUserId,
        author_username: currentUser,
        content: text
      })
      .select("id, space_id, channel_name, user_id, author_username, content, created_at")
      .single();
    if (error) throw error;
    appendLiveMessage(data);
    input.value = "";
    dispatchPush({ kind: "message", messageId: data.id })
      .catch((error) => showToast(`Message sent, but push alerts failed: ${error.message || "check the push setup."}`));
  } catch (error) {
    showToast(error.message || "Could not send this message.");
  } finally {
    input.disabled = false;
    input.focus();
  }
});
$("#member-toggle").addEventListener("click", () => {
  const hidden = $("#member-panel").classList.toggle("hidden");
  $("#member-toggle").classList.toggle("selected", !hidden);
});
$("#notification-button").addEventListener("click", async () => {
  try {
    if (pushSubscription) await disablePushNotifications();
    else await enablePushNotifications();
  } catch (error) {
    showToast(error.message || "Could not update push notifications.");
  }
});
$("#answer-call").addEventListener("click", async () => {
  const callEvent = pendingIncomingCall;
  if (!callEvent) return;
  if (Date.parse(callEvent.expires_at) <= Date.now()) {
    pendingIncomingCall = null;
    $("#incoming-call-banner").hidden = true;
    showToast("This call has ended.");
    return;
  }
  pendingIncomingCall = null;
  $("#incoming-call-banner").hidden = true;
  if (state.activeSpace !== callEvent.space_id) {
    const space = state.spaces.find((item) => item.id === callEvent.space_id);
    if (space) {
      state.activeSpace = space.id;
      state.activeChannel = space.channels[0];
      saveState();
      render();
      trackSpacePresence().catch((error) => showToast(error.message || "Could not load online members."));
      loadChannelMessages().catch((error) => showToast(error.message || "Could not load this channel."));
    }
  }
  await joinVoice(callEvent.channel_name, `${callEvent.caller_username}'s call`, callEvent.room_name);
});
$("#dismiss-call").addEventListener("click", () => {
  pendingIncomingCall = null;
  $("#incoming-call-banner").hidden = true;
});
$("#mute-button").addEventListener("click", (event) => {
  if (!jitsiApi) {
    showToast("Join Squad voice before changing your microphone.");
    return;
  }
  jitsiApi.executeCommand("toggleAudio");
});
$("#leave-call-button").addEventListener("click", () => {
  if (!jitsiApi) {
    showToast("You’re not in a voice call.");
    return;
  }
  jitsiApi.executeCommand("hangup");
});
$("#attach-button").addEventListener("click", () => showToast("Attachments aren’t available in this static demo."));
$("#gift-button").addEventListener("click", () => showToast("Game gifts are coming soon."));
$("#emoji-button").addEventListener("click", () => {
  const input = $("#message-input");
  input.value += " 🎮";
  input.focus();
});
$("#explore").addEventListener("click", () => showToast("Explore is coming soon. Invite your crew to create a space!"));
$("#help-button").addEventListener("click", () => showToast("Tip: choose a channel, type a message, and press Enter."));
$("#signout-button").addEventListener("click", async () => {
  try {
    closeCallModal();
    try {
      if ("serviceWorker" in navigator) await disablePushNotifications(false);
    } catch (error) {
      showToast(`Signed out, but push cleanup failed: ${error.message || "remove the device subscription later."}`);
    }
    pendingIncomingCall = null;
    $("#incoming-call-banner").hidden = true;
    const client = getSupabaseClient();
    presenceVersion += 1;
    if (presenceChannel) {
      await client.removeChannel(presenceChannel);
      presenceChannel = null;
    }
    if (messageSubscription) {
      await client.removeChannel(messageSubscription);
      messageSubscription = null;
    }
    const { error } = await client.auth.signOut();
    if (error) throw error;
    currentUserId = null;
    currentUser = null;
    pushSubscription = null;
    liveMessages = [];
    messageLoadVersion += 1;
    $("#app-shell").hidden = true;
    $("#auth-screen").hidden = false;
    $("#auth-password").value = "";
    $("#auth-confirm-password").value = "";
    setAuthMode("login");
    $("#auth-username").focus();
  } catch (error) {
    showToast(error instanceof Error ? error.message : "Could not sign out.");
  }
});
$("#voice-button").addEventListener("click", () => joinVoice("squad-voice", "Squad voice"));
$("#voice-lounge").addEventListener("click", () => joinVoice("squad-voice", "Squad voice"));
$("#add-voice").addEventListener("click", () => showToast("Voice lounge management is coming soon."));
$("#close-call").addEventListener("click", closeCallModal);
$("#call-modal").addEventListener("close", () => {
  if (jitsiApi) {
    jitsiApi.dispose();
    jitsiApi = null;
  }
  voiceMembers.clear();
  $("#voice-lounge .voice-live").classList.remove("connected");
  $("#mute-button").classList.remove("toggled");
  $("#mute-button").title = "Toggle microphone";
  renderVoiceParticipants();
  $("#jitsi-container").replaceChildren();
});
document.querySelectorAll("[data-view]").forEach((button) => {
  button.addEventListener("click", () => {
    if (button.dataset.view === "events") {
      showToast("No upcoming events yet. Start planning in chat!");
      return;
    }
    activeView = button.dataset.view;
    document.querySelectorAll("[data-view]").forEach((item) => item.classList.toggle("active", item.dataset.view === activeView));
  });
});
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    $("#search-input").focus();
  }
});

restoreSession();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type !== "lootroom-notification-click" || !event.data.payload) return;
    const payload = event.data.payload;
    const space = state.spaces.find((item) => item.id === payload.spaceId);
    if (space) {
      state.activeSpace = space.id;
      state.activeChannel = space.channels.includes(payload.channelName) ? payload.channelName : space.channels[0];
      saveState();
      if (currentUserId) {
        render();
        trackSpacePresence().catch((error) => showToast(error.message || "Could not load online members."));
        loadChannelMessages().catch((error) => showToast(error.message || "Could not load this channel."));
      }
    }
    if (payload.kind === "call" && payload.callEventId) {
      pendingCallEventId = payload.callEventId;
      if (currentUserId) {
        const callEventId = pendingCallEventId;
        pendingCallEventId = null;
        openIncomingCall(callEventId).catch((error) => showToast(error.message || "Could not open this call."));
      }
    }
  });
}
