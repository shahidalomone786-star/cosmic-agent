import assert from 'node:assert/strict';
import { test } from 'node:test';

function formatCompactPriorTurnsSummary(priorTurns, maxCapChars = 8000) {
  if (!priorTurns || priorTurns.length === 0) return "";
  const lines = [
    "Context from previous turns in this conversation (the project files remain the source of truth):",
  ];
  for (const turn of priorTurns) {
    lines.push(`--- Turn ${turn.order} ---`);
    lines.push(`User prompt: ${turn.prompt}`);
    if (turn.summary) {
      lines.push(`Final summary: ${turn.summary}`);
    }
    if (turn.changedFiles && turn.changedFiles.length > 0) {
      lines.push(`Files changed: ${turn.changedFiles.join(", ")}`);
    } else {
      lines.push("Files changed: none");
    }
  }
  let joined = lines.join("\n");
  if (joined.length > maxCapChars) {
    joined = joined.slice(joined.length - maxCapChars);
    const firstNewline = joined.indexOf("\n");
    if (firstNewline >= 0) {
      joined =
        "[Earlier context truncated to stay under cap]\n" +
        joined.slice(firstNewline + 1);
    }
  }
  return joined;
}

function isErenRateLimitError(err) {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const status = err.httpStatus ?? err.status;
  const code = err.code;
  return (
    status === 429 ||
    status === 503 ||
    code === "rate_limited" ||
    /rate limit|quota|resource exhausted|503|429/i.test(msg)
  );
}

test('formatCompactPriorTurnsSummary correctly structures turns and enforces 8000 char cap', () => {
  const turns = [
    { order: 1, prompt: 'Create API endpoint', summary: 'Created /api/v1/users', changedFiles: ['src/users.ts'] },
    { order: 2, prompt: 'Add auth middleware', summary: 'Protected with requireAuth', changedFiles: ['src/auth.ts'] }
  ];
  const summary = formatCompactPriorTurnsSummary(turns, 8000);
  assert.match(summary, /--- Turn 1 ---/);
  assert.match(summary, /User prompt: Create API endpoint/);
  assert.match(summary, /Files changed: src\/users\.ts/);
  assert.match(summary, /--- Turn 2 ---/);
  assert.match(summary, /Files changed: src\/auth\.ts/);

  // Exceed cap
  const bigList = Array.from({ length: 100 }, (_, i) => ({
    order: i + 1,
    prompt: `Task ${i} ` + 'X'.repeat(200),
    summary: `Done ${i} ` + 'Y'.repeat(200),
    changedFiles: [`src/f_${i}.ts`]
  }));
  const capped = formatCompactPriorTurnsSummary(bigList, 8000);
  assert(capped.length <= 8200);
  assert.match(capped, /Earlier context truncated to stay under cap/);
});

test('isErenRateLimitError recognizes HTTP 429, 503, rate_limited code, and quota text', () => {
  assert.equal(isErenRateLimitError({ httpStatus: 429 }), true);
  assert.equal(isErenRateLimitError({ status: 503 }), true);
  assert.equal(isErenRateLimitError({ code: 'rate_limited' }), true);
  assert.equal(isErenRateLimitError(new Error('Resource has been exhausted (e.g. check quota).')), true);
  assert.equal(isErenRateLimitError(new Error('Rate limit exceeded (HTTP 429)')), true);
  assert.equal(isErenRateLimitError(new Error('Invalid token')), false);
});
