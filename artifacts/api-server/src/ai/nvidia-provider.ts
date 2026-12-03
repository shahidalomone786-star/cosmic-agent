import type { AiModel } from "./ai-provider";
import { OpenAIProtocolProvider } from "./openai-protocol-adapter";
import type { KeyManagerLike } from "../keys/user-key-pool";

export class NvidiaProvider extends OpenAIProtocolProvider {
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
      providerId: "nvidia",
      models,
      keyManager,
      fetcher: options?.fetcher,
      requestTimeoutMs: options?.requestTimeoutMs,
      allowInsecureBaseUrlForTest: options?.allowInsecureBaseUrlForTest,
    });
  }
}
