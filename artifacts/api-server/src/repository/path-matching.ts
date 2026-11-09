export type PathCandidate = { path: string };

/**
 * Resolve explicit file requests without guessing between duplicate basenames.
 * A basename fallback is safe only when it identifies exactly one file.
 */
export function resolveExplicitPaths(paths: string[], files: PathCandidate[]): string[] {
  const result: string[] = [];
  for (const requested of paths.slice(0, 8)) {
    const clean = requested.replace(/^@/, "").trim();
    const exact = files.find((file) => file.path === clean);
    const basenameMatches = files.filter((file) => file.path.split("/").pop()?.toLowerCase() === clean.toLowerCase());
    const basename = basenameMatches.length === 1 ? basenameMatches[0] : undefined;
    const match = exact ?? basename;
    if (match && !result.includes(match.path)) result.push(match.path);
  }
  return result.slice(0, 5);
}