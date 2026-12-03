/**
 * Compatibility protocol mode for custom or compatible provider endpoints.
 */
export type ProviderCompatibilityMode =
  (typeof ProviderCompatibilityMode)[keyof typeof ProviderCompatibilityMode];

export const ProviderCompatibilityMode = {
  native: 'native',
  openai_compatible: 'openai_compatible',
  anthropic_compatible: 'anthropic_compatible',
} as const;
