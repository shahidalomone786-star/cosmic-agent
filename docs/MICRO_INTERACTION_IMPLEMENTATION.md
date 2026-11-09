# Cosmic Agent micro-interaction implementation

## Scope

This pass keeps the existing Midnight Observatory and Sky Glass visual systems and
adds restrained feedback for interactions that already exist. No product behavior,
network flow, approval boundary, or state machine was changed.

## Source and provenance

- The React Bits repository (`DavidHDev/react-bits`) and Motion Primitives website
  repository (`itsjwill/motion-primitives-website`) were verified as public GitHub
  repositories during implementation.
- Their interaction patterns were used as research references only. No external
  component source, asset, package, or repository dependency was copied into Cosmic
  Agent.
- GitHub metadata did not expose a clearly asserted license for the specific
  repositories at verification time, so this implementation is an adaptation rather
  than a fork or reuse of their code.

## Implemented

- Shared button and link press feedback using transform, opacity, and material
  transitions already supported by the app.
- Origin-aware menu entry for the mode and model pickers.
- Immediate message and code copy feedback that changes the icon and label to
  `Copied`, with a short recovery state if clipboard access fails.
- Message entrance, prompt-card, selected conversation, selected file, and status
  transitions.
- Drawer, overlay, dialog, toast, and control-center presentation transitions.
- Theme switching feedback across semantic surfaces only; the theme state changes
  immediately and is not blocked by the transition.
- Mobile drawer and touch feedback that does not depend on hover.
- Existing Agent and Ruflo statuses retain their real server-driven states; motion
  is only attached to those state changes.

## Motion system

The existing semantic tokens are used throughout:

- `--motion-control`: short control feedback, approximately 160–170ms.
- `--motion-surface`: surface and selection changes, approximately 280–300ms.
- Existing slow/emphasis easing is reserved for dialogs and drawers.
- Transform and opacity are preferred over layout animation.

## Accessibility and performance

- Existing visible focus rings remain intact.
- All feedback is available through the actual control label and `aria-live` copy
  confirmation; hover is not required.
- `prefers-reduced-motion: reduce` collapses transitions and removes press transforms
  while preserving color, text, and status feedback.
- No animation loop, pointer tracking, canvas effect, or new dependency was added.

## Theme and responsive behavior

- Dark mode uses the existing luminous edge and depth treatment.
- Sky Glass uses the existing atmospheric highlight and material treatment.
- Mobile keeps the same timing language with a dedicated drawer transform and
  touch-appropriate pressed state.

## Validation

The production workspace already contains smoke coverage for chat refresh, the
Control Center, and repository/file-explorer flows. This change was kept inside
the shared interaction and presentation layers so those flows remain behaviorally
unchanged. Final typecheck, build, and rendered preview inspection are recorded in
the delivery response.