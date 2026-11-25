import { isGemmaModel } from "../eren-gemini-client";
import { selectModelForTask } from "../model-router";
import type { WorkflowDomain } from "../workflows/types";
import type { IntentCategory, IntentClassification } from "./intent-types";

const CONVERSATIONAL_GREETINGS =
  /^(hi|hello|hey|hlo|yo|sup|hola|namaste|good\s+(morning|afternoon|evening)|thanks|thank\s+you|ok|okay|cool|nice|great|bye|goodbye)[!.?,\s]*$/i;

const EXPLORATORY_PATTERNS = [
  /^\s*(i\s+have\s+an\s+idea|let'?s\s+brainstorm|what\s+do\s+you\s+think|could\s+we\s+explore|thinking\s+about|brainstorm|ideate)\b/i,
  /\b(just\s+an\s+idea|hypothetical|what\s+if\s+we|rough\s+thought)\b/i,
];

const INFORMATIONAL_PATTERNS = [
  /^\s*(how\s+does|how\s+do|what\s+is|what\s+are|why\s+does|why\s+is|explain|describe|tell\s+me\s+about|can\s+you\s+explain)\b/i,
];

const ACTION_VERBS =
  /\b(create|build|make|draft|write|research|compare|analyze|message|send|dm|email|publish|post|schedule|organize|folder|document|sheet|calendar|connect|discover|run|execute|fetch|scrape|browse|open|submit|fill|fix|edit|update|delete|remove|deploy)\b/i;

function extractUrls(prompt: string): string[] {
  const matches = prompt.match(/https?:\/\/[^\s<>"')]+/gi) ?? [];
  return Array.from(
    new Set(matches.map((u) => u.replace(/[.,;:!?]+$/, ""))),
  );
}

function inferDomain(lower: string): WorkflowDomain {
  if (
    /\b(instagram|caption|hashtag|content\s+calendar|reel|post|social\s+media|schedule\s+content|publish)\b/.test(
      lower,
    )
  ) {
    return "content_creation";
  }
  if (
    /\b(message|dm|email|gmail|inbox|reply|respond\s+to|whatsapp|telegram|slack)\b/.test(
      lower,
    )
  ) {
    return "communication";
  }
  if (
    /\b(google\s+drive|google\s+doc|google\s+sheet|folder|document|spreadsheet|calendar|workspace)\b/.test(
      lower,
    )
  ) {
    return "productivity";
  }
  if (
    /\b(research|compare|pricing|benchmark|sources|competitor|analyze|review\s+three)\b/.test(
      lower,
    )
  ) {
    return "research";
  }
  return "general_web";
}

export function classifyUserIntent(promptInput: string): IntentClassification {
  const prompt = (promptInput ?? "").trim();
  const lower = prompt.toLowerCase();
  const urls = extractUrls(prompt);

  const routingDecision = selectModelForTask({
    taskType: "intent_classification",
    requiresStructuredOutput: true,
    estimatedInputTokens: Math.max(64, Math.ceil(prompt.length / 3)),
  });

  const hasBypassRequest =
    /\b(bypass\s+(captcha|mfa|2fa|login|paywall)|solve\s+captcha\s+auto|circumvent|steal\s+cookie|scrape\s+private\s+account)\b/i.test(
      lower,
    );

  const requiresPublishOrSend =
    /\b(publish|post\s+now|send\s+(email|message|dm)|message\s+\w+|reply\s+and\s+send)\b/i.test(
      lower,
    ) && !/\b(without\s+publishing|do\s+not\s+publish|don't\s+publish|no\s+publishing|draft\s+only|drafts\s+only)\b/i.test(lower);

  const requiresDeleteOrPurchase =
    /\b(delete|remove\s+account|erase|purchase|buy\s+now|checkout|pay\s+\$?)\b/i.test(
      lower,
    );

  const accountTypeHint: IntentClassification["accountTypeHint"] =
    /\b(personal\s+(instagram|account)|my\s+personal)\b/i.test(lower)
      ? "personal"
      : /\b(professional|business\s+account|creator\s+account|graph\s+api)\b/i.test(lower)
        ? "professional"
        : "unknown";

  const targetsThirdPartyNativeApp =
    /\b(instagram\s+app|whatsapp|telegram|snapchat|tiktok\s+app|android\s+app|message\s+[a-z]+\s+on\s+(instagram|whatsapp|telegram))\b/i.test(
      lower,
    );

  const domain = inferDomain(lower);

  let category: IntentCategory = "actionable";
  let reason = "Prompt contains clear execution/workflow action intent.";
  let confidence = 0.88;

  if (!prompt || CONVERSATIONAL_GREETINGS.test(prompt) || (prompt.length <= 24 && !ACTION_VERBS.test(lower) && urls.length === 0)) {
    category = "conversational";
    confidence = 0.97;
    reason = "Short greeting or social acknowledgment; respond conversationally without tools or workflows.";
  } else if (EXPLORATORY_PATTERNS.some((p) => p.test(prompt)) && !/\b(create\s+workflow|run|execute|create\s+a\s+folder|draft\s+a\s+week)\b/i.test(lower)) {
    category = "exploratory";
    confidence = 0.92;
    reason = "User is brainstorming or exploring an idea; discuss options without creating workflows or files.";
  } else if (INFORMATIONAL_PATTERNS.some((p) => p.test(prompt)) && urls.length === 0 && !/\b(compare|create|draft|send|message|folder|document|run|mcp)\b/i.test(lower)) {
    category = "informational";
    confidence = 0.9;
    reason = "Informational question; answer directly without spawning autonomous workflows.";
  }

  const channelHint =
    domain === "productivity"
      ? "OFFICIAL_API"
      : targetsThirdPartyNativeApp && accountTypeHint !== "professional"
        ? "HUMAN_HANDOFF"
        : domain === "research"
          ? "CLOUD_BROWSER"
          : /\bmcp\b/i.test(lower)
            ? "MCP"
            : null;

  const keywords = Array.from(
    new Set(
      lower
        .replace(/[^a-z0-9\s_.-]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length >= 3)
        .slice(0, 20),
    ),
  );

  const isActionable = category === "actionable";

  return {
    category,
    shouldExecuteTool: isActionable && !hasBypassRequest,
    shouldCreateWorkflow: isActionable && !hasBypassRequest,
    confidence,
    domain,
    urls,
    channelHint,
    accountTypeHint,
    requiresPublishOrSend,
    requiresDeleteOrPurchase,
    hasBypassRequest,
    targetsThirdPartyNativeApp,
    keywords,
    modelCategoryUsed: isGemmaModel(routingDecision.selectedSpec.modelId)
      ? "gemma"
      : routingDecision.selectedCategory,
    reason,
  };
}
