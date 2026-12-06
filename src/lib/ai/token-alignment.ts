/**
 * Checks that a list of token logprobs spells out the text it came with.
 *
 * Some backends omit the first tokens, return logprobs for hidden reasoning,
 * or strip the leading space from each token. A heatmap drawn from such a list
 * would not show the text in the panel. `alignTokensToText` walks the text
 * token by token. It restores stripped whitespace, drops end-of-turn markers
 * that are not part of the text, and returns null when the tokens do not cover
 * the text.
 *
 * Safe to import from the browser and from the server.
 */

import type { TokenLogprob } from "@/types/analysis";

// <|eot_id|>, <end_of_turn>, <turn|>, </s>, <eos>
const SPECIAL_TOKEN = /^\s*<[|/]?[\w|/ -]+[|]?>\s*$/;

function walk(text: string, tokens: TokenLogprob[]): TokenLogprob[] | null {
  const aligned: TokenLogprob[] = [];
  let pos = 0;

  const push = (entry: TokenLogprob, token: string) => {
    aligned.push(
      token === entry.token
        ? entry
        : {
            ...entry,
            token,
            topAlternatives: entry.topAlternatives.filter((a) => a.token !== token),
          }
    );
    pos += token.length;
  };

  for (const entry of tokens) {
    const token = entry.token;
    if (token === "") {
      // First bytes of a character that a later token completes.
      aligned.push(entry);
      continue;
    }
    if (text.startsWith(token, pos)) {
      push(entry, token);
      continue;
    }

    const gap = /^\s*/.exec(text.slice(pos))![0];
    if (gap && text.startsWith(token, pos + gap.length)) {
      push(entry, gap + token);
      continue;
    }

    // Providers often trim the whitespace at either end of the text.
    const rest = text.slice(pos);
    if (pos === 0) {
      const trimmed = token.trimStart();
      if (trimmed === "") continue;
      if (text.startsWith(trimmed)) {
        push(entry, trimmed);
        continue;
      }
    }
    if (rest.trim() === "" && token.trim() === "") continue;
    if (rest !== "" && rest === token.trimEnd()) {
      push(entry, rest);
      continue;
    }

    if (SPECIAL_TOKEN.test(token)) continue;
    return null;
  }

  return text.slice(pos).trim() === "" ? aligned : null;
}

export function alignTokensToText(
  text: string,
  tokens: TokenLogprob[] | null | undefined
): TokenLogprob[] | null {
  if (!tokens?.length || !text.trim()) return null;
  const direct = walk(text, tokens);
  if (direct?.length) return direct;

  // Reasoning models can return logprobs for the reasoning and the answer
  // while the text holds only the answer.
  const endOfThinking = tokens.findLastIndex((t) => t.token.includes("</think>"));
  if (endOfThinking >= 0) {
    const answer = walk(text, tokens.slice(endOfThinking + 1));
    if (answer?.length) return answer;
  }
  return null;
}
