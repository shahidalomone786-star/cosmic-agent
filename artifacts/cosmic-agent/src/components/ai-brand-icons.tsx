import type { CSSProperties, SVGProps } from 'react';

export interface ProviderIconProps extends SVGProps<SVGSVGElement> {
  provider?: string;
  modelId?: string;
  size?: number;
  className?: string;
  colored?: boolean;
}

/**
 * Authentic vector brand mark for Google Gemini.
 */
export function GeminiIcon({ size = 16, className = '', colored = false, style, ...props }: ProviderIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`provider-icon provider-gemini ${className}`}
      style={style}
      aria-hidden="true"
      {...props}
    >
      <defs>
        <linearGradient id="gemini-gradient" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#4E82EE" />
          <stop offset="48%" stopColor="#9B72CF" />
          <stop offset="100%" stopColor="#D96570" />
        </linearGradient>
      </defs>
      <path
        d="M11.13 1.57C11.45.74 12.55.74 12.87 1.57L14.7 6.22C15.3 7.74 16.5 8.94 18.02 9.54L22.67 11.37C23.5 11.69 23.5 12.79 22.67 13.11L18.02 14.94C16.5 15.54 15.3 16.74 14.7 18.26L12.87 22.91C12.55 23.74 11.45 23.74 11.13 22.91L9.3 18.26C8.7 16.74 7.5 15.54 5.98 14.94L1.33 13.11C.5 12.79.5 11.69 1.33 11.37L5.98 9.54C7.5 8.94 8.7 7.74 9.3 6.22L11.13 1.57Z"
        fill={colored ? 'url(#gemini-gradient)' : 'currentColor'}
      />
    </svg>
  );
}

/**
 * Authentic vector brand mark for Groq.
 */
export function GroqIcon({ size = 16, className = '', colored = false, style, ...props }: ProviderIconProps) {
  const fill = colored ? '#F55036' : 'currentColor';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`provider-icon provider-groq ${className}`}
      style={style}
      aria-hidden="true"
      {...props}
    >
      <path
        d="M12 2C6.477 2 2 6.477 2 12C2 17.523 6.477 22 12 22C17.523 22 22 17.523 22 12C22 6.477 17.523 2 12 2ZM11.1 5.2H12.9V11.2H18.8V13H11.1V5.2ZM12.9 18.8H11.1V12.8H5.2V11H12.9V18.8Z"
        fill={fill}
      />
    </svg>
  );
}

/**
 * Authentic vector brand mark for OpenAI.
 */
export function OpenAIIcon({ size = 16, className = '', colored = false, style, ...props }: ProviderIconProps) {
  const fill = colored ? '#10A37F' : 'currentColor';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`provider-icon provider-openai ${className}`}
      style={style}
      aria-hidden="true"
      {...props}
    >
      <path
        d="M21.5 10.7a5.55 5.55 0 0 0-.48-4.48 5.6 5.6 0 0 0-5.74-2.73 5.56 5.56 0 0 0-4.3-2.12 5.6 5.6 0 0 0-5.32 3.86 5.56 5.56 0 0 0-3.87 2.8 5.6 5.6 0 0 0 .68 6.3 5.56 5.56 0 0 0 .48 4.49 5.6 5.6 0 0 0 5.74 2.72 5.56 5.56 0 0 0 4.3 2.12 5.6 5.6 0 0 0 5.32-3.86 5.56 5.56 0 0 0 3.87-2.8 5.6 5.6 0 0 0-.68-6.3Zm-8.48 10.5a4.2 4.2 0 0 1-2.6-.9l.13-.07 4.36-2.52a.7.7 0 0 0 .35-.61v-6.16l1.85 1.07a.07.07 0 0 1 .04.05v5.18a4.21 4.21 0 0 1-4.13 3.96ZM4.8 17.5a4.2 4.2 0 0 1-.52-2.7l.13.08 4.36 2.52a.7.7 0 0 0 .7 0l5.34-3.08v2.14a.07.07 0 0 1-.03.06l-4.49 2.59a4.21 4.21 0 0 1-5.49-1.61ZM3.7 8.78a4.2 4.2 0 0 1 2.08-1.8v5.2a.7.7 0 0 0 .35.61l5.34 3.08-1.85 1.07a.07.07 0 0 1-.07 0L5.06 14.35A4.21 4.21 0 0 1 3.7 8.78Zm13.88 2.54-5.34-3.08 1.85-1.07a.07.07 0 0 1 .07 0l4.49 2.59a4.21 4.21 0 0 1-.72 7.62v-5.45a.7.7 0 0 0-.35-.61Zm1.62-3.42-.13-.08-4.36-2.52a.7.7 0 0 0-.7 0L8.67 8.38V6.24a.07.07 0 0 1 .03-.06l4.49-2.59a4.21 4.21 0 0 1 6.01 4.31Zm-8.2 4.74 2.4-1.39 2.4 1.39v2.77l-2.4 1.39-2.4-1.39v-2.77Z"
        fill={fill}
      />
    </svg>
  );
}

/**
 * Authentic vector brand mark for Meta (and Meta Llama).
 */
export function MetaIcon({ size = 16, className = '', colored = false, style, ...props }: ProviderIconProps) {
  const fill = colored ? '#0081FB' : 'currentColor';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`provider-icon provider-meta ${className}`}
      style={style}
      aria-hidden="true"
      {...props}
    >
      <path
        d="M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z"
        fill={fill}
      />
    </svg>
  );
}

/**
 * Authentic vector brand mark for NVIDIA NIM.
 */
export function NvidiaIcon({ size = 16, className = '', colored = false, style, ...props }: ProviderIconProps) {
  const fill = colored ? '#76B900' : 'currentColor';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`provider-icon provider-nvidia ${className}`}
      style={style}
      aria-hidden="true"
      {...props}
    >
      <path
        d="M9.6 5.2C5.2 6 2 9.4 2 12c0 2.6 3.2 6 7.6 6.8V16.6C6.4 15.9 4.2 13.7 4.2 12c0-1.7 2.2-3.9 5.4-4.6V5.2ZM11.2 4v3.3c3.5.3 6.3 2.3 6.3 4.7 0 2.4-2.8 4.4-6.3 4.7V20c5.9-.4 10.8-3.8 10.8-8s-4.9-7.6-10.8-8Zm0 5.3v5.4c2.1-.3 3.7-1.4 3.7-2.7s-1.6-2.4-3.7-2.7Z"
        fill={fill}
      />
    </svg>
  );
}

/**
 * Authentic vector brand mark for Anthropic Claude.
 */
export function AnthropicIcon({ size = 16, className = '', colored = false, style, ...props }: ProviderIconProps) {
  const fill = colored ? '#D97757' : 'currentColor';
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={`provider-icon provider-anthropic ${className}`}
      style={style}
      aria-hidden="true"
      {...props}
    >
      <path
        d="M14.1 4h2.5l5.9 16h-2.6l-1.3-3.7h-.1L14.1 4ZM8.2 4h2.7l5.9 16h-2.5l-1.2-3.5H6.1L4.9 20H2.3L8.2 4Zm-.4 10.2h4.6L10.1 7.6 7.8 14.2Z"
        fill={fill}
      />
    </svg>
  );
}

/**
 * Universal Provider Icon Router:
 * Accurately routes to Anthropic, NVIDIA NIM, OpenAI, Meta/Llama, Gemini/Google, Groq, or Antigravity based on provider and model ID.
 */
export function ProviderIcon({
  provider = 'gemini',
  modelId = '',
  size = 16,
  className = '',
  colored = false,
  ...props
}: ProviderIconProps) {
  const normProvider = (provider || '').toLowerCase();
  const normModel = (modelId || '').toLowerCase();

  // 1. Anthropic / Claude
  if (normProvider.includes('anthropic') || normModel.includes('claude')) {
    return <AnthropicIcon size={size} className={className} colored={colored} {...props} />;
  }

  // 2. NVIDIA NIM
  if (normProvider.includes('nvidia') || normModel.startsWith('nvidia/')) {
    return <NvidiaIcon size={size} className={className} colored={colored} {...props} />;
  }

  // 3. OpenAI (GPT / o-series models)
  if (
    normProvider.includes('openai') ||
    normModel.startsWith('gpt-') ||
    normModel.includes('openai/')
  ) {
    return <OpenAIIcon size={size} className={className} colored={colored} {...props} />;
  }

  // 4. Meta (Llama models on Groq/NVIDIA unless provider explicitly requested)
  if (
    normProvider.includes('meta') ||
    (!normProvider && (normModel.includes('llama') || normModel.includes('meta')))
  ) {
    return <MetaIcon size={size} className={className} colored={colored} {...props} />;
  }

  // 5. Gemini / Google
  if (
    normModel.includes('gemini') ||
    normModel.includes('gemma') ||
    normProvider.includes('gemini') ||
    normProvider.includes('google')
  ) {
    return <GeminiIcon size={size} className={className} colored={colored} {...props} />;
  }

  // 6. Groq hardware / inference gateway
  if (normProvider.includes('groq')) {
    return <GroqIcon size={size} className={className} colored={colored} {...props} />;
  }

  // 7. Antigravity Agent
  if (normModel.includes('antigravity') || normProvider.includes('antigravity')) {
    return <CosmicBrandMark size={size} className={className} />;
  }

  return <GeminiIcon size={size} className={className} colored={colored} {...props} />;
}

/**
 * Cosmic Brand Mark:
 * Renders the authentic Cosmic Agent symbol (the celestial C with inner star and gradient ribbons)
 * with transparent background, anti-aliased edges, and ambient luminosity.
 */
export function CosmicBrandMark({
  size = 20,
  className = '',
  style,
}: {
  size?: number;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      className={`cosmic-brand-mark ${className}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: size,
        height: size,
        flexShrink: 0,
        ...style,
      }}
      aria-hidden="true"
    >
      <img
        src="/cosmic-logo.png"
        alt="Cosmic Agent"
        width={size}
        height={size}
        className="w-full h-full object-contain filter drop-shadow-[0_0_8px_rgba(56,189,248,0.4)]"
        loading="eager"
        decoding="async"
      />
    </span>
  );
}
