const baseUrl = (process.env.ANTIGRAVITY_LIVE_API_URL ?? "http://127.0.0.1:80").replace(/\/$/, "");
const suffix = `${process.pid}-${Date.now()}`;
const email = `antigravity-premium-${suffix}@example.invalid`;
const password = `AntigravityPremium-${process.pid}-Ready!`;
let cookie = "";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  if (cookie) headers.set("cookie", cookie);
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const setCookie = response.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { status: response.status, body };
}

function json(body) {
  return { headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function waitForTrace(sessionId) {
  const startedAt = Date.now();
  const deadline = startedAt + 360_000;
  let trace;
  while (Date.now() < deadline) {
    const response = await request(`/api/ai/antigravity/interactions/${encodeURIComponent(sessionId)}/trace`);
    assert(response.status === 200, `Trace request failed with HTTP ${response.status}: ${JSON.stringify(response.body)}`);
    trace = response.body;
    if (
      trace.session?.status === "completed"
      || trace.session?.status === "failed"
      || trace.session?.status === "cancelled"
    ) {
      return { trace, elapsedMs: Date.now() - startedAt };
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`Timed out waiting for Antigravity session. Last trace: ${JSON.stringify(trace)}`);
}

async function run() {
  let projectId;
  const seededPaths = [];
  try {
  const health = await request("/api/healthz");
  assert(health.status === 200 && health.body?.database === "ok", `API is not ready: ${JSON.stringify(health.body)}`);

  const registered = await request("/api/auth/register", {
    method: "POST",
    ...json({ email, password }),
  });
  assert(registered.status === 201, `Registration failed: HTTP ${registered.status} ${JSON.stringify(registered.body)}`);

  const projectResponse = await request("/api/workspace-projects", {
    method: "POST",
    ...json({ name: `Antigravity premium live ${suffix}` }),
  });
  assert(projectResponse.status === 201, `Project creation failed: ${JSON.stringify(projectResponse.body)}`);
  projectId = projectResponse.body.project.projectId;

  const files = {
    "index.html": "<!doctype html><html><head><link rel=\"stylesheet\" href=\"style.css\"></head><body><main><h1>Studio</h1><button id=\"cta\">Explore</button></main><script src=\"script.js\"></script></body></html>\n",
    "style.css": "body{font-family:system-ui;background:#f4f1ea;color:#171717}main{max-width:960px;margin:10vh auto;padding:48px}button{padding:12px 18px}\n",
    "script.js": "document.querySelector('#cta')?.addEventListener('click',()=>console.log('explore'));\n",
  };
  for (const [path, content] of Object.entries(files)) {
    const written = await request(`/api/workspace/${encodeURIComponent(projectId)}/file`, {
      method: "POST",
      ...json({ path, content }),
    });
    assert(written.status === 201, `Could not create ${path}: ${JSON.stringify(written.body)}`);
    seededPaths.push(path);
  }

  const task = "Make this website premium. Prepare one complete change each for index.html, style.css, and script.js. The final proposal must include all three paths.";
  const started = await request("/api/ai/antigravity/interactions", {
    method: "POST",
    ...json({ task, projectId }),
  });
  assert(started.status === 202, `Antigravity did not start: HTTP ${started.status} ${JSON.stringify(started.body)}`);

  const { trace, elapsedMs } = await waitForTrace(started.body.sessionId);
  const bridgeCalls = trace.bridgeCalls ?? [];
  const completedBridgeCalls = bridgeCalls.filter((call) => call.status === "completed");
  const names = completedBridgeCalls.map((call) => call.tool ?? call.name).filter(Boolean);
  const listCount = names.filter((name) => name === "list_project_files").length;
  const readCalls = completedBridgeCalls.filter((call) => call.tool === "read_project_file");
  const proposalCalls = completedBridgeCalls.filter((call) => call.tool === "propose_file_change");
  const stepTypes = (trace.steps ?? []).map((step) => step.type ?? step.rawType ?? "unknown");

  assert(trace.session?.status === "completed", `Live premium task did not complete: ${JSON.stringify(trace)}`);
  assert(listCount >= 1 && listCount <= 3, `Expected a bounded file listing count, got ${listCount}: ${JSON.stringify(names)}`);
  assert(readCalls.length >= 1, `Expected read_project_file after listing: ${JSON.stringify(names)}`);
  assert(proposalCalls.length >= 3, `Expected draft operations for all three files: ${JSON.stringify(names)}`);
  assert(trace.proposalStatus === "waiting_approval", `Expected waiting_approval proposal status: ${JSON.stringify(trace)}`);
  const proposal = trace.proposal;
  assert(proposal && typeof proposal.proposalId === "string" && proposal.proposalId, `Expected one registered final proposal: ${JSON.stringify(trace)}`);
  assert(proposal.status === "proposal", `Expected a proposal, not an applied result: ${JSON.stringify(proposal)}`);
  const proposalPaths = proposal.files.map((file) => file.path);
  const uniqueProposalPaths = [...new Set(proposalPaths)].sort();
  const expectedPaths = Object.keys(files).sort();
  assert(JSON.stringify(uniqueProposalPaths) === JSON.stringify(expectedPaths), `Expected one consolidated proposal covering the three seeded paths: ${JSON.stringify(proposalPaths)}`);
  assert(proposalPaths.length === new Set(proposalPaths).size, `Final proposal contains duplicate paths: ${JSON.stringify(proposalPaths)}`);

  const draftResults = proposalCalls.map((call) => call.result);
  assert(draftResults.every((result) => result?.status === "draft_updated"), `Expected only non-applyable draft results: ${JSON.stringify(draftResults)}`);
  assert(draftResults.every((result) => !Object.hasOwn(result ?? {}, "proposalId") && !Object.hasOwn(result ?? {}, "proposal")), `An intermediate tool result exposed an applyable proposal: ${JSON.stringify(draftResults)}`);
  const history = trace.proposalHistory ?? [];
  assert(history.length === proposalCalls.length, `Expected one durable history entry per draft revision: ${JSON.stringify(history)}`);
  assert(history.every((revision) => revision.status === "included" || revision.status === "superseded"), `Draft history is missing final revision status: ${JSON.stringify(history)}`);
  const includedHistory = history.filter((revision) => revision.status === "included");
  assert(includedHistory.length === proposal.files.length, `Expected one included revision per final path: ${JSON.stringify(history)}`);
  assert(includedHistory.every((revision) => proposalPaths.includes(revision.path)), `Included revision is absent from the final proposal: ${JSON.stringify(history)}`);

  const untouched = {};
  for (const path of Object.keys(files)) {
    const current = await request(`/api/workspace/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(path)}`);
    assert(current.status === 200, `Could not reread ${path}: ${JSON.stringify(current.body)}`);
    untouched[path] = current.body.content === files[path];
  }
  assert(Object.values(untouched).every(Boolean), `Unapproved proposal changed project contents: ${JSON.stringify(untouched)}`);

  const approvalResponse = await request("/api/ai/change-proposal/approve", {
    method: "POST",
    ...json({ proposalId: proposal.proposalId, action: "apply" }),
  });
  assert(approvalResponse.status === 200 && typeof approvalResponse.body?.approvalId === "string", `Explicit test-user approval failed: ${JSON.stringify(approvalResponse.body)}`);
  const appliedResponse = await request("/api/ai/change-proposal/execute", {
    method: "POST",
    ...json({ proposalId: proposal.proposalId, approvalId: approvalResponse.body.approvalId }),
  });
  assert(appliedResponse.status === 200 && appliedResponse.body?.status === "applied", `Approved proposal did not apply successfully: ${JSON.stringify(appliedResponse.body)}`);
  assert(appliedResponse.body?.validation?.status === "pass", `Approved proposal did not pass local validation: ${JSON.stringify(appliedResponse.body?.validation)}`);
  const appliedContents = {};
  for (const file of proposal.files) {
    const current = await request(`/api/workspace/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(file.path)}`);
    assert(current.status === 200, `Could not verify approved ${file.path}: ${JSON.stringify(current.body)}`);
    appliedContents[file.path] = current.body.content === file.proposedCode;
  }
  assert(Object.values(appliedContents).every(Boolean), `Approved content was not applied exactly: ${JSON.stringify(appliedContents)}`);

  console.log(JSON.stringify({
    ok: true,
    task,
    projectId,
    sessionId: started.body.sessionId,
    status: trace.session?.status,
    listCount,
    readCount: readCalls.length,
    applyableProposalCount: 1,
    proposalId: proposal.proposalId,
    proposalToolCallCount: proposalCalls.length,
    proposalPaths,
    draftRevisionCount: history.length,
    supersededRevisionCount: history.filter((revision) => revision.status === "superseded").length,
    includedRevisionCount: includedHistory.length,
    proposalStatus: trace.proposalStatus,
    elapsedMs,
    bridgeSequence: names,
    traceTypes: stepTypes,
    filesUntouchedBeforeApproval: untouched,
    approvalStatus: approvalResponse.body.status,
    appliedStatus: appliedResponse.body.status,
    validationStatus: appliedResponse.body.validation.status,
    filesMatchApprovedContentAfterApproval: appliedContents,
  }, null, 2));
  } finally {
    if (projectId) {
      for (const path of seededPaths) {
        await request(`/api/workspace/${encodeURIComponent(projectId)}/file?path=${encodeURIComponent(path)}`, { method: "DELETE" }).catch(() => undefined);
      }
    }
  }
}

run().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});