// src/services/webChatStore.ts
import crypto from "node:crypto";
import { getSupabaseClient } from "../config/supabase.js";
import { clearPendingDisruption } from "./pendingDisruption.js";
import { clearConversationHistory } from "./sessionHistory.js";

const MAX_MESSAGES = 100;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

// Anyone can open the page, and it shares Gemini's limits with WhatsApp.
// Judges may share one internet address, so that limit is higher than one chat's.
export const WEB_CHAT_LIMITS = {
  perChatMinute: 8,
  perAddressMinute: 20,
  everyoneMinute: 40,
  everyoneDay: 1500,
};

export interface WebChatMessage {
  id: number;
  from: "you" | "najm";
  text: string;
}

function throwIfFailed(error: { message: string } | null, action: string): void {
  if (error) throw new Error(`Supabase web chat ${action} failed: ${error.message}`);
}

/** Saved messages after this ID, oldest first. */
export async function loadWebChatMessages(
  chatId: string,
  afterId: number
): Promise<WebChatMessage[]> {
  const { data, error } = await getSupabaseClient()
    .from("session_messages")
    .select("id, role, content")
    .eq("phone_number", chatId)
    .gt("id", afterId)
    .order("id", { ascending: false })
    .limit(MAX_MESSAGES);
  throwIfFailed(error, "lookup");
  return (data ?? [])
    .map((row) => ({
      id: Number(row.id),
      from: row.role === "user" ? ("you" as const) : ("najm" as const),
      text: String(row.content),
    }))
    .reverse();
}

// Keyed, so the internet address cannot be worked out from the saved value
function scramble(value: string): string {
  return crypto
    .createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY ?? "")
    .update(value)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Counts this message and returns false when too many were sent. The marks are in
 * disruption_alerts, because every request may run on another server. They are kept for a day.
 */
export async function allowWebChatMessage(chatId: string, address: string): Promise<boolean> {
  const marks = () => getSupabaseClient().from("disruption_alerts");
  const now = Date.now();
  const byAddress = `web:${scramble(address)}:`;
  const byChat = `${byAddress}${scramble(chatId)}:`;
  const id = byChat + crypto.randomUUID();

  const [saved] = await Promise.all([
    marks().insert({ id, sent_at: new Date(now).toISOString() }),
    marks().delete().like("id", "web:%").lt("sent_at", new Date(now - DAY_MS).toISOString()),
  ]);
  throwIfFailed(saved.error, "limit");

  const count = async (prefix: string, sinceMs: number): Promise<number> => {
    const result = await marks()
      .select("id", { count: "exact", head: true })
      .like("id", `${prefix}%`)
      .gte("sent_at", new Date(now - sinceMs).toISOString());
    throwIfFailed(result.error, "limit");
    return result.count ?? 0;
  };
  const [chat, sameAddress, everyone, today] = await Promise.all([
    count(byChat, MINUTE_MS),
    count(byAddress, MINUTE_MS),
    count("web:", MINUTE_MS),
    count("web:", DAY_MS),
  ]);
  if (
    chat <= WEB_CHAT_LIMITS.perChatMinute &&
    sameAddress <= WEB_CHAT_LIMITS.perAddressMinute &&
    everyone <= WEB_CHAT_LIMITS.everyoneMinute &&
    today <= WEB_CHAT_LIMITS.everyoneDay
  ) {
    return true;
  }
  // A refused message costs nothing, so it must not keep the traveler blocked
  await marks().delete().eq("id", id);
  return false;
}

/** Deletes everything saved for one web chat, including its test bookings. */
export async function deleteWebChat(chatId: string): Promise<void> {
  const db = getSupabaseClient();
  const { data: orders, error } = await db.from("orders").select("id").eq("phone_number", chatId);
  throwIfFailed(error, "delete");
  const orderIds = (orders ?? []).map((order) => order.id);
  if (orderIds.length > 0) {
    // Their rebookings are deleted with them
    const events = await db.from("disruption_events").delete().in("order_id", orderIds);
    throwIfFailed(events.error, "delete");
  }
  await clearPendingDisruption(chatId);
  await clearConversationHistory(chatId);
  for (const table of ["session_messages", "checkout_sessions", "orders", "sessions", "profiles"]) {
    const result = await db.from(table).delete().eq("phone_number", chatId);
    throwIfFailed(result.error, "delete");
  }
}
