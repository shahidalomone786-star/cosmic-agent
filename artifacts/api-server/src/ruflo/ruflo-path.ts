const MAX_DECODE_PASSES = 5;

export function normalizeRufloRelativePath(value: unknown): string | undefined {
  const normalized = normalizeRufloPath(value);
  return normalized && !normalized.startsWith("/") && !/^[a-z]:\//i.test(normalized)
    ? normalized
    : undefined;
}

export function normalizeRufloScopePath(value: unknown): string | undefined {
  return normalizeRufloPath(value);
}

export function isRufloPathInScope(
  candidate: string,
  scope: readonly string[],
): boolean {
  const normalizedCandidate = normalizeRufloRelativePath(candidate);
  if (!normalizedCandidate) return false;

  return scope.some((item) => {
    const normalizedScope = normalizeRufloScopePath(item);
    if (!normalizedScope) return false;
    if (normalizedScope === normalizedCandidate) return true;
    return (
      (normalizedScope.startsWith("/") || /^[a-z]:\//i.test(normalizedScope)) &&
      normalizedScope.endsWith(`/${normalizedCandidate}`)
    );
  });
}

export function rufloPathsEquivalent(left: string, right: string): boolean {
  const normalizedLeft = normalizeRufloScopePath(left);
  const normalizedRight = normalizeRufloScopePath(right);
  if (!normalizedLeft || !normalizedRight) return false;
  return normalizedLeft === normalizedRight ||
    isRufloPathInScope(normalizedLeft, [normalizedRight]) ||
    isRufloPathInScope(normalizedRight, [normalizedLeft]);
}

export function findReferencedProjectPaths(
  sourcePath: string,
  content: string,
  knownPaths: readonly string[],
): string[] {
  const source = normalizeRufloRelativePath(sourcePath);
  if (!source) return [];

  const knownByNormalizedPath = new Map<string, string>();
  for (const path of knownPaths) {
    const normalized = normalizeRufloRelativePath(path);
    if (normalized && !knownByNormalizedPath.has(normalized)) {
      knownByNormalizedPath.set(normalized, path);
    }
  }

  const references: string[] = [];
  const extension = source.toLowerCase().split(".").pop() ?? "";
  if (["html", "htm", "xhtml"].includes(extension)) {
    for (const match of content.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) {
      references.push(match[1]!);
    }
  }
  if (["js", "jsx", "mjs", "cjs", "ts", "tsx"].includes(extension)) {
    for (const match of content.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["']([^"']+)["']/g)) {
      references.push(match[1]!);
    }
  }
  if (["css", "scss", "sass", "less"].includes(extension)) {
    for (const match of content.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?/gi)) {
      references.push(match[1]!);
    }
  }

  const found: string[] = [];
  const seen = new Set<string>();
  for (const reference of references) {
    const target = resolveProjectReference(source, reference, knownByNormalizedPath);
    if (target && !seen.has(target)) {
      seen.add(target);
      found.push(target);
    }
  }
  return found;
}

function resolveProjectReference(
  sourcePath: string,
  reference: string,
  knownPaths: ReadonlyMap<string, string>,
): string | undefined {
  const trimmed = reference.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    /^[a-z][a-z\d+.-]*:/i.test(trimmed)
  ) return undefined;

  const pathPart = trimmed.split(/[?#]/, 1)[0];
  if (!pathPart) return undefined;
  const rootRelative = pathPart.startsWith("/");
  const relativePart = normalizeRufloRelativePath(pathPart.replace(/^\/+/, ""));
  if (!relativePart) return undefined;

  const base = rootRelative ? "" : sourcePath.slice(0, sourcePath.lastIndexOf("/") + 1);
  const joined = normalizeRufloRelativePath(`${base}${relativePart}`);
  if (!joined) return undefined;

  const exact = knownPaths.get(joined);
  if (exact && isReadableProjectSource(exact)) return exact;

  if (!/\.[a-z\d]+$/i.test(joined)) {
    for (const suffix of [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".json", "/index.ts", "/index.tsx", "/index.js"]) {
      const match = knownPaths.get(`${joined}${suffix}`);
      if (match && isReadableProjectSource(match)) return match;
    }
  }
  return undefined;
}

function isReadableProjectSource(path: string): boolean {
  return /\.(?:html?|xhtml|css|scss|sass|less|[cm]?js|jsx|tsx?|json)$/i.test(path);
}

function normalizeRufloPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let decoded = value.trim().replace(/^@/, "");
  if (!decoded || decoded.length > 500 || decoded.includes("\0")) return undefined;

  try {
    for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
      if (!/%[0-9a-f]{2}/i.test(decoded)) break;
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    return undefined;
  }
  if (/%[0-9a-f]{2}/i.test(decoded)) return undefined;

  const path = decoded.replaceAll("\\", "/");
  const drivePrefix = path.match(/^([a-z]:)(?:\/|$)/i)?.[1];
  const absolute = path.startsWith("/") || Boolean(drivePrefix);
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === "." || segment === drivePrefix) continue;
    if (segment === "..") return undefined;
    segments.push(segment);
  }
  if (!segments.length) return undefined;

  const relativePath = segments.join("/");
  return drivePrefix
    ? `${drivePrefix}/${relativePath}`
    : absolute
      ? `/${relativePath}`
      : relativePath;
}