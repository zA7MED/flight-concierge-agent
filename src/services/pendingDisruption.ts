// src/services/pendingDisruption.ts
import crypto from "node:crypto";
import { getOrCreateSession, getSupabaseClient } from "../config/supabase.js";
import type { AgentRole } from "../types.js";
import { loadStoredTurns } from "./sessionHistory.js";

// Remembers which disruption a traveler was last alerted about. It is a row in disruption_alerts,
// not in the session, so an open payment link and the chat with Agents 1 and 2 stay untouched.
// The phone number is hashed.
function getPointerPrefix(phoneNumber: string): string {
  const hash = crypto.createHash("sha256").update(phoneNumber).digest("hex");
  return `pending:${hash}:`;
}

export async function setActiveAgent(phoneNumber: string, agent: AgentRole): Promise<void> {
  // Only this column: a chat turn may be saving the rest of the session right now
  const { error } = await getSupabaseClient()
    .from("sessions")
    .update({ active_agent: agent })
    .eq("phone_number", phoneNumber);
  if (error) throw new Error(`Supabase session agent update failed: ${error.message}`);
}

export async function clearPendingDisruption(phoneNumber: string): Promise<void> {
  const { error } = await getSupabaseClient()
    .from("disruption_alerts")
    .delete()
    .like("id", `${getPointerPrefix(phoneNumber)}%`);
  if (error) throw new Error(`Supabase pending disruption delete failed: ${error.message}`);
}

export async function getPendingDisruptionId(phoneNumber: string): Promise<string | null> {
  const prefix = getPointerPrefix(phoneNumber);
  const { data, error } = await getSupabaseClient()
    .from("disruption_alerts")
    .select("id")
    .like("id", `${prefix}%`)
    .order("sent_at", { ascending: false })
    .limit(1);
  if (error) throw new Error(`Supabase pending disruption lookup failed: ${error.message}`);
  const id = data?.[0]?.id;
  return typeof id === "string" ? id.slice(prefix.length) : null;
}

/** Whether an alert was sent to the traveler after this time. */
export async function hasNewPendingDisruption(
  phoneNumber: string,
  sinceMs: number
): Promise<boolean> {
  const { data, error } = await getSupabaseClient()
    .from("disruption_alerts")
    .select("sent_at")
    .like("id", `${getPointerPrefix(phoneNumber)}%`);
  if (error) throw new Error(`Supabase pending disruption lookup failed: ${error.message}`);
  return (data ?? []).some((row) => Date.parse(row.sent_at) >= sinceMs);
}

/**
 * Makes the traveler's next "1" or "2" about this disruption. Returns an undo for when
 * WhatsApp refuses the alert.
 */
export async function startPendingDisruption(
  phoneNumber: string,
  disruptionEventId: string
): Promise<() => Promise<void>> {
  const session = await getOrCreateSession(phoneNumber);
  await clearPendingDisruption(phoneNumber);
  const { error } = await getSupabaseClient()
    .from("disruption_alerts")
    .insert({
      id: getPointerPrefix(phoneNumber) + disruptionEventId,
      sent_at: new Date().toISOString(),
    });
  if (error) throw new Error(`Supabase pending disruption save failed: ${error.message}`);
  await setActiveAgent(phoneNumber, "disruption_agent");

  return async () => {
    await clearPendingDisruption(phoneNumber);
    await setActiveAgent(phoneNumber, session.activeAgent);
  };
}

/**
 * The agent the traveler was talking to before the alert.
 */
export async function getAgentBeforeAlert(
  phoneNumber: string,
  activeCheckoutSessionId: string | null
): Promise<AgentRole> {
  if (activeCheckoutSessionId) return "booking_agent";
  const turns = await loadStoredTurns(phoneNumber);
  return turns.filter((turn) => turn.agent !== "disruption_agent").at(-1)?.agent ?? "search_agent";
}
