import type { AiModel, AiProvider, AiProviderId } from "./ai-provider";
import { AnthropicProvider } from "./anthropic-provider";
import { AntigravityProvider } from "./antigravity-provider";
import { GeminiProvider } from "./gemini-provider";
import { GroqProvider, GroqProviderError } from "./groq-provider";
import {
  ANTHROPIC_MODELS,
  ANTIGRAVITY_MODELS,
  GEMINI_MODELS,
  GROQ_MODELS,
  NVIDIA_MODELS,
  OPENAI_MODELS,
  getApprovedModel,
} from "./model-registry";
import { NvidiaProvider } from "./nvidia-provider";
import { OpenAICompatibleGatewayProvider, FreeLLMAPIProvider, OmniRouteProvider } from "./openai-compatible-gateway-provider";
import { OpenAIProvider } from "./openai-provider";
import { KEY_VAULT_PROVIDERS, type KeyVaultProvider } from "../keys/key-vault-crypto";

export function parseProviderPrefixedModelId(
  modelId: string,
): { provider: KeyVaultProvider; rawModelId: string } | undefined {
  for (const provider of KEY_VAULT_PROVIDERS) {
    const prefix = `${provider}::`;
    if (modelId.startsWith(prefix)) {
      const rawModelId = modelId.slice(prefix.length).trim();
      if (rawModelId) {
        return { provider, rawModelId };
      }
    }
  }
  return undefined;
}

export class ProviderManager {
  private readonly gateways: readonly OpenAICompatibleGatewayProvider[] = [
    new FreeLLMAPIProvider(),
    new OmniRouteProvider(),
  ];
  private readonly providers: readonly AiProvider[] = [
    new GroqProvider([...GROQ_MODELS]),
    new GeminiProvider([...GEMINI_MODELS]),
    new NvidiaProvider([...NVIDIA_MODELS]),
    new OpenAIProvider([...OPENAI_MODELS]),
    new AnthropicProvider([...ANTHROPIC_MODELS]),
    ...this.gateways,
  ];
  private readonly antigravity = new AntigravityProvider([...ANTIGRAVITY_MODELS]);

  getProvider(id: AiProviderId = "groq"): AiProvider {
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

  getProviderForModel(modelId: string, explicitProvider?: AiProviderId): AiProvider {
    if (explicitProvider) {
      return this.getProvider(explicitProvider);
    }
    const prefixed = parseProviderPrefixedModelId(modelId);
    if (prefixed) {
      return this.getProvider(prefixed.provider);
    }
    const model =
      this.getModels().find((candidate) => candidate.enabled && candidate.id === modelId) ??
      getApprovedModel(modelId);
    if (!model) {
      throw new GroqProviderError("provider_error", "The requested AI model is unavailable.");
    }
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