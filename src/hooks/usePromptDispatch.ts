"use client";

import { useState, useCallback } from "react";
import { useProviderSettings } from "@/context/ProviderSettingsContext";
import type { OutputProvenance, ProviderSlot } from "@/types/ai-settings";
import { generateOllamaLogprobs, type HarmonyChannel } from "@/lib/ai/ollama-browser";
import { getModelDisplayName } from "@/lib/ai/config";
import { buildSystemPrompt } from "@/lib/ai/system-prompts";
import { alignTokensToText } from "@/lib/ai/token-alignment";
import type { TokenLogprob } from "@/types/analysis";

export interface PanelOutput {
  text: string;
  provenance: OutputProvenance;
  /**
   * Logprob tokens from the same call that returned `text`. At temperature
   * above 0 a second generation gives a different text, so the Probs view
   * reads only from here and never fetches its own. Present only when the
   * tokens spell out `text`.
   */
  tokens?: TokenLogprob[];
  /** Why `tokens` is absent, for the Probs view. */
  logprobsNote?: string;
  /**
   * Tokens from a saved comparison that do not match its text (versions
   * before 2.2.31 fetched them in a second generation). Never displayed; kept so
   * that saving the comparison again does not delete them.
   */
  unmatchedTokens?: TokenLogprob[];
  /**
   * Harmony-format channels the model emitted before its visible answer
   * (`thought`, `commentary`, …). Surfaced behind a chevron in the panel
   * UI so the researcher can inspect the model's reasoning if they want
   * to, but excluded from every analytical path (heatmap, pixel map,
   * entropy curve, 3D net) so analysis describes the *visible* answer
   * only. Currently populated by the Ollama browser-direct path; other
   * providers don't expose channel-structured output through their APIs.
   */
  hiddenChannels?: HarmonyChannel[];
}

export interface PanelError {
  error: string;
  provenance: OutputProvenance;
}

export type PanelResult = PanelOutput | PanelError;

interface PanelPayload {
  error?: string;
  text?: string;
  provenance?: Record<string, unknown>;
  responseTimeMs?: number;
  tokens?: TokenLogprob[];
  logprobsNote?: string;
  hiddenChannels?: HarmonyChannel[];
}

function buildResult(panel: PanelPayload | undefined | null): PanelResult | null {
  if (!panel) return null;
  const generatedAt = (panel.provenance as { generatedAt?: string } | undefined)?.generatedAt
    || new Date().toISOString();
  const provenance = { ...(panel.provenance ?? {}), generatedAt };
  if (panel.error) {
    return { error: panel.error, provenance: { ...provenance, responseTimeMs: 0 } } as PanelResult;
  }
  return {
    text: panel.text ?? "",
    provenance: { ...provenance, responseTimeMs: panel.responseTimeMs ?? 0 },
    ...(panel.tokens?.length ? { tokens: panel.tokens } : {}),
    ...(panel.logprobsNote ? { logprobsNote: panel.logprobsNote } : {}),
    // Hidden harmony channels for the chevron UI in CompareMode.
    ...(panel.hiddenChannels?.length ? { hiddenChannels: panel.hiddenChannels } : {}),
  } as PanelResult;
}

// Ollama runs from the browser, because a deployed LLMbench cannot reach the
// user's machine. The comparison is trimmed and case-insensitive so that an
// older saved provider string still takes this route.
const isOllama = (s: ProviderSlot) =>
  typeof s?.provider === "string" && s.provider.trim().toLowerCase() === "ollama";

async function callOllama(slot: ProviderSlot, prompt: string, noMarkdown: boolean): Promise<PanelPayload> {
  const model = slot.customModelId || slot.model;
  const provenance = {
    provider: slot.provider,
    model,
    modelDisplayName: getModelDisplayName(slot.provider, model),
    temperature: slot.temperature,
    systemPrompt: slot.systemPrompt,
  };
  try {
    const out = await generateOllamaLogprobs({
      baseUrl: slot.baseUrl || "http://127.0.0.1:11434",
      model,
      prompt,
      systemPrompt: buildSystemPrompt(slot.systemPrompt || undefined, noMarkdown),
      temperature: slot.temperature,
      topK: 5,
      disableThinking: slot.disableThinking,
    });
    const tokens = alignTokensToText(out.text, out.tokens);
    return {
      text: out.text,
      responseTimeMs: out.responseTimeMs,
      provenance,
      hiddenChannels: out.hiddenChannels,
      ...(tokens
        ? { tokens }
        : {
            logprobsNote: out.tokens.length
              ? `Ollama returned token probabilities for ${model} that do not match the whole of this text, so they are not shown.`
              : `Ollama returned no token probabilities for ${model}. Older versions of Ollama do not supply them.`,
          }),
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Ollama call failed", provenance };
  }
}

export function isPanelOutput(result: PanelResult): result is PanelOutput {
  return "text" in result;
}

export interface DispatchState {
  isLoading: boolean;
  loadingA: boolean;
  loadingB: boolean;
  prompt: string | null;
  resultA: PanelResult | null;
  resultB: PanelResult | null;
  error: string | null;
  // Snapshot of the slot configuration that produced the current results.
  // Used by downstream views (e.g. logprobs fetch) so the data they
  // surface stays aligned with the displayed text even after the user
  // edits the slot selection in Settings — without this, switching from
  // Qwen → GPT-4o between the original generation and a probs click
  // would render Panel A's compare text from Qwen alongside a probs
  // distribution from GPT-4o, the two having nothing to do with each
  // other.
  executedSlots: { A: ProviderSlot; B: ProviderSlot } | null;
}

export function usePromptDispatch() {
  const { slots, noMarkdown, autoFetchLogprobs } = useProviderSettings();

  const [state, setState] = useState<DispatchState>({
    isLoading: false,
    loadingA: false,
    loadingB: false,
    prompt: null,
    resultA: null,
    resultB: null,
    error: null,
    executedSlots: null,
  });

  const dispatch = useCallback(
    async (prompt: string, temperatureOverride?: number) => {
      if (!prompt.trim()) return;

      const slotA = temperatureOverride !== undefined
        ? { ...slots.A, temperature: temperatureOverride }
        : slots.A;
      const slotB = temperatureOverride !== undefined
        ? { ...slots.B, temperature: temperatureOverride }
        : slots.B;

      setState({
        isLoading: true,
        loadingA: true,
        loadingB: true,
        prompt,
        resultA: null,
        resultB: null,
        error: null,
        // Snapshot the slot config used for this generation so any
        // follow-up view (logprobs, retry) operates on the same models.
        executedSlots: { A: slotA, B: slotB },
      });

      // Ollama slots run from the browser; the others go through
      // /api/generate, whose `panel` field skips the Ollama side.
      const aOllama = isOllama(slotA);
      const bOllama = isOllama(slotB);

      try {
        // Fan out: Ollama slots → browser-direct, others → /api/generate
        // (with the panel field set to skip the Ollama side, or "both"
        // if neither is Ollama). All in parallel via Promise.all.
        const wantServer = !aOllama || !bOllama;
        const serverPanel: "A" | "B" | "both" =
          aOllama && bOllama ? "both" /* unused */ :
          aOllama ? "B" :
          bOllama ? "A" :
          "both";

        const serverPromise: Promise<Response | null> = wantServer
          ? fetch("/api/generate", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ prompt, slotA, slotB, noMarkdown, panel: serverPanel, logprobs: autoFetchLogprobs }),
            })
          : Promise.resolve(null);

        const ollamaPromiseA = aOllama ? callOllama(slotA, prompt, noMarkdown) : Promise.resolve(null);
        const ollamaPromiseB = bOllama ? callOllama(slotB, prompt, noMarkdown) : Promise.resolve(null);

        const [serverResp, ollamaA, ollamaB] = await Promise.all([
          serverPromise, ollamaPromiseA, ollamaPromiseB,
        ]);

        let serverData: { A?: PanelPayload; B?: PanelPayload } = {};
        if (serverResp) {
          if (!serverResp.ok) {
            const errorData = await serverResp.json().catch(() => null);
            throw new Error(errorData?.error || `Server error: ${serverResp.status}`);
          }
          serverData = await serverResp.json();
        }

        // Merge: Ollama-side result wins if Ollama; otherwise take the
        // server's payload for that side.
        const panelA = aOllama ? ollamaA : serverData.A;
        const panelB = bOllama ? ollamaB : serverData.B;

        setState({
          isLoading: false,
          loadingA: false,
          loadingB: false,
          prompt,
          resultA: buildResult(panelA),
          resultB: buildResult(panelB),
          error: null,
          executedSlots: { A: slotA, B: slotB },
        });
      } catch (err) {
        setState((prev) => ({
          ...prev,
          isLoading: false,
          loadingA: false,
          loadingB: false,
          error: err instanceof Error ? err.message : "Generation failed",
        }));
      }
    },
    [slots, noMarkdown, autoFetchLogprobs]
  );

  // Re-run generation for a single panel, leaving the other panel's
  // existing result untouched. Used by the per-panel retry button when
  // one side hit a transient error (rate limit, temporary capability
  // mismatch, etc.) and the user fixes the slot in Settings before
  // retrying. Calls the same /api/generate endpoint with `panel: "A"`
  // or `panel: "B"` so only the requested slot's provider is dispatched
  // (no re-billing of the working panel). The Probs view also uses it, with
  // `logprobs: true`, to replace a text that came without probabilities.
  const retryPanel = useCallback(
    async (panel: "A" | "B", temperatureOverride?: number, logprobs: boolean = autoFetchLogprobs): Promise<boolean> => {
      setState((prev) => {
        if (!prev.prompt) return prev;
        return {
          ...prev,
          isLoading: true,
          loadingA: panel === "A" ? true : prev.loadingA,
          loadingB: panel === "B" ? true : prev.loadingB,
          // Clear the failed side's result so the loading spinner takes
          // over the panel body cleanly.
          resultA: panel === "A" ? null : prev.resultA,
          resultB: panel === "B" ? null : prev.resultB,
          error: null,
        };
      });

      // Read the prompt from current state via a state-callback pattern:
      // we already used `prev.prompt` above to trigger the loading state,
      // but for the actual dispatch we need it directly.
      const currentPrompt = (await new Promise<string | null>((resolve) => {
        setState((prev) => { resolve(prev.prompt); return prev; });
      }));
      if (!currentPrompt) return false;

      // If the panel already held a text and the new call fails, put the
      // text back and report the failure in the Probs view.
      const previous = panel === "A" ? state.resultA : state.resultB;
      const restore = (message: string): PanelResult | null =>
        previous && isPanelOutput(previous)
          ? { ...previous, logprobsNote: `Generating again failed, so the earlier text was kept. ${message}` }
          : null;

      const slotA = temperatureOverride !== undefined ? { ...slots.A, temperature: temperatureOverride } : slots.A;
      const slotB = temperatureOverride !== undefined ? { ...slots.B, temperature: temperatureOverride } : slots.B;
      const retrySlot = panel === "A" ? slotA : slotB;

      try {
        let panelData: PanelPayload | undefined;
        if (isOllama(retrySlot)) {
          panelData = await callOllama(retrySlot, currentPrompt, noMarkdown);
        } else {
          const response = await fetch("/api/generate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              prompt: currentPrompt,
              slotA,
              slotB,
              noMarkdown,
              panel,
              logprobs,
            }),
          });
          if (!response.ok) {
            const errorData = await response.json().catch(() => null);
            throw new Error(errorData?.error || `Server error: ${response.status}`);
          }
          const data = await response.json();
          panelData = panel === "A" ? data.A : data.B;
        }

        const failed = !panelData || !!panelData.error;
        const restored = failed ? restore(panelData?.error ?? "") : null;
        const next = restored ?? buildResult(panelData);

        setState((prev) => ({
          ...prev,
          isLoading: false,
          loadingA: panel === "A" ? false : prev.loadingA,
          loadingB: panel === "B" ? false : prev.loadingB,
          resultA: panel === "A" ? next : prev.resultA,
          resultB: panel === "B" ? next : prev.resultB,
          error: null,
          // The retried panel is now executing under the latest slot
          // config, even if the other panel was generated earlier under
          // different slots. Update the snapshot for the retried side
          // only — the other side's snapshot remains pinned to whatever
          // produced its current text.
          executedSlots: restored
            ? prev.executedSlots
            : prev.executedSlots
            ? {
                A: panel === "A" ? slotA : prev.executedSlots.A,
                B: panel === "B" ? slotB : prev.executedSlots.B,
              }
            : { A: slotA, B: slotB },
        }));
        return !failed;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Retry failed";
        const restored = restore(message);
        setState((prev) => ({
          ...prev,
          isLoading: false,
          loadingA: panel === "A" ? false : prev.loadingA,
          loadingB: panel === "B" ? false : prev.loadingB,
          resultA: panel === "A" && restored ? restored : prev.resultA,
          resultB: panel === "B" && restored ? restored : prev.resultB,
          error: message,
        }));
        return false;
      }
    },
    [slots, noMarkdown, autoFetchLogprobs, state.resultA, state.resultB]
  );

  const reset = useCallback(() => {
    setState({
      isLoading: false,
      loadingA: false,
      loadingB: false,
      prompt: null,
      resultA: null,
      resultB: null,
      error: null,
      executedSlots: null,
    });
  }, []);

  // Load pre-existing state (for restoring saved comparisons). Saved
  // comparisons predate the executedSlots snapshot, so we leave it null
  // — the UI treats null as "unknown" and falls back to current slots
  // for any follow-up analysis, which is the same behaviour as before.
  const loadState = useCallback(
    (prompt: string, resultA: PanelResult | null, resultB: PanelResult | null) => {
      setState({
        isLoading: false,
        loadingA: false,
        loadingB: false,
        prompt,
        resultA,
        resultB,
        error: null,
        executedSlots: null,
      });
    },
    []
  );

  return { ...state, dispatch, retryPanel, reset, loadState };
}
