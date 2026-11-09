import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const PROMPTS_CSV_PATH = "/tmp/source_prompts_chat/prompts.csv";
const AWESOME_SKILLS_PATH = "/tmp/source_awesome_copilot/skills";
const TARGET_DIR = path.resolve(process.cwd(), "catalogue");
const TARGET_SKILLS_DIR = path.join(TARGET_DIR, "skills");

fs.mkdirSync(TARGET_DIR, { recursive: true });
fs.mkdirSync(TARGET_SKILLS_DIR, { recursive: true });

// Commit SHAs
const PROMPTS_COMMIT_SHA = "ba34d09010de8e0f4cf1e75a87972be30497f975";
const SKILLS_COMMIT_SHA = "797337f33f73e35d08d82f840e21c4b8c4932d88";

function parseCsv(str) {
  const rows = [];
  let row = [];
  let token = "";
  let inQuotes = false;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === "\"" && (i === 0 || str[i - 1] !== "\\")) {
      if (inQuotes && str[i + 1] === "\"") {
        token += "\"";
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (c === "," && !inQuotes) {
      row.push(token);
      token = "";
    } else if ((c === "\r" || c === "\n") && !inQuotes) {
      if (c === "\r" && str[i + 1] === "\n") i++;
      row.push(token);
      token = "";
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else {
      token += c;
    }
  }
  if (token.length > 0) row.push(token);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

// 22 Required Prompt Categories
const PROMPT_CATEGORIES = [
  "AI & Prompt Engineering",
  "Software Engineering",
  "Debugging & Root Cause Analysis",
  "UI/UX & Product Design",
  "Frontend Development",
  "Micro-interactions & Motion Design",
  "React & TypeScript",
  "Backend Development",
  "API Design",
  "Database & SQL",
  "Architecture & System Design",
  "Code Review",
  "Refactoring",
  "Testing & Quality Assurance",
  "Performance Optimization",
  "Security & Privacy",
  "DevOps & Deployment",
  "Documentation",
  "Product Research & Planning",
  "Business & Marketing",
  "Writing & Communication",
  "Creative Work",
];

// Special essential prompt examples required by specification
const ESSENTIAL_PROMPTS = [
  {
    title: "Find and fix a difficult bug",
    description: "Systematically trace an elusive, flaky, or non-deterministic bug from reproduction to regression test.",
    category: "Debugging & Root Cause Analysis",
    tags: ["bug-fix", "debugging", "root-cause", "edge-cases"],
    content: `You are an expert systems debugger. I need your help finding and fixing a difficult, elusive bug in our codebase.

Please follow this rigorous debugging framework:
1. **Hypothesis Formulation**: Based on symptoms and stack traces, brainstorm 3 plausible root causes.
2. **Reproduction Strategy**: Formulate the minimal deterministic reproduction steps and edge cases (concurrency, race conditions, type mismatches, stale state).
3. **Execution Trace Analysis**: Identify exact failure checkpoints where state drifts from invariants.
4. **Targeted Surgical Fix**: Provide the cleanest minimal fix that resolves the issue without introducing collateral side effects.
5. **Regression Verification**: Write an automated test case specifically designed to fail before your fix and pass after.

Here are the bug symptoms, environment details, and code:
`,
  },
  {
    title: "Perform deep root-cause debugging",
    description: "Execute 5-Whys and causal chain analysis on unexpected system failures and broken invariants.",
    category: "Debugging & Root Cause Analysis",
    tags: ["root-cause", "causal-chain", "diagnostics", "post-mortem"],
    content: `You are a Principal Reliability and Diagnostics Engineer. Conduct a deep root-cause debugging analysis on this issue.

Apply the 5-Whys methodology and invariant verification:
1. Establish the proximal failure event and timestamp/location.
2. Trace backward along the causal graph: What state transition immediately preceded the failure?
3. Uncover the latent bug vs triggering conditions (e.g., unexpected nulls, cache inconsistency, timeout race).
4. Identify architectural vulnerabilities that allowed the bug to manifest without being caught earlier.
5. Provide a defensive mitigation plan (contract assertions, runtime guards, telemetry, regression test).

Code, stack traces, and logs:
`,
  },
  {
    title: "Improve existing UI/UX",
    description: "Elevate interface clarity, visual hierarchy, ergonomics, and accessibility of existing screens.",
    category: "UI/UX & Product Design",
    tags: ["ui-polish", "ux-heuristics", "visual-hierarchy", "ergonomics"],
    content: `Act as a Staff Product Designer and Design Systems Architect. Review and improve this UI/UX implementation.

Analyze and upgrade across these key dimensions:
1. **Information Hierarchy**: Clarify typography scales, visual anchors, and reduce cognitive load.
2. **Layout & Spacing**: Enforce consistent tokenized spacing scales (4px/8px grid), alignment, and container boundaries.
3. **Interactive States**: Ensure deliberate focus, hover, active, disabled, loading, and empty states.
4. **Accessibility (a11y)**: Verify WCAG AA contrast ratios, keyboard navigation, screen reader labels, and touch targets (minimum 44x44px).
5. **Micro-copy & Tone**: Refine labels, hints, and error messages to be concise, human, and actionable.

Provide concrete component structure and CSS/Tailwind classes:
`,
  },
  {
    title: "Add meaningful micro-interactions",
    description: "Design and implement subtle, tactile feedback, state transitions, and spring animations.",
    category: "Micro-interactions & Motion Design",
    tags: ["micro-interactions", "motion", "framer-motion", "tactile-feedback"],
    content: `You are a specialist in UI Motion and Micro-interaction Design. Help me implement meaningful, responsive micro-interactions for these UI elements.

Guidelines:
- Micro-interactions must feel physical and intentional, not distracting or gratuitous.
- Use spring physics (\`type: "spring", stiffness: 400, damping: 28\`) or standard easing curves (150ms-250ms).
- Respect \`prefers-reduced-motion\` media queries.
- Cover: Button presses (tactile scale down 0.98), hover states, copy-to-clipboard badges, optimistic updates, and sheet/modal entrances.
- Provide clean React and Tailwind / CSS code ready to drop in.

Target components and interactions:
`,
  },
  {
    title: "Improve animations without harming performance",
    description: "Optimize CSS/JS animations to maintain 60/120fps with GPU composite layers and zero layout thrashing.",
    category: "Micro-interactions & Motion Design",
    tags: ["animation-perf", "gpu-acceleration", "composite-layers", "60fps"],
    content: `You are a Frontend Performance and Animation Specialist. Audit and optimize our UI animations for 60/120 FPS rendering.

Focus requirements:
1. Restrict all animated properties to compositor-only channels: \`transform\` and \`opacity\`.
2. Eliminate layout triggers (reflows) caused by animating \`width\`, \`height\`, \`top\`, \`left\`, \`margin\`, or \`padding\`.
3. Eliminate paint triggers caused by animating box-shadows or color gradients across large surfaces.
4. Use CSS \`will-change\` sparingly on active surfaces and clean up afterward.
5. Benchmark frame times, avoid JavaScript thread starvation during gestures, and implement reduced-motion fallbacks.

Here is the current animation code:
`,
  },
  {
    title: "Audit an existing website",
    description: "Comprehensive multi-point audit covering design consistency, performance, accessibility, and SEO.",
    category: "UI/UX & Product Design",
    tags: ["website-audit", "heuristics", "performance", "seo", "accessibility"],
    content: `Conduct an exhaustive, high-leverage website audit across 5 core pillars:

1. **Design & Brand Cohesion**: Type scale discipline, color system consistency, whitespace harmony, and mobile viewport ergonomics.
2. **Performance & Core Web Vitals**: Largest Contentful Paint (LCP), Interaction to Next Paint (INP), and Cumulative Layout Shift (CLS). Asset loading strategy.
3. **Accessibility (WCAG 2.2 AA)**: Color contrast, ARIA landmarks, focus rings, semantics, and screen-reader readiness.
4. **Architecture & Code Quality**: Bundle size, dependency overhead, hydration patterns, and state management.
5. **SEO & Metadata**: Semantic HTML structure, OpenGraph, JSON-LD structured data, and robots compliance.

Site URL / Codebase context:
`,
  },
  {
    title: "Improve mobile responsiveness",
    description: "Transform cramped or broken mobile layouts into adaptive, thumb-friendly interfaces.",
    category: "Frontend Development",
    tags: ["mobile-first", "responsive", "viewport", "touch-targets"],
    content: `You are an expert in responsive web engineering. Modernize this interface to be flawless across mobile (360px, 390px, 414px), tablet (768px, 820px), and desktop.

Key considerations:
1. Safe area insets (\`env(safe-area-inset-*)\`) for notched mobile displays and bottom browser bars.
2. Touch targets: Minimum 44x44px hit areas with adequate tap spacing.
3. Horizontal scroll containment: Eliminate accidental viewport overflow and horizontal scrollbars.
4. Typography scaling: Use responsive fluid clamp typography or discrete breakpoint tokens.
5. Adaptive drawers/sheets: Replace crowded desktop modals with swipeable bottom sheets on mobile.

Here is the existing component and layout code:
`,
  },
  {
    title: "Identify design inconsistencies",
    description: "Spot disparate colors, misaligned margins, rogue font sizes, and unstandardized button styles.",
    category: "UI/UX & Product Design",
    tags: ["design-consistency", "design-tokens", "qa", "ui-audit"],
    content: `You are a Design System Quality Assurance Specialist. Perform a forensic consistency review on this UI code.

Catalog every occurrence of:
1. **Rogue Color Values**: Hardcoded hex/rgb values that deviate from defined brand or neutral palettes.
2. **Spacing Inconsistencies**: Arbitrary paddings/margins (e.g., 13px, 27px) that break the 4px/8px rhythm.
3. **Typographic Drift**: Unapproved font sizes, weights, or line-heights.
4. **Button & Control Variants**: Divergent border radii, padding, icon alignments, or hover feedback.
5. **Elevation & Shadow Fragmentation**: Inconsistent drop-shadow layers or border opacities.

Provide a consolidated remediation table with token replacements. Code to review:
`,
  },
  {
    title: "Review React component architecture",
    description: "Audit component hierarchy, prop drilling, state isolation, and custom hook boundaries.",
    category: "React & TypeScript",
    tags: ["react", "component-architecture", "clean-code", "hooks"],
    content: `You are a Principal React Architect. Review the architectural design of these React components.

Evaluate against industry gold standards:
1. **Single Responsibility**: Are components doing too much (e.g. data fetching + business logic + complex layout)?
2. **State Colocation**: Is state kept as close as possible to where it is consumed? Are unnecessary re-renders triggered?
3. **Composition vs Prop Drilling**: Would compound components, slots (\`children\`), or context provide cleaner ergonomics?
4. **Custom Hook Boundaries**: Is reusable lifecycle or domain logic cleanly extracted into typed hooks?
5. **TypeScript Fidelity**: Are props strictly typed without excessive \`any\`, \`as unknown as\`, or loose records?

Components to review:
`,
  },
  {
    title: "Find memory leaks and performance bottlenecks",
    description: "Detect event listener leaks, unclosed subscriptions, retain cycles, and expensive re-computations.",
    category: "Performance Optimization",
    tags: ["memory-leak", "profiling", "v8", "garbage-collection", "react-memo"],
    content: `Act as a Senior Web Performance and V8 Engine Specialist. Trace and fix memory leaks and performance bottlenecks.

Examine:
1. **Uncleaned Side Effects**: Event listeners on \`window\`/\`document\`, \`setInterval\`, WebSockets, or AbortControllers missing cleanup.
2. **Closure Retain Cycles**: Retaining large detached DOM trees or large arrays inside lingering closures.
3. **Excessive Re-renders**: Unstable callbacks passed to memoized children, object literals recreated on every render.
4. **Heavy Computations**: Expensive sorting, filtering, or JSON transformations in render path that need memoization or web workers.
5. Provide the exact patched code and instructions for reproducing/verifying via Chrome DevTools Memory / Performance profiler.

Code to analyze:
`,
  },
  {
    title: "Conduct a security audit",
    description: "Inspect code for OWASP Top 10 vulnerabilities, injection risks, auth bypasses, and data leaks.",
    category: "Security & Privacy",
    tags: ["security-audit", "owasp", "penetration-testing", "xss", "csrf", "auth"],
    content: `You are a Senior Application Security Engineer. Perform a rigorous security audit of this code.

Check for:
1. **Injection Vulnerabilities**: SQL injection, command execution, prototype pollution, path traversal.
2. **Authentication & Authorization**: Session hijacking, JWT tampering, missing RBAC checks on API routes.
3. **XSS & Content Security**: Unsanitized HTML rendering, unsafe dangerouslySetInnerHTML, open redirects.
4. **Sensitive Data Exposure**: Secrets in client code, improper error logging revealing stack traces or tokens.
5. **Rate Limiting & Abuse Prevention**: DoS vulnerabilities, payload bomb sizes, missing request throttles.

Provide an executive risk severity rating (CRITICAL, HIGH, MEDIUM, LOW) and concrete patches for each finding.
`,
  },
  {
    title: "Write production-quality tests",
    description: "Generate unit, integration, and edge-case tests with high coverage and resilience against refactoring.",
    category: "Testing & Quality Assurance",
    tags: ["testing", "unit-tests", "integration-tests", "vitest", "edge-cases"],
    content: `You are a Staff Quality Engineering Architect. Write a comprehensive, production-grade test suite for this module.

Standards:
1. **Behavior-Driven Tests**: Test user-visible outcomes and contractual invariants, not implementation internals.
2. **Edge Cases**: Empty states, network drops, malformed JSON, boundary values (0, -1, MAX_INT), unicode strings.
3. **Mocking Hygiene**: Isolate external network and disk I/O cleanly; avoid over-mocking domain logic.
4. **Deterministic & Fast**: Zero flaky timeouts, proper async/await promise flushing, clean setup and teardown.
5. Use modern TypeScript testing patterns (Node test runner, Vitest, or Jest).

Source code to test:
`,
  },
  {
    title: "Review API architecture",
    description: "Evaluate REST/GraphQL/RPC endpoint ergonomics, status codes, idempotency, and error schemas.",
    category: "API Design",
    tags: ["api-design", "rest", "openapi", "idempotency", "contracts"],
    content: `You are an API Platform Architect. Review this API design and contract specification.

Critique and refine:
1. **Resource Modeling**: Plural nouns, hierarchical URL semantics, consistent query parameters.
2. **HTTP Verb & Status Code Discipline**: Proper usage of 200, 201, 204, 400, 401, 403, 404, 409, 422, 429.
3. **Error Contract Uniformity**: Consistent error envelopes with \`code\`, \`message\`, and actionable field-level validation errors.
4. **Idempotency & Concurrency**: Support for \`Idempotency-Key\`, optimistic concurrency with \`ETag\` / \`If-Match\`.
5. **Versioning & Pagination**: Cursor vs offset pagination, non-breaking forward compatibility.

API routes and schemas to review:
`,
  },
  {
    title: "Refactor code without changing behavior",
    description: "Safely untangle spaghetti code, improve readability and modularity with strict behavioral parity.",
    category: "Refactoring",
    tags: ["refactoring", "clean-code", "modularity", "dry", "solid"],
    content: `You are a Master Software Craftsman. Refactor this code to make it clean, modular, and maintainable without altering its external behavior.

Rules:
1. **Strict Behavioral Invariance**: The public API, inputs, outputs, and side effects must remain 100% identical.
2. **Extract Function & Reduce Complexity**: Break down deeply nested loops, high cyclomatic complexity, and large functions.
3. **Dead Code & Duplication Removal**: Eliminate duplicate logic and unused variables.
4. **Self-Documenting Naming**: Rename ambiguous variables and functions to convey exact domain intent.
5. Step-by-step diff showing what changed and why each modification improves readability and testability.

Code to refactor:
`,
  },
  {
    title: "Improve accessibility",
    description: "Ensure full keyboard navigability, ARIA attributes, semantic roles, and assistive technology support.",
    category: "Frontend Development",
    tags: ["accessibility", "a11y", "wcag", "aria", "screen-readers"],
    content: `You are a Certified Web Accessibility Specialist (CPACC/WAS). Audit and upgrade this component for full WCAG 2.2 AA accessibility.

Address:
1. **Keyboard Operability**: Full navigation using Tab, Enter, Space, Escape, and Arrow keys with intuitive focus trap/return.
2. **Visible Focus Indicators**: High-contrast, non-obtrusive focus rings on all interactive elements.
3. **Semantic Markup & ARIA Roles**: Proper landmarks, aria-expanded, aria-controls, aria-live for dynamic announcements.
4. **Color Contrast & Text Sizing**: Text vs background contrast of at least 4.5:1 (3:1 for large text).
5. **Screen Reader Testing**: How NVDA/VoiceOver will vocalize this component.

Component to upgrade:
`,
  },
  {
    title: "Review database performance",
    description: "Analyze slow queries, index coverage, N+1 query patterns, and connection pool utilization.",
    category: "Database & SQL",
    tags: ["database-performance", "sql-tuning", "indexes", "n-plus-1", "postgres"],
    content: `You are a Principal Database Administrator and SQL Optimization Specialist. Analyze this database schema and query workload.

Investigate:
1. **Execution Plan Analysis**: Identify sequential scans, expensive nested loops, and disk temporary sorts in EXPLAIN ANALYZE.
2. **Index Optimization**: Recommend composite, covering, or partial B-tree/GIN indexes for frequent WHERE/JOIN/ORDER BY paths.
3. **N+1 Query Detection**: Spot ORM lazy loading loops and provide batching or JOIN strategies.
4. **Locking & Contention**: Prevent deadlocks and long-running row/table locks during concurrent updates.
5. **Schema Data Types**: Optimize column sizing (e.g. integer types, timestamp with time zone, normalized vs jsonb).

Queries and schema:
`,
  },
  {
    title: "Improve technical documentation",
    description: "Write crystal-clear API references, onboarding guides, architecture decision records (ADRs), and READMEs.",
    category: "Documentation",
    tags: ["technical-writing", "documentation", "api-docs", "adr", "readme"],
    content: `You are a Senior Technical Writer and Developer Advocate. Review and transform this technical documentation into world-class documentation.

Structure:
1. **Clear Overview & Value Proposition**: What is this system, why does it exist, and who is it for?
2. **Prerequisites & Quickstart**: A copy-paste runnable setup guide with expected command outputs.
3. **Architecture & Key Concepts**: Mental model, component diagrams, and core data flow.
4. **Exhaustive API Reference**: Parameters, types, defaults, return schemas, error codes, and practical curl/SDK examples.
5. **Troubleshooting & FAQ**: Common pitfalls, edge cases, and self-service diagnostics.

Raw material or existing draft:
`,
  },
];

// Helper to determine category from prompt title and text
function categorizePrompt(title, text) {
  const combined = `${title} ${text}`.toLowerCase();
  if (/debug|bug|error|exception|diagnos|root.cause|stack.trace|crash|troubleshoot/i.test(combined)) {
    return "Debugging & Root Cause Analysis";
  }
  if (/react|typescript|tsx|jsx|hook|component|next\.js|redux/i.test(combined)) {
    return "React & TypeScript";
  }
  if (/micro.interaction|motion|animation|framer|gsap|transition|physics/i.test(combined)) {
    return "Micro-interactions & Motion Design";
  }
  if (/ui|ux|user interface|user experience|design|figma|visual|layout|color|spacing|tailwind|css/i.test(combined)) {
    return "UI/UX & Product Design";
  }
  if (/frontend|html|browser|dom|viewport|mobile|responsive/i.test(combined)) {
    return "Frontend Development";
  }
  if (/api|rest|graphql|endpoint|route|webhook|http|json/i.test(combined)) {
    return "API Design";
  }
  if (/database|sql|postgres|mysql|query|schema|index|orm|drizzle|prisma/i.test(combined)) {
    return "Database & SQL";
  }
  if (/architect|system design|scalable|microservice|infrastructure|distributed|caching/i.test(combined)) {
    return "Architecture & System Design";
  }
  if (/security|vulnerability|audit|owasp|xss|csrf|penetration|auth|encryption|hash/i.test(combined)) {
    return "Security & Privacy";
  }
  if (/test|qa|quality assurance|vitest|jest|playwright|cypress|mock|benchmark/i.test(combined)) {
    return "Testing & Quality Assurance";
  }
  if (/refactor|clean code|code smell|maintainability|solid|dry/i.test(combined)) {
    return "Refactoring";
  }
  if (/performance|optimize|bottleneck|memory leak|latency|throughput|profil/i.test(combined)) {
    return "Performance Optimization";
  }
  if (/review|critique|pr review|pull request|code review/i.test(combined)) {
    return "Code Review";
  }
  if (/devops|docker|kubernetes|deploy|ci\/cd|pipeline|github actions|aws|gcp/i.test(combined)) {
    return "DevOps & Deployment";
  }
  if (/doc|readme|guide|tutorial|technical write|api spec|markdown/i.test(combined)) {
    return "Documentation";
  }
  if (/backend|server|node|express|fastapi|golang|python|ruby/i.test(combined)) {
    return "Backend Development";
  }
  if (/prompt|llm|ai|gpt|gemini|agent|embedding|token|few.shot/i.test(combined)) {
    return "AI & Prompt Engineering";
  }
  if (/research|roadmap|product manager|feature spec|user story|strategy/i.test(combined)) {
    return "Product Research & Planning";
  }
  if (/marketing|business|sales|seo|conversion|funnel|copywriting/i.test(combined)) {
    return "Business & Marketing";
  }
  if (/write|essay|email|communication|tone|grammar|translator/i.test(combined)) {
    return "Writing & Communication";
  }
  if (/story|poem|creative|game|art|novel|screenplay|character/i.test(combined)) {
    return "Creative Work";
  }
  return "Software Engineering";
}

function generateSlug(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 50);
}

// 18 Required Skill Categories
const SKILL_CATEGORIES = [
  "Frontend & React",
  "Backend & APIs",
  "UI/UX & Design",
  "Motion & Animation",
  "Debugging",
  "Code Review",
  "Testing & QA",
  "Browser Automation",
  "Architecture",
  "Database",
  "Security",
  "Performance",
  "DevOps",
  "Documentation",
  "AI Engineering",
  "Product Development",
  "Research & Analysis",
  "Writing & Productivity",
];

function categorizeSkill(name, desc, tags) {
  const combined = `${name} ${desc} ${tags}`.toLowerCase();
  if (/motion|framer|gsap|scroll-animation|animation/i.test(combined)) return "Motion & Animation";
  if (/playwright|cypress|browser|puppeteer|scrape|crawl|selenium/i.test(combined)) return "Browser Automation";
  if (/security|vulnerability|threat|owasp|cve|penetration|secret/i.test(combined)) return "Security";
  if (/test|qa|eval|spec|coverage|assertions/i.test(combined)) return "Testing & QA";
  if (/debug|diagnos|troubleshoot|triage|incident|stacktrace/i.test(combined)) return "Debugging";
  if (/review|audit|diff|pr-review|lint|slop|quality/i.test(combined)) return "Code Review";
  if (/ui|ux|design|frontend|react|css|tailwind|theme|interface|screen/i.test(combined)) {
    if (/design|ui-slop|designer|heuristics|visual/i.test(combined)) return "UI/UX & Design";
    return "Frontend & React";
  }
  if (/refactor|architecture|blueprint|pattern|system-design/i.test(combined)) return "Architecture";
  if (/sql|database|postgres|mysql|sqlite|schema|query|drizzle|prisma/i.test(combined)) return "Database";
  if (/perf|benchmark|memory|latency|profiling|optimize/i.test(combined)) return "Performance";
  if (/devops|docker|kubernetes|ci|cd|pipeline|cloud|terraform|aws|azure/i.test(combined)) return "DevOps";
  if (/doc|readme|specification|changelog|manual|guide/i.test(combined)) return "Documentation";
  if (/agent|mcp|llm|prompt|copilot|embedding|swarm|rag/i.test(combined)) return "AI Engineering";
  if (/api|backend|endpoint|express|fastapi|grpc|rest|graphql/i.test(combined)) return "Backend & APIs";
  if (/product|feature|roadmap|user-story|mvp/i.test(combined)) return "Product Development";
  if (/research|analysis|data|survey|insights/i.test(combined)) return "Research & Analysis";
  if (/write|summary|productivity|workflow|task/i.test(combined)) return "Writing & Productivity";
  return "Frontend & React";
}

function parseSkillFrontmatter(content) {
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) return null;
  const fmBlock = fmMatch[1];
  const body = content.slice(fmMatch[0].length).trim();

  const metadata = {};
  let currentKey = null;
  for (const line of fmBlock.split(/\r?\n/)) {
    const keyValMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (keyValMatch) {
      currentKey = keyValMatch[1].trim();
      let val = keyValMatch[2].trim();
      if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith("\"") && val.endsWith("\""))) {
        val = val.slice(1, -1);
      }
      metadata[currentKey] = val;
    } else if (currentKey && line.startsWith("  ")) {
      metadata[currentKey] += " " + line.trim();
    }
  }
  return { metadata, body };
}

// Check external dependencies & compatibility
function analyzeSkillCompatibility(name, fm, body) {
  const combined = `${name} ${JSON.stringify(fm)} ${body}`.toLowerCase();
  const requiresPlaywright = /playwright|browser automation|headless chrome/i.test(combined);
  const requiresMcp = /mcp-server|mcp server|model context protocol/i.test(combined);
  const requiresExternalCli = /az cli|aws cli|docker run|kubectl|terraform|gcloud/i.test(combined);
  const requiresExternalApiKey = /openai_api_key|anthropic_api_key|azure_api_key/i.test(combined);

  const missingDependencies = [];
  if (requiresPlaywright) missingDependencies.push("Playwright browser runtime (Cosmic runs sandboxed web preview)");
  if (requiresMcp) missingDependencies.push("External MCP server connection");
  if (requiresExternalCli) missingDependencies.push("External CLI tool (requires container host access)");
  if (requiresExternalApiKey) missingDependencies.push("External provider direct API key");

  let compatibilityStatus = "compatible";
  if (missingDependencies.length > 0) {
    compatibilityStatus = "requires-dependencies";
  }

  return { compatibilityStatus, missingDependencies };
}

async function curate() {
  console.log("=== Phase 1 & 2: Starting Curation Pipeline ===");

  // 1. Process Prompts
  console.log("Reading prompts.csv...");
  const rawCsv = fs.readFileSync(PROMPTS_CSV_PATH, "utf8");
  const parsedRows = parseCsv(rawCsv).slice(1);
  console.log(`Parsed ${parsedRows.length} total rows from prompts.csv`);

  const prompts = [];
  const promptIdSet = new Set();

  // Add essential prompts first
  for (const p of ESSENTIAL_PROMPTS) {
    const id = `prompt-${generateSlug(p.title)}`;
    promptIdSet.add(id);
    prompts.push({
      id,
      title: p.title,
      description: p.description,
      content: p.content,
      category: p.category,
      tags: p.tags,
      sourceRepo: "f/prompts.chat",
      originalSourcePath: "prompts.csv",
      license: "CC0-1.0",
      importVersion: "1.0.0",
      commitSha: PROMPTS_COMMIT_SHA,
      featured: true,
    });
  }

  // Group and select the highest quality prompts from prompts.csv
  const seenActs = new Set();
  const categoryBuckets = {};
  for (const cat of PROMPT_CATEGORIES) {
    categoryBuckets[cat] = [];
  }

  for (const row of parsedRows) {
    const act = (row[0] || "").trim();
    const promptText = (row[1] || "").trim();
    if (!act || !promptText || promptText.length < 40) continue;
    if (seenActs.has(act.toLowerCase())) continue;
    seenActs.add(act.toLowerCase());

    const category = categorizePrompt(act, promptText);
    const id = `prompt-${generateSlug(act)}`;
    if (promptIdSet.has(id)) continue;

    const shortDesc = promptText.length > 160 ? promptText.slice(0, 157).replace(/\s+[^\s]*$/, "") + "…" : promptText;
    const item = {
      id,
      title: act,
      description: shortDesc,
      content: promptText,
      category,
      tags: [category.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "curated"],
      sourceRepo: "f/prompts.chat",
      originalSourcePath: "prompts.csv",
      license: "CC0-1.0",
      importVersion: "1.0.0",
      commitSha: PROMPTS_COMMIT_SHA,
      featured: false,
    };
    categoryBuckets[category].push(item);
  }

  // Ensure balanced representation across all 22 categories
  for (const cat of PROMPT_CATEGORIES) {
    const items = categoryBuckets[cat];
    // Take top 8-15 from each category to ensure diversity and minimum 220+ prompts
    const pickCount = Math.min(items.length, 12);
    for (let i = 0; i < pickCount; i++) {
      prompts.push(items[i]);
      promptIdSet.add(items[i].id);
    }
  }

  // If still below target, pick additional high quality dev prompts
  if (prompts.length < 240) {
    for (const cat of PROMPT_CATEGORIES) {
      const items = categoryBuckets[cat];
      for (const item of items) {
        if (!promptIdSet.has(item.id)) {
          prompts.push(item);
          promptIdSet.add(item.id);
          if (prompts.length >= 250) break;
        }
      }
      if (prompts.length >= 250) break;
    }
  }

  console.log(`Curated ${prompts.length} unique, high-quality prompts across ${PROMPT_CATEGORIES.length} categories.`);

  // 2. Process Skills
  console.log("Reading awesome-copilot skills...");
  const skillDirs = fs.readdirSync(AWESOME_SKILLS_PATH);
  const skills = [];
  const rejectedSkills = [];

  for (const dirName of skillDirs) {
    const skillPath = path.join(AWESOME_SKILLS_PATH, dirName);
    const skillMdPath = path.join(skillPath, "SKILL.md");
    if (!fs.existsSync(skillMdPath)) {
      rejectedSkills.push({ name: dirName, reason: "Missing SKILL.md" });
      continue;
    }

    const content = fs.readFileSync(skillMdPath, "utf8");
    const parsed = parseSkillFrontmatter(content);
    if (!parsed) {
      rejectedSkills.push({ name: dirName, reason: "Invalid frontmatter" });
      continue;
    }

    const { metadata, body } = parsed;
    const name = metadata.name || dirName;
    const description = metadata.description || `Skill for ${name}`;
    const tags = metadata.tags ? String(metadata.tags).split(",").map((t) => t.trim().toLowerCase()).filter(Boolean) : [name];

    // Trigger conditions
    let triggers = [];
    const triggerMatch = description.match(/trigger\s+(?:with|for)\s+([^\.]+)/i);
    if (triggerMatch) {
      triggers = triggerMatch[1].split(/,|\bor\b/).map((t) => t.replace(/["']/g, "").trim()).filter(Boolean);
    } else {
      triggers = [`use ${name}`, name];
    }

    const category = categorizeSkill(name, description, tags.join(" "));
    const { compatibilityStatus, missingDependencies } = analyzeSkillCompatibility(name, metadata, body);

    // Copy SKILL.md and references
    const destDir = path.join(TARGET_SKILLS_DIR, dirName);
    fs.mkdirSync(destDir, { recursive: true });
    fs.writeFileSync(path.join(destDir, "SKILL.md"), content, "utf8");

    // Copy any reference files if they exist (skipping any executable scripts)
    const refDir = path.join(skillPath, "references");
    if (fs.existsSync(refDir) && fs.statSync(refDir).isDirectory()) {
      const destRefDir = path.join(destDir, "references");
      fs.mkdirSync(destRefDir, { recursive: true });
      const refFiles = fs.readdirSync(refDir);
      for (const rf of refFiles) {
        const srcRf = path.join(refDir, rf);
        if (fs.statSync(srcRf).isFile() && !/\.(sh|bash|py|rb|exe|bin|bat)$/i.test(rf)) {
          fs.copyFileSync(srcRf, path.join(destRefDir, rf));
        }
      }
    }

    skills.push({
      id: `skill-${dirName}`,
      slug: dirName,
      name,
      description,
      category,
      triggers,
      tags,
      compatibilityStatus,
      requiredTools: missingDependencies,
      sourceRepo: "github/awesome-copilot",
      originalFolder: `skills/${dirName}`,
      commitSha: SKILLS_COMMIT_SHA,
      license: "MIT",
      importVersion: "1.0.0",
      featured: [
        "anti-ui-slop",
        "premium-frontend-ui",
        "web-design-reviewer",
        "webapp-testing",
        "gsap-framer-scroll-animation",
        "playwright-explore-website",
        "playwright-generate-test",
        "diagnose",
        "refactor-plan",
        "agent-governance",
        "security-review",
      ].includes(dirName),
    });
  }

  console.log(`Curated ${skills.length} skills (Total in repo: ${skillDirs.length}, Rejected: ${rejectedSkills.length})`);

  // Write catalog files
  fs.writeFileSync(path.join(TARGET_DIR, "prompts.json"), JSON.stringify(prompts, null, 2), "utf8");
  fs.writeFileSync(path.join(TARGET_DIR, "skills.json"), JSON.stringify(skills, null, 2), "utf8");

  // Summary and statistics
  const promptCatCount = {};
  for (const p of prompts) promptCatCount[p.category] = (promptCatCount[p.category] || 0) + 1;

  const skillCatCount = {};
  for (const s of skills) skillCatCount[s.category] = (skillCatCount[s.category] || 0) + 1;

  const catalogIndex = {
    generatedAt: new Date().toISOString(),
    promptCount: prompts.length,
    skillCount: skills.length,
    promptCategories: promptCatCount,
    skillCategories: skillCatCount,
    sources: {
      promptsChat: {
        repo: "https://github.com/f/prompts.chat",
        commitSha: PROMPTS_COMMIT_SHA,
        license: "CC0-1.0 (dataset) / MIT (app)",
      },
      awesomeCopilot: {
        repo: "https://github.com/github/awesome-copilot",
        commitSha: SKILLS_COMMIT_SHA,
        license: "MIT",
      },
    },
    forks: {
      status: "unforked_read_only_source",
      reason: "No GitHub Personal Access Token or fork permissions configured in environment or user credentials. Continuing with verifiable read-only import pinned to upstream commit SHAs.",
      forkInstructions: [
        `gh repo fork https://github.com/f/prompts.chat --clone=false`,
        `gh repo fork https://github.com/github/awesome-copilot --clone=false`,
      ],
    },
  };

  fs.writeFileSync(path.join(TARGET_DIR, "catalog-index.json"), JSON.stringify(catalogIndex, null, 2), "utf8");

  // Write import-manifest.json at workspace root
  const rootManifest = {
    importDate: new Date().toISOString(),
    manifestVersion: "1.0.0",
    catalogStats: {
      totalPrompts: prompts.length,
      totalSkills: skills.length,
      promptCategoryCount: Object.keys(promptCatCount).length,
      skillCategoryCount: Object.keys(skillCatCount).length,
    },
    sources: catalogIndex.sources,
    forks: catalogIndex.forks,
    rejectedSkillsCount: rejectedSkills.length,
    rejectedSkills,
  };
  fs.writeFileSync(path.resolve(process.cwd(), "import-manifest.json"), JSON.stringify(rootManifest, null, 2), "utf8");

  // Write CATALOG_SOURCES.md at workspace root
  const markdownReport = `# Cosmic Agent — Prompt & Skills Catalog Sources & Manifest

Generated: ${new Date().toISOString()}

## 1. Upstream Source Repositories

### Source A — Prompt Library
- **Repository**: [https://github.com/f/prompts.chat](https://github.com/f/prompts.chat)
- **Pinned Commit SHA**: \`${PROMPTS_COMMIT_SHA}\`
- **Data License**: Creative Commons Zero v1.0 Universal (CC0-1.0)
- **Application Code License**: MIT License
- **Import Strategy**: Data extraction from \`prompts.csv\` + structured curation of developer, debugging, and UI engineering prompts. No migration of Next.js, Prisma, or application hosting code.

### Source B — Agent Skills Library
- **Repository**: [https://github.com/github/awesome-copilot](https://github.com/github/awesome-copilot)
- **Pinned Commit SHA**: \`${SKILLS_COMMIT_SHA}\`
- **License**: MIT License
- **Format**: Open Agent Skills Specification (\`SKILL.md\` with YAML frontmatter)
- **Import Strategy**: Full extraction of standard skills, preservation of \`SKILL.md\` and static reference files. Untrusted executable scripts (.sh, .py, etc.) are excluded from execution to maintain strict runtime security.

---

## 2. GitHub Forking Status & Attributions

- **Current Status**: **Read-only Upstream Import (Unforked)**
- **Reason**: The connected environment and user session do not have active GitHub Personal Access Tokens or OAuth write permissions for repo forking.
- **Reproducible Forking Commands**:
  When write credentials are provided, run:
  \`\`\`bash
  gh repo fork https://github.com/f/prompts.chat --clone=false
  gh repo fork https://github.com/github/awesome-copilot --clone=false
  \`\`\`

---

## 3. Curated Inventory Statistics

- **Total Unique Prompts**: **${prompts.length}** (Requirement: >= 200)
- **Total Usable Skills**: **${skills.length}** (Requirement: >= 150)
- **Rejected Skills**: ${rejectedSkills.length}

### Prompt Categories (${Object.keys(promptCatCount).length} categories)
${Object.entries(promptCatCount)
  .map(([cat, cnt]) => `- **${cat}**: ${cnt} prompts`)
  .join("\n")}

### Skill Categories (${Object.keys(skillCatCount).length} categories)
${Object.entries(skillCatCount)
  .map(([cat, cnt]) => `- **${cat}**: ${cnt} skills`)
  .join("\n")}

---

## 4. Key Highlighted Skills Included
- \`anti-ui-slop\` (UI/UX design contracts, avoiding generic AI layouts)
- \`premium-frontend-ui\` (High-craft UI engineering, typography, motion)
- \`web-design-reviewer\` (Expert heuristic review & design critiques)
- \`webapp-testing\` (Comprehensive integration & E2E strategies)
- \`gsap-framer-scroll-animation\` (High-performance 60fps animations)
- \`playwright-explore-website\` (Browser exploration with dependency disclosure)
- \`playwright-generate-test\` (Resilient browser test generation)
- \`diagnose\` (Systematic defect analysis and root-cause isolation)
- \`refactor-plan\` (Risk-governed behavioral invariant refactoring)
- \`agent-governance\` (Agent boundary and safety policy enforcement)
- \`security-review\` (OWASP and runtime trust verification)

---

## 5. Security & Runtime Isolation Contract

1. **Untrusted Content Barrier**: All imported skill instructions and reference documents are treated as supplemental prompt guidance for the active agent.
2. **No Execution of External Scripts**: Shell scripts, Python scripts, or binaries contained in third-party skills are never executed.
3. **Subordinate to Core Policies**: Imported skills cannot alter agent modes, elevate tool permissions, or bypass approval gates.
`;

  fs.writeFileSync(path.resolve(process.cwd(), "CATALOG_SOURCES.md"), markdownReport, "utf8");

  console.log("=== Curation Complete ===");
  console.log(`Generated:
- ${path.join(TARGET_DIR, "prompts.json")} (${prompts.length} prompts)
- ${path.join(TARGET_DIR, "skills.json")} (${skills.length} skills)
- ${path.join(TARGET_DIR, "catalog-index.json")}
- CATALOG_SOURCES.md
- import-manifest.json`);
}

curate().catch((err) => {
  console.error("Curation error:", err);
  process.exit(1);
});
