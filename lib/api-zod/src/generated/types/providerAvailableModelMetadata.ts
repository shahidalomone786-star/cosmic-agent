/**
 * Discovered or curated model capability metadata for a provider/key.
 */
export interface ProviderAvailableModelMetadata {
  id: string;
  label: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsStreaming?: boolean;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsStructuredOutput?: boolean;
}
