import type { ApiKeyTestResultStatus } from './apiKeyTestResultStatus';
import type { KeyVaultProvider } from './keyVaultProvider';
import type { KeyVaultStatusInfo } from './keyVaultStatusInfo';
import type { ProviderAvailableModelMetadata } from './providerAvailableModelMetadata';
import type { ProviderCompatibilityMode } from './providerCompatibilityMode';

export interface ValidateApiKeyCandidateResult {
  vault: KeyVaultStatusInfo;
  provider: KeyVaultProvider;
  compatibilityMode: ProviderCompatibilityMode;
  baseUrl: string;
  last4: string;
  status: ApiKeyTestResultStatus;
  reason?: string;
  availableModels: ProviderAvailableModelMetadata[];
}
