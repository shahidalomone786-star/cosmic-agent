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
      className="rounded-lg border border-zinc-800 bg-zinc-950/90 p-3.5 text-xs text-zinc-300"
    >
      <div className="mb-2.5 flex items-start justify-between gap-2 border-b border-zinc-800/80 pb-2">
        <div className="flex items-center gap-2">
          <Smartphone className="h-4 w-4 text-amber-400" />
          <div>
            <h3 className="font-semibold text-zinc-100">
              Android Chrome PWA Boundary &amp; Future Native Audit
            </h3>
            <p className="text-[11px] text-zinc-400">
              Execution: {audit.architecture.executionEnvironment}
            </p>
          </div>
        </div>
        <span className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] text-amber-300">
          NATIVE OUT OF SCOPE
        </span>
      </div>

      <div className="space-y-2.5">
        <div className="rounded border border-zinc-800 bg-zinc-900/60 p-2.5">
          <div className="mb-1 flex items-center gap-1.5 font-medium text-zinc-100">
            <ShieldAlert className="h-3.5 w-3.5 text-amber-400" />
            Installed-App Observation &amp; Input Boundary
          </div>
          <p className="leading-relaxed text-zinc-400">
            {audit.architecture.pwaCapabilityBoundary}
          </p>
          <p className="mt-1.5 leading-relaxed text-zinc-400">
            {audit.architecture.pwaSuspensionRule}
          </p>
        </div>

        <div className="grid gap-2 md:grid-cols-3">
          <div className="rounded border border-zinc-800/80 bg-zinc-900/40 p-2.5">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-zinc-200">
              <Layers className="h-3.5 w-3.5 text-zinc-400" />
              MediaProjection (Future)
            </div>
            <div className="mb-1 font-mono text-[10px] text-zinc-400">
              {audit.futureNativeAndroidRequirements.mediaProjection.api}
            </div>
            <ul className="list-disc space-y-1 pl-4 text-[11px] text-zinc-400">
              {audit.futureNativeAndroidRequirements.mediaProjection.requirements.map(
                (req) => (
                  <li key={req}>{req}</li>
                ),
              )}
            </ul>
          </div>

          <div className="rounded border border-zinc-800/80 bg-zinc-900/40 p-2.5">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-zinc-200">
              <Smartphone className="h-3.5 w-3.5 text-zinc-400" />
              AccessibilityService (Future)
            </div>
            <div className="mb-1 font-mono text-[10px] text-zinc-400">
              {audit.futureNativeAndroidRequirements.accessibilityService.api}
            </div>
            <ul className="list-disc space-y-1 pl-4 text-[11px] text-zinc-400">
              {audit.futureNativeAndroidRequirements.accessibilityService.requirements.map(
                (req) => (
                  <li key={req}>{req}</li>
                ),
              )}
            </ul>
          </div>

          <div className="rounded border border-zinc-800/80 bg-zinc-900/40 p-2.5">
            <div className="mb-1 flex items-center gap-1.5 font-medium text-zinc-200">
              <Lock className="h-3.5 w-3.5 text-zinc-400" />
              Input &amp; OS Limits (Future)
            </div>
            <div className="mb-1 font-mono text-[10px] text-zinc-400">
              {audit.futureNativeAndroidRequirements.inputInjectionAndAutomation.api}
            </div>
            <ul className="list-disc space-y-1 pl-4 text-[11px] text-zinc-400">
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
