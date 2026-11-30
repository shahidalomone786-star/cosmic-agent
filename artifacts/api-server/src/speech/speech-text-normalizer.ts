import type { SpeechChunkMeta, SpeechLanguageId } from "./speech-types";

const DEVANAGARI_RE = /[\u0900-\u0963\u0966-\u097F]/;
const BENGALI_ASSAMESE_RE = /[\u0980-\u09FF]/;
const ASSAMESE_EXCLUSIVE_RE = /[\u09F0\u09F1]/; // ৰ (U+09F0), ৱ (U+09F1)
const ASSAMESE_LEXICAL_RE =
  /(?:আছে|নহয়|মই|আপুনি|কৰিছে|হৈছে|আৰু|বাবে|তেওঁ|নেকি|কেনেকুৱা|ধন্যবাদ)/u;
const ROMAN_HINDI_MARKER_RE =
  /\b(?:kya|hai|hain|nahi|nahin|mein|main|aur|karna|karo|bhai|aap|hum|tum|bahut|bohut|acha|achha|accha|samajh|theek|thik|kaise|chahiye|jaldi|yeh|ye|woh|wo|bhi|sab|ko|ka|ki|ke|se|par|pe|mera|tera|hamara|apna|kuch|abhi|baad|pehle|wala|wali|wale|chal|raha|rahi|rahe|dekho|sunao|bolo|batao|samjhao|kar|do|de|lo|ho|gaya|gayi|gaye|hoga|hogi|honge|kyunki|lekin|agar|toh|phir|fir|sahi|galat|kaam|naam)\b/gi;

const DEVANAGARI_DIGITS: Record<string, string> = {
  "०": "0",
  "१": "1",
  "२": "2",
  "३": "3",
  "४": "4",
  "५": "5",
  "६": "6",
  "७": "7",
  "८": "8",
  "९": "9",
};

const BENGALI_ASSAMESE_DIGITS: Record<string, string> = {
  "০": "0",
  "১": "1",
  "২": "2",
  "৩": "3",
  "৪": "4",
  "৫": "5",
  "৬": "6",
  "৭": "7",
  "৮": "8",
  "৯": "9",
};

const ACRONYM_EXPANSIONS: Array<[RegExp, string]> = [
  [/\bHTTPS\b/g, "H T T P S"],
  [/\bHTTP\b/g, "H T T P"],
  [/\bAPI\b/g, "A P I"],
  [/\bAPIs\b/g, "A P Is"],
  [/\bCPU\b/g, "C P U"],
  [/\bGPU\b/g, "G P U"],
  [/\bVRAM\b/g, "V RAM"],
  [/\bTTS\b/g, "T T S"],
  [/\bASR\b/g, "A S R"],
  [/\bSSE\b/g, "S S E"],
  [/\bNDJSON\b/g, "N D JSON"],
  [/\bRTF\b/g, "R T F"],
  [/\bTTFA\b/g, "T T F A"],
  [/\bURL\b/g, "U R L"],
  [/\bURLs\b/g, "U R Ls"],
  [/\bUI\b/g, "U I"],
  [/\bCLI\b/g, "C L I"],
  [/\bRBAC\b/g, "R B A C"],
  [/\bVPS\b/g, "V P S"],
  [/\bSSH\b/g, "S S H"],
];

const MONTHS_EN = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export function stripMarkdownForSpeech(raw: string): string {
  if (!raw || typeof raw !== "string") return "";

  let text = raw.replace(/\r\n?/g, "\n");

  // Replace fenced code blocks with concise spoken notice to avoid reading raw syntax/tokens
  text = text.replace(/```([a-zA-Z0-9_+-]*)\n[\s\S]*?```/g, (_m, lang: string) => {
    const cleanLang = typeof lang === "string" && lang.trim() ? ` ${lang.trim()}` : "";
    return `\n[Code block${cleanLang} shown on screen.]\n`;
  });

  // Replace markdown images ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, (_m, alt: string) => alt.trim() || "image");

  // Replace markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\((?:https?:\/\/|\/|#)[^)]+\)/g, "$1");

  // Replace bare URLs with domain label cleanly so engines do not spell long hashes
  text = text.replace(/https?:\/\/([^\s/]+)[^\s)]*/g, (_m, domain: string) => `link on ${domain}`);

  // Strip inline code backticks while preserving identifier text
  text = text.replace(/`([^`]+)`/g, "$1");

  // Strip headings (#), blockquotes (>), horizontal rules (---), list bullets (- / * / 1.)
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  text = text.replace(/^\s*>\s?/gm, "");
  text = text.replace(/^\s*(?:[-*_]){3,}\s*$/gm, "\n");
  text = text.replace(/^\s*[-*•]\s+/gm, "");
  text = text.replace(/^\s*\d+[.)]\s+/gm, "");

  // Convert markdown table pipes to natural pauses
  text = text.replace(/^\s*\|?[-:\s|]+\|?\s*$/gm, "");
  text = text.replace(/\|/g, ", ");

  // Strip emphasis markers **, __, *, _ while keeping underscores inside identifiers safe
  text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
  text = text.replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,!?;:]|$)/g, "$1$2");

  // Strip HTML tags
  text = text.replace(/<[^>]+>/g, " ");

  // Normalize bracket placeholders removed cleanly
  text = text.replace(/\[Code block([^\]]*)\]/g, "Code block$1");

  // Collapse excess horizontal whitespace while preserving paragraph breaks
  text = text.replace(/[ \t]{2,}/g, " ");
  text = text.replace(/\n{3,}/g, "\n\n");

  return text.trim();
}

export function detectLanguageProfile(text: string): {
  language: "hi" | "en" | "bn" | "as";
  isCodeSwitched: boolean;
  romanHindiHits: number;
} {
  const sample = text.trim();
  if (!sample) {
    return { language: "en", isCodeSwitched: false, romanHindiHits: 0 };
  }

  const hasDevanagari = DEVANAGARI_RE.test(sample);
  const hasBengaliAssamese = BENGALI_ASSAMESE_RE.test(sample);
  const hasLatin = /[A-Za-z]/.test(sample);

  if (hasDevanagari) {
    return {
      language: "hi",
      isCodeSwitched: hasLatin,
      romanHindiHits: 0,
    };
  }

  if (hasBengaliAssamese) {
    const isAssamese =
      ASSAMESE_EXCLUSIVE_RE.test(sample) || ASSAMESE_LEXICAL_RE.test(sample);
    return {
      language: isAssamese ? "as" : "bn",
      isCodeSwitched: hasLatin,
      romanHindiHits: 0,
    };
  }

  const matches = sample.match(ROMAN_HINDI_MARKER_RE) ?? [];
  const wordCount = Math.max(1, sample.split(/\s+/).length);
  if (matches.length >= 2 || (matches.length === 1 && wordCount <= 6)) {
    return {
      language: "hi",
      isCodeSwitched: true,
      romanHindiHits: matches.length,
    };
  }

  return {
    language: "en",
    isCodeSwitched: false,
    romanHindiHits: matches.length,
  };
}

function normalizeScriptDigits(text: string): string {
  return text
    .replace(/[०-९]/g, (ch) => DEVANAGARI_DIGITS[ch] ?? ch)
    .replace(/[০-৯]/g, (ch) => BENGALI_ASSAMESE_DIGITS[ch] ?? ch);
}

function expandIsoAndSlashDates(text: string): string {
  // YYYY-MM-DD -> Month Day, Year
  let out = text.replace(
    /\b(20\d{2}|19\d{2})-(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])\b/g,
    (_m, year: string, month: string, day: string) => {
      const mName = MONTHS_EN[Number.parseInt(month, 10) - 1] ?? month;
      return `${Number.parseInt(day, 10)} ${mName} ${year}`;
    },
  );
  // DD/MM/YYYY -> Day Month Year
  out = out.replace(
    /\b(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|1[0-2])\/(20\d{2}|19\d{2})\b/g,
    (_m, day: string, month: string, year: string) => {
      const mName = MONTHS_EN[Number.parseInt(month, 10) - 1] ?? month;
      return `${Number.parseInt(day, 10)} ${mName} ${year}`;
    },
  );
  return out;
}

export function normalizeSpeechText(
  rawSegment: string,
  preferredLanguage: SpeechLanguageId = "auto",
): {
  normalizedText: string;
  detectedLanguage: "hi" | "en" | "bn" | "as";
  isCodeSwitched: boolean;
} {
  const profile = detectLanguageProfile(rawSegment);
  const detectedLanguage: "hi" | "en" | "bn" | "as" =
    preferredLanguage !== "auto" ? preferredLanguage : profile.language;

  let text = normalizeScriptDigits(rawSegment);
  text = expandIsoAndSlashDates(text);

  // Version patterns: v2.4.1 -> version 2 point 4 point 1
  text = text.replace(
    /\bv(\d+(?:\.\d+)+)\b/gi,
    (_m, ver: string) => `version ${ver.replace(/\./g, " point ")}`,
  );

  // Common unit expansions
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*ms\b/gi, "$1 milliseconds");
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*GB\b/g, "$1 gigabytes");
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*GiB\b/g, "$1 gibibytes");
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*MB\b/g, "$1 megabytes");
  text = text.replace(/\b(\d+(?:\.\d+)?)\s*KB\b/g, "$1 kilobytes");
  text = text.replace(/(\d+(?:\.\d+)?)\s*%/g, "$1 percent");

  // Comma-grouped numbers (1,250 -> 1250) so engines do not pause mid-number
  text = text.replace(/\b(\d{1,3}(?:,\d{3})+)\b/g, (num) => num.replace(/,/g, ""));

  // Expand technical acronyms cleanly
  for (const [pattern, replacement] of ACRONYM_EXPANSIONS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, replacement);
  }

  // Ensure natural pause spacing after Indic danda/double-danda and punctuation
  text = text.replace(/([।॥.!?])([^\s\n"'\])])/g, "$1 $2");
  text = text.replace(/\s+/g, " ").trim();

  return {
    normalizedText: text,
    detectedLanguage,
    isCodeSwitched: profile.isCodeSwitched,
  };
}

function splitParagraphIntoSentences(paragraph: string): string[] {
  // Temporarily protect common abbreviations and decimal numbers from false splits
  const PROTECTED = "__DOT_PROTECT__";
  let safe = paragraph.replace(/(\d)\.(\d)/g, `$1${PROTECTED}$2`);
  safe = safe.replace(
    /\b(Dr|Mr|Mrs|Ms|Prof|Sr|Jr|vs|etc|e\.g|i\.e|No|Fig|v\d+)\./gi,
    (m) => m.slice(0, -1) + PROTECTED,
  );

  const rawSentences: string[] = [];
  let cursor = 0;
  for (let i = 0; i < safe.length; i += 1) {
    const ch = safe[i]!;
    if (ch === "." || ch === "!" || ch === "?" || ch === "।" || ch === "॥") {
      // Consume trailing closing quotes/parens/punctuation clusters
      let end = i + 1;
      while (
        end < safe.length &&
        (safe[end] === "." ||
          safe[end] === "!" ||
          safe[end] === "?" ||
          safe[end] === "।" ||
          safe[end] === "॥" ||
          safe[end] === '"' ||
          safe[end] === "'" ||
          safe[end] === ")" ||
          safe[end] === "]")
      ) {
        end += 1;
      }
      const nextChar = safe[end];
      if (!nextChar || /\s/.test(nextChar)) {
        const piece = safe
          .slice(cursor, end)
          .replaceAll(PROTECTED, ".")
          .trim();
        if (piece) rawSentences.push(piece);
        cursor = end;
        i = end - 1;
      }
    }
  }
  const tail = safe.slice(cursor).replaceAll(PROTECTED, ".").trim();
  if (tail) rawSentences.push(tail);
  return rawSentences;
}

function splitOverlongSegment(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    let splitAt = Math.max(
      window.lastIndexOf(", "),
      window.lastIndexOf("; "),
      window.lastIndexOf(": "),
      window.lastIndexOf(" — "),
    );
    if (splitAt < Math.floor(maxChars * 0.4)) {
      splitAt = window.lastIndexOf(" ");
    }
    if (splitAt <= 0) splitAt = maxChars;
    else splitAt += 1;
    const chunk = remaining.slice(0, splitAt).trim();
    if (chunk) parts.push(chunk);
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

export function splitSentenceAwareChunks(
  rawInput: string,
  options: {
    preferredLanguage?: SpeechLanguageId;
    firstChunkMaxChars?: number;
    maxChunkChars?: number;
  } = {},
): SpeechChunkMeta[] {
  const cleaned = stripMarkdownForSpeech(rawInput);
  if (!cleaned) return [];

  const preferredLanguage = options.preferredLanguage ?? "auto";
  const firstChunkMaxChars = Math.max(80, options.firstChunkMaxChars ?? 190);
  const maxChunkChars = Math.max(140, options.maxChunkChars ?? 360);

  const paragraphs = cleaned
    .split(/\n\s*\n+/)
    .map((p) => p.replace(/\n+/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const rawSegments: Array<{ paragraphIndex: number; text: string }> = [];

  for (let pIdx = 0; pIdx < paragraphs.length; pIdx += 1) {
    const sentences = splitParagraphIntoSentences(paragraphs[pIdx]!);
    let buffer = "";
    for (const sentence of sentences) {
      const cap = rawSegments.length === 0 ? firstChunkMaxChars : maxChunkChars;
      if (sentence.length > cap) {
        if (buffer) {
          rawSegments.push({ paragraphIndex: pIdx, text: buffer });
          buffer = "";
        }
        for (const piece of splitOverlongSegment(sentence, cap)) {
          rawSegments.push({ paragraphIndex: pIdx, text: piece });
        }
        continue;
      }

      if (!buffer) {
        // Keep the very first sentence crisp & short so Time-To-First-Audio stays minimal
        if (rawSegments.length === 0 && sentence.length >= 40) {
          rawSegments.push({ paragraphIndex: pIdx, text: sentence });
        } else {
          buffer = sentence;
        }
      } else if (`${buffer} ${sentence}`.length <= cap) {
        buffer = `${buffer} ${sentence}`;
      } else {
        rawSegments.push({ paragraphIndex: pIdx, text: buffer });
        buffer = sentence;
      }
    }
    if (buffer) {
      rawSegments.push({ paragraphIndex: pIdx, text: buffer });
    }
  }

  const total = rawSegments.length;
  return rawSegments.map((seg, index) => {
    const norm = normalizeSpeechText(seg.text, preferredLanguage);
    return {
      index,
      total,
      paragraphIndex: seg.paragraphIndex,
      rawText: seg.text,
      normalizedText: norm.normalizedText,
      detectedLanguage: norm.detectedLanguage,
      isCodeSwitched: norm.isCodeSwitched,
    };
  });
}
