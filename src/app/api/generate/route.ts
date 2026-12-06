/**
 * Fan-out API Route
 *
 * Receives a prompt + both provider configs, dispatches to two LLMs
 * in parallel, returns both responses with provenance metadata. Token
 * logprobs are requested in the same call as the text, so that the Probs
 * view describes the response in the panel.
 */

import { NextRequest, NextResponse } from "next/server";
import { validateAIConfig, generateAIResponse } from "@/lib/ai/client";
import { generateWithLogprobs, type GenerationWithLogprobs } from "@/lib/ai/generate-with-logprobs";
import { getModelDisplayName } from "@/lib/ai/config";
import { buildSystemPrompt } from "@/lib/ai/system-prompts";
import type { AIProvider } from "@/types/ai-settings";

interface SlotPayload {
  provider: AIProvider;
  model: string;
  apiKey: string;
  baseUrl?: string;
  customModelId?: string;
  temperature: number;
  systemPrompt: string;
}

interface GenerateRequest {
  prompt: string;
  slotA: SlotPayload;
  slotB: SlotPayload;
  noMarkdown?: boolean;
  // Optional: when retrying a single panel after a transient error
  // (e.g. rate-limit on Panel B), the client passes the panel id so the
  // route only dispatches that slot's call. Default "both" preserves
  // existing behaviour for normal submissions.
  panel?: "A" | "B" | "both";
  // Ask for token logprobs in the same call. Default true.
  logprobs?: boolean;
}

async function runSlot(slot: SlotPayload, prompt: string, noMarkdown: boolean, logprobs: boolean) {
  const model = slot.customModelId || slot.model;
  const provenance = {
    provider: slot.provider,
    model,
    modelDisplayName: getModelDisplayName(slot.provider, model),
    temperature: slot.temperature,
    systemPrompt: slot.systemPrompt,
  };
  const config = { provider: slot.provider, model, apiKey: slot.apiKey, baseUrl: slot.baseUrl };
  const options = {
    prompt,
    systemPrompt: buildSystemPrompt(slot.systemPrompt || undefined, noMarkdown),
    temperature: slot.temperature,
  };
  try {
    const { backend, ...output }: GenerationWithLogprobs = logprobs
      ? await generateWithLogprobs(config, options)
      : {
          ...(await generateAIResponse(config, options)),
          logprobsNote: "This text was generated without token probabilities, because Auto-fetch logprobs is off in Settings.",
        };
    return { ...output, provenance: { ...provenance, ...(backend ? { backend } : {}) } };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Generation failed", provenance };
  }
}

export async function POST(request: NextRequest) {
  let body: GenerateRequest;

  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 }
    );
  }

  const { prompt, slotA, slotB, noMarkdown = false, panel = "both", logprobs = true } = body;

  if (!prompt || !prompt.trim()) {
    return NextResponse.json(
      { error: "Prompt is required" },
      { status: 400 }
    );
  }

  // Build request configs
  const configA = {
    provider: slotA.provider,
    model: slotA.customModelId || slotA.model,
    apiKey: slotA.apiKey,
    baseUrl: slotA.baseUrl,
  };

  const configB = {
    provider: slotB.provider,
    model: slotB.customModelId || slotB.model,
    apiKey: slotB.apiKey,
    baseUrl: slotB.baseUrl,
  };

  // Validate both configs
  const validationA = validateAIConfig(configA);
  const validationB = validateAIConfig(configB);

  if (!validationA.valid && !validationB.valid) {
    return NextResponse.json(
      {
        error: "Both providers are misconfigured",
        details: { A: validationA.error, B: validationB.error },
      },
      { status: 400 }
    );
  }

  const now = new Date().toISOString();

  // When `panel` is "A" or "B", call only that slot's provider — used by
  // the per-panel retry button to retry a single failing slot without
  // re-running (and re-billing) the working one. "both" keeps the
  // original fan-out behaviour for normal submissions.
  const wantA = panel !== "B";
  const wantB = panel !== "A";

  // Ollama slots should never reach this route — the client routes
  // them through the browser-direct path (src/lib/ai/ollama-browser.ts)
  // because the Vercel server can't reach the user's local Ollama
  // (it'd try its own localhost). Surface a clear routing-bug error
  // instead of the generic "Cannot connect to Ollama" the AI client
  // would otherwise throw — the latter falsely suggests the user's
  // Ollama is down when the real fault is on our side.
  const isOllamaProvider = (p: string) =>
    typeof p === "string" && p.trim().toLowerCase() === "ollama";
  if (wantA && isOllamaProvider(slotA.provider as string)) {
    return NextResponse.json(
      {
        error:
          "Routing bug: Ollama slot reached the server route. Ollama runs " +
          "directly from the browser; the client should have bypassed " +
          "/api/generate for this panel. Please reload the page; if the " +
          "issue persists, this is a bug in LLMbench's routing layer.",
      },
      { status: 400 }
    );
  }
  if (wantB && isOllamaProvider(slotB.provider as string)) {
    return NextResponse.json(
      {
        error:
          "Routing bug: Ollama slot reached the server route. Ollama runs " +
          "directly from the browser; the client should have bypassed " +
          "/api/generate for this panel. Please reload the page; if the " +
          "issue persists, this is a bug in LLMbench's routing layer.",
      },
      { status: 400 }
    );
  }

  const [A, B] = await Promise.all([
    wantA ? runSlot(slotA, prompt, noMarkdown, logprobs) : undefined,
    wantB ? runSlot(slotB, prompt, noMarkdown, logprobs) : undefined,
  ]);

  // Panels excluded by `panel` are omitted from the payload entirely so the
  // client merges only the retried side back into state.
  return NextResponse.json({
    prompt,
    generatedAt: now,
    panel,
    ...(A ? { A } : {}),
    ...(B ? { B } : {}),
  });
}
