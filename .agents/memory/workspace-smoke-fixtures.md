---
name: Workspace smoke fixtures
description: Setup requirement for authenticated browser tests covering the local workspace and file explorer.
---

The application provisions each user's private `default` workspace during signup/login and lazily repairs legacy accounts at the authenticated workspace boundary; fixtures should use the normal auth flow instead of manually seeding a project.

**Why:** The canonical frontend project ID is `default`, while workspace ownership remains per-user. Automatic per-user provisioning prevents fresh and legacy accounts from being blocked without weakening access checks for arbitrary project IDs.

**How to apply:** Register or log in through the real auth route, then exercise workspace, Normal Agent, and Ruflo flows directly. Only use explicit workspace creation for non-default projects or shared-workspace setup.