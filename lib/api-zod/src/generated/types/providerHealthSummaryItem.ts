import type { KeyVaultProvider } from './keyVaultProvider';
import type { KeyVaultStatusInfo } from './keyVaultStatusInfo';
import type { ProviderAvailableModelMetadata } from './providerAvailableModelMetadata';
import type { ProviderCompatibilityMode } from './providerCompatibilityMode';

export type ProviderCircuitState = 'closed' | 'open' | 'half_open';

export interface ProviderHealthSummaryItem {
  provider: KeyVaultProvider;
  displayName: string;
  defaultBaseUrl: string;
  supportedCompatibilityModes: ProviderCompatibilityMode[];
  activeKeyCount: number;
  healthyKeyCount: number;
  revokedKeyCount: number;
  hasPlatformKey: boolean;
  circuitState: ProviderCircuitState;
  failureCount: number;
  consecutiveRateLimits: number;
  /** @nullable */
  lastErrorCode: string | null;
  /** @nullable */
  lastErrorMessage: string | null;
  /** @nullable */
  lastCheckedAt: string | null;
  /** @nullable */
  lastSuccessAt: string | null;
  /** @nullable */
  openUntil: string | null;
  availableModels: ProviderAvailableModelMetadata[];
}

export interface ProviderHealthSummariesResponse {
  vault: KeyVaultStatusInfo;
  providers: ProviderHealthSummaryItem[];
}
