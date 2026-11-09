---
name: Browser refresh smoke timing
description: Timing constraint for Chromium CDP page reload assertions
---

Browser refresh smoke checks must wait on optional document body text instead of reading `document.body.innerText` directly during navigation.

**Why:** Chromium can expose a page target while the document is still transitioning, so a direct body read can fail in the regression harness even when the app and authenticated API are healthy.

**How to apply:** Use an optional body expression in polling assertions, then perform the strict content assertion only after the wait succeeds.