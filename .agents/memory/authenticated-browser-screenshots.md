---
name: Authenticated browser screenshots
description: Repeatable authenticated screenshot procedure for the Cosmic Agent web app.
---

The built-in Replit screenshot capture starts in a fresh, unauthenticated browser context. It cannot sign in or accept the app's session cookie. An API smoke script can register successfully yet still leave that separate screenshot browser logged out.

**Procedure**

1. Ensure the API server and Cosmic Agent web workflows are running.
2. Run `pnpm --filter @workspace/cosmic-agent run test:control-center-smoke`.
3. The script registers a unique temporary test user through `POST /api/auth/register`, extracts `cosmic_session`, and verifies it with `GET /api/auth/me`.
4. It starts an isolated headless Chromium page at `about:blank`, sets the cookie with Chrome DevTools Protocol, verifies the cookie is present in that browser context, and only then navigates to the app.
5. It opens the Control Center, checks its rendered content, and saves `artifacts/cosmic-agent/screenshots/authenticated-control-center.png`.

Set `COSMIC_SMOKE_URL` to the app origin when it is not served at `http://127.0.0.1:80`. Set `CHROMIUM_BIN` to override the Chromium executable or `COSMIC_AUTH_SCREENSHOT_PATH` to choose another screenshot destination. For another authenticated view, reuse `startAuthenticatedBrowserSession({ baseUrl, targetUrl, width, height, mobile })` from `artifacts/cosmic-agent/test/helpers/authenticated-browser.mjs`, then drive the page through its returned CDP client and call `captureScreenshot(path)`.

The helper never prints or persists the password or session cookie and removes its isolated browser profile when finished.

**Why:** The screenshot capture's clean browser context does not share cookies with authenticated API tests. Setting and verifying the cookie in the browser before its first app navigation closes that gap.

**How to apply:** Use the project smoke command for a Control Center proof; use the shared helper for a different authenticated route or viewport. Do not treat a direct API response or a screenshot from the built-in unauthenticated context as proof of authenticated UI.
