// src/services/messageInbox.ts
// Gives one reply to messages sent in quick succession. Each message arrives in its own
// request, possibly on another server, so waiting messages are kept in Supabase:
// - the text in session_messages under "inbox:<phone>", deleted once answered
// - "being answered" and "already received" marks in disruption_alerts, under hashed ids
import crypto from "node:crypto";
import { getSupabaseClient } from "../config/supabase.js";
import { isResetMessage } from "./conversationOrchestrator.js";

const QUIET_MS = 2_500; // How long to wait for another message before answering
const LOCK_POLL_MS = 700;
const LOCK_WAIT_MS = 30_000;
const LOCK_STALE_MS = 60_000; // Vercel stops a request after 60 seconds
const WAITING_MAX_AGE_MS = 10 * 60_000;
const RECEIVED_KEEP_MS = 24 * 60 * 60_000;
const DUPLICATE_KEY = "23505";

export interface WaitingMessage {
  id: number;
  text: string;
}

export interface InboxStore {
  /** False when this message was already received, e.g. WhatsApp sent it again. */
  markReceived: (messageId: string) => Promise<boolean>;
  add: (phoneNumber: string, text: string) => Promise<number>;
  /** Unanswered messages, oldest first. */
  list: (phoneNumber: string) => Promise<WaitingMessage[]>;
  removeUpTo: (phoneNumber: string, id: number) => Promise<void>;
  /** Returns a function that releases the lock, or null when another request holds it. */
  lock: (phoneNumber: string) => Promise<(() => Promise<void>) | null>;
}

function hash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function throwIfFailed(error: { message: string } | null, action: string): void {
  if (error) throw new Error(`Supabase inbox ${action} failed: ${error.message}`);
}

export const supabaseInboxStore: InboxStore = {
  async markReceived(messageId) {
    const marks = () => getSupabaseClient().from("disruption_alerts");
    const [inserted] = await Promise.all([
      marks().insert({ id: `msg:${hash(messageId)}`, sent_at: new Date().toISOString() }),
      marks()
        .delete()
        .like("id", "msg:%")
        .lt("sent_at", new Date(Date.now() - RECEIVED_KEEP_MS).toISOString()),
    ]);
    if (inserted.error?.code === DUPLICATE_KEY) return false;
    throwIfFailed(inserted.error, "receive");
    return true;
  },

  async add(phoneNumber, text) {
    const { data, error } = await getSupabaseClient()
      .from("session_messages")
      .insert({
        phone_number: `inbox:${phoneNumber}`,
        role: "user",
        agent: "search_agent",
        content: text,
      })
      .select("id")
      .single<{ id: number }>();
    throwIfFailed(error, "save");
    return data!.id;
  },

  async list(phoneNumber) {
    const { data, error } = await getSupabaseClient()
      .from("session_messages")
      .select("id, content, created_at")
      .eq("phone_number", `inbox:${phoneNumber}`)
      .order("id", { ascending: true });
    throwIfFailed(error, "lookup");
    return (data ?? [])
      .filter((row) => Date.now() - Date.parse(row.created_at) < WAITING_MAX_AGE_MS)
      .map((row) => ({ id: row.id, text: row.content }));
  },

  async removeUpTo(phoneNumber, id) {
    const { error } = await getSupabaseClient()
      .from("session_messages")
      .delete()
      .eq("phone_number", `inbox:${phoneNumber}`)
      .lte("id", id);
    throwIfFailed(error, "delete");
  },

  async lock(phoneNumber) {
    const marks = () => getSupabaseClient().from("disruption_alerts");
    const id = `busy:${hash(phoneNumber)}`;
    const sent_at = new Date().toISOString();
    const release = async () => {
      const { error } = await marks().delete().eq("id", id).eq("sent_at", sent_at);
      throwIfFailed(error, "unlock");
    };

    const inserted = await marks().insert({ id, sent_at });
    if (!inserted.error) return release;
    if (inserted.error.code !== DUPLICATE_KEY) throwIfFailed(inserted.error, "lock");

    // Take over a lock whose request was stopped before it could release it
    const { data, error } = await marks()
      .update({ sent_at })
      .eq("id", id)
      .lt("sent_at", new Date(Date.now() - LOCK_STALE_MS).toISOString())
      .select("id");
    throwIfFailed(error, "lock");
    return data?.length === 1 ? release : null;
  },
};

/** Keeps waiting messages in this process only. Used by tests. */
export function createMemoryInboxStore(): InboxStore {
  const received = new Set<string>();
  const locked = new Set<string>();
  const waiting = new Map<string, WaitingMessage[]>();
  let lastId = 0;
  return {
    markReceived: async (messageId) => {
      if (received.has(messageId)) return false;
      received.add(messageId);
      return true;
    },
    add: async (phoneNumber, text) => {
      const id = ++lastId;
      waiting.set(phoneNumber, [...(waiting.get(phoneNumber) ?? []), { id, text }]);
      return id;
    },
    list: async (phoneNumber) => waiting.get(phoneNumber) ?? [],
    removeUpTo: async (phoneNumber, id) => {
      waiting.set(phoneNumber, (waiting.get(phoneNumber) ?? []).filter((m) => m.id > id));
    },
    lock: async (phoneNumber) => {
      if (locked.has(phoneNumber)) return null;
      locked.add(phoneNumber);
      return async () => void locked.delete(phoneNumber);
    },
  };
}

/** Joins the waiting messages. Anything sent before "reset" no longer matters. */
export function combineMessages(texts: string[]): string {
  if (texts.some(isResetMessage)) return "reset";
  return [...new Set(texts)].join("\n");
}

export interface MessageInbox {
  markReceived: (messageId: string) => Promise<boolean>;
  /**
   * Answers a message together with others sent around the same time. `answer` must also
   * send the reply, and return false when it gave up because a newer message arrived.
   */
  answerOnce: (
    phoneNumber: string,
    text: string,
    answer: (combined: string, isOutdated: () => Promise<boolean>) => Promise<boolean>
  ) => Promise<void>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function warn(err: unknown): void {
  console.warn(`[MessageInbox] ${err instanceof Error ? err.message : String(err)}`);
}

export function createMessageInbox(
  store: InboxStore = supabaseInboxStore,
  quietMs: number = QUIET_MS,
  lockPollMs: number = LOCK_POLL_MS
): MessageInbox {
  return {
    async markReceived(messageId) {
      try {
        return await store.markReceived(messageId);
      } catch (err) {
        warn(err);
        return true; // A possible repeat is better than no reply
      }
    },

    async answerOnce(phoneNumber, text, answer) {
      let id: number;
      try {
        id = await store.add(phoneNumber, text);
      } catch (err) {
        warn(err);
        await answer(text, async () => false);
        return;
      }

      const list = () =>
        store.list(phoneNumber).catch((err): WaitingMessage[] => {
          warn(err);
          return [{ id, text }];
        });
      const isOutdated = async () => (await list()).some((message) => message.id > id);

      await sleep(quietMs);

      // One reply at a time per traveler, so a message sent while the bot is still answering
      // waits for that turn to finish
      let release: (() => Promise<void>) | null = null;
      const giveUpAt = Date.now() + LOCK_WAIT_MS;
      for (;;) {
        if (await isOutdated()) return; // The newer message's request answers both
        try {
          release = await store.lock(phoneNumber);
        } catch (err) {
          warn(err);
          break;
        }
        if (release || Date.now() >= giveUpAt) break;
        await sleep(lockPollMs);
      }

      let answered = true;
      try {
        const waiting = await list();
        if (waiting.some((message) => message.id > id)) {
          answered = false;
          return;
        }
        const texts = waiting.map((message) => message.text);
        answered = await answer(combineMessages(texts.length > 0 ? texts : [text]), isOutdated);
      } finally {
        if (answered) await store.removeUpTo(phoneNumber, id).catch(warn);
        await release?.().catch(warn);
      }
    },
  };
}
