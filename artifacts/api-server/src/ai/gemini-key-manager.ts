import { GroqKeyManager, type KeySecretInput } from "./groq-key-manager";
import { logger } from "../lib/logger";

export class GeminiKeyManager extends GroqKeyManager {
  constructor(
    secrets: KeySecretInput[] = GeminiKeyManager.readConfiguredSecrets(),
    cooldownMs = 30_000,
  ) {
    super(secrets, cooldownMs, "gemini");
  }

  static readConfiguredSecrets(): KeySecretInput[] {
    const entries = Object.entries(process.env)
      .map(([name, value]) => {
        const match = /^GEMINI_API_KEY_(\d+)$/.exec(name);
        return match && value?.trim()
          ? { slot: Number(match[1]), secret: value.trim() }
          : undefined;
      })
      .filter((item): item is { slot: number; secret: string } => Boolean(item))
      .sort((a, b) => a.slot - b.slot)
      .map(({ slot, secret }) => ({ id: `gemini-key-${slot}`, secret }));

    const single = process.env.GEMINI_API_KEY?.trim();
    if (single && !entries.some((entry) => entry.secret === single)) {
      entries.unshift({ id: "gemini-key-default", secret: single });
    }
    return entries;
  }
}

export const geminiKeyManager = new GeminiKeyManager();

export function getPlatformGeminiKeyManager(): GeminiKeyManager {
  if (geminiKeyManager.getStatus().configured > 0) {
    return geminiKeyManager;
  }
  const dynamicSecrets = GeminiKeyManager.readConfiguredSecrets();
  return dynamicSecrets.length > 0 ? new GeminiKeyManager(dynamicSecrets) : geminiKeyManager;
}

const geminiKeyPoolStatus = geminiKeyManager.getStatus();
logger.info({
  provider: "gemini",
  configuredKeyCount: geminiKeyPoolStatus.configuredKeyCount,
  loadedKeyCount: geminiKeyPoolStatus.loadedKeyCount,
  usableKeyCount: geminiKeyPoolStatus.usableKeyCount,
}, "Gemini key pool initialized");