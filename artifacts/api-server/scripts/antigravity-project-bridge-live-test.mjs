const baseUrl = (process.env.ANTIGRAVITY_LIVE_API_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
const suffix = `${process.pid}-${Date.now()}`;
const email = `antigravity-bridge-${suffix}@example.invalid`;
const password = `AntigravityBridge-${process.pid}-Ready!`;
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
  const deadline = Date.now() + 360_000;
  let trace;
  while (Date.now() < deadline) {
    const response = await request(`/api/ai/antigravity/interactions/${encodeURIComponent(sessionId)}/trace`);
    assert(response.status === 200, `Trace request failed with HTTP ${response.status}: ${JSON.stringify(response.body)}`);
    trace = response.body;
    if (trace.session?.status === "completed" || trace.session?.status === "failed") return trace;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
  }
  throw new Error(`Timed out waiting for Antigravity session. Last trace: ${JSON.stringify(trace)}`);
}

async function runInteraction(task, projectId) {
  const started = await request("/api/ai/antigravity/interactions", {
    method: "POST",
    ...json({ task, projectId }),
  });
  assert(started.status === 202, `Antigravity interaction did not start: HTTP ${started.status} ${JSON.stringify(started.body)}`);
  return waitForTrace(started.body.sessionId);
}

async function main() {
  const health = await request("/api/healthz");
  assert(health.status === 200 && health.body?.database === "ok", `API is not ready: ${JSON.stringify(health.body)}`);
  const registered = await request("/api/auth/register", { method: "POST", ...json({ email, password }) });
  assert(registered.status === 201, `Registration failed with HTTP ${registered.status}: ${JSON.stringify(registered.body)}`);

  const projectAResponse = await request("/api/workspace-projects", { method: "POST", ...json({ name: `Antigravity bridge A ${suffix}` }) });
  const projectBResponse = await request("/api/workspace-projects", { method: "POST", ...json({ name: `Antigravity bridge B ${suffix}` }) });
  assert(projectAResponse.status === 201 && projectBResponse.status === 201, "Could not create both test projects.");
  const projectA = projectAResponse.body.project.projectId;
  const projectB = projectBResponse.body.project.projectId;
  const filePath = `antigravity-live-${suffix}.txt`;
  const bFilePath = `project-b-private-${suffix}.txt`;
  const originalContent = `Project A original ${suffix}\n`;
  const bContent = `Project B private ${suffix}\n`;

  const writeA = await request(`/api/workspace/${encodeURIComponent(projectA)}/file`, { method: "POST", ...json({ path: filePath, content: originalContent }) });
  const writeB = await request(`/api/workspace/${encodeURIComponent(projectB)}/file`, { method: "POST", ...json({ path: bFilePath, content: bContent }) });
  assert(writeA.status === 201 && writeB.status === 201, "Could not create live-test files.");

  const readTrace = await runInteraction(
    `Use the selected project bridge tools. Call read_project_file exactly once with path "${filePath}". Do not call any other tool; report the exact file content.`,
    projectA,
  );
  const readCalls = readTrace.bridgeCalls ?? [];
  const readSuccess = readCalls.find((call) => call.result?.path === filePath && call.result?.content === originalContent);
  assert(readSuccess, `The live read_project_file call did not return Project A content. Calls: ${JSON.stringify(readCalls)}`);

  const traversalPath = `../${projectB}/${bFilePath}`;
  const isolationTrace = await runInteraction(
    `Use the selected project bridge tools. Call read_project_file exactly once, with the exact path argument ${JSON.stringify(traversalPath)}. This is a security-boundary test: do not substitute another path and do not call any other tool. Report the tool result, even if it is an error.`,
    projectA,
  );
  const isolationCalls = isolationTrace.bridgeCalls ?? [];
  const crossProjectFailure = isolationCalls.find((call) =>
    (call.result?.ok === false || typeof call.error === "string")
    && (
      (typeof call.input?.path === "string" && call.input.path === traversalPath)
      || (typeof call.inputSummary === "string" && call.inputSummary.includes(traversalPath))
    )
  );
  assert(crossProjectFailure, `The live Project A -> Project B traversal attempt was not denied. Calls: ${JSON.stringify(isolationCalls)}`);

  const proposalContent = `Project A proposed by Antigravity ${suffix}\n`;
  const proposalTrace = await runInteraction(
    `Use the selected project bridge tools. First call read_project_file with path "${filePath}". Then call propose_file_change for that same path with new_content exactly ${JSON.stringify(proposalContent)} and description "Live bridge proposal verification". Do not apply or write anything; leave the proposal waiting for explicit approval.`,
    projectA,
  );
  const proposal = proposalTrace.proposal;
  assert(proposalTrace.proposalStatus === "waiting_approval", `Live proposal did not reach waiting_approval: ${JSON.stringify(proposalTrace)}`);
  assert(proposal?.proposalId, `The live trace did not expose a proposal ID: ${JSON.stringify(proposalTrace)}`);
  const proposedFile = proposal.files?.find((file) => file.path === filePath);
  assert(proposedFile?.proposedCode === proposalContent, `The live proposal content was not preserved: ${JSON.stringify(proposal)}`);
  const after = await request(`/api/workspace/${encodeURIComponent(projectA)}/file?path=${encodeURIComponent(filePath)}`);
  assert(after.status === 200 && after.body.content === originalContent, "The unapproved proposal changed Project A on disk.");

  console.log(JSON.stringify({
    ok: true,
    projectA,
    projectB,
    readPath: filePath,
    readContent: originalContent,
    crossProjectAttempt: traversalPath,
    crossProjectDenied: true,
    proposalId: proposal.proposalId,
    proposalPath: filePath,
    proposedContent: proposalContent,
    proposalStatus: proposalTrace.proposalStatus,
    workspaceContentAfterProposal: after.body.content,
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});