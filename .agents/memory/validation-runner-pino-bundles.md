---
name: Validation runner dependency bundles
description: Generated API test bundles must externalize runtime dependencies and run with package-local module resolution or Node fails before tests load.
---

The API full-test runner must externalize runtime dependencies for every generated entrypoint and provide the package dependency path when tests execute bundles outside the package directory.

**Why:** A generated bundle can fail before its test runs when an externalized dependency such as Pino or `pg` cannot be resolved from the bundle location; this makes a healthy test suite look broken.

**How to apply:** When adding a provider, key-manager, database, workspace, or React SSR entrypoint, externalize the required runtime packages (including React and UI package boundaries), emit the bundle under the package directory when possible, and otherwise run the full package test command with the package dependency path supplied. Avoid invoking hook-using components as plain functions in SSR tests; render them through the shared React runtime.