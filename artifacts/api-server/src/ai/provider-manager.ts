import type { AiModel, AiProvider } from "./ai-provider";
import { GroqProvider, GroqProviderError } from "./groq-provider";
import { GeminiProvider } from "./gemini-provider";
import { AntigravityProvider } from "./antigravity-provider";
import { ANTIGRAVITY_MODELS, GEMINI_MODELS, GROQ_MODELS, getApprovedModel } from "./model-registry";
import { FreeLLMAPIProvider, OmniRouteProvider } from "./openai-compatible-gateway-provider";

export class ProviderManager {
  private readonly gateways = [
    new FreeLLMAPIProvider(),
    new OmniRouteProvider(),
  ] as const;
  private readonly providers: readonly AiProvider[] = [
    new GroqProvider([...GROQ_MODELS]),
    new GeminiProvider([...GEMINI_MODELS]),
    ...this.gateways,
  ];
  private readonly antigravity = new AntigravityProvider([...ANTIGRAVITY_MODELS]);

  getProvider(id: AiProvider["id"] = "groq"): AiProvider {
    if (id === "antigravity") return this.antigravity;
    const provider = this.providers.find((candidate) => candidate.id === id);
    if (!provider) {
      throw new GroqProviderError("provider_error", "The requested AI provider is unavailable.");
    }
    return provider;
  }

  getProviders(): AiProvider[] {
    return [...this.providers];
  }

  getProviderForModel(modelId: string): AiProvider {
    const model = this.getModels().find((candidate) => candidate.enabled && candidate.id === modelId)
      ?? getApprovedModel(modelId);
    if (!model) throw new GroqProviderError("provider_error", "The requested AI model is unavailable.");
    const provider = this.getProvider(model.provider);
    if (!provider.getModels().some((candidate) => candidate.enabled && candidate.id === modelId)) {
      throw new GroqProviderError("model_unavailable", "The requested AI model is unavailable.");
    }
    return provider;
  }

  getModels(): AiModel[] {
    return [...this.providers, this.antigravity].flatMap((provider) => provider.getModels());
  }

  async refreshGatewayModels(force = false): Promise<void> {
    await Promise.all(this.gateways.map((gateway) => gateway.refreshModels(force)));
  }

  getGatewayStatuses() {
    return this.gateways.map((gateway) => gateway.getGatewayStatus());
  }
}

export const providerManager = new ProviderManager();