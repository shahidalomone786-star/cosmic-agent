import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRufloImplementationInstructions,
  reviewRufloDraft,
} from "../test-dist/ruflo-quality.cjs";

const plan = (overrides = {}) => ({
  goal: "Build a working sign-in form.",
  outcome: "Users can submit the form and receive clear feedback.",
  steps: [{ id: "form", title: "Implement form", description: "Wire fields and submission." }],
  acceptanceCriteria: [
    "The form validates required fields before submission.",
    "A successful submission shows a completion state.",
  ],
  affectedFiles: [{
    path: "src/App.tsx",
    operation: "edit",
    reason: "The current form is implemented in the app entry.",
  }],
  integrationPoints: ["Use the existing form state and submit callback."],
  edgeCases: ["Show a useful message when submission fails."],
  compatibility: ["Keep the existing page layout and keyboard interaction."],
  validationPlan: ["Test required fields, successful submission, and failure feedback."],
  ...overrides,
});

const proposal = (overrides = {}) => ({
  proposalId: "proposal-1",
  status: "proposal",
  summary: "Complete the form submission flow.",
  explanation: "Validate and submit the form with visible feedback.",
  risk: "LOW",
  affectedFiles: ["src/App.tsx"],
  addedLines: 2,
  removedLines: 1,
  plan: ["Validate fields", "Submit and show the result"],
  validationPlan: ["Test validation and submission states"],
  files: [{
    path: "src/App.tsx",
    operation: "edit",
    originalCode: "const submit = () => {};\n",
    proposedCode: "const submit = validateAndSubmit;\n",
    diff: "-const submit = () => {};\n+const submit = validateAndSubmit;\n",
    explanation: "Connect the form to the existing handler.",
  }],
  ...overrides,
});

function fakeProvider(content) {
  const calls = [];
  return {
    calls,
    provider: {
      id: "gemini",
      chat: async (request) => {
        calls.push(request);
        return { id: "review-1", model: "test", provider: "gemini", content };
      },
    },
  };
}

test("accepts a genuinely small change when every explicit criterion is met", async () => {
  const { provider, calls } = fakeProvider(JSON.stringify({
    status: "pass",
    summary: "The one-line correction meets both requested outcomes.",
    criteria: [
      { index: 0, status: "met", evidence: "The proposed handler validates the required field." },
      { index: 1, status: "met", evidence: "The submit handler reaches the existing success state." },
    ],
    gaps: [],
  }));
  const shortProposal = proposal({
    files: [{
      ...proposal().files[0],
      proposedCode: "const submit = validateAndSubmit;\n",
      addedLines: 1,
    }],
    addedLines: 1,
  });

  const review = await reviewRufloDraft({
    provider,
    model: "test",
    task: "Fix the one-line form submission wiring.",
    plan: plan(),
    proposal: shortProposal,
  });

  assert.equal(review.status, "pass");
  assert.equal(calls[0].role, "reviewer");
  assert.match(calls[0].messages[1].content, /ACCEPTANCE CRITERIA/);
  assert.match(calls[0].messages[1].content, /validateAndSubmit/);
  assert.match(calls[0].messages[0].content, /small change is acceptable/i);
});

test("requests refinement when a multi-part change is incomplete", async () => {
  const { provider } = fakeProvider(JSON.stringify({
    status: "needs_refinement",
    summary: "The form is present but has no failure feedback.",
    criteria: [
      { index: 0, status: "met", evidence: "Required fields are checked." },
      { index: 1, status: "missing", evidence: "The proposal has no completion state." },
    ],
    gaps: ["Connect the submit path to a visible success state."],
  }));

  const review = await reviewRufloDraft({
    provider,
    model: "test",
    task: "Build the complete sign-in form flow.",
    plan: plan(),
    proposal: proposal(),
  });

  assert.equal(review.status, "fail");
  assert.match(review.summary, /no failure feedback/);
  assert.ok(review.gaps.some((gap) => gap.includes("visible success state")));
  assert.ok(review.gaps.some((gap) => gap.includes("completion state")));
});

test("fails closed when a review omits acceptance-criterion evidence", async () => {
  const { provider } = fakeProvider(JSON.stringify({
    status: "pass",
    summary: "Looks good.",
    criteria: [{ index: 0, status: "met", evidence: "The form validates." }],
    gaps: [],
  }));

  await assert.rejects(
    () => reviewRufloDraft({
      provider,
      model: "test",
      task: "Build the full form flow.",
      plan: plan(),
      proposal: proposal(),
    }),
    /did not assess every acceptance criterion/,
  );
});

test("refinement instructions target review findings instead of resending the full plan", () => {
  const text = buildRufloImplementationInstructions(plan(), {
    proposal: proposal(),
    review: {
      status: "fail",
      summary: "Missing success feedback.",
      gaps: ["Show a success state after the submit callback resolves."],
    },
    attempt: 1,
  });

  assert.match(text, /Requested outcome/);
  assert.match(text, /Users can submit the form and receive clear feedback/);
  assert.match(text, /Show a success state after the submit callback resolves/);
  assert.match(text, /Previous complete draft/);
  assert.match(text, /validateAndSubmit/);
  assert.doesNotMatch(text, /Integration points|Edge cases|Compatibility requirements/);
});

test("large interactive UI work must close each missing criterion before review can pass", async () => {
  const largePlan = plan({
    goal: "Create a complete responsive product landing page.",
    outcome: "Visitors can explore the product, use the mobile navigation, and submit the demo form.",
    acceptanceCriteria: [
      "The page presents the product value, key benefits, and a clear demo call to action.",
      "The mobile navigation opens and closes with accessible state.",
      "The demo form validates required fields and presents success or failure feedback.",
      "The page remains usable at narrow mobile and wide desktop sizes.",
      "Interactive elements support keyboard focus and activation.",
    ],
    affectedFiles: [
      { path: "src/App.tsx", operation: "edit", reason: "Landing page UI and state." },
      { path: "src/styles.css", operation: "edit", reason: "Responsive page styling." },
    ],
  });
  const incomplete = proposal({
    summary: "Adds the product story and a desktop layout.",
    affectedFiles: ["src/App.tsx", "src/styles.css"],
    files: [{
      ...proposal().files[0],
      path: "src/App.tsx",
      proposedCode: "export function App(){ return <main><h1>Run better projects</h1><button>Request a demo</button></main>; }",
    }],
  });
  const firstReviewProvider = fakeProvider(JSON.stringify({
    status: "needs_refinement",
    summary: "The desktop content is present, but key interactions and responsive behavior are missing.",
    criteria: [
      { index: 0, status: "met", evidence: "The headline communicates the product value and includes a demo action." },
      { index: 1, status: "missing", evidence: "There is no mobile menu state or accessible expanded state." },
      { index: 2, status: "missing", evidence: "The demo action is not a validated form and has no result feedback." },
      { index: 3, status: "missing", evidence: "No responsive layout rules are proposed." },
      { index: 4, status: "missing", evidence: "The interactive control has no keyboard or focus behavior evidence." },
    ],
    gaps: [
      "Add an accessible mobile menu with open and close behavior.",
      "Implement required-field validation and visible success and failure states for the demo form.",
      "Add responsive styling for narrow mobile and desktop widths.",
      "Provide visible keyboard focus and keyboard-operable controls.",
    ],
  }));
  const incompleteReview = await reviewRufloDraft({
    provider: firstReviewProvider.provider,
    model: "test",
    task: "Create a complete responsive product landing page with usable demo submission.",
    plan: largePlan,
    proposal: incomplete,
  });
  assert.equal(incompleteReview.status, "fail");
  assert.ok(incompleteReview.gaps.length >= 4);

  const targetedInstructions = buildRufloImplementationInstructions(largePlan, {
    proposal: incomplete,
    review: incompleteReview,
    attempt: 1,
  });
  assert.match(targetedInstructions, /mobile menu/);
  assert.match(targetedInstructions, /visible success and failure states/);
  assert.match(targetedInstructions, /Previous complete draft/);
  assert.doesNotMatch(targetedInstructions, /Implementation plan:/);

  const completeProposal = proposal({
    summary: "Adds responsive content, accessible navigation, and a working demo form flow.",
    affectedFiles: ["src/App.tsx", "src/styles.css"],
    files: [
      {
        ...incomplete.files[0],
        proposedCode: [
          "export function App(){",
          "  const [menuOpen,setMenuOpen]=useState(false);",
          "  const [status,setStatus]=useState('idle');",
          "  return <main><button aria-expanded={menuOpen} onClick={()=>setMenuOpen(!menuOpen)}>Menu</button>",
          "  <nav hidden={!menuOpen}>Product · Benefits · Demo</nav>",
          "  <h1>Run better projects</h1><section>Plan, review, and deliver.</section>",
          "  <form onSubmit={submitDemo}><label>Email<input required type='email' /></label>",
          "  <button type='submit'>Request a demo</button><p role='status'>{status}</p></form></main>;",
          "}",
        ].join("\n"),
      },
      {
        ...incomplete.files[0],
        path: "src/styles.css",
        proposedCode: "@media (max-width: 640px) { main { padding: 1rem; } } @media (min-width: 900px) { main { max-width: 72rem; margin: auto; } }",
      },
    ],
  });
  const finalProvider = fakeProvider(JSON.stringify({
    status: "pass",
    summary: "All requested content, behavior, responsive layout, and accessible controls are present.",
    criteria: largePlan.acceptanceCriteria.map((_, index) => ({
      index,
      status: "met",
      evidence: `The completed proposal provides direct implementation evidence for criterion ${index + 1}.`,
    })),
    gaps: [],
  }));
  const finalReview = await reviewRufloDraft({
    provider: finalProvider.provider,
    model: "test",
    task: "Create a complete responsive product landing page with usable demo submission.",
    plan: largePlan,
    proposal: completeProposal,
  });
  assert.equal(finalReview.status, "pass");
  for (const criterion of largePlan.acceptanceCriteria) {
    assert.ok(finalProvider.calls[0].messages[1].content.includes(criterion));
  }
});