import type { KeyVaultStatusInfo } from './keyVaultStatusInfo';
import type { PublicVaultKey } from './publicVaultKey';

export interface ApiKeyRevokeResult {
  vault: KeyVaultStatusInfo;
  revoked: boolean;
  key: PublicVaultKey;
}
