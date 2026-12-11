// Read an HTTP streaming body line by line (works for both SSE "data:" streams
// and Ollama's newline-delimited JSON).
export async function* readLines(res: Response): AsyncGenerator<string> {
  const reader = res.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      yield buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
    }
  }
  if (buffer.trim()) yield buffer.trim();
}

export async function ensureOk(res: Response, provider: string): Promise<void> {
  if (res.ok) return;
  let detail = "";
  try {
    detail = await res.text();
  } catch {
    /* ignore */
  }
  if (res.status === 429) {
    const retryAfter = res.headers.get("retry-after");
    const retryHint = retryAfter
      ? ` Try again ${/^\d+$/.test(retryAfter) ? `in ${retryAfter} seconds` : `after ${retryAfter}`}.`
      : " Try again shortly.";
    throw new Error(`${provider} rate limit reached.${retryHint}`);
  }
  throw new Error(`${provider} error (HTTP ${res.status}): ${errorMessage(detail)}`);
}

// Pull the human-readable message out of a JSON error body (OpenAI/Claude use
// `{error:{message}}`; Gemini wraps that in an array). Falls back to raw text.
function errorMessage(detail: string): string {
  try {
    const body = JSON.parse(detail);
    const err = (Array.isArray(body) ? body[0] : body)?.error;
    const msg = typeof err === "string" ? err : err?.message;
    if (typeof msg === "string" && msg) return msg;
  } catch {
    /* not JSON */
  }
  return detail.slice(0, 300);
}
