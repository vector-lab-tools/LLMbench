/**
 * Text and token logprobs from one generation.
 *
 * At any temperature above 0 a second call to the same model returns a
 * different text, so logprobs fetched after the event do not describe the
 * response on screen. This module asks for both in a single call and returns
 * tokens only when they spell out the returned text. When a provider or model
 * cannot supply them, the text is still returned, with a note giving the
 * reason.
 *
 * Server-side only. Ollama has its own browser-direct equivalent in
 * ollama-browser.ts.
 */

import type { AIProvider, AIRequestConfig } from "@/types/ai-settings";
import type { TokenLogprob } from "@/types/analysis";
import { PROVIDER_CONFIGS } from "./config";
import { generateAIResponse, toFriendlyError } from "./client";
import { alignTokensToText } from "./token-alignment";

export interface GenerationOptions {
  prompt: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  topK?: number;
}

export interface GenerationWithLogprobs {
  text: string;
  responseTimeMs: number;
  tokens?: TokenLogprob[];
  /** Why `tokens` is absent. */
  logprobsNote?: string;
  /** The inference provider that Hugging Face or OpenRouter sent the call to. */
  backend?: string;
}

const HF_BASE_URL = "https://router.huggingface.co/v1";

/**
 * The Hugging Face router picks a backend per call, and backends differ: some
 * return no logprobs and some omit the opening tokens. These returned tokens
 * matching the text exactly when tested in November 2026 (three calls each).
 * They are tried in order before the router's own choice. A model id that
 * already names a backend ("model:backend") is sent as typed.
 */
const HF_LOGPROB_BACKENDS: Record<string, string[]> = {
  "meta-llama/Llama-3.3-70B-Instruct": ["coreweave"],
  "google/gemma-4-31B-it": ["coreweave", "parasail", "makora", "primeintellect"],
};

const TIMEOUT_MS = 120_000;
const GOOGLE_TIMEOUT_MS = 180_000;

class HttpError extends Error {
  constructor(public status: number, body: string) {
    super(`API error ${status}: ${body}`);
  }
}

const isBusy = (err: unknown) =>
  err instanceof HttpError && (err.status === 429 || err.status === 503);

interface RawGeneration {
  text: string;
  /** Candidate readings of the token list, tried in order. */
  tokenLists: TokenLogprob[][];
  backend?: string;
}

// ---------- OpenAI-format chat completions ----------

interface RawEntry {
  token?: string;
  bytes?: number[] | null;
  logprob?: number;
}

const decodeEntry = (e: RawEntry) =>
  e.bytes?.length ? new TextDecoder().decode(new Uint8Array(e.bytes)) : e.token ?? "";

function parseChatLogprobs(
  content: Array<RawEntry & { top_logprobs?: RawEntry[] }>,
  topK: number
): TokenLogprob[][] {
  const build = (tokenOf: (e: RawEntry) => string) =>
    content.map((entry) => ({
      token: tokenOf(entry),
      logprob: entry.logprob ?? 0,
      topAlternatives: (entry.top_logprobs ?? [])
        .filter((t) => t.token !== entry.token)
        .slice(0, topK)
        .map((t) => ({ token: decodeEntry(t), logprob: t.logprob ?? 0 })),
    }));

  const lists: TokenLogprob[][] = [];
  if (content.length > 0 && content.every((e) => e.bytes)) {
    // A streaming decoder holds back the first bytes of a character that is
    // split across tokens and emits it with the token that completes it.
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    lists.push(build((e) => decoder.decode(new Uint8Array(e.bytes!), { stream: true })));
  }
  lists.push(build((e) => e.token ?? ""));
  return lists;
}

async function callChatCompletions(
  config: AIRequestConfig,
  baseUrl: string,
  model: string,
  options: GenerationOptions,
  topK: number,
  signal: AbortSignal
): Promise<RawGeneration> {
  const messages: { role: string; content: string }[] = [];
  if (options.systemPrompt) messages.push({ role: "system", content: options.systemPrompt });
  messages.push({ role: "user", content: options.prompt });

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      ...(config.provider === "openrouter"
        ? { "HTTP-Referer": "https://llm-bench.vercel.app", "X-Title": "LLMbench" }
        : {}),
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: options.temperature ?? 1.0,
      max_tokens: options.maxTokens || 4096,
      logprobs: true,
      top_logprobs: topK,
    }),
    signal,
  });
  if (!response.ok) throw new HttpError(response.status, await response.text());

  const data = await response.json();
  const choice = data.choices?.[0];
  const content = choice?.logprobs?.content;
  return {
    text: typeof choice?.message?.content === "string" ? choice.message.content : "",
    tokenLists: Array.isArray(content) ? parseChatLogprobs(content, topK) : [],
    // The body names the serving backend; the header can name an intermediary.
    backend:
      typeof data.provider === "string"
        ? data.provider
        : response.headers.get("x-inference-provider") ?? undefined,
  };
}

async function callHuggingFace(
  config: AIRequestConfig,
  options: GenerationOptions,
  topK: number,
  signal: AbortSignal
): Promise<RawGeneration> {
  for (const backend of HF_LOGPROB_BACKENDS[config.model] ?? []) {
    try {
      const result = await callChatCompletions(
        config, HF_BASE_URL, `${config.model}:${backend}`, options, topK, signal
      );
      if (result.text.trim()) return { ...result, backend: result.backend ?? backend };
    } catch (err) {
      // Not offered to this account, busy or withdrawn: try the next one.
      if (!(err instanceof HttpError)) throw err;
    }
  }
  return callChatCompletions(config, HF_BASE_URL, config.model, options, topK, signal);
}

// ---------- Google Gemini ----------

async function callGoogle(
  config: AIRequestConfig,
  options: GenerationOptions,
  topK: number,
  signal: AbortSignal
): Promise<RawGeneration> {
  const { GoogleGenerativeAI } = await import("@google/generative-ai");
  const model = new GoogleGenerativeAI(config.apiKey ?? "").getGenerativeModel({
    model: config.model,
    ...(options.systemPrompt ? { systemInstruction: options.systemPrompt } : {}),
    generationConfig: {
      temperature: options.temperature ?? 1.0,
      maxOutputTokens: options.maxTokens || 4096,
      responseLogprobs: true,
      logprobs: topK,
    } as Record<string, unknown>,
  });

  let response;
  try {
    const result = await model.generateContent(
      { contents: [{ role: "user", parts: [{ text: options.prompt }] }] },
      { signal }
    );
    response = result.response;
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status) throw new HttpError(status, (err as Error).message);
    throw err;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const logprobs = (response as any).candidates?.[0]?.logprobsResult;
  type Candidate = { token?: string; logProbability?: number };
  const chosen: Candidate[] = logprobs?.chosenCandidates ?? [];
  const tokens = chosen.map((c, i) => ({
    token: c.token ?? "",
    logprob: c.logProbability ?? 0,
    topAlternatives: ((logprobs.topCandidates?.[i]?.candidates ?? []) as Candidate[])
      .filter((t) => t.token !== c.token)
      .slice(0, topK)
      .map((t) => ({ token: t.token ?? "", logprob: t.logProbability ?? 0 })),
  }));
  return { text: response.text(), tokenLists: [tokens] };
}

// ---------- Dispatch ----------

const LOGPROB_PROVIDERS = new Set<AIProvider>([
  "google", "openai", "openai-compatible", "openrouter", "huggingface",
]);

/** The reason a config can never return logprobs, or null if it might. */
export function logprobsUnsupportedReason(config: AIRequestConfig): string | null {
  if (!LOGPROB_PROVIDERS.has(config.provider)) {
    return `${PROVIDER_CONFIGS[config.provider].name} does not return token probabilities.`;
  }
  if (config.provider === "google" && config.model.includes("2.5")) {
    return `${config.model} does not return token probabilities. Use gemini-2.0-flash.`;
  }
  if (config.provider === "openai-compatible" && !config.baseUrl) {
    return "The OpenAI-compatible provider needs a base URL to return token probabilities.";
  }
  return null;
}

function missingNote(config: AIRequestConfig, result: RawGeneration): string {
  const source = result.backend
    ? `${config.model}, served by ${result.backend},`
    : config.model;
  const returnedSome = result.tokenLists.some((list) => list.length > 0);
  const problem = returnedSome
    ? `${source} returned token probabilities that do not match the whole of this text, so they are not shown.`
    : `${source} returned no token probabilities with this text.`;
  const advice =
    config.provider === "huggingface"
      ? " Hugging Face backends differ in what they return. Llama 3.3 70B and Gemma 4 31B are sent to backends that return them."
      : config.provider === "openrouter"
        ? " On OpenRouter, use an openai/* model such as openai/gpt-4o."
        : "";
  return problem + advice;
}

async function attempt(
  config: AIRequestConfig,
  options: GenerationOptions
): Promise<GenerationWithLogprobs> {
  const topK = Math.min(Math.max(options.topK ?? 5, 1), 20);
  const timeoutMs = config.provider === "google" ? GOOGLE_TIMEOUT_MS : TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startTime = Date.now();

  try {
    let result: RawGeneration;
    if (config.provider === "google") {
      result = await callGoogle(config, options, topK, controller.signal);
    } else if (config.provider === "huggingface") {
      result = await callHuggingFace(config, options, topK, controller.signal);
    } else {
      const baseUrl =
        config.provider === "openai"
          ? "https://api.openai.com/v1"
          : config.provider === "openrouter"
            ? "https://openrouter.ai/api/v1"
            : config.baseUrl!.replace(/\/+$/, "");
      result = await callChatCompletions(
        config, baseUrl, config.model, options, topK, controller.signal
      );
    }

    if (!result.text.trim()) {
      throw new Error(`${PROVIDER_CONFIGS[config.provider].name} returned an empty response.`);
    }

    let tokens: TokenLogprob[] | null = null;
    for (const list of result.tokenLists) {
      tokens = alignTokensToText(result.text, list);
      if (tokens) break;
    }
    return {
      text: result.text,
      responseTimeMs: Date.now() - startTime,
      backend: result.backend,
      ...(tokens ? { tokens } : { logprobsNote: missingNote(config, result) }),
    };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw toFriendlyError(err, config, timeoutMs);
  } finally {
    clearTimeout(timer);
  }
}

export async function generateWithLogprobs(
  config: AIRequestConfig,
  options: GenerationOptions
): Promise<GenerationWithLogprobs> {
  const reason = logprobsUnsupportedReason(config);
  if (reason) {
    return { ...(await generateAIResponse(config, options)), logprobsNote: reason };
  }

  try {
    try {
      return await attempt(config, options);
    } catch (err) {
      if (!isBusy(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return await attempt(config, options);
    }
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    if (isBusy(err)) throw toFriendlyError(err, config, TIMEOUT_MS);
    // The request was refused. Some models and gateways reject the logprobs
    // parameters, so ask again for the text alone; if the cause was something
    // else, this call reports it.
    return {
      ...(await generateAIResponse(config, options)),
      logprobsNote: `${config.model} refused the request for token probabilities, so this text was generated without them.`,
    };
  }
}
