import type { KeyVaultProvider } from './keyVaultProvider';
import type { ProviderCompatibilityMode } from './providerCompatibilityMode';

export interface ValidateApiKeyCandidateInput {
  provider: KeyVaultProvider;
  apiKey: string;
  baseUrl?: string | null;
  compatibilityMode?: ProviderCompatibilityMode;
}
