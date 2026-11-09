import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

await mkdir("test-dist", { recursive: true });
const build = (entry, output, extra = []) => execFileSync("pnpm", [
  "exec",
  "esbuild",
  entry,
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--external:pino",
  "--external:pino-pretty",
  ...extra,
  `--outfile=${output}`,
], { cwd: process.cwd(), stdio: "inherit" });

build("src/ai/provider-manager.ts", "test-dist/ruflo-live-provider.cjs");
build("src/ruflo/ruflo-runtime.ts", "test-dist/ruflo-live-runtime.cjs");
build("src/ruflo/ruflo-planner.ts", "test-dist/ruflo-live-planner.cjs");
build("src/ruflo/ruflo-workflow.ts", "test-dist/ruflo-live-workflow.cjs");
build("src/ruflo/ruflo-quality.ts", "test-dist/ruflo-live-quality.cjs");
build("src/ruflo/ruflo-cost-tracker.ts", "test-dist/ruflo-live-cost.cjs");
build("src/ruflo/ruflo-provider-router.ts", "test-dist/ruflo-live-router.cjs");
build("test/ruflo-quality-live-apply-entry.mjs", "test-dist/ruflo-live-apply.cjs");

const providerModule = await import("../test-dist/ruflo-live-provider.cjs");
const runtimeModule = await import("../test-dist/ruflo-live-runtime.cjs");
const plannerModule = await import("../test-dist/ruflo-live-planner.cjs");
const workflowModule = await import("../test-dist/ruflo-live-workflow.cjs");
const qualityModule = await import("../test-dist/ruflo-live-quality.cjs");
const costModule = await import("../test-dist/ruflo-live-cost.cjs");
const routerModule = await import("../test-dist/ruflo-live-router.cjs");
const applyModule = await import("../test-dist/ruflo-live-apply.cjs");
const providerManager = providerModule.providerManager ?? providerModule.default?.providerManager;
const gemini = providerManager?.getProvider("gemini");
if (!gemini?.healthCheck().available) {
  throw new Error("The live Ruflo benchmark requires a configured, available Gemini provider.");
}

const { DEFAULT_RUFLO_LIMITS, runRufloSession } = runtimeModule;
const { ModelRufloPlanner } = plannerModule;
const { runRufloPreparationAgents, runRufloPreApproval } = workflowModule;
const { buildRufloImplementationInstructions, reviewRufloDraft } = qualityModule;
const { RufloCostTracker } = costModule;
const { RufloModelRouter, RufloProviderGateway } = routerModule;
const {
  approveProposal,
  executeProposal,
  isProposalPreviewable,
  markProposalValidated,
  registerProposal,
  rejectAppliedProposal,
} = applyModule;

const scenarios = [
  {
    id: "small",
    capability: "light",
    task: "Change only the existing button label in index.html from “Send request” to “Request a demo”. Do not change layout, add files, or introduce unrelated behavior.",
    checkKind: "small",
    files: {
      "index.html": [
        "<!doctype html>",
        "<html><body><main><button id=\"send-request\">Send request</button></main></body></html>",
        "",
      ].join("\n"),
    },
    validationPlan: ["Confirm only the requested button label changed."],
  },
  {
    id: "medium",
    capability: "medium",
    task: "Complete the existing contact form in index.html and app.js. Require a name, a valid email address, and a message of at least 10 characters. Show field-specific and accessible validation feedback, prevent invalid submission, and show a clear success state after valid client-side submission. Do not add a network endpoint or dependency.",
    checkKind: "form",
    files: {
      "index.html": [
        "<!doctype html>",
        "<html><head><meta charset=\"utf-8\"><title>Contact</title></head><body>",
        "<main><h1>Contact us</h1><form id=\"contact-form\">",
        "<label for=\"name\">Name</label><input id=\"name\" name=\"name\" type=\"text\">",
        "<label for=\"email\">Email</label><input id=\"email\" name=\"email\" type=\"email\">",
        "<label for=\"message\">Message</label><textarea id=\"message\" name=\"message\"></textarea>",
        "<button type=\"submit\">Send</button><p id=\"form-status\" aria-live=\"polite\"></p>",
        "</form></main><script src=\"/app.js\"></script></body></html>",
        "",
      ].join("\n"),
      "app.js": [
        "document.querySelector('#contact-form').addEventListener('submit', (event) => {",
        "  event.preventDefault();",
        "  document.querySelector('#form-status').textContent = 'Message sent.';",
        "});",
        "",
      ].join("\n"),
    },
    validationPlan: ["Exercise invalid and valid submissions in a real browser."],
  },
  {
    id: "large",
    capability: "heavy",
    task: "Upgrade the existing product landing page into a polished, responsive experience. Keep the existing files and dependencies. Provide at least four meaningful content sections, an accessible button with id=\"menu-toggle\" that controls nav id=\"site-nav\" and updates its expanded state, a demo form with required name/email/message fields (message minimum 10 characters), field-specific accessible errors and a visible success state, keyboard-operable controls, and layouts that work on mobile and desktop. The form must remain client-side; do not add a network endpoint or dependencies.",
    checkKind: "large",
    files: {
      "index.html": [
        "<!doctype html>",
        "<html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Orbit</title><link rel=\"stylesheet\" href=\"/styles.css\"></head>",
        "<body><header><a href=\"#top\">Orbit</a><nav id=\"site-nav\"><a href=\"#benefits\">Benefits</a><a href=\"#demo\">Demo</a></nav></header>",
        "<main id=\"top\"><section class=\"hero\"><h1>Work with more clarity</h1><p>Plan, review, and deliver with confidence.</p><a href=\"#demo\">Request a demo</a></section>",
        "<section id=\"benefits\"><h2>Benefits</h2><p>Bring work into focus.</p></section>",
        "<section><h2>How it works</h2><p>Plan, collaborate, and improve.</p></section>",
        "<section id=\"demo\"><h2>Request a demo</h2><form id=\"demo-form\">",
        "<label for=\"name\">Name</label><input id=\"name\" name=\"name\" type=\"text\">",
        "<label for=\"email\">Email</label><input id=\"email\" name=\"email\" type=\"email\">",
        "<label for=\"message\">Message</label><textarea id=\"message\" name=\"message\"></textarea>",
        "<button type=\"submit\">Send request</button><p id=\"form-status\" aria-live=\"polite\"></p></form></section></main>",
        "<script src=\"/app.js\"></script></body></html>",
        "",
      ].join("\n"),
      "styles.css": [
        "body { margin: 0; font: 16px sans-serif; }",
        "header, main { max-width: 70rem; margin: auto; padding: 2rem; }",
        "nav { display: flex; gap: 1rem; }",
        ".hero { min-height: 20rem; }",
        "",
      ].join("\n"),
      "app.js": [
        "document.querySelector('#demo-form').addEventListener('submit', (event) => {",
        "  event.preventDefault();",
        "  document.querySelector('#form-status').textContent = 'Thanks — we will follow up soon.';",
        "});",
        "",
      ].join("\n"),
    },
    validationPlan: [
      "Build all generated JavaScript.",
      "Render mobile and desktop layouts in Chromium.",
      "Exercise navigation, invalid form state, and successful form submission.",
    ],
  },
];

function parseJson(content) {
  const stripped = content.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Live Gemini response did not contain a JSON object.");
  return JSON.parse(stripped.slice(start, end + 1));
}

function normalizedPath(value) {
  if (typeof value !== "string") throw new Error("Gemini returned a file operation without a path.");
  const normalized = value.replace(/^\.\/+/, "").replaceAll("\\", "/");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").some((part) => part === "..")) {
    throw new Error(`Gemini returned an unsafe fixture path: ${normalized}`);
  }
  return normalized;
}

function changedLineCounts(before, after) {
  const oldLines = before.replace(/\r\n/g, "\n").split("\n");
  const newLines = after.replace(/\r\n/g, "\n").split("\n");
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) suffix += 1;
  return {
    removed: oldLines.length - prefix - suffix,
    added: newLines.length - prefix - suffix,
  };
}

function safeFixtureContext(files, selectedPaths) {
  return selectedPaths.map((filePath) => `### ${filePath}\n${files[filePath] ?? ""}`).join("\n\n");
}

async function runBrowserCheck(root, scenario, width, screenshotPath) {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const relativePath = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      const filePath = path.resolve(root, relativePath);
      if (!filePath.startsWith(`${path.resolve(root)}${path.sep}`) && filePath !== path.resolve(root, "index.html")) {
        response.writeHead(403).end("Forbidden");
        return;
      }
      let body = await readFile(filePath, "utf8");
      if (relativePath === "index.html") {
        const monitor = `<script>window.__rufloErrors=[];addEventListener('error',e=>window.__rufloErrors.push(e.message||'page error'));addEventListener('unhandledrejection',e=>window.__rufloErrors.push(String(e.reason||'unhandled rejection')));</script>`;
        const harness = `<script>
window.addEventListener('load',function(){
 const checks={}; const check=(name,ok)=>checks[name]=Boolean(ok);
 try {
  const kind=${JSON.stringify(scenario.checkKind)};
  if(kind==='small'){
   const button=document.querySelector('#send-request');
   check('single_label_change',!!button&&button.textContent.trim()==='Request a demo');
  } else {
   const form=document.querySelector(kind==='large'?'#demo-form':'#contact-form');
   const name=document.querySelector('#name'),email=document.querySelector('#email'),message=document.querySelector('#message');
   check('form_present',!!form);
   check('required_name',!!name&&name.required);
   check('valid_email_constraint',!!email&&email.type==='email'&&email.required);
   check('minimum_message_length',!!message&&message.required&&message.minLength>=10);
   if(email&&message&&form){
    email.value='not-an-email'; message.value='short'; if(name)name.value='';
    check('invalid_values_rejected',!form.checkValidity());
    email.value='rufiobench@example.com'; message.value='Please contact me about the product demo.'; if(name)name.value='Ruflo Benchmark';
    const status=document.querySelector('#form-status')||form.querySelector('[role=status],[aria-live]');
    const before=status?status.textContent.trim():'';
    form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
    const after=status?status.textContent.trim():'';
    check('valid_submit_feedback',!!after&&after!==before&&/thank|success|sent|follow up|received/i.test(after));
   }
   if(kind==='large'){
    check('multiple_content_sections',document.querySelectorAll('main section').length>=4);
    const toggle=document.querySelector('#menu-toggle');
    const nav=document.querySelector('#site-nav');
    if(innerWidth<=640){
     if(toggle&&nav){
      toggle.focus(); check('keyboard_focusable',document.activeElement===toggle);
      toggle.click();
      check('menu_open_state',toggle.getAttribute('aria-expanded')==='true'&&getComputedStyle(nav).display!=='none'&&!nav.hidden);
     } else { check('keyboard_focusable',false); check('menu_open_state',false); }
    } else {
     check('desktop_navigation_visible',!!nav&&getComputedStyle(nav).display!=='none'&&!nav.hidden);
    }
    check('no_horizontal_overflow',document.documentElement.scrollWidth<=innerWidth+1);
   }
  }
  check('no_runtime_errors',window.__rufloErrors.length===0);
 } catch(error) { checks.harness_error=String(error); }
 document.documentElement.setAttribute('data-ruflo-browser-result',encodeURIComponent(JSON.stringify(checks)));
});
</script>`;
        body = /<\/head>/i.test(body)
          ? body.replace(/<\/head>/i, `${monitor}</head>`)
          : body.replace(/<html[^>]*>/i, (html) => `${html}${monitor}`);
        body = body.replace(/<\/body>/i, `${harness}</body>`);
      }
      const extension = path.extname(relativePath);
      const contentType = extension === ".html" ? "text/html; charset=utf-8"
        : extension === ".css" ? "text/css; charset=utf-8"
          : extension === ".js" ? "text/javascript; charset=utf-8"
            : "application/octet-stream";
      response.writeHead(200, { "content-type": contentType });
      response.end(body);
    } catch {
      response.writeHead(404).end("Not found");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not start the temporary UI fixture server.");
  const url = `http://127.0.0.1:${address.port}/index.html`;
  const chromium = process.env.CHROME_BIN || "/repl/tools/bin/chromium";
  let dom;
  try {
    const args = [
      "--headless",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      `--window-size=${width},900`,
      "--dump-dom",
      ...(screenshotPath ? [`--screenshot=${screenshotPath}`] : []),
      url,
    ];
    dom = execFileSync(chromium, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 30_000,
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const result = dom.match(/data-ruflo-browser-result="([^"]+)"/)?.[1];
  assert.ok(result, `Chromium did not complete the ${scenario.id} browser assertions at ${width}px.`);
  const checks = JSON.parse(decodeURIComponent(result));
  const failed = Object.entries(checks).filter(([, passed]) => passed !== true);
  assert.deepEqual(failed, [], `${scenario.id} browser checks failed at ${width}px: ${JSON.stringify(checks)}`);
  return checks;
}

async function runScenario(scenario) {
  const sessionId = `live-quality-${scenario.id}-${randomUUID()}`;
  const tracker = new RufloCostTracker();
  const router = new RufloModelRouter([gemini]);
  const contextTokens = Math.ceil(Object.values(scenario.files).join("\n").length / 4);
  const decision = router.select({
    task: scenario.task,
    capability: scenario.capability,
    contextTokens,
    outputTokens: 8_192,
  });
  let providerStage = "planning";
  const gateway = new RufloProviderGateway(decision, tracker, {
    sessionId,
    capability: scenario.capability,
    operationStage: () => providerStage,
  });
  const fixtureRepository = {
    id: `ruflo-live-${scenario.id}`,
    owner: "local",
    name: "isolated-quality-fixture",
    branch: "main",
    defaultBranch: "main",
    webUrl: "https://example.invalid/ruflo-quality-fixture",
  };
  const planningStartedAt = Date.now();
  const session = await runRufloSession({
    sessionId,
    task: scenario.task,
    model: decision.primary.model.id,
    provider: gateway,
    costTracker: tracker,
    repository: fixtureRepository,
    planner: new ModelRufloPlanner(),
    tools: {
      execute: async (request) => {
        if (request.name === "inspect_repository") {
          const files = Object.keys(scenario.files);
          return {
            name: request.name,
            summary: `Inspected isolated ${scenario.id} fixture files.`,
            data: { files, structure: files, entryPoints: ["index.html"], context: safeFixtureContext(scenario.files, files) },
            files,
          };
        }
        if (request.name === "read_file") {
          const filePath = normalizedPath(request.input.path);
          const content = scenario.files[filePath];
          if (typeof content !== "string") throw new Error(`Fixture read is outside the inspected scope: ${filePath}`);
          return { name: request.name, summary: "Read the planned existing fixture source.", data: { path: filePath, content }, files: [filePath] };
        }
        throw new Error(`Unexpected tool in the isolated benchmark: ${request.name}`);
      },
    },
    limits: { maxRuntimeMs: 180_000 },
  });
  const planningMs = Date.now() - planningStartedAt;
  assert.equal(session.status, "proposal_ready", `${scenario.id} planning ended as ${session.status}: ${session.error?.message ?? "no error detail"}`);
  assert.ok(session.plan.acceptanceCriteria?.length, `${scenario.id} live plan omitted acceptance criteria.`);
  assert.ok(session.observations.some((observation) => observation.tool === "read_file" && observation.status === "completed"), `${scenario.id} task did not inspect a source file.`);

  async function generateProposal({ delegation, proposal: previous, review, attempt }) {
    const refinement = Boolean(previous && review);
    providerStage = refinement ? "refinement" : "implementation";
    if (refinement) tracker.recordContextReuse(session.id);
    const instructions = refinement
      ? buildRufloImplementationInstructions(delegation.plan, {
        proposal: previous,
        review: { ...review, gaps: review.gaps ?? [] },
        attempt,
      })
      : buildRufloImplementationInstructions(delegation.plan);
    const sourcePaths = refinement
      ? [...new Set(previous.files.map((file) => file.operation === "create" ? undefined : file.path).filter(Boolean))]
      : delegation.selectedFiles;
    const sourceContent = safeFixtureContext(scenario.files, sourcePaths);
    const requestTask = refinement
      ? "Targeted correction: fix only the independent-review gaps in the existing proposal."
      : delegation.task;
    const response = await gateway.chat({
      model: decision.primary.model.id,
      role: "frontend",
      temperature: 0.1,
      maxOutputTokens: 8_192,
      structuredOutput: {
        mimeType: "application/json",
        schema: {
          type: "OBJECT",
          properties: {
            files: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  path: { type: "STRING" },
                  proposedCode: { type: "STRING" },
                },
                required: ["path", "proposedCode"],
              },
            },
          },
          required: ["files"],
        },
      },
      messages: [
        {
          role: "system",
          content: [
            "Return JSON matching the supplied schema. Each proposedCode value must be complete replacement source for an existing inspected file.",
            "Implement every task requirement and every acceptance criterion. Make changes proportional to the task; a one-label task must remain one-label-sized, while a multi-part UI task requires complete behavior.",
            "Do not add dependencies, network endpoints, files outside inspected scope, or unrelated architecture. Preserve existing unrelated behavior.",
          ].join("\n"),
        },
        {
          role: "user",
          content: [
            `TASK\n${requestTask}`,
            `IMPLEMENTATION INSTRUCTIONS\n${instructions}`,
            `INSPECTED SOURCE\n${sourceContent}`,
          ].join("\n\n"),
        },
      ],
    });
    if (response.termination?.classification === "max_tokens") {
      throw new Error(`Live ${scenario.id} implementation reached the model output limit.`);
    }
    const output = parseJson(response.content);
    if (!Array.isArray(output.files) || output.files.length === 0) {
      throw new Error(`Live ${scenario.id} implementation returned no file operations.`);
    }
    const selected = new Set(delegation.selectedFiles);
    const proposalFiles = output.files.map((operation) => {
      const filePath = normalizedPath(operation.path);
      if (!selected.has(filePath) || typeof scenario.files[filePath] !== "string") {
        throw new Error(`Live ${scenario.id} implementation attempted a write outside successfully inspected files: ${filePath}`);
      }
      if (typeof operation.proposedCode !== "string" || !operation.proposedCode.trim()) {
        throw new Error(`Live ${scenario.id} implementation omitted complete source for ${filePath}.`);
      }
      const originalCode = scenario.files[filePath];
      const change = changedLineCounts(originalCode, operation.proposedCode);
      return {
        path: filePath,
        operation: "edit",
        language: path.extname(filePath).slice(1) || "text",
        originalCode,
        proposedCode: operation.proposedCode,
        diff: `--- ${filePath}\n+++ ${filePath}\n${operation.proposedCode}`,
        explanation: previous ? `Targeted refinement ${attempt}.` : `Implement the ${scenario.id} task.`,
        addedLines: change.added,
        removedLines: change.removed,
      };
    });
    return {
      proposalId: randomUUID(),
      status: "proposal",
      summary: previous ? `Targeted ${scenario.id} refinement.` : `Implement the ${scenario.id} request.`,
      explanation: `Complete isolated ${scenario.id} implementation.`,
      risk: "LOW",
      affectedFiles: proposalFiles.map((file) => file.path),
      addedLines: proposalFiles.reduce((total, file) => total + file.addedLines, 0),
      removedLines: proposalFiles.reduce((total, file) => total + file.removedLines, 0),
      plan: delegation.plan.steps.map((step) => step.title),
      validationPlan: scenario.validationPlan,
      files: proposalFiles,
    };
  }

  const liveReviews = [];
  const preparationStartedAt = Date.now();
  const prepared = await runRufloPreparationAgents({
    session,
    createProposal: (delegation) => generateProposal({ delegation }),
    reviewProposal: async (proposal, _coderExecution, delegation) => {
      providerStage = "review";
      const review = await reviewRufloDraft({
        provider: gateway,
        model: decision.primary.model.id,
        task: delegation.task,
        plan: delegation.plan,
        proposal,
      });
      liveReviews.push(review);
      return review;
    },
    refineProposal: generateProposal,
  });
  const preparationMs = Date.now() - preparationStartedAt;
  assert.ok(liveReviews.length >= 1, `${scenario.id} proposal did not receive independent live review.`);
  assert.equal(liveReviews.at(-1).status, "pass", `${scenario.id} final live review did not pass.`);
  const acceptedProposal = prepared.coder.output.proposal;
  assert.ok(acceptedProposal.files.length > 0);

  if (scenario.id === "small") {
    assert.equal(acceptedProposal.files.length, 1, "The small change must remain one file.");
    assert.equal(acceptedProposal.files[0].path, "index.html");
    assert.equal(
      acceptedProposal.files[0].proposedCode.replace("Request a demo", "Send request"),
      scenario.files["index.html"],
      "The small task must not expand into unrelated changes.",
    );
  }
  if (scenario.id === "large") {
    assert.ok(acceptedProposal.files.length >= 2, "The large task must not pass with a trivial one-file patch.");
    assert.ok(acceptedProposal.files.some((file) => file.path === "styles.css"), "The large task needs responsive styling.");
    assert.ok(acceptedProposal.files.some((file) => file.path === "app.js"), "The large task needs real interaction behavior.");
    assert.ok(acceptedProposal.addedLines + acceptedProposal.removedLines > 4, "The large task must not pass with a 2–4 line patch.");
  }

  const preApprovalStartedAt = Date.now();
  const preApproval = await runRufloPreApproval({
    proposal: acceptedProposal,
    boundedPaths: session.selectedFiles,
    proposalAgent: prepared.coder,
    agentExecutions: prepared.executions,
    validator: async (proposal) => {
      tracker.recordDeterministicValidation(session.id);
      const bounded = new Set(session.selectedFiles);
      const valid = proposal.files.length > 0 && proposal.files.every((file) =>
        bounded.has(file.path)
        && typeof file.originalCode === "string"
        && typeof file.proposedCode === "string"
        && file.proposedCode.trim().length > 0
        && file.originalCode === scenario.files[file.path],
      );
      return valid
        ? { status: "pass", summary: "Complete file operations match successfully inspected fixture files." }
        : { status: "fail", summary: "The proposal is incomplete or outside successful inspection evidence." };
    },
    createFixProposal: async () => {
      throw new Error(`${scenario.id} deterministic pre-approval validation unexpectedly required repair.`);
    },
  });
  const preApprovalMs = Date.now() - preApprovalStartedAt;
  assert.equal(preApproval.status, "waiting_approval", `${scenario.id}: ${preApproval.message}`);
  assert.equal(preApproval.approvalRequired, true, `${scenario.id} must retain the explicit approval boundary.`);
  const proposal = preApproval.proposal;

  const tempRoot = await mkdtemp(path.join(os.tmpdir(), `ruflo-live-${scenario.id}-`));
  const ownerId = `ruflo-live-owner-${scenario.id}`;
  let applied = false;
  let verified = false;
  let browserChecks = [];
  const validationResults = [];
  try {
    for (const [filePath, content] of Object.entries(scenario.files)) {
      const destination = path.join(tempRoot, filePath);
      await mkdir(path.dirname(destination), { recursive: true });
      await writeFile(destination, content, "utf8");
    }
    registerProposal(proposal, undefined, "gemini", tempRoot, ownerId, `ruflo-${scenario.id}`, session.id);
    await assert.rejects(
      () => executeProposal(proposal.proposalId),
      /Explicit user approval is required/,
      `${scenario.id} proposal must not apply without approval.`,
    );
    const approval = approveProposal(proposal, undefined, ownerId, undefined, "apply", session.id);
    const applyResult = await executeProposal(proposal.proposalId, approval.approvalId);
    applied = applyResult.status === "applied";
    assert.equal(applied, true, `${scenario.id} approved fixture proposal did not apply.`);

    for (const file of proposal.files) {
      const written = await readFile(path.join(tempRoot, file.path), "utf8");
      assert.equal(written, file.proposedCode, `${scenario.id} applied output differs from the approved proposal.`);
    }
    tracker.recordDeterministicValidation(session.id);
    validationResults.push("approved file operations match their applied output");

    for (const file of proposal.files.filter((item) => item.path.endsWith(".js"))) {
      const compiled = path.join(tempRoot, `compiled-${path.basename(file.path)}`);
      execFileSync("pnpm", [
        "exec", "esbuild", path.join(tempRoot, file.path),
        "--bundle", "--platform=browser", "--format=esm", `--outfile=${compiled}`,
      ], { cwd: process.cwd(), stdio: "ignore" });
      assert.ok((await readFile(compiled, "utf8")).length > 0, `${scenario.id} JavaScript build is empty.`);
    }
    tracker.recordDeterministicValidation(session.id);
    validationResults.push("generated JavaScript build passed");

    const viewports = scenario.id === "large" ? [390, 1280] : [1280];
    for (const width of viewports) {
      const screenshotPath = scenario.id === "large" && width === 1280
        ? path.join(tempRoot, "large-desktop.png")
        : undefined;
      const checks = await runBrowserCheck(tempRoot, scenario, width, screenshotPath);
      browserChecks.push({ width, checks });
      tracker.recordDeterministicValidation(session.id);
      validationResults.push(`Chromium ${width}px rendered-output and interaction checks passed`);
    }

    markProposalValidated(proposal.proposalId, true);
    assert.equal(isProposalPreviewable(proposal.proposalId), true);
    verified = true;
    await rejectAppliedProposal(proposal.proposalId);
  } finally {
    if (applied && !verified) await rejectAppliedProposal(proposal.proposalId).catch(() => undefined);
    await rm(tempRoot, { recursive: true, force: true });
  }

  const efficiency = tracker.getWorkflowEfficiency(session.id);
  const usage = tracker.getSessionTotals(session.id);
  return {
    id: scenario.id,
    task: scenario.task,
    model: decision.primary.model.id,
    inspectedFiles: [...new Set(session.observations.flatMap((observation) =>
      observation.status === "completed" ? observation.result?.path ? [observation.result.path] : observation.files ?? [] : [],
    ))],
    changedFiles: acceptedProposal.files.map((file) => file.path),
    requestCounts: {
      actualProviderRequests: efficiency.totalLlmRequests,
      planning: efficiency.planningRequests,
      implementation: efficiency.implementationRequests,
      review: efficiency.reviewRequests,
      refinement: efficiency.refinementRequests,
      retriesOrFallbackAttempts: efficiency.retryRequests,
      deduplicated: efficiency.deduplicatedRequests,
      reusedContext: efficiency.reusedContext,
      independentReviewRuns: liveReviews.length,
    },
    timingsMs: {
      planning: planningMs,
      implementationAndReview: preparationMs,
      preApproval: preApprovalMs,
      total: planningMs + preparationMs + preApprovalMs,
    },
    validation: {
      status: "pass",
      actions: validationResults,
      browserChecks,
      approvalRequired: preApproval.approvalRequired,
      appliedOnlyInTemporaryFixture: true,
      fixtureRestored: true,
    },
    finalStatus: "pass",
    usage: { requests: usage.requests, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
    reviewStatuses: liveReviews.map((review) => review.status),
    refinementCount: prepared.executions.find((execution) => execution.role === "coder")?.attempts
      ? Math.max(0, prepared.executions.find((execution) => execution.role === "coder").attempts - 1)
      : 0,
  };
}

const results = [];
for (const scenario of scenarios) results.push(await runScenario(scenario));

console.log(JSON.stringify({
  provider: {
    id: gemini.id,
    available: gemini.healthCheck().available,
    configured: gemini.healthCheck().configured,
  },
  defaultRuntimeLimitMs: DEFAULT_RUFLO_LIMITS.maxRuntimeMs,
  liveResults: results,
  baseline: {
    status: "unavailable",
    reason: "The pre-optimization run against the configured Gemini model returned HTTP 503 before planning completed. No before-count or percentage improvement is claimed.",
  },
}, null, 2));
