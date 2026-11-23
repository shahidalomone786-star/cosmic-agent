import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import http from "node:http";
import test from "node:test";

import { ensureWorkspace } from "../test-dist/local-workspace.mjs";
import {
  createInitialErenSessionState,
  executeErenToolCall,
  executeProjectSql,
  recordUndoBaselineBeforeChange,
  resolveChromiumExecutable,
} from "../test-dist/eren.mjs";

const chromiumResolution = resolveChromiumExecutable();
const HAS_REAL_CHROMIUM = Boolean(
  chromiumResolution.executablePath && chromiumResolution.playwrightAvailable,
);

function makeSession(ownerId, projectId, task = "Verify full-stack app end-to-end") {
  return createInitialErenSessionState({
    id: randomUUID(),
    ownerId,
    workspaceOwnerId: ownerId,
    workspaceId: `ws:${projectId}`,
    projectId,
    task,
  });
}

/**
 * Launches a self-contained real full-stack HTTP + HTML/JS + SQLite app for REAL Functional QA tests.
 * Supports toggling 5 realistic defects dynamically to test detection, classification, repair, and retest.
 */
async function startFullStackTestApp(ownerId, projectId) {
  await executeProjectSql(
    ownerId,
    projectId,
    `
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        password TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        owner_email TEXT NOT NULL,
        completed INTEGER DEFAULT 0
      );
    `,
  );

  const sessions = new Map();
  const defects = {
    brokenButtonHandler: false,
    wrongApiEndpoint: false,
    brokenValidation: false,
    skipDbInsert: false,
    mobileOverflow: false,
  };

  const renderHtml = () => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Cosmic Task Workspace</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0d1117; color: #f0f6fc; line-height: 1.5; }
    header { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; border-bottom: 1px solid #30363d; }
    main { max-width: 960px; margin: 0 auto; padding: 20px; }
    nav { display: flex; gap: 14px; }
    .hidden { display: none !important; }
    .card { border: 1px solid #30363d; border-radius: 10px; padding: 16px; margin-bottom: 16px; background: #161b22; }
    label { display: block; margin-bottom: 6px; font-size: 13px; color: #c9d1d9; }
    input, button { padding: 8px 12px; border-radius: 6px; border: 1px solid #30363d; background: #0d1117; color: #f0f6fc; font-size: 14px; }
    button { cursor: pointer; background: #238636; border-color: #2ea043; }
    ${defects.mobileOverflow ? ".wide-bug { width: 680px; background: #30363d; padding: 8px; }" : ""}
    #mobile-menu-btn { display: none; }
    @media (max-width: 600px) {
      #mobile-menu-btn { display: inline-block; }
      #desktop-nav { display: none; }
      #desktop-nav.is-open { display: flex; flex-direction: column; margin-top: 8px; }
    }
  </style>
</head>
<body>
  <header>
    <strong>TaskFlow</strong>
    <button id="mobile-menu-btn" type="button" aria-label="Toggle Menu">Menu</button>
    <nav id="desktop-nav" aria-label="Primary">
      <a href="#/register" id="nav-register">Register</a>
      <a href="#/login" id="nav-login">Login</a>
      <a href="#/dashboard" id="nav-dashboard">Dashboard</a>
    </nav>
  </header>
  <main>
    ${defects.mobileOverflow ? '<div class="wide-bug">Intentional mobile overflow strip</div>' : ""}
    <section id="view-auth" class="card">
      <h1>Account Access</h1>
      <div id="auth-error" role="alert" style="color:#ff7b72;margin-bottom:8px;"></div>
      <div style="margin-bottom:10px;">
        <label for="email-input">Email Address</label>
        <input id="email-input" type="email" placeholder="you@example.com" />
      </div>
      <div style="margin-bottom:10px;">
        <label for="name-input">Full Name</label>
        <input id="name-input" type="text" placeholder="Jane Doe" />
      </div>
      <div style="margin-bottom:12px;">
        <label for="password-input">Password</label>
        <input id="password-input" type="password" placeholder="Minimum 6 chars" />
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="register-btn" type="button">Create Account</button>
        <button id="login-btn" type="button">Sign In</button>
      </div>
    </section>

    <section id="view-dashboard" class="card hidden">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;">
        <h2 id="welcome-heading">Workspace Dashboard</h2>
        <button id="logout-btn" type="button">Sign Out</button>
      </div>
      <div style="margin:12px 0;display:flex;gap:8px;flex-wrap:wrap;">
        <label for="task-title-input" style="width:100%;">New Task Title</label>
        <input id="task-title-input" type="text" placeholder="Ship functional verification" />
        <button id="create-task-btn" type="button">Add Task</button>
      </div>
      <div id="task-error" role="alert" style="color:#ff7b72;margin-bottom:8px;"></div>
      <div style="margin-bottom:10px;">
        <label for="search-input">Filter Tasks</label>
        <input id="search-input" type="search" placeholder="Filter tasks..." />
      </div>
      <ul id="task-list" style="list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:8px;"></ul>
    </section>
  </main>
  <script>
    let currentUser = null;
    let tasks = [];

    const menuBtn = document.getElementById('mobile-menu-btn');
    const navEl = document.getElementById('desktop-nav');
    menuBtn.addEventListener('click', () => navEl.classList.toggle('is-open'));

    function showAuth(msg) {
      document.getElementById('view-auth').classList.remove('hidden');
      document.getElementById('view-dashboard').classList.add('hidden');
      document.getElementById('auth-error').textContent = msg || '';
    }

    function showDashboard() {
      document.getElementById('view-auth').classList.add('hidden');
      document.getElementById('view-dashboard').classList.remove('hidden');
      document.getElementById('welcome-heading').textContent = 'Welcome, ' + (currentUser?.name || currentUser?.email || 'User');
      renderTasks();
    }

    function renderTasks() {
      const q = (document.getElementById('search-input').value || '').toLowerCase();
      const list = document.getElementById('task-list');
      list.innerHTML = '';
      for (const t of tasks.filter(item => item.title.toLowerCase().includes(q))) {
        const li = document.createElement('li');
        li.setAttribute('data-task-id', String(t.id));
        li.textContent = t.title + ' ';
        const del = document.createElement('button');
        del.type = 'button';
        del.textContent = 'Delete';
        del.addEventListener('click', async () => {
          await fetch('/api/tasks/' + t.id, { method: 'DELETE' });
          tasks = tasks.filter(x => x.id !== t.id);
          renderTasks();
        });
        li.appendChild(del);
        list.appendChild(li);
      }
    }

    async function loadSession() {
      const res = await fetch('/api/me');
      if (!res.ok) {
        currentUser = null;
        showAuth('');
        return;
      }
      const data = await res.json();
      currentUser = data.user;
      const tRes = await fetch('/api/tasks');
      if (tRes.ok) {
        const tData = await tRes.json();
        tasks = tData.tasks || [];
      }
      showDashboard();
    }

    document.getElementById('nav-dashboard').addEventListener('click', (e) => {
      e.preventDefault();
      if (!currentUser) {
        showAuth('Please sign in to access dashboard.');
        window.location.hash = '#/login';
        return;
      }
      window.location.hash = '#/dashboard';
      showDashboard();
    });

    document.getElementById('search-input').addEventListener('input', renderTasks);

    document.getElementById('register-btn').addEventListener('click', async () => {
      const email = document.getElementById('email-input').value;
      const name = document.getElementById('name-input').value;
      const password = document.getElementById('password-input').value;
      const r = await fetch('/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, name, password })
      });
      const data = await r.json();
      if (!r.ok) {
        document.getElementById('auth-error').textContent = data.error || 'Registration failed';
        return;
      }
      currentUser = data.user;
      window.location.hash = '#/dashboard';
      await loadSession();
    });

    document.getElementById('login-btn').addEventListener('click', async () => {
      const email = document.getElementById('email-input').value;
      const password = document.getElementById('password-input').value;
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await r.json();
      if (!r.ok) {
        document.getElementById('auth-error').textContent = data.error || 'Login failed';
        return;
      }
      currentUser = data.user;
      window.location.hash = '#/dashboard';
      await loadSession();
    });

    document.getElementById('logout-btn').addEventListener('click', async () => {
      await fetch('/api/logout', { method: 'POST' });
      currentUser = null;
      tasks = [];
      window.location.hash = '#/login';
      showAuth('');
    });

    ${
      defects.brokenButtonHandler
        ? "// Defect active: create-task-btn listener missing!"
        : `document.getElementById('create-task-btn').addEventListener('click', async () => {
      const title = document.getElementById('task-title-input').value;
      const endpoint = ${defects.wrongApiEndpoint ? "'/api/tasks-nonexistent'" : "'/api/tasks'"};
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title })
      });
      const data = await r.json().catch(() => ({ error: 'HTTP ' + r.status }));
      if (!r.ok) {
        document.getElementById('task-error').textContent = data.error || 'Failed to create task';
        return;
      }
      document.getElementById('task-error').textContent = '';
      document.getElementById('task-title-input').value = '';
      tasks.push(data.task);
      renderTasks();
    });`
    }

    loadSession();
  </script>
</body>
</html>`;

  const parseCookies = (req) => {
    const out = {};
    const raw = req.headers.cookie || "";
    for (const part of raw.split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
    return out;
  };

  const readJsonBody = async (req) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : {};
  };

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    const cookies = parseCookies(req);
    const sid = cookies.sid;
    const activeUser = sid ? sessions.get(sid) : undefined;

    if (urlPath === "/" || urlPath === "/index.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderHtml());
      return;
    }

    if (urlPath === "/api/register" && req.method === "POST") {
      const body = await readJsonBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const name = String(body.name || "").trim();
      const password = String(body.password || "");
      if (!email || !name || password.length < 4) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Validation failed: valid email, name, and password required." }));
        return;
      }
      const existing = await executeProjectSql(
        ownerId,
        projectId,
        `SELECT id FROM users WHERE email = '${email.replace(/'/g, "''")}'`,
      );
      if ((existing.rows?.length ?? 0) > 0) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "User already exists" }));
        return;
      }
      await executeProjectSql(
        ownerId,
        projectId,
        `INSERT INTO users (email, name, password) VALUES ('${email.replace(/'/g, "''")}', '${name.replace(/'/g, "''")}', '${password.replace(/'/g, "''")}')`,
      );
      const token = randomUUID();
      sessions.set(token, { email, name });
      res.writeHead(201, {
        "Content-Type": "application/json",
        "Set-Cookie": `sid=${token}; Path=/; HttpOnly`,
      });
      res.end(JSON.stringify({ user: { email, name } }));
      return;
    }

    if (urlPath === "/api/login" && req.method === "POST") {
      const body = await readJsonBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const found = await executeProjectSql(
        ownerId,
        projectId,
        `SELECT email, name, password FROM users WHERE email = '${email.replace(/'/g, "''")}'`,
      );
      const row = found.rows?.[0];
      if (!row || row.password !== password) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized: invalid credentials" }));
        return;
      }
      const token = randomUUID();
      sessions.set(token, { email: String(row.email), name: String(row.name) });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": `sid=${token}; Path=/; HttpOnly`,
      });
      res.end(JSON.stringify({ user: { email: row.email, name: row.name } }));
      return;
    }

    if (urlPath === "/api/logout" && req.method === "POST") {
      if (sid) sessions.delete(sid);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Set-Cookie": "sid=; Path=/; Max-Age=0",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (urlPath === "/api/me" && req.method === "GET") {
      if (!activeUser) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ user: activeUser }));
      return;
    }

    if (urlPath === "/api/tasks" && req.method === "GET") {
      if (!activeUser) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const rowsRes = await executeProjectSql(
        ownerId,
        projectId,
        `SELECT id, title, owner_email, completed FROM tasks WHERE owner_email = '${activeUser.email.replace(/'/g, "''")}'`,
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ tasks: rowsRes.rows ?? [] }));
      return;
    }

    if (urlPath === "/api/tasks" && req.method === "POST") {
      if (!activeUser) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const body = await readJsonBody(req);
      const title = String(body.title || "").trim();
      if (!defects.brokenValidation && title.length < 2) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Validation error: title must be at least 2 characters." }));
        return;
      }
      if (defects.brokenValidation && title.length >= 2) {
        res.writeHead(422, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Broken validation falsely rejected valid title." }));
        return;
      }
      if (!defects.skipDbInsert) {
        await executeProjectSql(
          ownerId,
          projectId,
          `INSERT INTO tasks (title, owner_email) VALUES ('${title.replace(/'/g, "''")}', '${activeUser.email.replace(/'/g, "''")}')`,
        );
        const latest = await executeProjectSql(
          ownerId,
          projectId,
          `SELECT id, title, owner_email FROM tasks WHERE owner_email = '${activeUser.email.replace(/'/g, "''")}' ORDER BY id DESC LIMIT 1`,
        );
        const created = latest.rows?.[0];
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: created.id, task: created }));
      } else {
        // Defect: returns HTTP 201 without persisting into SQLite
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: 99999, task: { id: 99999, title, owner_email: activeUser.email } }));
      }
      return;
    }

    if (urlPath.startsWith("/api/tasks/") && req.method === "DELETE") {
      const id = Number.parseInt(urlPath.split("/").pop() || "0", 10);
      await executeProjectSql(ownerId, projectId, `DELETE FROM tasks WHERE id = ${Number.isFinite(id) ? id : 0}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ deleted: id }));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    defects,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test(
  "REAL (A): Real Chromium executes registration, login, session persistence, search/filter, CRUD, SQLite persistence, and responsive layout",
  { skip: HAS_REAL_CHROMIUM ? false : "NOT VERIFIED: Chromium not installed in runtime" },
  async () => {
    const ownerId = `fqa-real-a-${randomUUID().slice(0, 8)}`;
    const projectId = `proj-${randomUUID().slice(0, 6)}`;
    const rootDir = await ensureWorkspace(ownerId, projectId);
    const session = makeSession(ownerId, projectId, "Verify TaskFlow E2E workflows");
    const app = await startFullStackTestApp(ownerId, projectId);
    const emittedMilestones = [];

    try {
      const res = await executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "run_functional_qa",
        args: {
          scope: "full_app",
          target: app.baseUrl,
          viewport_profiles: ["desktop", "mobile"],
          requirements: [
            { id: "REQ-REG", description: "User registration, session persistence, and logout work in browser" },
            { id: "REQ-TASK", description: "Task creation persists in SQLite and filters in UI" },
            { id: "REQ-RESP", description: "Mobile viewport 390px has zero horizontal overflow and menu toggles" },
          ],
          test_plan: {
            workflows: [
              {
                id: "wf-e2e-auth-crud",
                suite: "authentication",
                title: "Register, create task, filter, reload session, and logout",
                requirement_id: "REQ-REG",
                viewports: ["desktop"],
                steps: [
                  { action: "fill", target: { label: "Email Address" }, value: "{{synthetic_email}}" },
                  { action: "fill", target: { label: "Full Name" }, value: "{{synthetic_name}}" },
                  { action: "fill", target: { label: "Password" }, value: "{{synthetic_password}}" },
                  { action: "click", target: { role: "button", name: "Create Account" } },
                  { action: "wait_for", target: { selector: "#view-dashboard" }, wait_state: "visible" },
                  { action: "fill", target: { label: "New Task Title" }, value: "Alpha Verify {{synthetic_id}}" },
                  { action: "click", target: { role: "button", name: "Add Task" } },
                  { action: "assert_text", target: { selector: "#task-list" }, value: "Alpha Verify" },
                  { action: "fill", target: { placeholder: "Filter tasks..." }, value: "Alpha" },
                  { action: "assert_visible", target: { selector: "#task-list li" } },
                  { action: "click", target: { role: "button", name: "Sign Out" } },
                  { action: "wait_for", target: { selector: "#view-auth" }, wait_state: "visible" },
                ],
              },
              {
                id: "wf-mobile-drawer",
                suite: "responsive_interaction",
                title: "Mobile viewport navigation drawer and zero horizontal overflow",
                requirement_id: "REQ-RESP",
                viewports: ["mobile"],
                steps: [
                  { action: "click", target: { label: "Toggle Menu" } },
                  { action: "assert_visible", target: { selector: "#desktop-nav.is-open" } },
                ],
              },
            ],
            api_checks: [
              {
                id: "api-unauth-me",
                name: "Unauthenticated GET /api/me returns 401",
                method: "GET",
                path_or_url: "/api/me",
                expected_status: 401,
                requirement_id: "REQ-REG",
              },
              {
                id: "api-login-synth",
                name: "API login establishes cookie",
                method: "POST",
                path_or_url: "/api/login",
                body: { email: "{{synthetic_email}}", password: "{{synthetic_password}}" },
                expected_status: 200,
                requirement_id: "REQ-REG",
              },
              {
                id: "api-create-clean",
                name: "API POST /api/tasks creates task and cleans up",
                method: "POST",
                path_or_url: "/api/tasks",
                body: { title: "Synthetic API Task {{synthetic_id}}" },
                expected_status: 201,
                expected_json_keys: ["id", "task.title"],
                cleanup_path_or_url: "/api/tasks/{{id}}",
                cleanup_method: "DELETE",
                requirement_id: "REQ-TASK",
              },
            ],
            db_checks: [
              {
                id: "db-verify-task",
                name: "Verify browser-created task persisted in SQLite",
                sql: "SELECT title, owner_email FROM tasks WHERE owner_email = '{{synthetic_email}}'",
                expected_min_rows: 1,
                expected_column: "owner_email",
                expected_value: "{{synthetic_email}}",
                requirement_id: "REQ-TASK",
              },
            ],
          },
        },
        onEvent: (type, message, extra) => {
          if (type === "check_completed" && extra?.functionalQaMilestone) {
            emittedMilestones.push(String(extra.functionalQaMilestone));
          }
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.result.verification_status, "REAL", `Expected REAL verification, got: ${JSON.stringify(res.result)}`);
      assert.equal(res.result.status, "passed", `Expected passed, got failures: ${JSON.stringify(res.result.failures)}`);
      assert.equal(res.result.failures.length, 0);
      assert.equal(res.result.regressions.length, 0);
      assert.equal(res.result.unverified_requirements.length, 0);
      assert.equal(res.result.cleanup_status.status, "completed");
      assert.equal(res.result.cleanup_status.synthetic_records_created, 1);
      assert.ok(emittedMilestones.includes("Preparing Functional Test Plan"));
      assert.ok(emittedMilestones.includes("Starting Browser Test Session"));
      assert.ok(emittedMilestones.includes("Testing Registration"));
      assert.ok(emittedMilestones.includes("Verifying API Integration"));
      assert.ok(emittedMilestones.includes("Checking Database Persistence"));
      assert.ok(emittedMilestones.includes("Functional QA Completed"));

      // Verify synthetic API task was actually deleted from SQLite during cleanup!
      const remainingApiTask = await executeProjectSql(
        ownerId,
        projectId,
        "SELECT title FROM tasks WHERE title LIKE 'Synthetic API Task%'",
      );
      assert.equal(remainingApiTask.rows?.length ?? 0, 0);
    } finally {
      await app.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  },
);

test(
  "REAL (B): Real Chromium detects 5 injected defects (UI, API, Validation, DB Persistence, Responsive), repairs, retests with 0 regressions",
  { skip: HAS_REAL_CHROMIUM ? false : "NOT VERIFIED: Chromium not installed in runtime" },
  async () => {
    const ownerId = `fqa-real-b-${randomUUID().slice(0, 8)}`;
    const projectId = `proj-${randomUUID().slice(0, 6)}`;
    const rootDir = await ensureWorkspace(ownerId, projectId);
    const session = makeSession(ownerId, projectId, "Detect & verify repair of 5 functional defects");
    const app = await startFullStackTestApp(ownerId, projectId);

    try {
      await recordUndoBaselineBeforeChange({
        ownerId,
        workspaceOwnerId: ownerId,
        projectId,
        sessionId: session.id,
        relativePath: "app.js",
      });

      // Inject all 5 defects simultaneously!
      app.defects.brokenButtonHandler = true; // UI interaction failure on Add Task button
      app.defects.wrongApiEndpoint = true;
      app.defects.brokenValidation = true; // API validation 422 on valid input
      app.defects.skipDbInsert = true; // DB persistence omitted
      app.defects.mobileOverflow = true; // Responsive horizontal overflow at 390px

      // Pre-seed user so login works cleanly for isolated defect assertions
      await executeProjectSql(
        ownerId,
        projectId,
        `INSERT INTO users (email, name, password) VALUES ('tester@example.test', 'Tester', 'Pass1234!')`,
      );

      // Iteration 1: Run REAL Functional QA to catch broken UI button, API validation, DB persistence, and mobile overflow
      const iter1 = await executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "run_functional_qa",
        args: {
          scope: "full_app",
          target: app.baseUrl,
          repair_mode: "repair_enabled",
          viewport_profiles: ["desktop", "mobile"],
          requirements: [
            { id: "REQ-UI", description: "Add Task button creates visible item in DOM" },
            { id: "REQ-VAL", description: "API validates task titles correctly" },
            { id: "REQ-DB", description: "Task creation persists in SQLite" },
            { id: "REQ-MOB", description: "Mobile viewport fits without horizontal overflow" },
          ],
          test_plan: {
            workflows: [
              {
                id: "wf-ui-add-task",
                suite: "interactive_components",
                title: "Clicking Add Task creates visible DOM entry",
                requirement_id: "REQ-UI",
                viewports: ["desktop"],
                steps: [
                  { action: "fill", target: { label: "Email Address" }, value: "tester@example.test" },
                  { action: "fill", target: { label: "Password" }, value: "Pass1234!" },
                  { action: "click", target: { role: "button", name: "Sign In" } },
                  { action: "wait_for", target: { selector: "#view-dashboard" }, wait_state: "visible" },
                  { action: "fill", target: { label: "New Task Title" }, value: "Verified Task" },
                  { action: "click", target: { role: "button", name: "Add Task" } },
                  { action: "assert_text", target: { selector: "#task-list" }, value: "Verified Task" },
                ],
              },
              {
                id: "wf-mobile-fit",
                suite: "responsive_interaction",
                title: "Mobile 390px layout fits without horizontal overflow",
                requirement_id: "REQ-MOB",
                viewports: ["mobile"],
                steps: [{ action: "wait_for", wait_state: "networkidle", ms: 400 }],
              },
            ],
            api_checks: [
              {
                id: "api-auth-seed",
                name: "Sign in seeded user",
                method: "POST",
                path_or_url: "/api/login",
                body: { email: "tester@example.test", password: "Pass1234!" },
                expected_status: 200,
              },
              {
                id: "api-create-val",
                name: "Create valid task passes validation",
                method: "POST",
                path_or_url: "/api/tasks",
                body: { title: "Valid API Task" },
                expected_status: 201,
                requirement_id: "REQ-VAL",
              },
            ],
            db_checks: [
              {
                id: "db-check-row",
                name: "Valid API Task persisted in SQLite",
                sql: "SELECT title FROM tasks WHERE title = 'Valid API Task'",
                expected_min_rows: 1,
                requirement_id: "REQ-DB",
              },
            ],
          },
        },
      });

      assert.equal(iter1.result.verification_status, "REAL");
      assert.notEqual(iter1.result.status, "passed");
      const categories = new Set(iter1.result.failures.map((f) => f.category));
      assert.ok(categories.has("UI_INTERACTION_FAILURE"), `Expected UI_INTERACTION_FAILURE in ${[...categories]}`);
      assert.ok(categories.has("VALIDATION_FAILURE"), `Expected VALIDATION_FAILURE in ${[...categories]}`);
      assert.ok(categories.has("DATABASE_FAILURE"), `Expected DATABASE_FAILURE in ${[...categories]}`);
      assert.ok(categories.has("RESPONSIVE_FAILURE"), `Expected RESPONSIVE_FAILURE in ${[...categories]}`);

      // Test isolated wrong API endpoint (404 -> API_FAILURE) with UI handler fixed
      app.defects.brokenButtonHandler = false;
      app.defects.wrongApiEndpoint = true;
      app.defects.brokenValidation = false;
      app.defects.skipDbInsert = false;
      app.defects.mobileOverflow = false;

      const iter2 = await executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "run_functional_qa",
        args: {
          scope: "component",
          target: app.baseUrl,
          repair_mode: "repair_enabled",
          viewport_profiles: ["desktop"],
          fixes_applied: [{ title: "Restored Add Task listener, validation, SQLite insert, and mobile layout" }],
          test_plan: {
            workflows: [
              {
                id: "wf-ui-add-task",
                suite: "interactive_components",
                title: "Clicking Add Task submits API and updates DOM",
                viewports: ["desktop"],
                steps: [
                  { action: "fill", target: { label: "Email Address" }, value: "tester@example.test" },
                  { action: "fill", target: { label: "Password" }, value: "Pass1234!" },
                  { action: "click", target: { role: "button", name: "Sign In" } },
                  { action: "wait_for", target: { selector: "#view-dashboard" }, wait_state: "visible" },
                  { action: "fill", target: { label: "New Task Title" }, value: "Endpoint Check" },
                  { action: "click", target: { role: "button", name: "Add Task" } },
                  { action: "assert_text", target: { selector: "#task-list" }, value: "Endpoint Check" },
                ],
              },
            ],
          },
        },
      });
      assert.equal(iter2.result.verification_status, "REAL");
      assert.ok(
        iter2.result.failures.some((f) => f.category === "ROUTING_FAILURE" || f.category === "API_FAILURE"),
        `Expected API/routing failure on wrong endpoint, got ${JSON.stringify(iter2.result.failures.map((f) => f.category))}`,
      );

      // Iteration 3: Fix wrong API endpoint too, retest full workflow + DB + mobile -> passes with 0 regressions!
      app.defects.wrongApiEndpoint = false;
      const iter3 = await executeErenToolCall({
        session,
        readSet: new Set(),
        toolName: "run_functional_qa",
        args: {
          scope: "full_app",
          target: app.baseUrl,
          repair_mode: "repair_enabled",
          viewport_profiles: ["desktop", "mobile"],
          fixes_applied: [{ title: "Fixed Add Task endpoint URL to /api/tasks" }],
          requirements: [
            { id: "REQ-UI", description: "Add Task button creates visible item in DOM" },
            { id: "REQ-VAL", description: "API validates task titles correctly" },
            { id: "REQ-DB", description: "Task creation persists in SQLite" },
            { id: "REQ-MOB", description: "Mobile viewport fits without horizontal overflow" },
          ],
          test_plan: {
            workflows: [
              {
                id: "wf-ui-add-task",
                suite: "interactive_components",
                title: "Clicking Add Task creates visible DOM entry",
                requirement_id: "REQ-UI",
                viewports: ["desktop"],
                steps: [
                  { action: "fill", target: { label: "Email Address" }, value: "tester@example.test" },
                  { action: "fill", target: { label: "Password" }, value: "Pass1234!" },
                  { action: "click", target: { role: "button", name: "Sign In" } },
                  { action: "wait_for", target: { selector: "#view-dashboard" }, wait_state: "visible" },
                  { action: "fill", target: { label: "New Task Title" }, value: "Verified Task" },
                  { action: "click", target: { role: "button", name: "Add Task" } },
                  { action: "assert_text", target: { selector: "#task-list" }, value: "Verified Task" },
                ],
              },
              {
                id: "wf-mobile-fit",
                suite: "responsive_interaction",
                title: "Mobile 390px layout fits without horizontal overflow",
                requirement_id: "REQ-MOB",
                viewports: ["mobile"],
                steps: [{ action: "wait_for", wait_state: "networkidle", ms: 400 }],
              },
            ],
            api_checks: [
              {
                id: "api-auth-seed",
                name: "Sign in seeded user",
                method: "POST",
                path_or_url: "/api/login",
                body: { email: "tester@example.test", password: "Pass1234!" },
                expected_status: 200,
              },
              {
                id: "api-create-val",
                name: "Create valid task passes validation",
                method: "POST",
                path_or_url: "/api/tasks",
                body: { title: "Valid API Task" },
                expected_status: 201,
                requirement_id: "REQ-VAL",
              },
            ],
            db_checks: [
              {
                id: "db-check-row",
                name: "Valid API Task persisted in SQLite",
                sql: "SELECT title FROM tasks WHERE title = 'Valid API Task'",
                expected_min_rows: 1,
                requirement_id: "REQ-DB",
              },
            ],
          },
        },
      });

      assert.equal(iter3.result.verification_status, "REAL");
      assert.equal(iter3.result.status, "passed", `Expected clean pass on iter 3, got: ${JSON.stringify(iter3.result.failures)}`);
      assert.equal(iter3.result.failures.length, 0);
      assert.equal(iter3.result.regressions.length, 0);
      assert.equal(iter3.result.repairs[0].status, "verified");
    } finally {
      await app.close();
      rmSync(rootDir, { recursive: true, force: true });
    }
  },
);
