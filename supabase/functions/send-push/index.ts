import { createClient } from "@supabase/supabase-js";
import webpush from "web-push";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function respond(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function requiredSecret(name: string) {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing Edge Function secret: ${name}`);
  return value;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return respond({ error: "Method not allowed." }, 405);

  try {
    const supabaseUrl = requiredSecret("SUPABASE_URL");
    const anonKey = requiredSecret("SUPABASE_ANON_KEY");
    const serviceRoleKey = requiredSecret("SUPABASE_SERVICE_ROLE_KEY");
    const publicVapidKey = requiredSecret("VAPID_PUBLIC_KEY");
    const privateVapidKey = requiredSecret("VAPID_PRIVATE_KEY");
    const vapidSubject = requiredSecret("VAPID_SUBJECT");
    const authorization = request.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) return respond({ error: "Authentication required." }, 401);

    const token = authorization.slice("Bearer ".length);
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData.user) return respond({ error: "Authentication required." }, 401);
    const user = userData.user;

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const body = await request.json();
    let target: {
      id: string;
      kind: "message" | "call";
      space_id: string;
      channel_name: string;
      sender_name: string;
      call_room?: string;
    };

    if (body.kind === "message" && typeof body.messageId === "string" && uuidPattern.test(body.messageId)) {
      const { data, error } = await admin
        .from("messages")
        .select("id, space_id, channel_name, user_id, author_username")
        .eq("id", body.messageId)
        .eq("user_id", user.id)
        .maybeSingle();
      if (error) throw error;
      if (!data) return respond({ error: "Message not found." }, 404);
      target = {
        id: data.id,
        kind: "message",
        space_id: data.space_id,
        channel_name: data.channel_name,
        sender_name: data.author_username
      };
    } else if (body.kind === "call" && typeof body.callEventId === "string" && uuidPattern.test(body.callEventId)) {
      const { data, error } = await admin
        .from("call_events")
        .select("id, space_id, channel_name, caller_id, caller_username, room_name, expires_at")
        .eq("id", body.callEventId)
        .eq("caller_id", user.id)
        .gt("expires_at", new Date().toISOString())
        .maybeSingle();
      if (error) throw error;
      if (!data) return respond({ error: "Call expired or not found." }, 404);
      target = {
        id: data.id,
        kind: "call",
        space_id: data.space_id,
        channel_name: data.channel_name,
        sender_name: data.caller_username,
        call_room: data.room_name
      };
    } else {
      return respond({ error: "Invalid notification request." }, 400);
    }

    const eventKey = `${target.kind}:${target.id}`;
    const { error: dispatchError } = await admin
      .from("push_dispatches")
      .insert({ event_key: eventKey });
    if (dispatchError?.code === "23505") return respond({ ok: true, duplicate: true });
    if (dispatchError) throw dispatchError;

    const { data: subscriptions, error: subscriptionError } = await admin
      .from("push_subscriptions")
      .select("user_id, endpoint, subscription")
      .eq("space_id", target.space_id)
      .neq("user_id", user.id);
    if (subscriptionError) throw subscriptionError;

    if (!subscriptions.length) return respond({ ok: true, delivered: 0 });

    webpush.setVapidDetails(vapidSubject, publicVapidKey, privateVapidKey);
    const isCall = target.kind === "call";
    const notification = {
      title: isCall ? `Incoming call from ${target.sender_name}` : `New message from ${target.sender_name}`,
      body: isCall ? `Join the voice lounge in #${target.channel_name}.` : `There’s a new message in #${target.channel_name}.`,
      kind: target.kind,
      id: target.id,
      spaceId: target.space_id,
      channelName: target.channel_name,
      ...(isCall ? { callEventId: target.id, roomName: target.call_room } : {})
    };
    const options = { TTL: isCall ? 120 : 86400 };
    let delivered = 0;
    const failures: string[] = [];

    await Promise.all(subscriptions.map(async (subscription) => {
      try {
        await webpush.sendNotification(subscription.subscription, JSON.stringify(notification), options);
        delivered += 1;
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) {
          const { error: deleteError } = await admin
            .from("push_subscriptions")
            .delete()
            .eq("user_id", subscription.user_id)
            .eq("endpoint", subscription.endpoint);
          if (deleteError) failures.push(deleteError.message);
          return;
        }
        console.error("Web push delivery failed", error);
        failures.push("One or more notifications could not be delivered.");
      }
    }));

    if (failures.length) return respond({ error: failures[0], delivered }, 502);
    return respond({ ok: true, delivered });
  } catch (error) {
    console.error("Push notification request failed", error);
    return respond({ error: "Could not send notifications. Check the Supabase Function logs." }, 500);
  }
});
