import DiffMatchPatch from "diff-match-patch";

export interface ThreeWayMergeResult {
  merged: string;
  hasConflicts: boolean;
}

/**
 * Clean 3-way text merge for concurrent Markdown note edits.
 *
 * Strategy:
 * 1. Identical sides or single-side change -> trivial fast path.
 * 2. Compute patches from `base -> remote` and apply onto `local` via
 *    `diff-match-patch` (patch_apply). If every patch applies cleanly AND
 *    the edits don't collide on the same lines, return cleanly merged text.
 * 3. If both sides modified the same lines incompatibly, emit standard
 *    non-destructive conflict markers so ZERO text is ever lost.
 */
export function threeWayMergeText(
  base: string,
  local: string,
  remote: string,
): ThreeWayMergeResult {
  if (local === remote) {
    return { merged: local, hasConflicts: false };
  }
  if (local === base) {
    return { merged: remote, hasConflicts: false };
  }
  if (remote === base) {
    return { merged: local, hasConflicts: false };
  }

  // Line-level non-overlapping check first so edits on separate lines merge
  // deterministically without fuzzy patch drift.
  const lineResult = tryLineMerge(base, local, remote);
  if (lineResult !== null) {
    return lineResult;
  }

  // Fallback to diff-match-patch for intra-paragraph non-overlapping edits
  // when base is non-empty.
  if (base.length > 0) {
    const dmp = new DiffMatchPatch();
    dmp.Match_Threshold = 0.2;
    dmp.Patch_DeleteThreshold = 0.2;
    const patches = dmp.patch_make(base, remote);
    const [patched, results] = dmp.patch_apply(patches, local);
    if (results.length > 0 && results.every(Boolean)) {
      return { merged: patched, hasConflicts: false };
    }
  }

  // True overlapping conflict: preserve both versions with clear conflict markers.
  const merged = [
    "<<<<<<< LOCAL",
    local,
    "=======",
    remote,
    ">>>>>>> REMOTE",
  ].join("\n");
  return { merged, hasConflicts: true };
}

function tryLineMerge(
  base: string,
  local: string,
  remote: string,
): ThreeWayMergeResult | null {
  const baseLines = base.split("\n");
  const localLines = local.split("\n");
  const remoteLines = remote.split("\n");

  // Simple exact-length line-by-line edit merge (common for checklist/bullet edits)
  if (
    baseLines.length === localLines.length &&
    baseLines.length === remoteLines.length
  ) {
    const out: string[] = [];
    let conflicted = false;
    for (let i = 0; i < baseLines.length; i++) {
      const b = baseLines[i]!;
      const l = localLines[i]!;
      const r = remoteLines[i]!;
      if (l === r) {
        out.push(l);
      } else if (l === b) {
        out.push(r);
      } else if (r === b) {
        out.push(l);
      } else {
        conflicted = true;
        out.push("<<<<<<< LOCAL", l, "=======", r, ">>>>>>> REMOTE");
      }
    }
    return { merged: out.join("\n"), hasConflicts: conflicted };
  }

  // Check for clean append on both sides (very common in daily notes)
  if (
    base.length > 0 &&
    local.startsWith(base) &&
    remote.startsWith(base)
  ) {
    const localSuffix = local.slice(base.length);
    const remoteSuffix = remote.slice(base.length);
    if (localSuffix.length > 0 && remoteSuffix.length > 0 && localSuffix !== remoteSuffix) {
      const sep = localSuffix.endsWith("\n") || remoteSuffix.startsWith("\n") ? "" : "\n";
      return {
        merged: `${base}${localSuffix}${sep}${remoteSuffix}`,
        hasConflicts: false,
      };
    }
  }

  return null;
}
