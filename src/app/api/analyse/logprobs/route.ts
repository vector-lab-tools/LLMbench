import { NextRequest, NextResponse } from "next/server";
import { validateAIConfig } from "@/lib/ai/client";
import { generateWithLogprobs, logprobsUnsupportedReason } from "@/lib/ai/generate-with-logprobs";
import { getModelDisplayName } from "@/lib/ai/config";
import { computeMeanEntropy, computeMaxEntropyToken } from "@/lib/metrics/text-metrics";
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

interface LogprobsRequest {
  prompt: string;
  topK?: number;
  slotA: SlotPayload;
  slotB?: SlotPayload | null;
  noMarkdown?: boolean;
}

function buildProvenance(slot: SlotPayload, responseTimeMs: number) {
  return {
    provider: slot.provider,
    model: slot.customModelId || slot.model,
    modelDisplayName: getModelDisplayName(slot.provider, slot.customModelId || slot.model),
    temperature: slot.temperature,
    systemPrompt: slot.systemPrompt,
    responseTimeMs,
    generatedAt: new Date().toISOString(),
  };
}

async function runSlotLogprobs(slot: SlotPayload, prompt: string, topK: number, noMarkdown = false) {
  const config = {
    provider: slot.provider,
    model: slot.customModelId || slot.model,
    apiKey: slot.apiKey,
    baseUrl: slot.baseUrl,
  };
  const validation = validateAIConfig(config);
  const problem = validation.valid ? logprobsUnsupportedReason(config) : validation.error!;
  if (problem) return { error: problem, provenance: buildProvenance(slot, 0) };

  const startTime = Date.now();
  try {
    const { text, tokens, logprobsNote, responseTimeMs, backend } = await generateWithLogprobs(config, {
      prompt,
      systemPrompt: buildSystemPrompt(slot.systemPrompt || undefined, noMarkdown),
      temperature: slot.temperature,
      topK,
    });
    const provenance = { ...buildProvenance(slot, responseTimeMs), ...(backend ? { backend } : {}) };
    if (!tokens) {
      return { error: logprobsNote ?? "No token probabilities were returned.", provenance };
    }
    return {
      text,
      provenance,
      tokens,
      meanEntropy: computeMeanEntropy(tokens),
      maxEntropyToken: computeMaxEntropyToken(tokens),
    };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : "Logprobs generation failed",
      provenance: buildProvenance(slot, Date.now() - startTime),
    };
  }
}

export async function POST(request: NextRequest) {
  let body: LogprobsRequest;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const { prompt, topK, slotA, slotB, noMarkdown = false } = body;
  if (!prompt?.trim()) {
    return NextResponse.json({ error: "Prompt is required" }, { status: 400 });
  }

  const k = Math.min(Math.max(topK || 5, 1), 20);

  const promises = [runSlotLogprobs(slotA, prompt, k, noMarkdown)];
  if (slotB) {
    promises.push(runSlotLogprobs(slotB, prompt, k, noMarkdown));
  }

  const [resultA, resultB] = await Promise.all(promises);

  return NextResponse.json({
    prompt,
    topK: k,
    A: resultA,
    B: resultB || null,
  });
}
