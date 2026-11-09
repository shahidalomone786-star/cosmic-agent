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
    return Object.entries(process.env)
      .map(([name, value]) => {
        const match = /^GEMINI_API_KEY_(\d+)$/.exec(name);
        return match && value?.trim()
          ? { slot: Number(match[1]), secret: value.trim() }
          : undefined;
      })
      .filter((item): item is { slot: number; secret: string } => Boolean(item))
      .sort((a, b) => a.slot - b.slot)
      .map(({ slot, secret }) => ({ id: `gemini-key-${slot}`, secret }));
  }
}

export const geminiKeyManager = new GeminiKeyManager();
const geminiKeyPoolStatus = geminiKeyManager.getStatus();
logger.info({
  provider: "gemini",
  configuredKeyCount: geminiKeyPoolStatus.configuredKeyCount,
  loadedKeyCount: geminiKeyPoolStatus.loadedKeyCount,
  usableKeyCount: geminiKeyPoolStatus.usableKeyCount,
}, "Gemini key pool initialized");