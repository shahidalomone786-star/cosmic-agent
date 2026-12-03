import path from "node:path";

export interface ShellToken {
  raw: string;
  unquoted: string;
  quoted: boolean;
  quoteStyle: "none" | "single" | "double" | "ansi_c" | "mixed";
  start: number;
  end: number;
}

export interface ShellRedirect {
  operator: string;
  target: string;
  fd?: string;
}

export interface ShellEnvAssignment {
  raw: string;
  name: string;
  value: string;
}

export interface ShellSegmentNode {
  index: number;
  text: string;
  separator: string;
  start: number;
  end: number;
  isCommentOrHeredocBody: boolean;
  hasCommandSubstitution: boolean;
  hasProcessSubstitution: boolean;
  hasSubshell: boolean;
  hasBraceGroup: boolean;
  envAssignments: ShellEnvAssignment[];
  tokens: ShellToken[];
  executable: string | null;
  executableTokenIndex: number;
  args: string[];
  redirects: ShellRedirect[];
  nestedScripts: string[];
}

export interface ParsedShellCommand {
  raw: string;
  segments: ShellSegmentNode[];
  redirects: ShellRedirect[];
  nestedScripts: string[];
  hasForkBomb: boolean;
}

export type CommandSafetyDecision = "allow" | "confirm" | "deny";
export type CommandRiskTier = "low" | "medium" | "high" | "critical";

export interface CommandSafetyResult {
  decision: CommandSafetyDecision;
  matchesDenyList: boolean;
  requiresConfirmation: boolean;
  riskTier: CommandRiskTier;
  category: string;
  reason?: string;
  matchedRule?: string;
  redirectsOutsideWorkspace: string[];
  advisories: string[];
}

const PRIVILEGE_ESCALATION_CMDS = new Set(["sudo", "su", "doas", "pkexec", "chroot"]);
const WRAPPER_CMDS = new Set([
  "env",
  "command",
  "nohup",
  "nice",
  "time",
  "exec",
  "timeout",
  "stdbuf",
  "ionice",
  "setsid",
]);
const SUBSHELL_EXEC_CMDS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "eval"]);
const PIPE_FETCH_CMDS = new Set(["curl", "wget", "fetch"]);
const PIPE_SHELL_SINKS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "eval"]);
const REDIRECT_OPERATORS = new Set([
  "&>>",
  "&>",
  ">>",
  "<>",
  ">&",
  "<&",
  ">|",
  ">",
  "<",
]);

function extractCommandSubstitutionsAndProcSubs(segment: string): {
  nested: string[];
  hasCmdSub: boolean;
  hasProcSub: boolean;
  hasSubshell: boolean;
  hasBraceGroup: boolean;
} {
  const nested: string[] = [];
  let hasCmdSub = false;
  let hasProcSub = false;
  let hasSubshell = false;
  let hasBraceGroup = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' && quote === '"') {
      quote = null;
      continue;
    }
    if (ch === "'" && !quote) {
      quote = "'";
      continue;
    }
    if (ch === '"' && !quote) {
      quote = '"';
      continue;
    }

    // $(...) or $((...))
    if (ch === "$" && segment[i + 1] === "(") {
      if (segment[i + 2] === "(") {
        // Arithmetic expansion $(( ... )) — skip balanced ))
        let depth = 2;
        i += 2;
        while (i + 1 < segment.length && depth > 0) {
          i += 1;
          if (segment[i] === "(") depth += 1;
          else if (segment[i] === ")") depth -= 1;
        }
        continue;
      }
      hasCmdSub = true;
      const bodyStart = i + 2;
      let depth = 1;
      let innerQuote: "'" | '"' | null = null;
      let innerEsc = false;
      let j = bodyStart;
      for (; j < segment.length; j += 1) {
        const c = segment[j]!;
        if (innerEsc) {
          innerEsc = false;
          continue;
        }
        if (c === "\\" && innerQuote !== "'") {
          innerEsc = true;
          continue;
        }
        if (innerQuote) {
          if (c === innerQuote) innerQuote = null;
          continue;
        }
        if (c === "'" || c === '"') {
          innerQuote = c;
          continue;
        }
        if (c === "(") depth += 1;
        else if (c === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (j > bodyStart) {
        nested.push(segment.slice(bodyStart, j));
      }
      i = j;
      continue;
    }

    // Backticks `...`
    if (ch === "`") {
      hasCmdSub = true;
      const bodyStart = i + 1;
      let j = bodyStart;
      let innerEsc = false;
      for (; j < segment.length; j += 1) {
        const c = segment[j]!;
        if (innerEsc) {
          innerEsc = false;
          continue;
        }
        if (c === "\\") {
          innerEsc = true;
          continue;
        }
        if (c === "`") break;
      }
      if (j > bodyStart) {
        nested.push(segment.slice(bodyStart, j));
      }
      i = j;
      continue;
    }

    if (!quote) {
      // Process substitution <(...) or >(...)
      if ((ch === "<" || ch === ">") && segment[i + 1] === "(") {
        hasProcSub = true;
        const bodyStart = i + 2;
        let depth = 1;
        let innerQuote: "'" | '"' | null = null;
        let innerEsc = false;
        let j = bodyStart;
        for (; j < segment.length; j += 1) {
          const c = segment[j]!;
          if (innerEsc) {
            innerEsc = false;
            continue;
          }
          if (c === "\\" && innerQuote !== "'") {
            innerEsc = true;
            continue;
          }
          if (innerQuote) {
            if (c === innerQuote) innerQuote = null;
            continue;
          }
          if (c === "'" || c === '"') {
            innerQuote = c;
            continue;
          }
          if (c === "(") depth += 1;
          else if (c === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        if (j > bodyStart) {
          nested.push(segment.slice(bodyStart, j));
        }
        i = j;
        continue;
      }

      // Leading subshell (...)
      const trimmedBefore = segment.slice(0, i).trim();
      if (ch === "(" && trimmedBefore === "") {
        hasSubshell = true;
        const bodyStart = i + 1;
        let depth = 1;
        let innerQuote: "'" | '"' | null = null;
        let innerEsc = false;
        let j = bodyStart;
        for (; j < segment.length; j += 1) {
          const c = segment[j]!;
          if (innerEsc) {
            innerEsc = false;
            continue;
          }
          if (c === "\\" && innerQuote !== "'") {
            innerEsc = true;
            continue;
          }
          if (innerQuote) {
            if (c === innerQuote) innerQuote = null;
            continue;
          }
          if (c === "'" || c === '"') {
            innerQuote = c;
            continue;
          }
          if (c === "(") depth += 1;
          else if (c === ")") {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        if (j > bodyStart) {
          nested.push(segment.slice(bodyStart, j));
        }
        i = j;
        continue;
      }

      // Brace group { ...; }
      if (ch === "{" && (trimmedBefore === "" || /\s$/.test(segment.slice(0, i)))) {
        const nextCh = segment[i + 1] ?? "";
        if (/\s/.test(nextCh)) {
          hasBraceGroup = true;
        }
      }
    }
  }

  return { nested, hasCmdSub, hasProcSub, hasSubshell, hasBraceGroup };
}

export function splitShellSegmentsRaw(
  command: string,
): Array<{
  text: string;
  separator: string;
  start: number;
  end: number;
  isCommentOrHeredocBody: boolean;
}> {
  const segments: Array<{
    text: string;
    separator: string;
    start: number;
    end: number;
    isCommentOrHeredocBody: boolean;
  }> = [];
  let current = "";
  let currentStart = 0;
  let quote: "'" | '"' | null = null;
  let ansiCQuote = false;
  let escaped = false;
  let cmdSubDepth = 0;
  let subshellDepth = 0;
  let pendingHeredocTag: string | null = null;
  let inHeredocBody = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;

    if (inHeredocBody) {
      const nlIdx = command.indexOf("\n", i);
      const lineEnd = nlIdx === -1 ? command.length : nlIdx;
      const line = command.slice(i, lineEnd);
      if (pendingHeredocTag && line.trim() === pendingHeredocTag) {
        current += line + (nlIdx !== -1 ? "\n" : "");
        inHeredocBody = false;
        pendingHeredocTag = null;
        const nextPos = nlIdx === -1 ? command.length : nlIdx + 1;
        segments.push({
          text: current,
          separator: "",
          start: currentStart,
          end: nextPos,
          isCommentOrHeredocBody: true,
        });
        current = "";
        currentStart = nextPos;
        i = nlIdx === -1 ? command.length - 1 : nlIdx;
        continue;
      }
      current += line + (nlIdx !== -1 ? "\n" : "");
      i = nlIdx === -1 ? command.length - 1 : nlIdx;
      continue;
    }

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && (quote !== "'" || ansiCQuote)) {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) {
        quote = null;
        ansiCQuote = false;
      }
      continue;
    }
    if (ch === "$" && command[i + 1] === "'") {
      quote = "'";
      ansiCQuote = true;
      current += "$'";
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      ansiCQuote = false;
      current += ch;
      continue;
    }

    // Track $(...) or <(...) or >(...) or (...) depth
    if ((ch === "$" || ch === "<" || ch === ">") && command[i + 1] === "(") {
      cmdSubDepth += 1;
      current += ch + "(";
      i += 1;
      continue;
    }
    if (ch === "(" && (current.trim() === "" || /\s$/.test(current))) {
      subshellDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" && (cmdSubDepth > 0 || subshellDepth > 0)) {
      if (cmdSubDepth > 0) cmdSubDepth -= 1;
      else subshellDepth -= 1;
      current += ch;
      continue;
    }

    // Comments outside quotes and substitutions
    if (
      ch === "#" &&
      (current.length === 0 || /\s/.test(current[current.length - 1]!)) &&
      cmdSubDepth === 0 &&
      subshellDepth === 0
    ) {
      const nlIdx = command.indexOf("\n", i);
      const rest = nlIdx === -1 ? command.slice(i) : command.slice(i, nlIdx);
      if (current.trim()) {
        segments.push({
          text: current,
          separator: "",
          start: currentStart,
          end: i,
          isCommentOrHeredocBody: false,
        });
        current = "";
        currentStart = i;
      }
      const sep = nlIdx === -1 ? "" : "\n";
      segments.push({
        text: rest,
        separator: sep,
        start: currentStart,
        end: i + rest.length,
        isCommentOrHeredocBody: true,
      });
      current = "";
      currentStart = nlIdx === -1 ? command.length : nlIdx + 1;
      if (pendingHeredocTag && nlIdx !== -1) {
        inHeredocBody = true;
      }
      i = nlIdx === -1 ? command.length - 1 : nlIdx;
      continue;
    }

    // Detect heredoc <<[-]?['"]?TAG['"]? (not <<< here-string)
    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<" && cmdSubDepth === 0) {
      const hdMatch = /^<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_.-]+))/.exec(command.slice(i));
      if (hdMatch) {
        pendingHeredocTag = hdMatch[1] ?? hdMatch[2] ?? hdMatch[3] ?? null;
        current += hdMatch[0];
        i += hdMatch[0].length - 1;
        continue;
      }
    }

    if (ch === "\n" && cmdSubDepth === 0 && subshellDepth === 0) {
      segments.push({
        text: current,
        separator: "\n",
        start: currentStart,
        end: i,
        isCommentOrHeredocBody: false,
      });
      current = "";
      currentStart = i + 1;
      if (pendingHeredocTag) {
        inHeredocBody = true;
      }
      continue;
    }

    if (cmdSubDepth === 0 && subshellDepth === 0) {
      const two = command.slice(i, i + 2);
      if (two === "&&" || two === "||" || two === "|&") {
        segments.push({
          text: current,
          separator: two,
          start: currentStart,
          end: i,
          isCommentOrHeredocBody: false,
        });
        current = "";
        currentStart = i + 2;
        i += 1;
        continue;
      }
      // Do NOT split on & when preceded by > or < (e.g. 2>&1, &>)
      const prevChar = i > 0 ? command[i - 1] : "";
      const nextChar = i + 1 < command.length ? command[i + 1] : "";
      const isFdRedirAmp =
        ch === "&" && (prevChar === ">" || prevChar === "<" || nextChar === ">");
      if ((ch === ";" || ch === "|" || ch === "&") && !isFdRedirAmp) {
        segments.push({
          text: current,
          separator: ch,
          start: currentStart,
          end: i,
          isCommentOrHeredocBody: false,
        });
        current = "";
        currentStart = i + 1;
        continue;
      }
    }

    current += ch;
  }

  if (current.length > 0 || segments.length === 0) {
    segments.push({
      text: current,
      separator: "",
      start: currentStart,
      end: command.length,
      isCommentOrHeredocBody: inHeredocBody,
    });
  }

  return segments;
}

export function tokenizeShellSegment(segment: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let raw = "";
  let unquoted = "";
  let quote: "'" | '"' | null = null;
  let ansiCQuote = false;
  let quoteStylesSeen = new Set<"single" | "double" | "ansi_c">();
  let hadQuote = false;
  let escaped = false;
  let tokStart = -1;

  const flush = (endPos: number) => {
    if (raw.length > 0 || hadQuote) {
      const quoteStyle: ShellToken["quoteStyle"] =
        quoteStylesSeen.size === 0
          ? "none"
          : quoteStylesSeen.size > 1
            ? "mixed"
            : Array.from(quoteStylesSeen)[0]!;
      tokens.push({
        raw,
        unquoted,
        quoted: hadQuote,
        quoteStyle,
        start: tokStart === -1 ? endPos : tokStart,
        end: endPos,
      });
    }
    raw = "";
    unquoted = "";
    hadQuote = false;
    quoteStylesSeen = new Set();
    tokStart = -1;
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) {
      raw += ch;
      unquoted += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && (quote !== "'" || ansiCQuote)) {
      if (tokStart === -1) tokStart = i;
      raw += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      raw += ch;
      if (ch === quote) {
        quote = null;
        ansiCQuote = false;
      } else {
        unquoted += ch;
      }
      continue;
    }
    if (ch === "$" && segment[i + 1] === "'") {
      if (tokStart === -1) tokStart = i;
      quote = "'";
      ansiCQuote = true;
      hadQuote = true;
      quoteStylesSeen.add("ansi_c");
      raw += "$'";
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (tokStart === -1) tokStart = i;
      quote = ch;
      ansiCQuote = false;
      hadQuote = true;
      quoteStylesSeen.add(ch === "'" ? "single" : "double");
      raw += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      flush(i);
      continue;
    }
    // Separate unquoted redirection tokens cleanly (e.g. foo>/tmp/x or 2>/dev/null)
    if ((ch === ">" || ch === "<") && !segment.slice(i).startsWith("<(") && !segment.slice(i).startsWith(">(")) {
      // Keep standalone redirection operators grouped
      const redirMatch = /^(\d*)(&>>|&>|>>|<>|>&|<&|>\||>|<<<|<<-?|<<|<)/.exec(segment.slice(i));
      if (redirMatch) {
        if (tokStart === -1) tokStart = i;
        if (/^\d*$/.test(raw) && raw.length <= 2) {
          raw += redirMatch[0];
          unquoted += redirMatch[0];
          flush(i + redirMatch[0].length);
          i += redirMatch[0].length - 1;
          continue;
        }
        flush(i);
        tokens.push({
          raw: redirMatch[0],
          unquoted: redirMatch[0],
          quoted: false,
          quoteStyle: "none",
          start: i,
          end: i + redirMatch[0].length,
        });
        i += redirMatch[0].length - 1;
        continue;
      }
    }
    if (tokStart === -1) tokStart = i;
    raw += ch;
    unquoted += ch;
  }
  flush(segment.length);
  return tokens;
}

function extractRedirectsAndCleanTokens(tokens: ShellToken[]): {
  redirects: ShellRedirect[];
  nonRedirectTokens: ShellToken[];
} {
  const redirects: ShellRedirect[] = [];
  const nonRedirectTokens: ShellToken[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (!tok.quoted) {
      // Match <fd?><op><optional_inline_target>
      const m = /^(\d*)(&>>|&>|>>|<>|>&|<&|>\||>|<)(.*)$/.exec(tok.raw);
      if (m && REDIRECT_OPERATORS.has(m[2]!)) {
        const fd = m[1] || undefined;
        const op = m[2]!;
        let target = m[3] || "";
        if (!target && i + 1 < tokens.length) {
          target = tokens[i + 1]!.unquoted;
          i += 1;
        }
        redirects.push({ operator: op, target, ...(fd ? { fd } : {}) });
        continue;
      }
    }
    nonRedirectTokens.push(tok);
  }

  return { redirects, nonRedirectTokens };
}

function resolveExecutableToken(tokens: ShellToken[]): {
  cmdIdx: number;
  cmdName: string;
  envAssignments: ShellEnvAssignment[];
  xargsNestedCommand: string | null;
} | null {
  const envAssignments: ShellEnvAssignment[] = [];
  let idx = 0;

  while (
    idx < tokens.length &&
    !tokens[idx]!.quoted &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!.raw)
  ) {
    const raw = tokens[idx]!.raw;
    const eq = raw.indexOf("=");
    envAssignments.push({
      raw,
      name: raw.slice(0, eq),
      value: tokens[idx]!.unquoted.slice(eq + 1),
    });
    idx += 1;
  }

  while (idx < tokens.length) {
    const word = path.posix.basename(tokens[idx]!.unquoted);
    if (word === "timeout") {
      // timeout [OPTIONS] DURATION COMMAND [ARG...]
      idx += 1;
      while (idx < tokens.length && tokens[idx]!.unquoted.startsWith("-")) {
        const flag = tokens[idx]!.unquoted;
        idx += 1;
        if (/^-(?:k|s)$/.test(flag) && idx < tokens.length) idx += 1;
      }
      if (idx < tokens.length) idx += 1; // duration argument
      continue;
    }
    if (WRAPPER_CMDS.has(word)) {
      idx += 1;
      while (idx < tokens.length) {
        const w = tokens[idx]!.unquoted;
        if (w.startsWith("-")) {
          idx += 1;
          continue;
        }
        if (!tokens[idx]!.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!.raw)) {
          const eq = tokens[idx]!.raw.indexOf("=");
          envAssignments.push({
            raw: tokens[idx]!.raw,
            name: tokens[idx]!.raw.slice(0, eq),
            value: w.slice(eq + 1),
          });
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (word === "xargs") {
      let j = idx + 1;
      while (j < tokens.length && tokens[j]!.unquoted.startsWith("-")) {
        const flag = tokens[j]!.unquoted;
        j += 1;
        if (/^-(?:I|n|L|P|d|E|s|a)$/.test(flag) && j < tokens.length) j += 1;
      }
      const nested = j < tokens.length ? tokens.slice(j).map((t) => t.raw).join(" ") : null;
      return { cmdIdx: idx, cmdName: word, envAssignments, xargsNestedCommand: nested };
    }
    return { cmdIdx: idx, cmdName: word, envAssignments, xargsNestedCommand: null };
  }

  return null;
}

export function parseShellCommandAst(command: string): ParsedShellCommand {
  const rawSegments = splitShellSegmentsRaw(command || "");
  const segments: ShellSegmentNode[] = [];
  const allRedirects: ShellRedirect[] = [];
  const allNested: string[] = [];

  for (let idx = 0; idx < rawSegments.length; idx += 1) {
    const rawSeg = rawSegments[idx]!;
    if (rawSeg.isCommentOrHeredocBody) {
      segments.push({
        index: idx,
        text: rawSeg.text,
        separator: rawSeg.separator,
        start: rawSeg.start,
        end: rawSeg.end,
        isCommentOrHeredocBody: true,
        hasCommandSubstitution: false,
        hasProcessSubstitution: false,
        hasSubshell: false,
        hasBraceGroup: false,
        envAssignments: [],
        tokens: [],
        executable: null,
        executableTokenIndex: -1,
        args: [],
        redirects: [],
        nestedScripts: [],
      });
      continue;
    }

    const subInfo = extractCommandSubstitutionsAndProcSubs(rawSeg.text);
    const tokens = tokenizeShellSegment(rawSeg.text);
    const { redirects, nonRedirectTokens } = extractRedirectsAndCleanTokens(tokens);
    const resolved = resolveExecutableToken(nonRedirectTokens);

    const nestedScripts = [...subInfo.nested];
    if (resolved) {
      const cmdLower = resolved.cmdName.toLowerCase();
      const argTokens = nonRedirectTokens.slice(resolved.cmdIdx + 1);
      if (SUBSHELL_EXEC_CMDS.has(cmdLower)) {
        if (cmdLower === "eval") {
          const evalBody = argTokens.map((t) => t.unquoted).join(" ").trim();
          if (evalBody) nestedScripts.push(evalBody);
        } else {
          for (let i = 0; i < argTokens.length - 1; i += 1) {
            if (/^-[^-]*c$/.test(argTokens[i]!.unquoted)) {
              const body = argTokens[i + 1]!.unquoted.trim();
              if (body) nestedScripts.push(body);
              break;
            }
          }
        }
      }
      if (resolved.xargsNestedCommand) {
        nestedScripts.push(resolved.xargsNestedCommand);
      }
      // Inspect `find ... -exec ... \;`
      if (cmdLower === "find") {
        for (let i = 0; i < argTokens.length; i += 1) {
          if (argTokens[i]!.unquoted === "-exec" || argTokens[i]!.unquoted === "-execdir") {
            const execEnd = argTokens.findIndex(
              (t, k) => k > i && (t.unquoted === ";" || t.unquoted === "+" || t.unquoted === "\\;"),
            );
            const slice = argTokens.slice(i + 1, execEnd === -1 ? argTokens.length : execEnd);
            if (slice.length > 0) {
              nestedScripts.push(slice.map((t) => t.raw).join(" "));
            }
            break;
          }
        }
      }
    }

    for (const r of redirects) allRedirects.push(r);
    for (const n of nestedScripts) allNested.push(n);

    segments.push({
      index: idx,
      text: rawSeg.text,
      separator: rawSeg.separator,
      start: rawSeg.start,
      end: rawSeg.end,
      isCommentOrHeredocBody: false,
      hasCommandSubstitution: subInfo.hasCmdSub,
      hasProcessSubstitution: subInfo.hasProcSub,
      hasSubshell: subInfo.hasSubshell,
      hasBraceGroup: subInfo.hasBraceGroup,
      envAssignments: resolved?.envAssignments ?? [],
      tokens,
      executable: resolved?.cmdName ?? null,
      executableTokenIndex: resolved?.cmdIdx ?? -1,
      args: resolved ? nonRedirectTokens.slice(resolved.cmdIdx + 1).map((t) => t.unquoted) : [],
      redirects,
      nestedScripts,
    });
  }

  const nonCommentJoined = segments
    .filter((s) => !s.isCommentOrHeredocBody)
    .map((s) => s.text)
    .join(" ");
  const hasForkBomb = /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/.test(nonCommentJoined);

  return {
    raw: command,
    segments,
    redirects: allRedirects,
    nestedScripts: allNested,
    hasForkBomb,
  };
}

function isDangerousRmTarget(args: string[]): {
  isHardDeny: boolean;
  isRecursiveWorkspaceRm: boolean;
  targets: string[];
} {
  let recursive = false;
  let force = false;
  const targets: string[] = [];

  for (const arg of args) {
    if (arg === "--") continue;
    if (arg === "--recursive") {
      recursive = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (/^-[A-Za-z]+$/.test(arg)) {
      if (arg.includes("r") || arg.includes("R")) recursive = true;
      if (arg.includes("f")) force = true;
      continue;
    }
    targets.push(arg);
  }

  if (!recursive && !force) {
    return { isHardDeny: false, isRecursiveWorkspaceRm: false, targets };
  }

  for (const target of targets) {
    const clean = target.trim();
    if (
      clean === "/" ||
      clean === "/*" ||
      clean === "/." ||
      clean === "." ||
      clean === "./" ||
      clean === "*" ||
      clean === "./*" ||
      clean === ".." ||
      clean === "../" ||
      clean === "~" ||
      clean === "~/" ||
      clean === "$HOME" ||
      clean === "${HOME}" ||
      clean === "/.cosmic-data" ||
      clean.startsWith("/.cosmic-data/") ||
      clean === "/etc" ||
      clean.startsWith("/etc/") ||
      clean === "/usr" ||
      clean.startsWith("/usr/") ||
      clean === "/bin" ||
      clean === "/var" ||
      clean === "/home" ||
      clean === "/root" ||
      clean === "/app"
    ) {
      return { isHardDeny: true, isRecursiveWorkspaceRm: false, targets };
    }
  }

  return {
    isHardDeny: false,
    isRecursiveWorkspaceRm: recursive && force && targets.length > 0,
    targets,
  };
}

function isDangerousGitArgs(args: string[]): boolean {
  const cleanArgs = args.filter((a) => !a.startsWith("-") && a !== "--");
  const sub = (cleanArgs[0] || "").toLowerCase();
  if (sub === "push") {
    return (
      args.some(
        (a) =>
          a === "--force" ||
          a === "-f" ||
          a === "--force-with-lease" ||
          a.startsWith("--force=") ||
          /^-[^-]*f/.test(a),
      ) || args.some((a) => a.startsWith("+"))
    );
  }
  if (sub === "reset") {
    return args.includes("--hard");
  }
  if (sub === "clean") {
    return args.some((a) => a === "--force" || /^-[A-Za-z]*f/.test(a));
  }
  return false;
}

function isUnsafeWriteRedirectTarget(target: string): boolean {
  const clean = target.trim();
  if (!clean) return false;
  if (
    clean === "/dev/null" ||
    clean === "/dev/stdout" ||
    clean === "/dev/stderr" ||
    clean === "/dev/stdin" ||
    clean.startsWith("/dev/fd/") ||
    clean === "&1" ||
    clean === "&2"
  ) {
    return false;
  }
  // Allow jailed workspace and /tmp
  if (
    clean === "/workspace" ||
    clean.startsWith("/workspace/") ||
    clean === "/tmp" ||
    clean.startsWith("/tmp/")
  ) {
    return !clean.includes("..");
  }
  // Absolute host path escape or parent traversal escape
  if (clean.startsWith("/")) return true;
  const normalized = path.posix.normalize(clean);
  if (normalized === ".." || normalized.startsWith("../")) return true;
  return false;
}

export function classifyCommandSafety(command: string, depth = 0): CommandSafetyResult {
  const baseAllow: CommandSafetyResult = {
    decision: "allow",
    matchesDenyList: false,
    requiresConfirmation: false,
    riskTier: "low",
    category: "safe",
    redirectsOutsideWorkspace: [],
    advisories: [],
  };
  if (!command || depth > 5) return baseAllow;

  const ast = parseShellCommandAst(command);
  if (ast.hasForkBomb) {
    return {
      decision: "deny",
      matchesDenyList: true,
      requiresConfirmation: false,
      riskTier: "critical",
      category: "fork_bomb",
      reason: "Blocked fork-bomb pattern.",
      matchedRule: "fork_bomb",
      redirectsOutsideWorkspace: [],
      advisories: [],
    };
  }

  let confirmHit: CommandSafetyResult | null = null;
  const advisories: string[] = [];
  const unsafeRedirects: string[] = [];
  let pipelineHasFetcher = false;

  for (const seg of ast.segments) {
    if (seg.isCommentOrHeredocBody) {
      if (seg.separator !== "|" && seg.separator !== "|&") pipelineHasFetcher = false;
      continue;
    }

    // Check output redirection boundaries outside /workspace and /tmp
    for (const r of seg.redirects) {
      if (r.operator !== "<" && r.operator !== "<&" && isUnsafeWriteRedirectTarget(r.target)) {
        unsafeRedirects.push(r.target);
      }
    }

    if (seg.separator === "&") {
      advisories.push(
        "Single-shot run_command isolates processes in a PID namespace; backgrounded '&' jobs exit when the command returns. Use start_process for persistent servers or daemons.",
      );
    }

    let cmdLower = (seg.executable || "").toLowerCase();
    let args = seg.args;
    const rawSegmentLower = seg.text.toLowerCase();

    if (cmdLower === "npx" || cmdLower === "pnpx" || cmdLower === "bunx") {
      let idx = 0;
      while (idx < args.length) {
        const tok = args[idx] ?? "";
        if (tok === "-p" || tok === "--package" || tok === "-c" || tok === "--call") {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        cmdLower = path.posix.basename(tok).toLowerCase();
        args = args.slice(idx + 1);
        break;
      }
    }

    if (cmdLower) {
      if (PRIVILEGE_ESCALATION_CMDS.has(cmdLower)) {
        return {
          decision: "deny",
          matchesDenyList: true,
          requiresConfirmation: false,
          riskTier: "critical",
          category: "privilege_escalation",
          reason: `Privilege escalation command '${cmdLower}' is denied in Eren's sandbox.`,
          matchedRule: `privilege_escalation:${cmdLower}`,
          redirectsOutsideWorkspace: unsafeRedirects,
          advisories,
        };
      }

      if (cmdLower === "mkfs" || /^mkfs\./.test(cmdLower) || cmdLower === "fdisk" || cmdLower === "parted") {
        return {
          decision: "deny",
          matchesDenyList: true,
          requiresConfirmation: false,
          riskTier: "critical",
          category: "disk_format",
          reason: `Disk/filesystem formatting command '${cmdLower}' is denied.`,
          matchedRule: `disk_format:${cmdLower}`,
          redirectsOutsideWorkspace: unsafeRedirects,
          advisories,
        };
      }

      if (cmdLower === "dd" && args.some((a) => /^of=\/dev\//i.test(a))) {
        return {
          decision: "deny",
          matchesDenyList: true,
          requiresConfirmation: false,
          riskTier: "critical",
          category: "raw_device_write",
          reason: "Raw device write with 'dd of=/dev/...' is denied.",
          matchedRule: "dd_raw_device",
          redirectsOutsideWorkspace: unsafeRedirects,
          advisories,
        };
      }

      if (cmdLower === "rm") {
        const rmInfo = isDangerousRmTarget(args);
        if (rmInfo.isHardDeny) {
          return {
            decision: "deny",
            matchesDenyList: true,
            requiresConfirmation: false,
            riskTier: "critical",
            category: "destructive_root_rm",
            reason: `Destructive recursive delete on protected target (${rmInfo.targets.join(", ")}) is blocked.`,
            matchedRule: "rm_rf_protected",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        }
        // Recursive force removal on workspace paths requires confirmation unless ephemeral cache/build dir
        if (
          rmInfo.isRecursiveWorkspaceRm &&
          !rmInfo.targets.every((t) =>
            /^(?:\.?\/)?(?:dist|build|\.next|\.vite|coverage|node_modules|tmp|\.cache|test-dist)(?:\/.*)?$/i.test(t) ||
            t.startsWith("/tmp/"),
          ) &&
          !confirmHit
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "recursive_delete",
            reason: `Recursive deletion 'rm ${args.join(" ")}' removes workspace files permanently.`,
            matchedRule: "rm_rf_workspace_target",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        }
      }

      if (cmdLower === "git" && isDangerousGitArgs(args)) {
        return {
          decision: "deny",
          matchesDenyList: true,
          requiresConfirmation: false,
          riskTier: "high",
          category: "destructive_git",
          reason: "Destructive Git history/force operation (push --force, reset --hard, clean -f) is blocked by terminal deny policy.",
          matchedRule: "git_destructive",
          redirectsOutsideWorkspace: unsafeRedirects,
          advisories,
        };
      }

      if (pipelineHasFetcher && PIPE_SHELL_SINKS.has(cmdLower)) {
        return {
          decision: "deny",
          matchesDenyList: true,
          requiresConfirmation: false,
          riskTier: "critical",
          category: "remote_pipe_to_shell",
          reason: "Piping remote network output directly into a shell interpreter is denied.",
          matchedRule: "remote_pipe_shell",
          redirectsOutsideWorkspace: unsafeRedirects,
          advisories,
        };
      }
      if (PIPE_FETCH_CMDS.has(cmdLower)) {
        pipelineHasFetcher = true;
      }

      if (cmdLower === "nohup" || cmdLower === "bg" || cmdLower === "systemctl") {
        advisories.push(
          `'${cmdLower}' does not persist across single-shot run_command invocations in PID-isolated sandbox; use start_process for managed background services.`,
        );
      }
      if (cmdLower === "tail" && args.some((a) => a === "-f" || a === "--follow" || /^-[A-Za-z]*f/.test(a))) {
        advisories.push(
          "'tail -f' streams indefinitely and will hit timeout_ms unless bounded; prefer 'tail -n <N>' or start_process + read_process_logs.",
        );
      }

      // Confirmation-gated high-impact actions across all 9 security confirmation gates
      const CREDENTIAL_SENSITIVE_FILE_RE = /(?:^|\/)(?:\.env(?:\.[a-z0-9._-]+)?|\.npmrc|\.netrc|\.pypirc|authorized_keys|id_rsa|id_ed25519)$/i;
      const CRITICAL_OVERWRITE_FILE_RE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig\.json|schema\.prisma|drizzle\.config\.[a-z]+|\.env(?:\.[a-z0-9._-]+)?)$/i;
      const credentialRedirectHit = seg.redirects.some(
        (r) => r.operator !== "<" && r.operator !== "<&" && CREDENTIAL_SENSITIVE_FILE_RE.test(r.target.trim()),
      );
      const criticalOverwriteRedirectHit = seg.redirects.some(
        (r) =>
          (r.operator === ">" || r.operator === ">|" || r.operator === "&>" || r.operator === ">>") &&
          CRITICAL_OVERWRITE_FILE_RE.test(r.target.trim()),
      );

      if (!confirmHit) {
        if (
          cmdLower === "git" &&
          args.some((a) => a === "checkout" || a === "restore" || a === "reset") &&
          (args.some((a) => a === "-f" || a === "--force" || a === "--merge" || a === "--keep") ||
            (args.includes("--") && args.includes(".")))
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "force_reset",
            reason: `Git working-tree/branch reset '${seg.text.trim()}' discards uncommitted changes and requires confirmation.`,
            matchedRule: "git_force_reset_confirm",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          cmdLower === "git" &&
          args[0]?.toLowerCase() === "push" &&
          (args.some((a) => a === "--delete" || a === "-d") || args.some((a) => /^:[^/]/.test(a)))
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "force_push",
            reason: `Destructive remote Git push '${seg.text.trim()}' deletes remote refs and requires confirmation.`,
            matchedRule: "git_destructive_push",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          cmdLower === "terraform" &&
          args.some((a) => a === "apply" || a === "destroy")
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "infra_mutation",
            reason: `Infrastructure mutation '${seg.text.trim()}' requires user confirmation.`,
            matchedRule: "terraform_mutate",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          cmdLower === "kubectl" &&
          args.some((a) => a === "apply" || a === "delete" || a === "patch")
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "k8s_mutation",
            reason: `Kubernetes mutation '${seg.text.trim()}' requires user confirmation.`,
            matchedRule: "kubectl_mutate",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          (cmdLower === "prisma" &&
            ((args.includes("migrate") && (args.includes("reset") || args.includes("deploy"))) ||
              (args.includes("db") && args.includes("push") && args.includes("--force-reset")))) ||
          (cmdLower === "alembic" && args.includes("downgrade")) ||
          /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i.test(rawSegmentLower)
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "destructive_db_migration",
            reason: `Destructive database migration or schema operation '${seg.text.trim()}' requires explicit confirmation.`,
            matchedRule: "destructive_db_migration",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          (cmdLower === "vercel" && args.includes("--prod")) ||
          (cmdLower === "aws" &&
            args.some((a) => /^(?:deploy|delete-|terminate-|remove-)/i.test(a)))
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "prod_deploy",
            reason: `Production deployment or destructive cloud operation '${seg.text.trim()}' requires explicit confirmation.`,
            matchedRule: "prod_deploy",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          cmdLower === "ufw" ||
          cmdLower === "iptables" ||
          cmdLower === "nft" ||
          (cmdLower === "sysctl" && args.includes("-w")) ||
          (cmdLower === "chmod" && args.some((a) => a === "-R") && args.some((a) => a === "777" || a === "0777")) ||
          (cmdLower === "git" && args.includes("config") && args.includes("--global"))
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "system_or_security_config",
            reason: `Firewall or system/security configuration modification '${seg.text.trim()}' requires confirmation.`,
            matchedRule: "system_or_security_config",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          ((cmdLower === "apt" || cmdLower === "apt-get") &&
            args.some((a) => a === "install" || a === "upgrade" || a === "dist-upgrade" || a === "remove" || a === "purge")) ||
          cmdLower === "dpkg" ||
          ((cmdLower === "npm" || cmdLower === "pnpm") &&
            args.some((a) => a === "install" || a === "i" || a === "add") &&
            args.some((a) => a === "-g" || a === "--global")) ||
          (cmdLower === "yarn" && args[0] === "global") ||
          ((cmdLower === "pip" || cmdLower === "pip3") &&
            args.some((a) => a === "--system" || a === "--break-system-packages"))
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "privileged_install",
            reason: `System-wide or global package install '${seg.text.trim()}' requires confirmation.`,
            matchedRule: "privileged_install",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          cmdLower === "ssh-keygen" ||
          (cmdLower === "aws" && args[0]?.toLowerCase() === "configure") ||
          (cmdLower === "gh" && args[0]?.toLowerCase() === "auth") ||
          (cmdLower === "npm" && args.some((a) => a === "login" || a === "adduser" || a === "logout" || a === "token")) ||
          (cmdLower === "git" && args.includes("config") && args.some((a) => a.toLowerCase().includes("credential"))) ||
          credentialRedirectHit ||
          (args.some((a) => CREDENTIAL_SENSITIVE_FILE_RE.test(a)) &&
            (cmdLower === "cp" || cmdLower === "mv" || cmdLower === "tee" || cmdLower === "sed"))
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "credential_change",
            reason: `Credential or secret configuration change '${seg.text.trim()}' requires explicit confirmation.`,
            matchedRule: "credential_change",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        } else if (
          cmdLower === "dd" ||
          cmdLower === "truncate" ||
          cmdLower === "shred" ||
          criticalOverwriteRedirectHit ||
          ((cmdLower === "mv" || cmdLower === "cp" || cmdLower === "tee") &&
            args.some((a) => !a.startsWith("-") && CRITICAL_OVERWRITE_FILE_RE.test(a.trim())))
        ) {
          confirmHit = {
            decision: "confirm",
            matchesDenyList: false,
            requiresConfirmation: true,
            riskTier: "high",
            category: "irreversible_overwrite",
            reason: `Irreversible file overwrite targeting critical project artifact '${seg.text.trim()}' requires confirmation.`,
            matchedRule: "irreversible_overwrite",
            redirectsOutsideWorkspace: unsafeRedirects,
            advisories,
          };
        }
      }
    }

    // Recursively inspect nested scripts (sh -c, bash -c, eval, $(...), <(...), xargs, find -exec)
    for (const nested of seg.nestedScripts) {
      const nestedRes = classifyCommandSafety(nested, depth + 1);
      if (nestedRes.decision === "deny") {
        return {
          ...nestedRes,
          redirectsOutsideWorkspace: [...unsafeRedirects, ...nestedRes.redirectsOutsideWorkspace],
          advisories: [...advisories, ...nestedRes.advisories],
        };
      }
      if (nestedRes.decision === "confirm" && !confirmHit) {
        confirmHit = nestedRes;
      }
      for (const adv of nestedRes.advisories) {
        if (!advisories.includes(adv)) advisories.push(adv);
      }
    }

    if (seg.separator !== "|" && seg.separator !== "|&") {
      pipelineHasFetcher = false;
    }
  }

  if (unsafeRedirects.length > 0) {
    return {
      decision: "deny",
      matchesDenyList: true,
      requiresConfirmation: false,
      riskTier: "critical",
      category: "redirection_outside_workspace",
      reason: `Blocked file redirection escaping workspace sandbox: ${unsafeRedirects.join(", ")}`,
      matchedRule: "unsafe_redirect_target",
      redirectsOutsideWorkspace: unsafeRedirects,
      advisories,
    };
  }

  if (confirmHit) {
    return {
      ...confirmHit,
      advisories,
    };
  }

  return {
    ...baseAllow,
    advisories,
  };
}

function normalizeSegmentAstForHeadless(seg: ShellSegmentNode): { text: string; applied: string[] } {
  if (seg.isCommentOrHeredocBody || !seg.executable || seg.executableTokenIndex < 0) {
    return { text: seg.text, applied: [] };
  }

  // Only examine tokens that belong to the command word & its args (skip leading redirects/env)
  const leadingToken = seg.tokens.find((t, idx) => idx === 0 && !t.quoted && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.raw));
  void leadingToken;
  const cmdName = path.posix.basename(seg.executable);

  // Locate command token index in seg.tokens robustly
  let cmdTokIdx = -1;
  let passedEnv = false;
  for (let i = 0; i < seg.tokens.length; i += 1) {
    const t = seg.tokens[i]!;
    if (!passedEnv && !t.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.raw)) continue;
    passedEnv = true;
    if (path.posix.basename(t.unquoted) === cmdName) {
      cmdTokIdx = i;
      break;
    }
  }
  if (cmdTokIdx === -1) return { text: seg.text, applied: [] };

  const cmdTok = seg.tokens[cmdTokIdx]!;
  // Do not mutate if command token itself is quoted (e.g. "npx") or wrapped inside node/python one-liner
  if (cmdTok.quoted) return { text: seg.text, applied: [] };

  const restTokens = seg.tokens.slice(cmdTokIdx + 1);
  const restWords = restTokens.map((t) => t.unquoted);

  const insertAfterToken = (tok: ShellToken, addition: string): string =>
    `${seg.text.slice(0, tok.end)}${addition}${seg.text.slice(tok.end)}`;

  // 1. npx <cmd> -> npx --yes <cmd> (unless -y / --yes / --no already present before flags finish)
  if (cmdName === "npx") {
    const already = restWords.some((w) => w === "-y" || w === "--yes" || w === "--no");
    if (!already) {
      return { text: insertAfterToken(cmdTok, " --yes"), applied: ["npx --yes"] };
    }
  }

  // 2. npm init / npm create -> npm init -y / npm create -y
  if (cmdName === "npm" && restTokens.length >= 1) {
    const subTok = restTokens[0]!;
    if (
      (subTok.unquoted === "init" || subTok.unquoted === "create") &&
      !restWords.some((w) => w === "-y" || w === "--yes")
    ) {
      return { text: insertAfterToken(subTok, " -y"), applied: ["npm -y"] };
    }
  }

  // 3. yarn init -> yarn init -y
  if (cmdName === "yarn" && restTokens.length >= 1 && restTokens[0]!.unquoted === "init") {
    if (!restWords.some((w) => w === "-y" || w === "--yes")) {
      return { text: insertAfterToken(restTokens[0]!, " -y"), applied: ["yarn init -y"] };
    }
  }

  // 4. apt / apt-get install|upgrade|dist-upgrade|full-upgrade|remove|purge|autoremove -> -y
  if ((cmdName === "apt" || cmdName === "apt-get") && restTokens.length >= 1) {
    const mutatingSubs = new Set([
      "install",
      "upgrade",
      "dist-upgrade",
      "full-upgrade",
      "remove",
      "purge",
      "autoremove",
    ]);
    const hasMutating = restWords.some((w) => mutatingSubs.has(w));
    const hasYes = restWords.some((w) => w === "-y" || w === "--yes" || w === "--assume-yes");
    if (hasMutating && !hasYes) {
      return { text: insertAfterToken(cmdTok, " -y"), applied: ["apt -y"] };
    }
  }

  // 5. pip / pip3 uninstall -> -y
  if ((cmdName === "pip" || cmdName === "pip3") && restTokens.length >= 1 && restTokens[0]!.unquoted === "uninstall") {
    if (!restWords.some((w) => w === "-y" || w === "--yes")) {
      return { text: insertAfterToken(restTokens[0]!, " -y"), applied: ["pip uninstall -y"] };
    }
  }

  // 6. conda install/remove/create -> -y
  if (
    cmdName === "conda" &&
    restTokens.length >= 1 &&
    (restTokens[0]!.unquoted === "install" ||
      restTokens[0]!.unquoted === "remove" ||
      restTokens[0]!.unquoted === "create")
  ) {
    if (!restWords.some((w) => w === "-y" || w === "--yes")) {
      return { text: insertAfterToken(restTokens[0]!, " -y"), applied: ["conda -y"] };
    }
  }

  return { text: seg.text, applied: [] };
}

export function applyHeadlessCommandFlagsAst(command: string): {
  command: string;
  appliedFlags: string[];
} {
  const ast = parseShellCommandAst(command);
  const appliedFlags: string[] = [];
  let rebuilt = "";

  for (const seg of ast.segments) {
    if (seg.isCommentOrHeredocBody) {
      rebuilt += seg.text + seg.separator;
      continue;
    }
    const norm = normalizeSegmentAstForHeadless(seg);
    rebuilt += norm.text + seg.separator;
    appliedFlags.push(...norm.applied);
  }

  return {
    command: rebuilt,
    appliedFlags,
  };
}
