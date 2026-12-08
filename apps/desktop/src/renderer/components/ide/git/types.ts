import type { MessageId } from "@renderer/lib/i18n/index.js";

/** A single git operation log entry - one per pull/push/commit/sync/etc. */
export type GitOpLogEntry = {
  id: string;
  op:
    | "pull"
    | "push"
    | "commit"
    | "sync"
    | "stage"
    | "unstage"
    | "discard"
    | "checkout"
    | "merge"
    | "mergeAbort"
    | "deleteBranch";
  /** "success" for ok results, "failure" for !ok results or thrown exceptions. */
  status: "success" | "failure";
  /** Full error message (only for failures). Omitted for successes. */
  message?: string;
  /** Epoch milliseconds (`Date.now()`). */
  timestamp: number;
};

/** Message ids for each operation type, shown in the log list (rendered via
 *  `t()` so the label follows the UI locale). */
export const OP_LABEL_KEYS: Record<GitOpLogEntry["op"], MessageId> = {
  pull: "ide.git.pull",
  push: "ide.git.push",
  commit: "ide.git.commit",
  sync: "ide.git.sync",
  stage: "ide.git.stage",
  unstage: "ide.git.unstage",
  discard: "ide.git.discard",
  checkout: "ide.git.checkout",
  merge: "ide.git.merge",
  mergeAbort: "ide.git.mergeAbort",
  deleteBranch: "ide.git.deleteBranch",
};

export type CommitMode = "commit" | "push" | "sync";

export type GitFileViewMode = "list" | "tree";
