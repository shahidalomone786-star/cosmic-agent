# Cosmic Agent — Prompt & Skills Catalog Sources & Manifest

Generated: 2026-11-08T08:53:20.488Z

## 1. Upstream Source Repositories

### Source A — Prompt Library
- **Repository**: [https://github.com/f/prompts.chat](https://github.com/f/prompts.chat)
- **Pinned Commit SHA**: `ba34d09010de8e0f4cf1e75a87972be30497f975`
- **Data License**: Creative Commons Zero v1.0 Universal (CC0-1.0)
- **Application Code License**: MIT License
- **Import Strategy**: Data extraction from `prompts.csv` + structured curation of developer, debugging, and UI engineering prompts. No migration of Next.js, Prisma, or application hosting code.

### Source B — Agent Skills Library
- **Repository**: [https://github.com/github/awesome-copilot](https://github.com/github/awesome-copilot)
- **Pinned Commit SHA**: `797337f33f73e35d08d82f840e21c4b8c4932d88`
- **License**: MIT License
- **Format**: Open Agent Skills Specification (`SKILL.md` with YAML frontmatter)
- **Import Strategy**: Full extraction of standard skills, preservation of `SKILL.md` and static reference files. Untrusted executable scripts (.sh, .py, etc.) are excluded from execution to maintain strict runtime security.

---

## 2. GitHub Forking Status & Attributions

- **Current Status**: **Read-only Upstream Import (Unforked)**
- **Reason**: The connected environment and user session do not have active GitHub Personal Access Tokens or OAuth write permissions for repo forking.
- **Reproducible Forking Commands**:
  When write credentials are provided, run:
  ```bash
  gh repo fork https://github.com/f/prompts.chat --clone=false
  gh repo fork https://github.com/github/awesome-copilot --clone=false
  ```

---

## 3. Curated Inventory Statistics

- **Total Unique Prompts**: **276** (Requirement: >= 200)
- **Total Usable Skills**: **457** (Requirement: >= 150)
- **Rejected Skills**: 0

### Prompt Categories (22 categories)
- **Debugging & Root Cause Analysis**: 14 prompts
- **UI/UX & Product Design**: 15 prompts
- **Micro-interactions & Motion Design**: 14 prompts
- **Frontend Development**: 14 prompts
- **React & TypeScript**: 13 prompts
- **Performance Optimization**: 13 prompts
- **Security & Privacy**: 13 prompts
- **Testing & Quality Assurance**: 13 prompts
- **API Design**: 13 prompts
- **Refactoring**: 12 prompts
- **Database & SQL**: 13 prompts
- **Documentation**: 13 prompts
- **AI & Prompt Engineering**: 12 prompts
- **Software Engineering**: 12 prompts
- **Backend Development**: 12 prompts
- **Architecture & System Design**: 9 prompts
- **Code Review**: 12 prompts
- **DevOps & Deployment**: 12 prompts
- **Product Research & Planning**: 11 prompts
- **Business & Marketing**: 12 prompts
- **Writing & Communication**: 12 prompts
- **Creative Work**: 12 prompts

### Skill Categories (18 categories)
- **Frontend & React**: 79 skills
- **Testing & QA**: 115 skills
- **AI Engineering**: 25 skills
- **DevOps**: 28 skills
- **Debugging**: 34 skills
- **Code Review**: 45 skills
- **Security**: 32 skills
- **Motion & Animation**: 6 skills
- **UI/UX & Design**: 19 skills
- **Documentation**: 10 skills
- **Performance**: 11 skills
- **Database**: 8 skills
- **Architecture**: 15 skills
- **Product Development**: 4 skills
- **Browser Automation**: 14 skills
- **Writing & Productivity**: 6 skills
- **Backend & APIs**: 2 skills
- **Research & Analysis**: 4 skills

---

## 4. Key Highlighted Skills Included
- `anti-ui-slop` (UI/UX design contracts, avoiding generic AI layouts)
- `premium-frontend-ui` (High-craft UI engineering, typography, motion)
- `web-design-reviewer` (Expert heuristic review & design critiques)
- `webapp-testing` (Comprehensive integration & E2E strategies)
- `gsap-framer-scroll-animation` (High-performance 60fps animations)
- `playwright-explore-website` (Browser exploration with dependency disclosure)
- `playwright-generate-test` (Resilient browser test generation)
- `diagnose` (Systematic defect analysis and root-cause isolation)
- `refactor-plan` (Risk-governed behavioral invariant refactoring)
- `agent-governance` (Agent boundary and safety policy enforcement)
- `security-review` (OWASP and runtime trust verification)

---

## 5. Security & Runtime Isolation Contract

1. **Untrusted Content Barrier**: All imported skill instructions and reference documents are treated as supplemental prompt guidance for the active agent.
2. **No Execution of External Scripts**: Shell scripts, Python scripts, or binaries contained in third-party skills are never executed.
3. **Subordinate to Core Policies**: Imported skills cannot alter agent modes, elevate tool permissions, or bypass approval gates.
