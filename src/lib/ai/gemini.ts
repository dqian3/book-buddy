import type { AIProvider } from "./provider";
import { createOpenAIProvider } from "./openai";

const GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

/** Gemini exposes an OpenAI-compatible endpoint with streaming and tool calls. */
export function createGeminiProvider(cfg: { apiKey: string; model: string }): AIProvider {
  return createOpenAIProvider(
    { ...cfg, baseUrl: GEMINI_OPENAI_BASE_URL },
    { id: "gemini", label: "Gemini" }
  );
}
