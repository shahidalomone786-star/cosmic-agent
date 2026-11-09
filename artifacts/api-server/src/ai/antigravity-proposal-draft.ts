export type AntigravityDraftOperation = {
  path: string;
  fromPath?: string;
  operation: "create" | "edit" | "delete" | "rename";
  proposedCode: string;
  explanation: string;
};

export type AntigravityDraftRevision = {
  revision: number;
  path: string;
  operation: AntigravityDraftOperation["operation"];
  fromPath?: string;
  replacesRevision?: number;
};

export type AntigravityProposalHistoryEntry = AntigravityDraftRevision & {
  status: "included" | "superseded";
  supersededBy?: number;
};

type CurrentOperation = {
  operation: AntigravityDraftOperation;
  revision: number;
};

function affectedPaths(operation: AntigravityDraftOperation): Set<string> {
  return new Set([operation.path, ...(operation.fromPath ? [operation.fromPath] : [])]);
}

function sameOperationTarget(left: AntigravityDraftOperation, right: AntigravityDraftOperation): boolean {
  return left.path === right.path
    && left.fromPath === right.fromPath
    && left.operation === right.operation;
}

export class AntigravityProposalDraft {
  private readonly current = new Map<string, CurrentOperation>();
  private readonly revisions: AntigravityDraftRevision[] = [];

  add(operation: AntigravityDraftOperation): AntigravityDraftRevision {
    const nextPaths = affectedPaths(operation);
    let previous: CurrentOperation | undefined;

    for (const current of this.current.values()) {
      const currentPaths = affectedPaths(current.operation);
      const overlaps = [...nextPaths].some((path) => currentPaths.has(path));
      if (!overlaps) continue;
      if (!sameOperationTarget(current.operation, operation)) {
        throw new Error("Antigravity proposed conflicting operations for the same project path. Keep one coherent operation per affected file.");
      }
      previous = current;
    }

    const revision: AntigravityDraftRevision = {
      revision: this.revisions.length + 1,
      path: operation.path,
      operation: operation.operation,
      ...(operation.fromPath ? { fromPath: operation.fromPath } : {}),
      ...(previous ? { replacesRevision: previous.revision } : {}),
    };
    this.current.set(operation.path, { operation: { ...operation }, revision: revision.revision });
    this.revisions.push(revision);
    return { ...revision };
  }

  getOperations(): AntigravityDraftOperation[] {
    return [...this.current.values()].map(({ operation }) => ({ ...operation }));
  }

  getHistory(): AntigravityProposalHistoryEntry[] {
    const supersededBy = new Map<number, number>();
    for (const revision of this.revisions) {
      if (revision.replacesRevision !== undefined) {
        supersededBy.set(revision.replacesRevision, revision.revision);
      }
    }

    return this.revisions.map((revision) => {
      let latestRevision = revision.revision;
      while (supersededBy.has(latestRevision)) latestRevision = supersededBy.get(latestRevision)!;
      return {
        ...revision,
        status: latestRevision === revision.revision ? "included" : "superseded",
        ...(latestRevision !== revision.revision ? { supersededBy: latestRevision } : {}),
      };
    });
  }
}