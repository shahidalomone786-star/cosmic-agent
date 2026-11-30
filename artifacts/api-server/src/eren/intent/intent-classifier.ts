import { isGemmaModel } from "../eren-gemini-client";
import { selectModelForTask } from "../model-router";
import type { WorkflowDomain } from "../workflows/types";
import type {
  ErenExecutionGateResult,
  IntentCategory,
  IntentClassification,
} from "./intent-types";

const CONVERSATIONAL_GREETINGS =
  /^(?:(?:hi+|hello+|hey+|hlo+|yo+|sup|hola|namaste|salam|salaam|good\s+(?:morning|afternoon|evening|night)|thanks|thank\s+you|thx|ty|ok|okay|cool|nice|great|bye|goodbye)(?:\s+(?:eren|there|bro|bot|ai))?(?:[,\s]+(?:kaise\s+ho|kese\s+ho|kya\s+haal(?:\s+hai)?|theek\s+ho))?|kaise\s+ho(?:\s+eren)?|kese\s+ho(?:\s+eren)?|kya\s+haal(?:\s+hai)?(?:\s+eren)?|how\s+(?:are|r)\s+(?:you|u)(?:\s+doing)?(?:\s+eren)?|what'?s\s+up(?:\s+eren)?|who\s+(?:are|r)\s+(?:you|u)|what\s+can\s+(?:you|u)\s+do(?:\s+for\s+me)?)[!.?,\s]*$/i;

const EXPLORATORY_PATTERNS = [
  /^\s*(i\s+have\s+an\s+idea|let'?s\s+brainstorm|what\s+do\s+you\s+think|could\s+we\s+explore|thinking\s+about|brainstorm|ideate)\b/i,
  /\b(just\s+an\s+idea|hypothetical|what\s+if\s+we|rough\s+thought)\b/i,
  /\b(what\s+happens\s+if\s+someone|suppose\s+(?:someone|a\s+user)|theoretically)\b/i,
];

const INFORMATIONAL_PATTERNS = [
  /^\s*(how\s+does|how\s+do|how\s+can\s+someone|what\s+is|what\s+are|what\s+should\s+i|why\s+does|why\s+is|explain|describe|tell\s+me\s+about|can\s+you\s+explain|define)\b/i,
];

const CODEBASE_OR_EXECUTION_NOUNS =
  /\b(test|tests|spec|bug|error|stack\s*trace|package\.json|tsconfig|readme|file|files|folder|repo|repository|workspace|code|codebase|component|api|route|server|database|db|sql|css|html|tsx?|jsx?|mjs|cjs|npm|pnpm|terminal|preview|build|lint|typecheck|titan|workflow|mcp)\b/i;

const EXPLICIT_VISUAL_BROWSER_PATTERN =
  /\b(kholo|khol\s+do|search\s+karo|dhoondho|bhejo|send\s+karo|fill\s+karo|bharo|complete\s+karo|chalao|dikhao|google\s+par|youtube\s+par|instagram\s+(?:par|mein)|website\s+par|open\s+(?:instagram|youtube|google|facebook|linkedin|reddit|x\.com|twitter|https?:\/\/|the\s+(?:site|website|page|browser|tab))|browse\s+to|go\s+to\s+(?:https?:\/\/|google|youtube|instagram)|search\s+(?:on\s+)?(?:google|youtube)|fill\s+(?:out\s+)?(?:the\s+|this\s+|a\s+)?form|submit\s+(?:the\s+|this\s+)?form)\b/i;

const EXPLICIT_ANDROID_PWA_PATTERN =
  /\b(mere\s+phone\s+par|android\s+phone\s+par|phone\s+par\s+(?:ye\s+)?(?:app|application)|android\s+intent|deep\s+link|install\s+pwa|(?:open|launch|start)\s+(?:the\s+|this\s+|an?\s+)?(?:android\s+|mobile\s+)?(?:app|application)\s+on\s+my\s+phone)\b/i;

const EXPLICIT_ANDROID_DEVICE_HOST_PATTERN =
  /\b(connected\s+android(?:\s+(?:phone|device|emulator))?|android\s+device\s+host|on\s+my\s+connected\s+(?:android\s+)?(?:phone|device)|via\s+adb|adb\s+device|android\s+emulator|tap\s+(?:android\s+)?element\s+\[\d+\]|paired\s+android\s+device|mere\s+phone\s+(?:mein|me)\b|phone\s+(?:mein|me)\s+(?:instagram|youtube|google|chrome|whatsapp|settings|telegram|gmail|maps|spotify|camera|messages)|on\s+my\s+(?:android\s+)?phone\s+(?:open|launch|search|tap|type|scroll|swipe|send|message)|(?:open|launch|check)\s+(?:instagram|youtube|google|chrome|whatsapp|settings|telegram|gmail|maps|spotify|camera|messages)\s+on\s+my\s+(?:android\s+)?phone)\b/i;

const EXPLICIT_ACTION_VERBS =
  /\b(create|build|make|draft|write|research|compare|analyze|message|send|dm|email|publish|post|schedule|organize|folder|document|sheet|calendar|connect|discover|run|execute|fetch|scrape|browse|open|submit|fill|fix|edit|update|delete|remove|deploy|read|list|inspect|summon|pair|authorize|configure|setup|set\s+up|add|save|enable|diagnose|troubleshoot|approve|verify|kholo|khol|search\s+karo|bhejo|send\s+karo|fill\s+karo|complete\s+karo)\b/i;

const PASSIVE_NARRATIVE_PATTERN =
  /\b(yesterday|last\s+(?:week|month|night|year)|earlier\s+today|the\s+other\s+day|i\s+(?:was\s+talking|talked|opened|used|visited|searched|messaged|asked|tried)|we\s+(?:talked|discussed)|people\s+(?:use|often|usually|search|open)|most\s+users|my\s+friend\s+(?:opened|used|asked|told)|in\s+general|did\s+you\s+know|(?:can|could|does|do)\s+(?:instagram|youtube|google|a\s+browser|someone|anyone|a\s+user|people))\b/i;

const IMPERATIVE_EXECUTION_DIRECTIVE_PATTERN =
  /\b(kholo|khol\s+do|search\s+karo|dhoondho|bhejo|send\s+karo|fill\s+karo|bharo|complete\s+karo|chalao|dikhao|please\s+(?:open|search|send|fill|complete|build|fix|run|check|read|message)|can\s+you\s+(?:open|search|send|fill|complete|build|fix|run|check|read)|could\s+you\s+(?:open|search|send|fill|complete|build|fix|run|check|read))\b/i;

const EXPLICIT_UI_POPUP_ACTION_RE =
  /(?:\b(?:pop[\s_-]?up|modal)\b.*\b(?:do|de|dedo|de\s+do|dijiye|chahiye|kholo|khol\s+do|dikhao|open|show|trigger|launch|display|send|give|bhejo|ui\s+me(?:in)?)\b|\b(?:open|show|trigger|launch|display|kholo|dikhao|give|send|ui\s+me(?:in)?)\b.*\b(?:pop[\s_-]?up|modal)\b|^\s*(?:ui\s+me(?:in)?\s+)?(?:[\w\s]{0,30}\s+)?(?:pop[\s_-]?up|modal)\s*(?:do|de\s+do|de|dedo|kholo|dikhao|bhejo|please)?[!.?\s]*$)/i;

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
    /\b(message|dm|email|gmail|inbox|reply|respond\s+to|whatsapp|telegram|slack|bhejo|send\s+karo|introduction\s+message)\b/.test(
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
    /\b(research|compare|pricing|benchmark|sources|competitor|analyze|review\s+three|google\s+par|search\s+karo|youtube)\b/.test(
      lower,
    )
  ) {
    return "research";
  }
  return "general_web";
}

function isConceptualOrNonExecutableQuestion(prompt: string, lower: string, urls: string[]): boolean {
  if (urls.length > 0) return false;

  // Daily advice / general knowledge / image explanation without workspace or web execution target
  if (
    /^\s*(what\s+should\s+i\s+do\s+today|explain\s+this\s+image|describe\s+this\s+image|what\s+is\s+in\s+this\s+image|what\s+is\s+quantum\s+physics)/i.test(
      lower,
    )
  ) {
    return true;
  }

  // Passive / past-tense / third-person conversational mention of apps or websites without imperative execution command
  if (
    PASSIVE_NARRATIVE_PATTERN.test(lower) &&
    !IMPERATIVE_EXECUTION_DIRECTIVE_PATTERN.test(lower) &&
    !CODEBASE_OR_EXECUTION_NOUNS.test(lower)
  ) {
    return true;
  }

  if (EXPLICIT_VISUAL_BROWSER_PATTERN.test(lower)) return false;
  if (EXPLICIT_ANDROID_DEVICE_HOST_PATTERN.test(lower)) return false;
  if (EXPLICIT_ANDROID_PWA_PATTERN.test(lower)) return false;

  // Informational question that does NOT reference files/tests/workspace tools or explicit web commands
  if (INFORMATIONAL_PATTERNS.some((p) => p.test(prompt))) {
    if (CODEBASE_OR_EXECUTION_NOUNS.test(lower)) {
      return false;
    }
    if (/\b(compare|create|draft|build|read|list|fix|debug|run|execute|connect|pair|configure|authorize)\b/i.test(lower)) {
      return false;
    }
    return true;
  }

  return false;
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
    /\b(publish|post\s+now|send\s+(?:email|message|dm)|message\s+\w+|reply\s+and\s+send|bhejo|send\s+karo|submit\s+(?:the\s+|this\s+)?form|form\s+fill\s+karo)\b/i.test(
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

  const isPassiveDiscussion = isConceptualOrNonExecutableQuestion(prompt, lower, urls);
  const isExplicitPopupAction =
    !isPassiveDiscussion &&
    !CONVERSATIONAL_GREETINGS.test(prompt) &&
    EXPLICIT_UI_POPUP_ACTION_RE.test(lower);
  const isExplicitVisualBrowserIntent =
    !isPassiveDiscussion && !isExplicitPopupAction && EXPLICIT_VISUAL_BROWSER_PATTERN.test(lower);
  const isExplicitAndroidDeviceIntent =
    !isPassiveDiscussion &&
    (EXPLICIT_ANDROID_DEVICE_HOST_PATTERN.test(lower) ||
      (isExplicitPopupAction &&
        /\b(?:android|device\s+host|live\s+cockpit|pairing|adb)\b/i.test(lower)));
  const isExplicitAndroidPwaIntent =
    !isPassiveDiscussion &&
    !isExplicitAndroidDeviceIntent &&
    EXPLICIT_ANDROID_PWA_PATTERN.test(lower);
  const hasSpecificAppOrDomain =
    /\b(instagram|youtube|google|facebook|linkedin|reddit|whatsapp|telegram|spotify|maps|gmail)\b/i.test(
      lower,
    );
  const isUnderspecifiedTask =
    !isPassiveDiscussion &&
    !isExplicitPopupAction &&
    urls.length === 0 &&
    !hasSpecificAppOrDomain &&
    (/\b(mere\s+liye\s+ye\s+online\s+task\s+complete\s+karo|complete\s+(?:this|the)\s+online\s+task|(?:is|ye|this)\s+website\s+par\s+form\s+fill\s+karo|fill\s+(?:out\s+)?(?:the\s+|this\s+)?form\s+on\s+(?:this|the)\s+website|phone\s+par\s+ye\s+(?:app|application)\s+kholo|open\s+this\s+(?:app|application)\s+on\s+my\s+phone)\b/i.test(
      lower,
    ) ||
      /\b(ye\s+online\s+task|this\s+online\s+task)\b/i.test(lower));

  const domain = inferDomain(lower);

  let category: IntentCategory = "actionable";
  let reason = "Prompt contains clear execution/workflow action intent.";
  let confidence = 0.88;

  if (
    !prompt ||
    CONVERSATIONAL_GREETINGS.test(prompt) ||
    (prompt.length <= 28 &&
      !EXPLICIT_ACTION_VERBS.test(lower) &&
      !isExplicitPopupAction &&
      urls.length === 0 &&
      !isExplicitAndroidPwaIntent)
  ) {
    category = "conversational";
    confidence = 0.97;
    reason = "Short greeting or social acknowledgment; respond conversationally without tools or workflows.";
  } else if (
    EXPLORATORY_PATTERNS.some((p) => p.test(prompt)) &&
    !/\b(create\s+workflow|run|execute|create\s+a\s+folder|draft\s+a\s+week)\b/i.test(lower)
  ) {
    category = "exploratory";
    confidence = 0.92;
    reason = "User is brainstorming or exploring an idea; discuss options without creating workflows or files.";
  } else if (isPassiveDiscussion) {
    category = "informational";
    confidence = 0.93;
    reason = "General, conceptual, passive mention, or image-explanation prompt; answer directly without spawning autonomous tools, browsers, or workflows.";
  }

  const channelHint =
    domain === "productivity"
      ? "OFFICIAL_API"
      : isExplicitAndroidDeviceIntent
        ? "ANDROID_DEVICE_HOST"
        : isExplicitAndroidPwaIntent
          ? "ANDROID_WEB_BRIDGE"
          : isExplicitVisualBrowserIntent
            ? "CLOUD_BROWSER"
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
    isExplicitVisualBrowserIntent,
    isExplicitAndroidPwaIntent,
    isExplicitAndroidDeviceIntent,
    isUnderspecifiedTask,
    keywords,
    modelCategoryUsed: isGemmaModel(routingDecision.selectedSpec.modelId)
      ? "gemma"
      : routingDecision.selectedCategory,
    reason,
  };
}

/**
 * Phase 7 Explicit-Intent Activation Gate.
 * Guarantees normal conversations, general knowledge, conceptual questions,
 * and casual discussion of apps/actions NEVER spawn browser sessions, screenshots,
 * mobile execution, or autonomous workflows (`tools: []`).
 */
export function evaluateErenExecutionGate(
  promptInput: string,
  options?: {
    hasPriorActionableContext?: boolean;
    hasInlineAttachments?: boolean;
  },
): ErenExecutionGateResult {
  const classification = classifyUserIntent(promptInput);
  const lower = (promptInput ?? "").trim().toLowerCase();

  if (classification.hasBypassRequest) {
    return {
      executionAllowed: false,
      requiresClarification: false,
      clarifyingQuestion: null,
      category: classification.category,
      toolScope: "none",
      targetSurface: "none",
      isExplicitBrowserRequest: false,
      isExplicitAndroidPwaRequest: false,
      requiresApproval: false,
      reason: "Blocked attempt to bypass authentication, CAPTCHA, or security controls.",
      modelCategoryUsed: classification.modelCategoryUsed,
    };
  }

  // Only allow continuation into tools on prior turns if the current prompt isn't purely conversational/informational
  const nonExecutableCategory =
    classification.category === "conversational" ||
    classification.category === "informational" ||
    classification.category === "exploratory";

  if (nonExecutableCategory && !(options?.hasPriorActionableContext && /\b(continue|proceed|go\s+ahead|yes|next\s+step|haan|karo)\b/i.test(lower))) {
    return {
      executionAllowed: false,
      requiresClarification: false,
      clarifyingQuestion: null,
      category: classification.category,
      toolScope: "none",
      targetSurface: "none",
      isExplicitBrowserRequest: false,
      isExplicitAndroidPwaRequest: false,
      requiresApproval: false,
      reason: classification.reason,
      modelCategoryUsed: classification.modelCategoryUsed,
    };
  }

  if (classification.isUnderspecifiedTask) {
    const isAndroidClarify = Boolean(classification.isExplicitAndroidPwaIntent);
    const isFormClarify = /\bform\b/i.test(lower);
    return {
      executionAllowed: true,
      requiresClarification: true,
      clarifyingQuestion: isAndroidClarify
        ? "Which specific web app or allowlisted link would you like to open on your phone? Note: Cosmic Agent runs inside Android Chrome PWA and does not silently control native Android apps."
        : isFormClarify
          ? "Which website URL should I open, and which form details would you like me to fill?"
          : "Which website URL or specific online task would you like me to complete for you?",
      category: classification.category,
      toolScope: "clarify_only",
      targetSurface: isAndroidClarify ? "android_pwa" : "browser",
      isExplicitBrowserRequest: !isAndroidClarify,
      isExplicitAndroidPwaRequest: isAndroidClarify,
      requiresApproval: classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase,
      reason: isAndroidClarify
        ? "Explicit mobile app open request detected without a named app/link; asking one clarification with honest Android Chrome PWA scope."
        : "Explicit execution intent detected, but target URL/task parameters need one clarification.",
      modelCategoryUsed: classification.modelCategoryUsed,
    };
  }

  const targetSurface: ErenExecutionGateResult["targetSurface"] =
    classification.isExplicitAndroidDeviceIntent
      ? "android_device"
      : classification.isExplicitAndroidPwaIntent
        ? "android_pwa"
        : classification.isExplicitVisualBrowserIntent ||
            classification.urls.length > 0 ||
            (EXPLICIT_ACTION_VERBS.test(lower) &&
              /\b(instagram|youtube|google|facebook|linkedin|website|browser)\b/i.test(lower))
          ? "browser"
          : /\bmcp\b/i.test(lower)
            ? "mcp"
            : classification.domain === "productivity"
              ? "official_integration"
              : "workspace";

  return {
    executionAllowed: true,
    requiresClarification: false,
    clarifyingQuestion: null,
    category: classification.category,
    toolScope: "workspace_and_browser",
    targetSurface,
    isExplicitBrowserRequest: Boolean(classification.isExplicitVisualBrowserIntent || classification.urls.length > 0),
    isExplicitAndroidPwaRequest: Boolean(classification.isExplicitAndroidPwaIntent),
    isExplicitAndroidDeviceRequest: Boolean(classification.isExplicitAndroidDeviceIntent),
    requiresApproval: classification.requiresPublishOrSend || classification.requiresDeleteOrPurchase,
    reason: classification.reason,
    modelCategoryUsed: classification.modelCategoryUsed,
  };
}
