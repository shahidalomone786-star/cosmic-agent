import type { AiModel } from "./ai-provider";
import { groqKeyManager } from "./groq-key-manager";
import {
  GroqProviderError,
  OpenAIProtocolProvider,
  type GroqProviderErrorCode,
} from "./openai-protocol-adapter";
import type { KeyManagerLike } from "../keys/user-key-pool";

export { GroqProviderError, type GroqProviderErrorCode };

export class GroqProvider extends OpenAIProtocolProvider {
  constructor(
    models: AiModel[],
    keyManager?: KeyManagerLike,
    options?: {
      fetcher?: typeof fetch;
      requestTimeoutMs?: number;
      allowInsecureBaseUrlForTest?: boolean;
    },
  ) {
    super({
      providerId: "groq",
      models,
      keyManager: keyManager === groqKeyManager ? undefined : keyManager,
      fetcher: options?.fetcher,
      requestTimeoutMs: options?.requestTimeoutMs,
      allowInsecureBaseUrlForTest: options?.allowInsecureBaseUrlForTest,
    });
  }
}