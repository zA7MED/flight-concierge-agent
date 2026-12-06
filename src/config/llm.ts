// src/config/llm.ts
import {
  OpenAIChatCompletionsModel,
  setTracingDisabled,
} from "@openai/agents";
import OpenAI from "openai";

export const GEMINI_OPENAI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai/";

const DEFAULT_PRIMARY_MODEL = "gemini-3.8-flash";
const DEFAULT_FALLBACK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
];
const DEFAULT_LLM_TIMEOUT_MS = 15_000;
const DEFAULT_LLM_MAX_RETRIES = 0;

let cachedClient: OpenAI | null = null;
const cachedModels = new Map<string, OpenAIChatCompletionsModel>();

function getOpenAICompatibleClient(): OpenAI {
  if (cachedClient) {
    return cachedClient;
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "Missing GEMINI_API_KEY in environment. Add your Google AI Studio key in .env."
    );
  }

  const baseURL = process.env.GEMINI_BASE_URL?.trim() || GEMINI_OPENAI_BASE_URL;
  const timeoutMs = Number(process.env.GEMINI_TIMEOUT_MS) || DEFAULT_LLM_TIMEOUT_MS;
  const maxRetriesEnv = process.env.GEMINI_MAX_RETRIES?.trim();
  const maxRetries =
    maxRetriesEnv !== undefined && maxRetriesEnv !== ""
      ? Number(maxRetriesEnv)
      : DEFAULT_LLM_MAX_RETRIES;

  setTracingDisabled(true);

  cachedClient = new OpenAI({
    apiKey,
    baseURL,
    timeout: timeoutMs,
    maxRetries: Number.isFinite(maxRetries) ? maxRetries : DEFAULT_LLM_MAX_RETRIES,
  });
  return cachedClient;
}

/**
 * Returns the ordered list of Gemini model names to try (primary + deduplicated fallbacks).
 */
export function getGeminiModelCandidates(): string[] {
  const primary = process.env.GEMINI_MODEL?.trim() || DEFAULT_PRIMARY_MODEL;
  const envFallbacks = (process.env.GEMINI_FALLBACK_MODELS ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

  const candidates = [
    primary,
    ...(envFallbacks.length > 0 ? envFallbacks : DEFAULT_FALLBACK_MODELS),
  ];

  return [...new Set(candidates)];
}

/**
 * Returns a shared OpenAIChatCompletionsModel backed by Google Gemini's
 * OpenAI-compatible endpoint. Disables OpenAI trace export because we authenticate
 * with GEMINI_API_KEY rather than an OpenAI key.
 */
export function getGeminiModel(modelOverride?: string): OpenAIChatCompletionsModel {
  const modelName =
    modelOverride?.trim() ||
    process.env.GEMINI_MODEL?.trim() ||
    DEFAULT_PRIMARY_MODEL;

  const existing = cachedModels.get(modelName);
  if (existing) {
    return existing;
  }

  const model = new OpenAIChatCompletionsModel(
    getOpenAICompatibleClient(),
    modelName
  );
  cachedModels.set(modelName, model);
  return model;
}
