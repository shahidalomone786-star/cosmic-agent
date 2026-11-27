import { ShieldAlert, Smartphone, Lock, Layers } from 'lucide-react';

export interface AndroidCapabilityBoundaryAudit {
  phase: string;
  architecture: {
    executionEnvironment: string;
    observationAndControlInterfaces: readonly string[];
    pwaCapabilityBoundary: string;
    pwaSuspensionRule: string;
  };
  futureNativeAndroidRequirements: {
    implementedInThisPhase: boolean;
    mediaProjection: {
      api: string;
      requirements: readonly string[];
    };
    accessibilityService: {
      api: string;
      requirements: readonly string[];
    };
    inputInjectionAndAutomation: {
      api: string;
      requirements: readonly string[];
    };
  };
}

export function AndroidBoundaryAudit({
  audit,
}: {
  audit: AndroidCapabilityBoundaryAudit | null;
}) {
  if (!audit) return null;

  return (
    <section
      data-testid="android-boundary-audit"
      className="rounded-lg border border-[var(--line)] bg-[var(--surface)] p-3.5 text-xs text-[var(--muted)]"
    >
      <div className="mb-2.5 flex items-start justify-between gap-2 border-b border-[var(--line)] pb-2">
        <div className="flex items-center gap-2">
          <Smartphone className="h-4 w-4 shrink-0 text-[var(--warning)]" />
          <div>
            <h3 className="font-semibold text-[var(--text)]">
              Android Chrome PWA Boundary &amp; Future Native Audit
            </h3>
            <p className="text-[11px] text-[var(--muted)]">
              Execution: {audit.architecture.executionEnvironment}
            </p>
          </div>
        </div>
        <span className="shrink-0 font-mono text-[10px] font-medium text-[var(--warning)]">
          Native out of scope
        </span>
      </div>

      <div className="space-y-2.5">
        <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2.5">
          <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--text)]">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-[var(--warning)]" />
            Installed-App Observation &amp; Input Boundary
          </div>
          <p className="leading-relaxed text-[var(--muted)]">
            {audit.architecture.pwaCapabilityBoundary}
          </p>
          <p className="mt-1.5 leading-relaxed text-[var(--muted)]">
            {audit.architecture.pwaSuspensionRule}
          </p>
        </div>

        <div className="grid gap-2 md:grid-cols-3">
          <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2.5">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--text)]">
              <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
              MediaProjection (Future)
            </div>
            <div className="mb-1 font-mono text-[10px] text-[var(--muted)]">
              {audit.futureNativeAndroidRequirements.mediaProjection.api}
            </div>
            <ul className="list-disc space-y-1 pl-4 text-[11px] text-[var(--muted)]">
              {audit.futureNativeAndroidRequirements.mediaProjection.requirements.map(
                (req) => (
                  <li key={req}>{req}</li>
                ),
              )}
            </ul>
          </div>

          <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2.5">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--text)]">
              <Smartphone className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
              AccessibilityService (Future)
            </div>
            <div className="mb-1 font-mono text-[10px] text-[var(--muted)]">
              {audit.futureNativeAndroidRequirements.accessibilityService.api}
            </div>
            <ul className="list-disc space-y-1 pl-4 text-[11px] text-[var(--muted)]">
              {audit.futureNativeAndroidRequirements.accessibilityService.requirements.map(
                (req) => (
                  <li key={req}>{req}</li>
                ),
              )}
            </ul>
          </div>

          <div className="rounded border border-[var(--line)] bg-[var(--surface-2)] p-2.5">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-[var(--text)]">
              <Lock className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
              Input &amp; OS Limits (Future)
            </div>
            <div className="mb-1 font-mono text-[10px] text-[var(--muted)]">
              {audit.futureNativeAndroidRequirements.inputInjectionAndAutomation.api}
            </div>
            <ul className="list-disc space-y-1 pl-4 text-[11px] text-[var(--muted)]">
              {audit.futureNativeAndroidRequirements.inputInjectionAndAutomation.requirements.map(
                (req) => (
                  <li key={req}>{req}</li>
                ),
              )}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
