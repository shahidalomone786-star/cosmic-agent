import { existsSync, promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type * as TsNamespace from "typescript";

const requireFromHere = createRequire(import.meta.url);

let cachedTs: typeof TsNamespace | null | undefined;

function getTypeScript(): typeof TsNamespace | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    cachedTs = requireFromHere("typescript") as typeof TsNamespace;
    return cachedTs;
  } catch {
    let dir = process.cwd();
    for (let i = 0; i < 6; i += 1) {
      const candidate = path.join(dir, "node_modules", "typescript", "lib", "typescript.js");
      if (existsSync(candidate)) {
        try {
          cachedTs = requireFromHere(candidate) as typeof TsNamespace;
          return cachedTs;
        } catch {
          break;
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  cachedTs = null;
  return null;
}

export interface ParsedTestCounts {
  framework: "node_test" | "vitest_jest" | "mocha" | "tap" | "unknown";
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  cancelled: number;
}

export type TestQualityIssueKind =
  | "empty_test_body"
  | "zero_assertions"
  | "constant_only_assertion"
  | "no_behavior_check"
  | "fake_test_script"
  | "no_tests_executed"
  | "zero_tests_passed"
  | "runner_failed"
  | "missing_required_test_files";

export interface TestQualityIssue {
  kind: TestQualityIssueKind;
  file: string;
  testName?: string;
  line?: number;
  message: string;
}

export interface TestCaseAnalysis {
  name: string;
  line: number;
  isSkipped: boolean;
  statementCount: number;
  assertionCount: number;
  behavioralAssertionCount: number;
  trivialAssertionCount: number;
  hasBehaviorCall: boolean;
  valid: boolean;
  issueKind?: TestQualityIssueKind;
}

export interface TestFileQualityReport {
  file: string;
  totalTestCases: number;
  validTestCases: number;
  placeholderTestCases: number;
  skippedTestCases: number;
  totalAssertions: number;
  behavioralAssertions: number;
  trivialAssertions: number;
  standaloneScriptMode: boolean;
  testCases: TestCaseAnalysis[];
  issues: TestQualityIssue[];
  valid: boolean;
}

export interface SuiteTestQualityResult {
  valid: boolean;
  filesAnalyzed: number;
  totalTestCases: number;
  validTestCases: number;
  placeholderTestCases: number;
  totalAssertions: number;
  behavioralAssertions: number;
  trivialAssertions: number;
  parsedCounts: ParsedTestCounts;
  files: TestFileQualityReport[];
  issues: TestQualityIssue[];
  placeholderTests: Array<{ file: string; testName: string; kind: TestQualityIssueKind; message: string }>;
  summary: string;
}

/**
 * Parses stdout + stderr from node --test, Vitest, Jest, Mocha, or generic TAP runners.
 */
export function parseTestRunnerOutput(outputText: string): ParsedTestCounts {
  const text = String(outputText || "");

  // 1. node:test summary footer (# tests N, # pass N, # fail N, # skipped N, # cancelled N)
  const nodeTests = text.match(/^\s*[ℹ#]\s*tests\s+(\d+)\b/im);
  const nodePass = text.match(/^\s*[ℹ#]\s*pass\s+(\d+)\b/im);
  const nodeFail = text.match(/^\s*[ℹ#]\s*fail\s+(\d+)\b/im);
  const nodeSkipped = text.match(/^\s*[ℹ#]\s*skipped\s+(\d+)\b/im);
  const nodeCancelled = text.match(/^\s*[ℹ#]\s*cancelled\s+(\d+)\b/im);

  if (nodeTests || nodePass || nodeFail) {
    const passed = nodePass ? Number(nodePass[1]) : 0;
    const failed = nodeFail ? Number(nodeFail[1]) : 0;
    const skipped = nodeSkipped ? Number(nodeSkipped[1]) : 0;
    const cancelled = nodeCancelled ? Number(nodeCancelled[1]) : 0;
    const tests = nodeTests ? Number(nodeTests[1]) : passed + failed + skipped + cancelled;
    return {
      framework: "node_test",
      tests,
      passed,
      failed,
      skipped,
      cancelled,
    };
  }

  // 2. Vitest / Jest: "Tests  3 passed (3)" or "Tests: 1 failed, 2 passed, 3 total"
  const vitestMatch = text.match(/Tests\s+(?:(\d+)\s+failed\s*\|?\s*)?(?:(\d+)\s+passed)?(?:\s*\|?\s*(\d+)\s+skipped)?\s*\((\d+)\)/i);
  if (vitestMatch && (vitestMatch[1] || vitestMatch[2])) {
    const failed = vitestMatch[1] ? Number(vitestMatch[1]) : 0;
    const passed = vitestMatch[2] ? Number(vitestMatch[2]) : 0;
    const skipped = vitestMatch[3] ? Number(vitestMatch[3]) : 0;
    const tests = vitestMatch[4] ? Number(vitestMatch[4]) : passed + failed + skipped;
    return {
      framework: "vitest_jest",
      tests,
      passed,
      failed,
      skipped,
      cancelled: 0,
    };
  }

  const jestMatch = text.match(/Tests:\s*(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+skipped,\s*)?(?:(\d+)\s+passed,\s*)?(\d+)\s+total/i);
  if (jestMatch) {
    const failed = jestMatch[1] ? Number(jestMatch[1]) : 0;
    const skipped = jestMatch[2] ? Number(jestMatch[2]) : 0;
    const passed = jestMatch[3] ? Number(jestMatch[3]) : 0;
    const tests = Number(jestMatch[4]);
    return {
      framework: "vitest_jest",
      tests,
      passed,
      failed,
      skipped,
      cancelled: 0,
    };
  }

  // 3. Mocha: "4 passing" / "1 failing" / "1 pending"
  const mochaPass = text.match(/\b(\d+)\s+passing\b/i);
  const mochaFail = text.match(/\b(\d+)\s+failing\b/i);
  const mochaPending = text.match(/\b(\d+)\s+pending\b/i);
  if (mochaPass || mochaFail) {
    const passed = mochaPass ? Number(mochaPass[1]) : 0;
    const failed = mochaFail ? Number(mochaFail[1]) : 0;
    const skipped = mochaPending ? Number(mochaPending[1]) : 0;
    return {
      framework: "mocha",
      tests: passed + failed + skipped,
      passed,
      failed,
      skipped,
      cancelled: 0,
    };
  }

  // 4. TAP lines ("ok 1 - ...", "not ok 2 - ...")
  const tapOk = (text.match(/^\s*ok\s+\d+/gm) ?? []).length;
  const tapNotOk = (text.match(/^\s*not ok\s+\d+/gm) ?? []).length;
  if (tapOk > 0 || tapNotOk > 0) {
    return {
      framework: "tap",
      tests: tapOk + tapNotOk,
      passed: tapOk,
      failed: tapNotOk,
      skipped: 0,
      cancelled: 0,
    };
  }

  return {
    framework: "unknown",
    tests: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    cancelled: 0,
  };
}

const TEST_RUNNER_FN_NAMES = new Set(["test", "it", "nodeTest", "spec"]);
const SUITE_CONTAINER_NAMES = new Set(["describe", "suite", "context"]);

const ASSERTION_METHODS = new Set([
  "ok",
  "equal",
  "notEqual",
  "strictEqual",
  "notStrictEqual",
  "deepEqual",
  "notDeepEqual",
  "deepStrictEqual",
  "notDeepStrictEqual",
  "match",
  "doesNotMatch",
  "throws",
  "doesNotThrow",
  "rejects",
  "doesNotReject",
  "fail",
  "ifError",
]);

function inferScriptKind(ts: typeof TsNamespace, filePath: string): TsNamespace.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return ts.ScriptKind.TS;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function getPropertyChain(ts: typeof TsNamespace, node: TsNamespace.Expression): string[] {
  if (ts.isIdentifier(node)) return [node.text];
  if (ts.isPropertyAccessExpression(node)) {
    return [...getPropertyChain(ts, node.expression), node.name.text];
  }
  if (ts.isCallExpression(node)) {
    return getPropertyChain(ts, node.expression);
  }
  return [];
}

function isSimpleLiteralExpr(
  ts: typeof TsNamespace,
  node: TsNamespace.Expression,
  localConstNames: Set<string>,
): boolean {
  let cur: TsNamespace.Expression = node;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur)) {
    cur = cur.expression;
  }
  if (
    ts.isStringLiteral(cur) ||
    ts.isNoSubstitutionTemplateLiteral(cur) ||
    ts.isNumericLiteral(cur) ||
    cur.kind === ts.SyntaxKind.TrueKeyword ||
    cur.kind === ts.SyntaxKind.FalseKeyword ||
    cur.kind === ts.SyntaxKind.NullKeyword ||
    cur.kind === ts.SyntaxKind.UndefinedKeyword
  ) {
    return true;
  }
  if (ts.isIdentifier(cur)) {
    if (cur.text === "undefined" || cur.text === "NaN" || cur.text === "Infinity") {
      return true;
    }
    return localConstNames.has(cur.text);
  }
  if (ts.isPrefixUnaryExpression(cur)) {
    return isSimpleLiteralExpr(ts, cur.operand, localConstNames);
  }
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind;
    const isPureOp =
      op === ts.SyntaxKind.PlusToken ||
      op === ts.SyntaxKind.MinusToken ||
      op === ts.SyntaxKind.AsteriskToken ||
      op === ts.SyntaxKind.SlashToken ||
      op === ts.SyntaxKind.PercentToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.LessThanToken ||
      op === ts.SyntaxKind.LessThanEqualsToken ||
      op === ts.SyntaxKind.GreaterThanToken ||
      op === ts.SyntaxKind.GreaterThanEqualsToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken;
    return (
      isPureOp &&
      isSimpleLiteralExpr(ts, cur.left, localConstNames) &&
      isSimpleLiteralExpr(ts, cur.right, localConstNames)
    );
  }
  if (ts.isArrayLiteralExpression(cur)) {
    return cur.elements.every(
      (el) => !ts.isSpreadElement(el) && isSimpleLiteralExpr(ts, el, localConstNames),
    );
  }
  if (ts.isObjectLiteralExpression(cur)) {
    return cur.properties.every(
      (p) =>
        ts.isPropertyAssignment(p) &&
        isSimpleLiteralExpr(ts, p.initializer, localConstNames),
    );
  }
  if (ts.isTemplateExpression(cur)) {
    return cur.templateSpans.every((sp) =>
      isSimpleLiteralExpr(ts, sp.expression, localConstNames),
    );
  }
  if (
    ts.isCallExpression(cur) &&
    ts.isIdentifier(cur.expression) &&
    (cur.expression.text === "Boolean" ||
      cur.expression.text === "String" ||
      cur.expression.text === "Number")
  ) {
    return cur.arguments.every((arg) => isSimpleLiteralExpr(ts, arg, localConstNames));
  }
  return false;
}

function collectLocalLiteralConsts(
  ts: typeof TsNamespace,
  node: TsNamespace.Node,
  seedConsts?: Set<string>,
): Set<string> {
  const consts = new Set<string>(seedConsts);
  const mutatedOrExternal = new Set<string>();

  const markMutated = (expr: TsNamespace.Expression) => {
    if (ts.isIdentifier(expr)) {
      mutatedOrExternal.add(expr.text);
    }
  };

  const scan = (cur: TsNamespace.Node) => {
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      const name = cur.name.text;
      if (cur.initializer && isSimpleLiteralExpr(ts, cur.initializer, consts) && !mutatedOrExternal.has(name)) {
        consts.add(name);
      } else {
        consts.delete(name);
        mutatedOrExternal.add(name);
      }
    } else if (ts.isBinaryExpression(cur) && cur.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && cur.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      markMutated(cur.left);
    } else if (ts.isPostfixUnaryExpression(cur) || ts.isPrefixUnaryExpression(cur)) {
      if (
        cur.operator === ts.SyntaxKind.PlusPlusToken ||
        cur.operator === ts.SyntaxKind.MinusMinusToken
      ) {
        markMutated(cur.operand);
      }
    }
    ts.forEachChild(cur, scan);
  };

  scan(node);
  for (const name of mutatedOrExternal) {
    consts.delete(name);
  }
  return consts;
}

function nodeContainsCallOrPropertyBehavior(
  ts: typeof TsNamespace,
  node: TsNamespace.Node,
): boolean {
  let found = false;
  const walk = (cur: TsNamespace.Node) => {
    if (found) return;
    if (
      ts.isCallExpression(cur) ||
      ts.isNewExpression(cur) ||
      ts.isAwaitExpression(cur)
    ) {
      found = true;
      return;
    }
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      found = true;
      return;
    }
    ts.forEachChild(cur, walk);
  };
  walk(node);
  return found;
}

function isExpectAssertionCall(
  ts: typeof TsNamespace,
  call: TsNamespace.CallExpression,
): { matched: boolean; targetArg?: TsNamespace.Expression; matcherArgs: TsNamespace.Expression[]; matcherName: string } {
  // Recognizes expect(target).toBe(...) / expect(target).not.toEqual(...)
  let cur: TsNamespace.Expression = call.expression;
  let matcherName = "";
  if (ts.isPropertyAccessExpression(cur)) {
    matcherName = cur.name.text;
    let inner: TsNamespace.Expression = cur.expression;
    while (ts.isPropertyAccessExpression(inner)) {
      inner = inner.expression;
    }
    if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === "expect") {
      return {
        matched: true,
        targetArg: inner.arguments[0],
        matcherArgs: [...call.arguments],
        matcherName,
      };
    }
  }
  return { matched: false, matcherArgs: [], matcherName: "" };
}

function isAssertCall(
  ts: typeof TsNamespace,
  call: TsNamespace.CallExpression,
  destructuredAsserts?: Set<string>,
): { matched: boolean; method: string; args: TsNamespace.Expression[] } {
  const expr = call.expression;
  if (ts.isIdentifier(expr)) {
    if (expr.text === "assert") {
      return { matched: true, method: "ok", args: [...call.arguments] };
    }
    if (destructuredAsserts?.has(expr.text) && ASSERTION_METHODS.has(expr.text)) {
      return { matched: true, method: expr.text, args: [...call.arguments] };
    }
  }
  const chain = getPropertyChain(ts, expr);
  if (
    chain.length === 2 &&
    (chain[0] === "assert" || chain[0] === "strictAssert") &&
    ASSERTION_METHODS.has(chain[1]!)
  ) {
    return { matched: true, method: chain[1]!, args: [...call.arguments] };
  }
  if (
    chain.length === 3 &&
    chain[0] === "assert" &&
    chain[1] === "strict" &&
    ASSERTION_METHODS.has(chain[2]!)
  ) {
    return { matched: true, method: chain[2]!, args: [...call.arguments] };
  }
  return { matched: false, method: "", args: [] };
}

function normalizeAstText(node: TsNamespace.Node, sf: TsNamespace.SourceFile): string {
  return node.getText(sf).replace(/\s+/g, "");
}

function isTrivialAssertionCall(
  ts: typeof TsNamespace,
  sf: TsNamespace.SourceFile,
  call: TsNamespace.CallExpression,
  localConsts: Set<string>,
  hasBodyBehaviorCalls: boolean,
  destructuredAsserts?: Set<string>,
): boolean {
  const assertInfo = isAssertCall(ts, call, destructuredAsserts);
  if (assertInfo.matched) {
    const { method, args } = assertInfo;
    if (method === "fail" && args.length <= 1) {
      // assert.fail() inside negative branch or error test isn't inherently constant-true,
      // but alone without behavior checks it's checked at body level.
      return false;
    }
    if (method === "throws" || method === "doesNotThrow" || method === "rejects" || method === "doesNotReject") {
      // If first arg invokes any function or behavior, valid!
      if (args[0] && nodeContainsCallOrPropertyBehavior(ts, args[0])) {
        return false;
      }
      if (args[0] && (ts.isArrowFunction(args[0]) || ts.isFunctionExpression(args[0]))) {
        // Check if inner function body has statements with calls/throws
        let hasInnerCall = false;
        const scanFn = (n: TsNamespace.Node) => {
          if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isThrowStatement(n) || ts.isPropertyAccessExpression(n)) {
            hasInnerCall = true;
          } else {
            ts.forEachChild(n, scanFn);
          }
        };
        scanFn(args[0].body);
        return !hasInnerCall;
      }
      return !hasBodyBehaviorCalls;
    }
    if (method === "ok" || method === "ifError") {
      const arg0 = args[0];
      if (!arg0) return true;
      if (isSimpleLiteralExpr(ts, arg0, localConsts)) return true;
      if (nodeContainsCallOrPropertyBehavior(ts, arg0)) return false;
      return !hasBodyBehaviorCalls && normalizeAstText(arg0, sf) === "true";
    }
    // Comparison assertions: equal(a, b), strictEqual(a, b), deepEqual(a, b), match(a, /.../)
    if (args.length >= 2) {
      const lhs = args[0]!;
      const rhs = args[1]!;
      if (normalizeAstText(lhs, sf) === normalizeAstText(rhs, sf)) {
        return true;
      }
      if (
        isSimpleLiteralExpr(ts, lhs, localConsts) &&
        isSimpleLiteralExpr(ts, rhs, localConsts)
      ) {
        return true;
      }
      if (
        method === "match" &&
        isSimpleLiteralExpr(ts, lhs, localConsts) &&
        ts.isRegularExpressionLiteral(rhs)
      ) {
        return true;
      }
      const lhsCallOrProp = nodeContainsCallOrPropertyBehavior(ts, lhs);
      const rhsCallOrProp = nodeContainsCallOrPropertyBehavior(ts, rhs);
      if (lhsCallOrProp || rhsCallOrProp) return false;
    }
    return false;
  }

  const expectInfo = isExpectAssertionCall(ts, call);
  if (expectInfo.matched) {
    const target = expectInfo.targetArg;
    if (!target) return true;
    if (expectInfo.matcherArgs[0] && normalizeAstText(target, sf) === normalizeAstText(expectInfo.matcherArgs[0], sf)) {
      return true;
    }
    if (
      isSimpleLiteralExpr(ts, target, localConsts) &&
      expectInfo.matcherArgs.every((ma) => isSimpleLiteralExpr(ts, ma, localConsts))
    ) {
      return true;
    }
    if (expectInfo.matcherArgs.length === 0 && isSimpleLiteralExpr(ts, target, localConsts)) {
      return true;
    }
    if (nodeContainsCallOrPropertyBehavior(ts, target)) return false;
    for (const ma of expectInfo.matcherArgs) {
      if (nodeContainsCallOrPropertyBehavior(ts, ma)) return false;
    }
  }

  return false;
}

function analyzeBodyAssertions(
  ts: typeof TsNamespace,
  sf: TsNamespace.SourceFile,
  bodyNode: TsNamespace.Node,
  fileLevelConsts: Set<string>,
  helperFunctions: Map<string, { assertions: number; behavioralAssertions: number }>,
  destructuredAsserts?: Set<string>,
): {
  statementCount: number;
  assertionCount: number;
  behavioralAssertionCount: number;
  trivialAssertionCount: number;
  hasBehaviorCall: boolean;
} {
  const localConsts = collectLocalLiteralConsts(ts, bodyNode, fileLevelConsts);
  let statementCount = 0;
  if (ts.isBlock(bodyNode)) {
    statementCount = bodyNode.statements.length;
  } else {
    statementCount = 1;
  }

  // First determine if body contains non-test behavioral calls (calling workspace code, fetch, http, fs, methods, imports)
  let hasBehaviorCall = false;
  const checkBehaviorCalls = (cur: TsNamespace.Node) => {
    if (hasBehaviorCall) return;
    if (ts.isCallExpression(cur)) {
      if (isSimpleLiteralExpr(ts, cur, localConsts)) {
        return;
      }
      const aInfo = isAssertCall(ts, cur, destructuredAsserts);
      const eInfo = isExpectAssertionCall(ts, cur);
      const chain = getPropertyChain(ts, cur.expression);
      const rootName = chain[0] ?? "";
      const isConsoleLog = rootName === "console";
      const isPureTimer = rootName === "setTimeout" || rootName === "Promise";
      if (!aInfo.matched && !eInfo.matched && !isConsoleLog && !isPureTimer && rootName !== "expect") {
        // Calling a real function/method (e.g., app handler, fetch, fs, imported function, etc.)
        hasBehaviorCall = true;
        return;
      }
      if (
        eInfo.matched &&
        eInfo.targetArg &&
        !isSimpleLiteralExpr(ts, eInfo.targetArg, localConsts) &&
        nodeContainsCallOrPropertyBehavior(ts, eInfo.targetArg)
      ) {
        hasBehaviorCall = true;
        return;
      }
      if (
        aInfo.matched &&
        aInfo.args.some(
          (a) =>
            !isSimpleLiteralExpr(ts, a, localConsts) &&
            nodeContainsCallOrPropertyBehavior(ts, a),
        )
      ) {
        hasBehaviorCall = true;
        return;
      }
    } else if (ts.isNewExpression(cur)) {
      hasBehaviorCall = true;
      return;
    }
    ts.forEachChild(cur, checkBehaviorCalls);
  };
  checkBehaviorCalls(bodyNode);

  let assertionCount = 0;
  let behavioralAssertionCount = 0;
  let trivialAssertionCount = 0;

  const walk = (cur: TsNamespace.Node) => {
    if (ts.isCallExpression(cur)) {
      const aInfo = isAssertCall(ts, cur, destructuredAsserts);
      const eInfo = isExpectAssertionCall(ts, cur);
      if (aInfo.matched || eInfo.matched) {
        assertionCount += 1;
        if (isTrivialAssertionCall(ts, sf, cur, localConsts, hasBehaviorCall, destructuredAsserts)) {
          trivialAssertionCount += 1;
        } else {
          behavioralAssertionCount += 1;
        }
      } else if (ts.isIdentifier(cur.expression) && helperFunctions.has(cur.expression.text)) {
        const helper = helperFunctions.get(cur.expression.text)!;
        assertionCount += helper.assertions;
        behavioralAssertionCount += helper.behavioralAssertions;
        trivialAssertionCount += Math.max(0, helper.assertions - helper.behavioralAssertions);
      }
    }
    ts.forEachChild(cur, walk);
  };
  walk(bodyNode);

  return {
    statementCount,
    assertionCount,
    behavioralAssertionCount,
    trivialAssertionCount,
    hasBehaviorCall,
  };
}

/**
 * Parses a single test file's source using TypeScript compiler AST and classifies
 * whether it contains real behavior checks vs placeholder/empty/constant-only tests.
 */
export function analyzeTestFileSourceAst(
  filePath: string,
  sourceText: string,
): TestFileQualityReport {
  const ts = getTypeScript();
  if (!ts) {
    // Regex fallback only if typescript module were somehow missing
    const hasAssertOkTrue = /\bassert(?:\.ok)?\s*\(\s*true\s*\)/.test(sourceText);
    const hasRealAssert = /\b(?:assert|expect)\b/.test(sourceText) && !hasAssertOkTrue;
    return {
      file: filePath,
      totalTestCases: 1,
      validTestCases: hasRealAssert ? 1 : 0,
      placeholderTestCases: hasRealAssert ? 0 : 1,
      skippedTestCases: 0,
      totalAssertions: hasAssertOkTrue || hasRealAssert ? 1 : 0,
      behavioralAssertions: hasRealAssert ? 1 : 0,
      trivialAssertions: hasAssertOkTrue ? 1 : 0,
      standaloneScriptMode: false,
      testCases: [],
      issues: hasRealAssert
        ? []
        : [
            {
              kind: "constant_only_assertion",
              file: filePath,
              message: `Test file '${filePath}' appears to contain only trivial/placeholder assertions.`,
            },
          ],
      valid: hasRealAssert,
    };
  }

  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    inferScriptKind(ts, filePath),
  );

  const fileLevelConsts = collectLocalLiteralConsts(ts, sf);
  const hasModuleImports = sf.statements.some(
    (st) =>
      ts.isImportDeclaration(st) ||
      (ts.isVariableStatement(st) &&
        st.declarationList.declarations.some(
          (d) =>
            d.initializer &&
            ts.isCallExpression(d.initializer) &&
            ts.isIdentifier(d.initializer.expression) &&
            d.initializer.expression.text === "require",
        )),
  );

  const destructuredAsserts = new Set<string>();
  for (const st of sf.statements) {
    if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      /^(?:node:)?assert(?:\/strict)?$/i.test(st.moduleSpecifier.text) &&
      st.importClause?.namedBindings &&
      ts.isNamedImports(st.importClause.namedBindings)
    ) {
      for (const spec of st.importClause.namedBindings.elements) {
        destructuredAsserts.add(spec.name.text);
      }
    }
  }

  // Collect local helper functions defined in the file that themselves wrap assertions
  const helperFunctions = new Map<string, { assertions: number; behavioralAssertions: number }>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && st.body) {
      const res = analyzeBodyAssertions(ts, sf, st.body, fileLevelConsts, helperFunctions, destructuredAsserts);
      if (res.assertionCount > 0) {
        helperFunctions.set(st.name.text, {
          assertions: res.assertionCount,
          behavioralAssertions: res.behavioralAssertionCount,
        });
      }
    }
  }

  const testCases: TestCaseAnalysis[] = [];
  const issues: TestQualityIssue[] = [];

  const visit = (node: TsNamespace.Node) => {
    if (ts.isCallExpression(node)) {
      const chain = getPropertyChain(ts, node.expression);
      const baseName = chain[0] ?? "";
      const modName = chain[1] ?? "";

      const isTestCall =
        TEST_RUNNER_FN_NAMES.has(baseName) ||
        (baseName === "test" && (modName === "only" || modName === "skip" || modName === "todo")) ||
        (baseName === "it" && (modName === "only" || modName === "skip" || modName === "todo"));

      const isSuiteCall = SUITE_CONTAINER_NAMES.has(baseName);

      if (isTestCall) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const firstArg = node.arguments[0];
        const testName =
          firstArg && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))
            ? firstArg.text
            : `<anonymous test line ${line}>`;

        const isExplicitSkipped = modName === "skip" || modName === "todo";
        const fnArg = [...node.arguments].find(
          (a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a),
        ) as TsNamespace.ArrowFunction | TsNamespace.FunctionExpression | undefined;

        if (isExplicitSkipped || !fnArg) {
          testCases.push({
            name: testName,
            line,
            isSkipped: true,
            statementCount: 0,
            assertionCount: 0,
            behavioralAssertionCount: 0,
            trivialAssertionCount: 0,
            hasBehaviorCall: false,
            valid: false,
            issueKind: "zero_assertions",
          });
          return;
        }

        const stats = analyzeBodyAssertions(ts, sf, fnArg.body, fileLevelConsts, helperFunctions, destructuredAsserts);
        let valid = true;
        let issueKind: TestQualityIssueKind | undefined;

        if (stats.statementCount === 0) {
          valid = false;
          issueKind = "empty_test_body";
          issues.push({
            kind: "empty_test_body",
            file: filePath,
            testName,
            line,
            message: `Test '${testName}' (${filePath}:${line}) has an empty body.`,
          });
        } else if (stats.assertionCount === 0) {
          // Throwing unconditionally or running a call without any assertion is not verifiable
          valid = false;
          issueKind = "zero_assertions";
          issues.push({
            kind: "zero_assertions",
            file: filePath,
            testName,
            line,
            message: `Test '${testName}' (${filePath}:${line}) performs zero assertions.`,
          });
        } else if (stats.behavioralAssertionCount === 0 && stats.trivialAssertionCount > 0) {
          valid = false;
          issueKind = stats.hasBehaviorCall ? "no_behavior_check" : "constant_only_assertion";
          issues.push({
            kind: issueKind,
            file: filePath,
            testName,
            line,
            message: `Test '${testName}' (${filePath}:${line}) only contains trivial/constant-only assertion(s) with no real behavior verification.`,
          });
        }

        testCases.push({
          name: testName,
          line,
          isSkipped: false,
          ...stats,
          valid,
          ...(issueKind ? { issueKind } : {}),
        });
        // Do not recurse into test callback looking for nested tests unless it's a suite container
        return;
      }

      if (isSuiteCall) {
        ts.forEachChild(node, visit);
        return;
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  // If no explicit test()/it() calls were found, evaluate top-level standalone test script
  let standaloneScriptMode = false;
  if (testCases.length === 0) {
    standaloneScriptMode = true;
    const stats = analyzeBodyAssertions(ts, sf, sf, fileLevelConsts, helperFunctions, destructuredAsserts);
    if (stats.assertionCount === 0) {
      issues.push({
        kind: "zero_assertions",
        file: filePath,
        message: `Test script '${filePath}' contains no test cases and no assertions.`,
      });
    } else if (stats.behavioralAssertionCount === 0 && stats.trivialAssertionCount > 0 && !hasModuleImports) {
      issues.push({
        kind: "constant_only_assertion",
        file: filePath,
        message: `Test script '${filePath}' only verifies constant/tautology expressions without real behavior checks.`,
      });
    } else if (stats.behavioralAssertionCount === 0 && stats.trivialAssertionCount > 0) {
      issues.push({
        kind: "constant_only_assertion",
        file: filePath,
        message: `Test script '${filePath}' only asserts trivial constant expressions.`,
      });
    }

    const standaloneValid =
      stats.assertionCount > 0 && stats.behavioralAssertionCount > 0;
    return {
      file: filePath,
      totalTestCases: standaloneValid || stats.assertionCount > 0 ? 1 : 0,
      validTestCases: standaloneValid ? 1 : 0,
      placeholderTestCases: standaloneValid ? 0 : 1,
      skippedTestCases: 0,
      totalAssertions: stats.assertionCount,
      behavioralAssertions: stats.behavioralAssertionCount,
      trivialAssertions: stats.trivialAssertionCount,
      standaloneScriptMode: true,
      testCases: [
        {
          name: `<script:${path.basename(filePath)}>`,
          line: 1,
          isSkipped: false,
          ...stats,
          valid: standaloneValid,
          ...(!standaloneValid
            ? {
                issueKind:
                  stats.assertionCount === 0 ? "zero_assertions" : "constant_only_assertion",
              }
            : {}),
        },
      ],
      issues,
      valid: standaloneValid,
    };
  }

  const validTestCases = testCases.filter((tc) => tc.valid).length;
  const skippedTestCases = testCases.filter((tc) => tc.isSkipped).length;
  const placeholderTestCases = testCases.filter((tc) => !tc.isSkipped && !tc.valid).length;
  const totalAssertions = testCases.reduce((s, tc) => s + tc.assertionCount, 0);
  const behavioralAssertions = testCases.reduce((s, tc) => s + tc.behavioralAssertionCount, 0);
  const trivialAssertions = testCases.reduce((s, tc) => s + tc.trivialAssertionCount, 0);

  const fileValid = validTestCases > 0 && placeholderTestCases === 0;
  return {
    file: filePath,
    totalTestCases: testCases.length,
    validTestCases,
    placeholderTestCases,
    skippedTestCases,
    totalAssertions,
    behavioralAssertions,
    trivialAssertions,
    standaloneScriptMode,
    testCases,
    issues,
    valid: fileValid,
  };
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  "test-dist",
]);

async function collectWorkspaceTestFiles(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, path.join(dir, entry.name)).replace(/\\/g, "/");
        if (
          /\.(?:test|spec)\.(?:mjs|cjs|js|ts|tsx|jsx)$/i.test(rel) ||
          (/^tests?\//i.test(rel) && /\.(?:mjs|cjs|js|ts|tsx|jsx)$/i.test(rel))
        ) {
          results.push(rel);
        }
      }
    }
  }
  await walk(rootDir);
  return results.sort();
}

function extractInlineNodeEvalCode(scriptCommand?: string): string | null {
  if (!scriptCommand) return null;
  const m = scriptCommand.match(/\bnode\s+(?:--eval|-e)\s+(?:"([\s\S]+?)"|'([\s\S]+?)')/);
  if (!m) return null;
  return (m[1] ?? m[2] ?? "").trim() || null;
}

function extractExplicitTestFilesFromScript(scriptCommand?: string): string[] {
  if (!scriptCommand) return [];
  const matches = scriptCommand.match(/[A-Za-z0-9_./-]+\.(?:test|spec)\.(?:mjs|cjs|js|ts|tsx|jsx)|tests?\/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js|ts|tsx|jsx)/g);
  return matches ? Array.from(new Set(matches)) : [];
}

/**
 * Validates both executed test runner output AND AST test quality of workspace test files.
 * Rejects placeholder suites (e.g. assert.ok(true), empty test bodies, zero behavioral checks)
 * while permitting minimal valid single-assertion behavioral tests.
 */
export async function validateWorkspaceTestSuite(input: {
  rootDir: string;
  scriptCommand?: string;
  executedTestFiles?: string[];
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}): Promise<SuiteTestQualityResult> {
  const combinedOutput = `${input.stdout || ""}\n${input.stderr || ""}`;
  const parsedCounts = parseTestRunnerOutput(combinedOutput);
  const issues: TestQualityIssue[] = [];

  // 1. Reject default npm boilerplate fake test script ("Error: no test specified")
  if (
    /Error:\s*no test specified/i.test(combinedOutput) ||
    (input.scriptCommand && /\bno test specified\b/i.test(input.scriptCommand))
  ) {
    issues.push({
      kind: "fake_test_script",
      file: "package.json",
      message: "package.json test script is an unconfigured placeholder ('no test specified').",
    });
  }

  // 2. Inspect inline `node -e "..."` test scripts if present for trivial constant assertions
  const inlineCode = extractInlineNodeEvalCode(input.scriptCommand);
  const files: TestFileQualityReport[] = [];
  if (inlineCode) {
    const inlineUsesAssert = /\bassert\b|\bexpect\b|\btest\s*\(/i.test(inlineCode);
    if (inlineUsesAssert) {
      const inlineReport = analyzeTestFileSourceAst("<inline package.json script>", inlineCode);
      files.push(inlineReport);
      issues.push(...inlineReport.issues);
    }
  }

  // 3. Collect candidate test files on disk
  const discoveredFiles = await collectWorkspaceTestFiles(input.rootDir);
  const scriptReferenced = extractExplicitTestFilesFromScript(input.scriptCommand);
  const candidateRelPaths = Array.from(
    new Set([...(input.executedTestFiles ?? []), ...scriptReferenced, ...discoveredFiles]),
  ).sort();

  for (const relPath of candidateRelPaths) {
    const absPath = path.resolve(input.rootDir, relPath);
    // Stay strictly inside rootDir
    if (
      absPath !== input.rootDir &&
      !absPath.startsWith(`${input.rootDir}${path.sep}`)
    ) {
      continue;
    }
    const raw = await fs.readFile(absPath, "utf8").catch(() => null);
    if (raw === null) {
      if (scriptReferenced.includes(relPath) || input.executedTestFiles?.includes(relPath)) {
        issues.push({
          kind: "missing_required_test_files",
          file: relPath,
          message: `Referenced test file '${relPath}' does not exist.`,
        });
      }
      continue;
    }
    const fileReport = analyzeTestFileSourceAst(relPath, raw);
    files.push(fileReport);
    issues.push(...fileReport.issues);
  }

  // 4. Check executed runner outcome & counts
  if (input.timedOut || input.exitCode !== 0) {
    issues.push({
      kind: "runner_failed",
      file: candidateRelPaths[0] ?? "package.json",
      message: input.timedOut
        ? "Test suite timed out before finishing."
        : `Test runner exited with non-zero code ${input.exitCode}.`,
    });
  } else if (parsedCounts.failed > 0) {
    issues.push({
      kind: "runner_failed",
      file: candidateRelPaths[0] ?? "package.json",
      message: `Test runner reported ${parsedCounts.failed} failing test(s).`,
    });
  } else if (
    parsedCounts.framework !== "unknown" &&
    parsedCounts.tests === 0 &&
    files.length > 0
  ) {
    issues.push({
      kind: "no_tests_executed",
      file: candidateRelPaths[0] ?? "package.json",
      message: "Test runner executed 0 test cases.",
    });
  } else if (
    parsedCounts.framework !== "unknown" &&
    parsedCounts.tests > 0 &&
    parsedCounts.passed === 0
  ) {
    issues.push({
      kind: "zero_tests_passed",
      file: candidateRelPaths[0] ?? "package.json",
      message: `0 of ${parsedCounts.tests} test(s) passed (skipped/cancelled: ${parsedCounts.skipped + parsedCounts.cancelled}).`,
    });
  } else if (
    parsedCounts.framework === "unknown" &&
    discoveredFiles.length > 0 &&
    !files.every((f) => f.standaloneScriptMode && f.valid && scriptReferenced.includes(f.file))
  ) {
    issues.push({
      kind: "no_tests_executed",
      file: discoveredFiles[0] ?? "package.json",
      message: `Workspace defines ${discoveredFiles.length} test file(s) (${discoveredFiles.slice(0, 3).join(", ")}), but test runner reported 0 executed framework test counts.`,
    });
  }

  // 5. Verify explicit test scripts did not omit other required *.test.*/*.spec.* files on disk
  if (scriptReferenced.length > 0 && discoveredFiles.length > scriptReferenced.length) {
    const executedSet = new Set([...scriptReferenced, ...(input.executedTestFiles ?? [])]);
    const omittedRequired = discoveredFiles.filter(
      (f) => /\.(?:test|spec)\.(?:mjs|cjs|js|ts|tsx|jsx)$/i.test(f) && !executedSet.has(f),
    );
    if (omittedRequired.length > 0) {
      issues.push({
        kind: "missing_required_test_files",
        file: omittedRequired[0]!,
        message: `Test script executes only [${scriptReferenced.join(", ")}] and skips workspace test file(s): ${omittedRequired.join(", ")}.`,
      });
    }
  }

  const totalTestCases = files.reduce((s, f) => s + f.totalTestCases, 0);
  const validTestCases = files.reduce((s, f) => s + f.validTestCases, 0);
  const placeholderTestCases = files.reduce((s, f) => s + f.placeholderTestCases, 0);
  const totalAssertions = files.reduce((s, f) => s + f.totalAssertions, 0);
  const behavioralAssertions = files.reduce((s, f) => s + f.behavioralAssertions, 0);
  const trivialAssertions = files.reduce((s, f) => s + f.trivialAssertions, 0);

  const placeholderTests: SuiteTestQualityResult["placeholderTests"] = [];
  for (const f of files) {
    for (const tc of f.testCases) {
      if (!tc.valid && !tc.isSkipped && tc.issueKind) {
        placeholderTests.push({
          file: f.file,
          testName: tc.name,
          kind: tc.issueKind,
          message: `${f.file}:${tc.line} '${tc.name}' (${tc.issueKind})`,
        });
      }
    }
  }

  // Quality gate decision:
  // - Reject any fake npm script or runner failure
  // - Reject if analyzed test files contain placeholder tests OR totalAssertions === 0
  // - Allow custom script smoke runs (e.g. node -e "console.log('TEST_OK')") ONLY when 0 workspace test files exist AND no assert.ok(true)/fake script was detected.
  const hasPlaceholderFailure = placeholderTestCases > 0 || (files.length > 0 && validTestCases === 0);
  const hasFatalIssue = issues.some((i) =>
    [
      "empty_test_body",
      "zero_assertions",
      "constant_only_assertion",
      "no_behavior_check",
      "fake_test_script",
      "no_tests_executed",
      "zero_tests_passed",
      "runner_failed",
      "missing_required_test_files",
    ].includes(i.kind),
  );

  const valid = !hasPlaceholderFailure && !hasFatalIssue && input.exitCode === 0 && !input.timedOut;

  const summary = valid
    ? files.length > 0
      ? `Validated ${files.length} test file(s): ${validTestCases}/${totalTestCases} meaningful test case(s), ${behavioralAssertions} behavioral assertion(s)${
          parsedCounts.tests > 0 ? `, runner reported ${parsedCounts.passed}/${parsedCounts.tests} passed` : ""
        }.`
      : `Custom check script passed (exit ${input.exitCode}, no workspace *.test.* files found).`
    : `Test quality gate FAILED (${issues.length} issue(s)): ${issues
        .slice(0, 4)
        .map((i) => i.message)
        .join(" | ")}`;

  return {
    valid,
    filesAnalyzed: files.length,
    totalTestCases,
    validTestCases,
    placeholderTestCases,
    totalAssertions,
    behavioralAssertions,
    trivialAssertions,
    parsedCounts,
    files,
    issues,
    placeholderTests,
    summary,
  };
}
