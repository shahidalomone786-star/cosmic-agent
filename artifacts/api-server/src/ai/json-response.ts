export class JsonResponseParseError extends Error {
  readonly snippet: string;

  constructor(message: string, content: string) {
    const normalized = content.replace(/^\uFEFF/, "").trim();
    const bounded = normalized.length > 800 ? `${normalized.slice(0, 800)}…` : normalized;
    const snippet = redactJsonDiagnostic(bounded);
    super(`${message} Received: ${JSON.stringify(snippet)}`);
    this.name = "JsonResponseParseError";
    this.snippet = snippet;
  }
}

export function redactJsonDiagnostic(value: string): string {
  return value
    .replace(/-----BEGIN[\s\S]*?-----END [^-]+-----/gi, "[redacted-private-key]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]")
    .replace(/(?:gh[pousr]|github_pat|sk-)[A-Za-z0-9._-]+/gi, "[redacted-token]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|cookie|authorization)\s*[:=]\s*["']?)[^"',\s}]+/gi, "$1[redacted]");
}

export function parseJsonResponse(content: string): unknown {
  const normalized = content.replace(/^\uFEFF/, "").trim();
  if (!normalized) throw new JsonResponseParseError("The model returned an empty response.", content);

  const direct = tryParse(normalized);
  if (direct !== undefined) return direct;

  for (let start = 0; start < normalized.length; start += 1) {
    if (normalized[start] !== "{" && normalized[start] !== "[") continue;
    const end = matchingJsonEnd(normalized, start);
    if (end < 0) continue;
    const candidate = tryParse(normalized.slice(start, end + 1));
    if (candidate !== undefined) return candidate;
  }

  throw new JsonResponseParseError("The model response did not contain valid JSON.", content);
}

function tryParse(value: string): unknown | undefined {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function matchingJsonEnd(value: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "\"") {
        inString = false;
      }
      continue;
    }
    if (character === "\"") {
      inString = true;
      continue;
    }
    if (character === "{" || character === "[") {
      stack.push(character === "{" ? "}" : "]");
      continue;
    }
    if (character !== "}" && character !== "]") continue;
    if (stack.at(-1) !== character) return -1;
    stack.pop();
    if (!stack.length) return index;
  }
  return -1;
}