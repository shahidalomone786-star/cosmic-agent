import type { SVGProps } from 'react';
import { HelpCircle } from 'lucide-react';
import { resolveSemanticIcon, type SemanticIconName } from './semantic-map';

export type IconTone = 'default' | 'muted' | 'accent' | 'success' | 'warning' | 'danger';

export interface AppIconProps extends Omit<SVGProps<SVGSVGElement>, 'name' | 'color'> {
  /** Semantic icon name from semantic-map.ts */
  name: SemanticIconName | (string & {});
  size?: number;
  tone?: IconTone;
  /** Accessible label. When omitted, icon is decorative (aria-hidden="true"). */
  label?: string;
  strokeWidth?: number;
  className?: string;
  /** Optional sanitized inner SVG markup (used by /dev/icons or extracted pack previews). */
  svgBodyOverride?: string;
}

const TONE_CLASS: Record<IconTone, string> = {
  default: '',
  muted: 'text-muted-foreground opacity-75',
  accent: 'text-sky-400',
  success: 'text-emerald-400',
  warning: 'text-amber-400',
  danger: 'text-rose-400',
};

export function AppIcon({
  name,
  size = 16,
  tone = 'default',
  label,
  strokeWidth = 1.5,
  className = '',
  svgBodyOverride,
  style,
  ...rest
}: AppIconProps) {
  const entry = resolveSemanticIcon(name);
  const IconComponent = entry?.lucide ?? HelpCircle;
  const toneClass = TONE_CLASS[tone] ?? '';
  const mergedClass = ['cosmic-app-icon', toneClass, className].filter(Boolean).join(' ');

  const accessibilityProps = label
    ? { role: 'img' as const, 'aria-label': label }
    : { 'aria-hidden': true as const };

  if (svgBodyOverride) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className={mergedClass}
        data-icon-name={name}
        style={style}
        {...accessibilityProps}
        {...rest}
        dangerouslySetInnerHTML={{ __html: svgBodyOverride }}
      />
    );
  }

  return (
    <IconComponent
      size={size}
      strokeWidth={strokeWidth}
      className={mergedClass}
      data-icon-name={name}
      style={style}
      {...accessibilityProps}
      {...rest}
    />
  );
}
