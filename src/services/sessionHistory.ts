// src/services/sessionHistory.ts
import { assistant, user, type AgentInputItem } from "@openai/agents";
import { getSupabaseClient } from "../config/supabase.js";
import type { AgentRole } from "../types.js";

export interface StoredMessageTurn {
  role: "user" | "assistant";
  agent: AgentRole;
  content: string;
  createdAt: string;
}

const DEFAULT_HISTORY_LIMIT = 12;
const MAX_IN_MEMORY_TURNS = 24;

const memoryFallback = new Map<string, StoredMessageTurn[]>();
let warnedAboutMissingTable = false;

function hasSupabaseEnv(): boolean {
  return Boolean(
    process.env.SUPABASE_URL?.trim() &&
      process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  );
}

function logFallbackWarningOnce(reason: string): void {
  if (!warnedAboutMissingTable) {
    warnedAboutMissingTable = true;
    console.warn(
      `[SessionHistory] Falling back to in-memory history (${reason}). ` +
        "Apply supabase/agent2_session_history_migration.sql to enable cross-restart Supabase message persistence."
    );
  }
}

function appendMemoryTurn(
  phoneNumber: string,
  turn: StoredMessageTurn
): void {
  const existing = memoryFallback.get(phoneNumber) ?? [];
  const next = [...existing, turn].slice(-MAX_IN_MEMORY_TURNS);
  memoryFallback.set(phoneNumber, next);
}

/**
 * Persists a single conversation turn (user or assistant) to Supabase `session_messages`,
 * falling back cleanly to an in-memory buffer if the migration hasn't been applied yet.
 */
export async function appendConversationTurn(
  phoneNumber: string,
  role: "user" | "assistant",
  agent: AgentRole,
  content: string
): Promise<void> {
  const trimmed = content.trim();
  if (!trimmed) {
    return;
  }

  const turn: StoredMessageTurn = {
    role,
    agent,
    content: trimmed,
    createdAt: new Date().toISOString(),
  };

  appendMemoryTurn(phoneNumber, turn);

  if (!hasSupabaseEnv()) {
    return;
  }

  try {
    const supabase = getSupabaseClient();
    const { error } = await supabase.from("session_messages").insert({
      phone_number: phoneNumber,
      role: turn.role,
      agent: turn.agent,
      content: turn.content,
    });

    if (error) {
      logFallbackWarningOnce(error.message);
    }
  } catch (err) {
    logFallbackWarningOnce(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Loads the most recent conversation turns for a WhatsApp user in chronological order.
 */
export async function loadStoredTurns(
  phoneNumber: string,
  limit: number = DEFAULT_HISTORY_LIMIT
): Promise<StoredMessageTurn[]> {
  if (hasSupabaseEnv()) {
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase
        .from("session_messages")
        .select("role, agent, content, created_at")
        .eq("phone_number", phoneNumber)
        .order("created_at", { ascending: false })
        .limit(limit);

      if (!error && Array.isArray(data)) {
        const turns: StoredMessageTurn[] = data
          .reverse()
          .map((row) => ({
            role: row.role as "user" | "assistant",
            agent: row.agent as AgentRole,
            content: String(row.content),
            createdAt: String(row.created_at),
          }));
        memoryFallback.set(phoneNumber, turns.slice(-MAX_IN_MEMORY_TURNS));
        return turns;
      }

      if (error) {
        logFallbackWarningOnce(error.message);
      }
    } catch (err) {
      logFallbackWarningOnce(err instanceof Error ? err.message : String(err));
    }
  }

  const mem = memoryFallback.get(phoneNumber) ?? [];
  return mem.slice(-limit);
}

/**
 * Converts persisted turns into OpenAI Agents SDK input items so Agent 1 -> Agent 2
 * handoffs retain full conversational context across stateless webhook requests.
 */
export async function loadConversationHistory(
  phoneNumber: string,
  limit: number = DEFAULT_HISTORY_LIMIT
): Promise<AgentInputItem[]> {
  const turns = await loadStoredTurns(phoneNumber, limit);
  return turns.map((turn) =>
    turn.role === "user" ? user(turn.content) : assistant(turn.content)
  );
}

/**
 * Clears conversation history for a user (used on explicit "reset" / "start over").
 */
export async function clearConversationHistory(
  phoneNumber: string
): Promise<void> {
  memoryFallback.delete(phoneNumber);

  if (!hasSupabaseEnv()) {
    return;
  }

  try {
    const supabase = getSupabaseClient();
    const { error } = await supabase
      .from("session_messages")
      .delete()
      .eq("phone_number", phoneNumber);

    if (error) {
      logFallbackWarningOnce(error.message);
    }
  } catch (err) {
    logFallbackWarningOnce(err instanceof Error ? err.message : String(err));
  }
}
