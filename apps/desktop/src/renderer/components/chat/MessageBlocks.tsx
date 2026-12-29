import {
  memo,
  useState,
  useMemo,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useDeferredValue,
  type ReactNode,
  type ComponentType,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "@renderer/lib/cn.js";
import { useI18n, translate, type MessageId } from "@renderer/lib/i18n/index.js";
import {
  IconChevronDown,
  IconChevronRight,
  IconX,
  IconAlertTriangle,
  IconBell,
  IconFolder,
  IconRobot,
  IconClipboard,
  IconFile,
  IconDatabase,
  IconMessages,
  IconPhoto,
  IconVideo,
  // Tool-kind icons (left glyph of each action card).
  IconBrain,
  IconEdit,
  IconTerminal,
  IconFileSearch,
  IconFilePlus,
  IconNotebook,
  IconSearch,
  IconListCheck,
  PiRobot,
  IconWorldWww,
  IconWorldSearch,
  IconHelpCircle,
  IconStack2,
  IconListDetails,
  IconCopy,
  IconCheck,
  IconArrowDown,
  IconMaximize,
  IconMinimize,
} from "@renderer/lib/icons.js";
import { useNow } from "@renderer/hooks/useNow.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import {
  getActiveFilesWorkspaceSnapshot,
  openBotWorkspaceInFilesPanel,
  openFileInBotRightPanel,
} from "@renderer/lib/activeFilesWorkspace.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { api } from "@renderer/lib/api.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import type { Block, TurnMeta } from "@renderer/stores/sessionStore.js";
import { Markdown } from "./Markdown.js";
import { ScheduledTaskApprovalCard } from "./ScheduledTaskApprovalCard.js";
import { isAutomationProposeTool } from "@contracts/automation";
import { DiffView } from "./DiffView.js";
import { PlanStreamBlock } from "./PlanStreamBlock.js";
import { TurnFilesCard } from "./TurnFilesCard.js";
import { useFoldHold } from "./streamAnchorPause.js";
import { CurrentOpTicker } from "./CurrentOpTicker.js";
import { RenderErrorBoundary } from "./RenderErrorBoundary.js";
import { lineDiff, diffSummary, parseUnifiedDiff, analyzeCompactDiff } from "@renderer/lib/lineDiff.js";
import { FileLink } from "./FileLink.js";
import { ToolPathDisplay } from "./ToolPathDisplay.js";
import { MediaGallery, type MediaBlock, type ToolMeta } from "./mediaGallery.js";
import { TagPopover } from "./TagPopover.js";
import { isImageFilePath, isVideoFilePath, type ContentTag } from "@renderer/lib/contentTag.js";
import { flattenFileCitations } from "@renderer/lib/fileCitation.js";
import { basename, formatPathWithMaxDirsText, resolveRelativePath, sameEditPath } from "@renderer/lib/path.js";
import { isElectron } from "@renderer/lib/platform.js";
import { toolDisplayName } from "@renderer/lib/toolNames.js";
import { BUILT_IN_COMMANDS } from "@renderer/lib/slashCommands.js";
import { BotWorkerCard } from "@renderer/components/bots/BotWorkerCard.js";
import { BotDelegationCard } from "@renderer/components/bots/BotDelegationCard.js";

/** Open a file's full Git-style side-by-side diff in the center editor or
 *  floating diff dialog (mirroring TurnFilesCard's review flow). */
async function openFullDiffInIde(filePath: string, before: string): Promise<void> {
  const store = useSessionStore.getState();
  if (!isElectron) {
    store.openMobileViewer({
      kind: "diff",
      name: basename(filePath),
      path: filePath,
      before,
    });
    return;
  }
  if (store.gitDiffOpenMode === "dialog" || store.widePanelOpen) {
    let repoPath = "";
    const pid = store.activeProjectId;
    const projectPath = pid ? store.projects.find((p) => p.id === pid)?.path : undefined;
    if (projectPath) {
      try {
        const { repos } = await api.git.discoverRepos({ projectPath });
        const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
        const fp = norm(filePath);
        const match = repos.find((r) => {
          const rp = norm(r.path);
          return fp === rp || fp.startsWith(rp + "/");
        });
        repoPath = match?.path ?? projectPath;
      } catch {
        repoPath = projectPath;
      }
    }
    store.openGitDiffDialogTab({
      id: `${filePath}::tool`,
      filePath,
      before,
      title: basename(filePath),
      repoPath,
      source: "working",
    });
    return;
  }
  store.openFileInIde(filePath, { diff: true, before });
}

/** Lightweight unified diff block used inside Edit/Write drawers: renders the
 *  pure-DOM DiffView with Shiki syntax coloring, word-level intra-line
 *  highlights, common-indent dedenting, and a hover action to open the full
 *  side-by-side Monaco DiffEditor in the IDE pane. */
function GitStyleDiffBlock({
  filePath,
  original,
  modified,
  fallbackDiff,
  label,
  onOpenInEditor,
  fullFile = false,
  startLine,
}: {
  filePath: string;
  original: string;
  modified: string;
  fallbackDiff?: ReturnType<typeof lineDiff>;
  label?: string;
  onOpenInEditor?: () => void;
  /** True when `original`/`modified` represent full file snapshots (so real
   *  file line numbers are meaningful). Partial Edit hunks omit line numbers. */
  fullFile?: boolean;
  /** Optional 1-based starting line number when `fallbackDiff` was pre-trimmed. */
  startLine?: number;
}) {
  const { diff, effectiveStartLine } = useMemo(() => {
    if (original === modified) {
      return { diff: [] as ReturnType<typeof lineDiff>, effectiveStartLine: 1 };
    }
    if (fallbackDiff) {
      return { diff: fallbackDiff, effectiveStartLine: startLine ?? 1 };
    }
    const analyzed = analyzeCompactDiff(original, modified);
    return { diff: analyzed.diff, effectiveStartLine: analyzed.startLine };
  }, [fallbackDiff, original, modified, startLine]);

  return (
    <DiffView
      diff={diff}
      filePath={filePath}
      label={label}
      onOpenInEditor={onOpenInEditor}
      showLineNumbers={fullFile ? undefined : false}
      startLine={effectiveStartLine}
      dedent={!fullFile}
    />
  );
}

/** Fallback diff renderer when an Edit tool call recorded only `file_path`
 *  without inline old/new hunks (e.g. historical ACP sessions). Looks up the
 *  pre-turn snapshot from `beforeMap` and reads the current on-disk file as
 *  `modified` so the drawer still shows a real Git-style side-by-side diff. */
function MissingHunkFileDiff({
  filePath,
  beforeMap,
  projectPath,
  count,
  fallback,
}: {
  filePath: string;
  beforeMap?: BeforeContentMap;
  projectPath?: string | null;
  count?: number;
  fallback: ReactNode;
}) {
  const { t } = useI18n();
  const pre = useMemo(() => lookupBeforeEntry(beforeMap, filePath), [beforeMap, filePath]);
  const readPath = useMemo(() => {
    if (pre) return pre.absPath;
    if (projectPath) return resolveRelativePath(projectPath, filePath);
    return filePath;
  }, [pre, projectPath, filePath]);
  const [after, setAfter] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!pre || !isElectron) return;
    let cancelled = false;
    setAfter(null);
    setFailed(false);
    api.file
      .readFile({ filePath: readPath })
      .then((res) => {
        if (!cancelled) setAfter(res.content);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [pre, readPath]);

  if (!pre || !isElectron || failed) {
    return <>{fallback}</>;
  }
  if (after === null) {
    return (
      <div className="rounded border border-edge/60 bg-surface-card p-2 text-content-subtle [font-size:var(--chat-fs-xs)]">
        {t("chatStream.diff.loadingFile")}
      </div>
    );
  }
  const label =
    count && count > 1
      ? t("chatStream.diff.vsCurrentDisk", { n: count })
      : pre.before === ""
        ? t("chatStream.diff.newFile")
        : t("chatStream.diff.vsPreTurn");
  return (
    <GitStyleDiffBlock
      filePath={readPath}
      original={pre.before}
      modified={after}
      label={label}
      fullFile
      onOpenInEditor={() => void openFullDiffInIde(readPath, pre.before)}
    />
  );
}

/** Map of absolute file path → its pre-turn content. Built from the
 *  `turn.files` event payload so the Write tool card can diff the new
 *  `input.content` against what was on disk before the turn. Empty when
 *  the turn is still running (no turn.files yet) or after a rewind — in
 *  those cases Write falls back to a plain new-content preview. */

export type BeforeContentMap = Map<string, string>;

/** Stable empty array returned by {@link useKnownSkillNames} when no skills or
 *  commands are known yet (e.g. before the skill list finishes loading). Using
 *  a module-level constant avoids triggering Markdown's useMemo on every call. */
const EMPTY_SKILL_NAMES: ReadonlyArray<string> = [];

const BUILT_IN_CMD_NAMES: ReadonlyArray<string> = BUILT_IN_COMMANDS.map((c) => c.name);
const knownSkillNamesCache = new WeakMap<ReadonlyArray<{ name: string }>, ReadonlyArray<string>>();

/** All skill names + built-in command names currently known to the app. Used
 *  by text-block rendering so that ANY `/<name>` occurrence in message text is
 *  highlighted — not just the ones explicitly inserted as pills in the composer
 *  (which are recorded in `block.skillNames`). This covers plain-typed
 *  references and DB-restored messages where `skillNames` was never set.
 *
 *  Cached in a module-level WeakMap keyed by the store's `skills` array
 *  reference so EVERY BlockView shares the exact same array identity — and
 *  Markdown's `skillPluginCache` compiles the regex once for the whole app. */
function useKnownSkillNames(): ReadonlyArray<string> {
  const skills = useSessionStore((s) => s.skills);
  if (skills.length === 0) {
    return BUILT_IN_CMD_NAMES.length > 0 ? BUILT_IN_CMD_NAMES : EMPTY_SKILL_NAMES;
  }
  let cached = knownSkillNamesCache.get(skills);
  if (!cached) {
    const names = new Set<string>();
    for (const s of skills) names.add(s.name);
    for (const c of BUILT_IN_COMMANDS) names.add(c.name);
    cached = Array.from(names);
    knownSkillNamesCache.set(skills, cached);
  }
  return cached;
}

/** Toggle a collapsible card while keeping the clicked header at the same
 *  viewport position. Without this, expanding a card inserts content below
 *  the header and the virtual list's height recompute pushes everything
 *  down - the header the user just clicked scrolls out of view. We snapshot
 *  the header's `rect.top` before the state flip and re-pin the nearest
 *  scroll container whenever the header drifts from that top over a short
 *  stabilization window. Collapsing is a no-op scroll (content above the
 *  fold never moves; only content below shrinks).
 *
 *  Why a loop and not a single rAF patch: inside ChatPane's LegendList the
 *  bottom-anchoring reacts to the height change on its own frame (and
 *  streaming deltas re-snap while the card is open), so a one-shot correction
 *  loses the race or gets overwritten. The sustained hold belongs to the
 *  anchor-pause context (streamAnchorPause.ts); this loop covers the
 *  click-moment race generically — including containers without a provider —
 *  and goes quiet once the header has settled. */
const FOLD_STABILIZE_MS = 360;

function holdPositionOnToggle(btn: HTMLButtonElement) {
  const beforeTop = btn.getBoundingClientRect().top;
  const startedAt = performance.now();
  const settle = () => {
    // The card can unmount mid-window (turn-end regroup discards expanded
    // ops bars); a detached node's rect is all zeros and would mis-scroll.
    if (!btn.isConnected) return;
    const delta = btn.getBoundingClientRect().top - beforeTop;
    if (delta !== 0) {
      // Walk up to the nearest scroll container and adjust its scrollTop.
      let el: HTMLElement | null = btn.parentElement;
      while (el) {
        const style = getComputedStyle(el);
        if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight) {
          el.scrollTop += delta;
          break;
        }
        el = el.parentElement;
      }
    }
    if (performance.now() - startedAt < FOLD_STABILIZE_MS) requestAnimationFrame(settle);
  };
  requestAnimationFrame(settle);
}

function toggleHoldPosition(
  e: React.MouseEvent<HTMLButtonElement>,
  setOpen: (updater: (v: boolean) => boolean) => void,
) {
  const btn = e.currentTarget;
  setOpen((v) => !v);
  holdPositionOnToggle(btn);
}

/** Render the content blocks of a message.
 *
 *  In the turn-level aggregation model (ChatPane's `groupMessagesForRender`),
 *  a turn is split into a `TurnPanel` (all thinking + tool calls) and one or
 *  more "text messages" carrying only display blocks (text / plan /
 *  turn-files / error / attachment). MessageBlocks renders those display
 *  messages; the procedural surface is owned by TurnPanel.
 *
 *  A residual `groupBlocks` defense is kept: if a stray thinking/tool_use
 *  block ever reaches this path (legacy data, future invariant drift), it
 *  still collapses into a TurnPanel instead of polluting the prose stream. */
const MessageBlocks = memo(function MessageBlocks({
  blocks,
  beforeMap,
  isStreamingTail,
  liveTurn,
  onOpenPlan,
  projectPath,
  inlineFiles,
}: {
  blocks: Block[];
  /** Pre-turn file contents for Write-tool diffing. Forwarded down to any
   *  procedural group rendered inside this message (the single-message
   *  path - the cluster path in ChatPane passes beforeMap directly to
   *  TurnPanel). */
  beforeMap?: BeforeContentMap;
  /** When true, this message is the last one in the stream and is still
   *  receiving content deltas. */
  isStreamingTail?: boolean;
  /** True when this message belongs to an actively streaming turn. Enables
   *  block-level incremental Markdown rendering without forcing an inline
   *  caret (the live spine owns the caret). */
  liveTurn?: boolean;
  /** Called when the user clicks an inline plan block - opens the right-side
   *  PlanDrawer with that plan's full markdown content. Forwarded to
   *  PlanStreamBlock via BlockView. */
  onOpenPlan?: (plan: string) => void;
  /** Project root for resolving file paths mentioned in text / shown on tool
   *  cards. Session-scoped (the owning project of this message's session), so
   *  backgrounded tabs resolve correctly. */
  projectPath?: string | null;
  /** Files referenced inline via @-mention markers in this message's prose
   *  (issue #22); forwarded to text blocks so Markdown renders `@<name>`
   *  occurrences as pills. */
  inlineFiles?: ReadonlyArray<{ name: string; filePath: string }>;
}) {
  // tool_use identity for media labeling — image blocks carry base64 only,
  // so the paired tool call (Read's file_path, screenshot tools) is the only
  // naming source. Built once per message, before the empty-block early
  // return (hooks must run unconditionally).
  const toolMetaById = useMemo(() => {
    const m = new Map<string, ToolMeta>();
    for (const b of blocks) {
      if (b.kind === "tool_use") m.set(b.toolCallId, { toolName: b.toolName, input: b.input });
    }
    return m;
  }, [blocks]);
  if (blocks.length === 0) return null;
  const segments = groupBlocks(blocks);
  const segKeys = segmentKeys(segments);
  return (
    <div className="space-y-[var(--chat-block-gap)]">
      {segments.map((seg, i) => {
        const hasFollowingText = segments.slice(i + 1).some(
          (s) => s.kind === "single" && s.block.kind === "text" && s.block.text.trim().length > 0,
        );
        return seg.kind === "single" ? (
          <RenderErrorBoundary key={segKeys[i]}>
            <BlockView
              block={seg.block}
              defaultOpen={seg.defaultOpen}
              beforeMap={beforeMap}
              isStreamingTail={Boolean(isStreamingTail) && i === segments.length - 1}
              liveTurn={Boolean(liveTurn) && i === segments.length - 1}
              thinkingActive={Boolean(isStreamingTail) && seg.block.kind === "thinking" && i === segments.length - 1}
              onOpenPlan={onOpenPlan}
              projectPath={projectPath}
              inlineFiles={inlineFiles}
              toolMetaById={toolMetaById}
            />
          </RenderErrorBoundary>
        ) : seg.kind === "editRun" ? (
          <RenderErrorBoundary key={segKeys[i]}>
            {/* Message-level path renders display blocks; tool cards here are
                glyph-quiet (no liveTurn), so the run passes no live flag —
                mirroring the sibling BlockView call. */}
            <EditRunRow blocks={seg.blocks} beforeMap={beforeMap} projectPath={projectPath} />
          </RenderErrorBoundary>
        ) : seg.kind === "readRun" ? (
          <RenderErrorBoundary key={segKeys[i]}>
            <ReadRunRow blocks={seg.blocks} projectPath={projectPath} />
          </RenderErrorBoundary>
        ) : seg.kind === "bashRun" ? (
          <RenderErrorBoundary key={segKeys[i]}>
            <BashRunRow blocks={seg.blocks} />
          </RenderErrorBoundary>
        ) : seg.kind === "toolRun" ? (
          <RenderErrorBoundary key={segKeys[i]}>
            <ToolRunRow blocks={seg.blocks} projectPath={projectPath} />
          </RenderErrorBoundary>
        ) : seg.kind === "media" ? (
          <RenderErrorBoundary key={segKeys[i]}>
            <MediaGallery blocks={seg.blocks} toolMetaById={toolMetaById} />
          </RenderErrorBoundary>
        ) : seg.kind === "attachments" ? (
          <RenderErrorBoundary key={segKeys[i]}>
            <AttachmentRow blocks={seg.blocks} />
          </RenderErrorBoundary>
        ) : (
          <RenderErrorBoundary key={segKeys[i]}>
            <BatchToolGroup
              blocks={seg.blocks}
              beforeMap={beforeMap}
              turnActive={isStreamingTail}
              hasFollowingText={hasFollowingText}
              thinkingActive={
                Boolean(isStreamingTail) && i === segments.length - 1 && seg.blocks[seg.blocks.length - 1].kind === "thinking"
              }
              projectPath={projectPath}
            />
          </RenderErrorBoundary>
        );
      })}
    </div>
  );
});
export { MessageBlocks };

export type ToolUseBlock = Extract<Block, { kind: "tool_use" }>;
export type ThinkingBlock = Extract<Block, { kind: "thinking" }>;
/** Procedural blocks are the "model action" surface — thinking and tool
 *  calls. Used by `groupBlocks` to classify which blocks can be grouped. */
export type ProceduralBlock = ThinkingBlock | ToolUseBlock;
type Segment =
  | { kind: "single"; block: Block; defaultOpen?: boolean }
  | { kind: "batch"; blocks: ProceduralBlock[] }
  | { kind: "editRun"; blocks: ToolUseBlock[] }
  | { kind: "readRun"; blocks: ToolUseBlock[] }
  | { kind: "bashRun"; blocks: ToolUseBlock[] }
  | { kind: "toolRun"; blocks: ToolUseBlock[] }
  | { kind: "media"; blocks: MediaBlock[] }
  | { kind: "attachments"; blocks: Extract<Block, { kind: "attachment" }>[] };

/** Stable list keys for a segment list. The segment's HEAD block identifies
 *  it — tool calls by their unique toolCallId, everything else by kind — with
 *  a per-base occurrence counter disambiguating repeats. Unlike the array
 *  index, these keys survive a mid-array block insertion (tool.result splicing
 *  a screenshot image right after its tool_use card) without rekeying every
 *  later sibling, so React neither remounts unaffected segments nor reuses an
 *  instance across different kinds. */
function segmentKeys(segments: Segment[]): string[] {
  const counts = new Map<string, number>();
  return segments.map((seg) => {
    // `?.` guards a degenerate empty batch/gallery segment — this helper runs
    // OUTSIDE the per-segment boundaries, so it must not throw itself.
    const head = seg.kind === "single" ? seg.block : seg.blocks[0];
    const base = head?.kind === "tool_use" ? `tu:${head.toolCallId}` : `${head?.kind ?? "seg"}`;
    const n = counts.get(base) ?? 0;
    counts.set(base, n + 1);
    return `${base}:${n}`;
  });
}

/** Tool calls that are HIGH-FREQUENCY, LOW-INFO operations - the model fires
 *  off Grep/Glob/Bash in long bursts while exploring. Collapsing these into a
 *  single "操作集合" card keeps the stream scannable; each individual call's
 *  detail is rarely worth the vertical space. TodoWrite/TaskCreate/TaskUpdate
 *  are included too: they're mechanical (task-list bookkeeping), not
 *  narrative. The ticker on the group header still shows what's running live.
 *
 *  File operations are deliberately NOT in this set (2026-09-11, user call —
 *  Read/Write/Edit/MultiEdit/NotebookEdit folded between 2026-09-08 and
 *  then): their cards carry the file path and the change, i.e. exactly what
 *  the user wants to see without expanding anything, so each renders as its
 *  own row. The mechanical calls above (plus MCP / skills) are the ones worth
 *  one shared card per burst.
 *
 *  MCP tools (`mcp__server__tool`) and skill invocations (Skill; SlashCommand
 *  is the legacy name) fold too — from the stream's point of view they are
 *  just as mechanical, and an MCP-heavy turn otherwise litters the stream
 *  with one standalone card per call. MCP is matched by prefix so every
 *  server's tools are covered without enumerating them.
 *
 *  Provider-neutral: Claude (claude-sdk) capitalizes tool names (Glob/Grep/…)
 *  while Pi (pi-sdk) lowercases them (grep/…). The renderer sees raw
 *  toolName strings, so the set carries BOTH casings plus Pi-only tools
 *  (find = Pi's glob, ls = Pi-only) — this keeps grouping working without
 *  forcing every call site to normalize. See pi sdk core/tools/*.js. */
/** File-mutation operations that display diffs or created content - must remain
 *  standalone cards so the user sees the file path and code changes without expanding. */
const WRITE_EDIT_TOOL_NAMES = new Set([
  // Claude
  "Write", "Edit", "MultiEdit", "NotebookEdit",
  // Pi / OpenCode (lowercase)
  "write", "edit", "multiedit", "notebookedit",
  // Codex
  "file_change",
]);

function isEditToolName(toolName: string): boolean {
  return toolName === "Edit" || toolName === "edit" || toolName === "MultiEdit" || toolName === "multiedit";
}

function isWriteToolName(toolName: string): boolean {
  return toolName === "Write" || toolName === "write";
}

/** Classify a block as an Edit/Write diff row — the two card kinds that carry
 *  the +/- line-count badges — returning the block narrowed to `tool_use`
 *  plus its file path; null for everything else. Grouping and rendering MUST
 *  both go through this classifier: a block that joins an edit-run is
 *  guaranteed to render as an EditToolCard / WriteToolCard, while one with
 *  malformed input (null here) falls to GenericToolCard today and simply
 *  breaks the run — identical behavior on both sides. NotebookEdit stays out
 *  on purpose: its generic card shows no diff row, and it doubles as a run
 *  break (adjacent-only grouping). Exported for ChatPane's live partition,
 *  which merges these rows across assistant messages while the turn streams.
 *  Returned as a payload object (not a type predicate) because the grouping
 *  loops need the path alongside the narrowed block, and a predicate can't
 *  carry both. */
export type FileEditOpKind = "edit" | "write";

export function fileEditRowInfo(
  block: Block,
): { block: ToolUseBlock; path: string; opKind: FileEditOpKind } | null {
  if (block.kind !== "tool_use") return null;
  if (isEditToolName(block.toolName)) {
    const path = getNormalizedEditInput(block.input)?.filePath ?? pathField(block.input);
    return path === null ? null : { block, path, opKind: "edit" };
  }
  if (isWriteToolName(block.toolName)) {
    const path = getNormalizedWriteInput(block.input)?.filePath ?? pathField(block.input);
    return path === null ? null : { block, path, opKind: "write" };
  }
  return null;
}

function isReadToolName(toolName: string): boolean {
  return toolName === "Read" || toolName === "read";
}

/** Classify a block as a Read file row — returning the narrowed `tool_use`
 *  block plus its file path, or null when the block is not a file read.
 *  Adjacent read rows collapse into a single-line file-chip group (`readRun`)
 *  mirroring `editRun`, while length-1 runs stay a plain GenericToolCard. */
export function fileReadRowInfo(
  block: Block,
): { block: ToolUseBlock; path: string } | null {
  if (block.kind !== "tool_use" || !isReadToolName(block.toolName)) return null;
  const path = pathField(block.input);
  return path === null ? null : { block, path };
}

function isCommandToolName(toolName: string): boolean {
  return toolName === "Bash" || toolName === "bash" || toolName === "PowerShell";
}

function extractCommandText(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const raw =
    typeof obj.command === "string" ? obj.command :
    typeof obj.cmd === "string" ? obj.cmd :
    typeof obj.CommandLine === "string" ? obj.CommandLine :
    typeof obj.command_line === "string" ? obj.command_line :
    typeof obj.commandLine === "string" ? obj.commandLine :
    typeof obj.description === "string" ? obj.description :
    null;
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Classify a block as a shell command row (`Bash`/`bash`/`PowerShell`),
 *  returning the narrowed `tool_use` block plus its command text, or null
 *  otherwise. Adjacent command rows collapse into `bashRun` (length-1 stays
 *  a standalone GenericToolCard). */
export function fileCommandRowInfo(
  block: Block,
): { block: ToolUseBlock; command: string } | null {
  if (block.kind !== "tool_use" || !isCommandToolName(block.toolName)) return null;
  const command = extractCommandText(block.input);
  return command === null ? null : { block, command };
}

/** Interactive/meta/planning tools that require standalone visibility and user focus. */
const STANDALONE_INTERACTIVE_TOOL_NAMES = new Set([
  "Task", "task",
  "AskUserQuestion",
  "EnterPlanMode", "ExitPlanMode",
]);

/** Normalize a tool name into a provider-agnostic grouping key so Claude/Pi
 *  casing variants (e.g. Grep/grep, Glob/find) merge cleanly into one run. */
function normalizeToolRunKey(toolName: string): string {
  switch (toolName) {
    case "Grep":
    case "grep":
      return "grep";
    case "Glob":
    case "find":
      return "glob";
    case "Bash":
    case "bash":
    case "PowerShell":
      return "bash";
    case "Read":
    case "read":
      return "read";
    case "Edit":
    case "edit":
    case "MultiEdit":
    case "multiedit":
      return "edit";
    case "Write":
    case "write":
      return "write";
    case "NotebookEdit":
    case "notebookedit":
      return "notebookedit";
    case "SlashCommand":
    case "Skill":
      return "skill";
    default:
      return toolName.toLowerCase();
  }
}

/** Classify any other consecutive same-type tool call (Grep, Glob, WebSearch,
 *  WebFetch, ls, Skill, MCP tools, etc.) so adjacent calls of the same tool
 *  collapse into a single-line collapsible summary row (`toolRun`). Excludes
 *  Edit/Write/Read/Bash (which have specialized run rows) and interactive/meta
 *  tools that require standalone visibility. */
export function genericToolRowInfo(
  block: Block,
): { block: ToolUseBlock; toolKey: string } | null {
  if (block.kind !== "tool_use") return null;
  if (STANDALONE_INTERACTIVE_TOOL_NAMES.has(block.toolName)) return null;
  if (fileEditRowInfo(block) !== null) return null;
  if (fileReadRowInfo(block) !== null) return null;
  if (fileCommandRowInfo(block) !== null) return null;
  return { block, toolKey: normalizeToolRunKey(block.toolName) };
}

/** A block that folds into a batch group capsule:
 *  - Thinking blocks: always fold into the capsule;
 *  - Tool calls: all tools EXCEPT write/edit and interactive/planning tools fold into the capsule
 *    (including Read, Glob, Grep, Bash, PowerShell, web tools, task-list bookkeeping, MCP tools, etc.);
 *  - Narrative prose (text), plan cards (plan), and other non-procedural cards remain standalone. */
export function isFoldableBlock(b: Block): b is ProceduralBlock {
  if (b.kind === "thinking") return true;
  if (b.kind === "tool_use") {
    if (WRITE_EDIT_TOOL_NAMES.has(b.toolName)) return false;
    if (STANDALONE_INTERACTIVE_TOOL_NAMES.has(b.toolName)) return false;
    return true;
  }
  return false;
}

/** Linear scan over a turn's blocks, producing render segments.
 *
 *  Grouping rule (by "is this worth independent vertical space?"):
 *   - FOLDABLE blocks (batch tools — Glob/Grep/Bash/task-list/web/skills, plus
 *     MCP calls and thinking; see isFoldableBlock) accumulate into a `batch` run —
 *     consecutive reasoning & mechanical tools fold into ONE compact action capsule.
 *   - Task (subagent), AskUserQuestion, EnterPlanMode/ExitPlanMode -> always
 *     standalone: they break the fold run and emit as their own segment.
 *   - text / error / other display blocks -> standalone and break the run too
 *     (a narration line splits the surrounding calls into two groups).
 *   - Read and the file-mutation tools (Write/Edit/MultiEdit) remain standalone:
 *     their cards carry the file path and diff which are high-value signals.
 *   - EXCEPTION to the standalone rule: ADJACENT same-operation Edit or Write
 *     rows (per fileEditRowInfo.opKind) accumulate into an `editRun` and render
 *     as ONE single-line row listing the operated filenames (without paths;
 *     clicking a filename expands its diff/content). Any other block
 *     (narration, thinking, a different operation, a generic tool card)
 *     breaks the run: adjacent-only grouping. A length-1 run stays a plain
 *     `single` so the common case is unchanged. */
function groupBlocks(blocks: Block[]): Segment[] {
  const out: Segment[] = [];
  let run: ProceduralBlock[] = [];
  let editRun: ToolUseBlock[] = [];
  let editRunOp: FileEditOpKind | null = null;
  let readRun: ToolUseBlock[] = [];
  let bashRun: ToolUseBlock[] = [];
  let toolRun: ToolUseBlock[] = [];
  let toolRunKey: string | null = null;
  let media: MediaBlock[] = [];
  let atts: Extract<Block, { kind: "attachment" }>[] = [];
  const flushTools = () => {
    if (run.length > 0) {
      // 直接逐条平铺展示（2026-11-27，用户要求）：外层过程面板已负责整体折叠，
      // 内部连续的思考与工具操作不再二次收缩到 BatchToolGroup 折叠块中。
      for (const b of run) {
        out.push({ kind: "single", block: b, defaultOpen: false });
      }
      run = [];
    }
  };
  const flushEditRun = () => {
    if (editRun.length > 0) {
      if (editRun.length === 1) {
        out.push({ kind: "single", block: editRun[0], defaultOpen: false });
      } else {
        out.push({ kind: "editRun", blocks: editRun });
      }
      editRun = [];
      editRunOp = null;
    }
  };
  const flushReadRun = () => {
    if (readRun.length > 0) {
      if (readRun.length === 1) {
        out.push({ kind: "single", block: readRun[0], defaultOpen: false });
      } else {
        out.push({ kind: "readRun", blocks: readRun });
      }
      readRun = [];
    }
  };
  const flushBashRun = () => {
    if (bashRun.length > 0) {
      if (bashRun.length === 1) {
        out.push({ kind: "single", block: bashRun[0], defaultOpen: false });
      } else {
        out.push({ kind: "bashRun", blocks: bashRun });
      }
      bashRun = [];
    }
  };
  const flushToolRun = () => {
    if (toolRun.length > 0) {
      if (toolRun.length === 1) {
        out.push({ kind: "single", block: toolRun[0], defaultOpen: false });
      } else {
        out.push({ kind: "toolRun", blocks: toolRun });
      }
      toolRun = [];
      toolRunKey = null;
    }
  };
  const flushMedia = () => {
    if (media.length > 0) {
      out.push({ kind: "media", blocks: media });
      media = [];
    }
  };
  const flushAttachments = () => {
    if (atts.length > 0) {
      out.push({ kind: "attachments", blocks: atts });
      atts = [];
    }
  };
  for (const b of blocks) {
    // Classified BEFORE the foldable check on the un-narrowed Block —
    // isFoldableBlock's predicate excludes tool_use from its negative
    // branch, so an edit/read/command/generic-tool test after it can't type-check.
    const editRow = fileEditRowInfo(b);
    const readRow = editRow === null ? fileReadRowInfo(b) : null;
    const cmdRow = editRow === null && readRow === null ? fileCommandRowInfo(b) : null;
    const genericRow =
      editRow === null && readRow === null && cmdRow === null ? genericToolRowInfo(b) : null;
    if (b.kind === "image" || b.kind === "video") {
      // Media blocks (screenshots / script-generated videos) share one
      // tile-row segment — a mixed run renders as one wrap row of uniform
      // tiles with a shared lightbox.
      flushTools();
      flushEditRun();
      flushReadRun();
      flushBashRun();
      flushToolRun();
      media.push(b);
    } else if (b.kind === "attachment") {
      flushTools();
      flushEditRun();
      flushReadRun();
      flushBashRun();
      flushToolRun();
      flushMedia();
      atts.push(b);
    } else if (editRow !== null) {
      // Edit/Write diff row: extend the open same-operation run, or start a new
      // one. Ops runs and edit runs are mutually exclusive at any point in
      // the stream (a block lands in one or the other), so the flush order
      // between them never matters.
      flushTools();
      flushReadRun();
      flushBashRun();
      flushToolRun();
      flushMedia();
      flushAttachments();
      if (editRun.length > 0 && editRunOp === editRow.opKind) {
        editRun.push(editRow.block);
      } else {
        flushEditRun();
        editRun.push(editRow.block);
        editRunOp = editRow.opKind;
      }
    } else if (readRow !== null) {
      // Read row: extend the open read run so consecutive Reads display on one
      // horizontal file-chip line, matching Edit/Write runs.
      flushTools();
      flushEditRun();
      flushBashRun();
      flushToolRun();
      flushMedia();
      flushAttachments();
      readRun.push(readRow.block);
    } else if (cmdRow !== null) {
      // Command row: extend the open bash run so consecutive shell commands
      // display on one single-line summary row, deduping repeated commands.
      flushTools();
      flushEditRun();
      flushReadRun();
      flushToolRun();
      flushMedia();
      flushAttachments();
      bashRun.push(cmdRow.block);
    } else if (genericRow !== null) {
      // Generic same-tool row (Grep, Glob, WebSearch, MCP, etc.): extend the
      // open run when the normalized tool kind matches, or start a new run.
      flushTools();
      flushEditRun();
      flushReadRun();
      flushBashRun();
      flushMedia();
      flushAttachments();
      if (toolRun.length > 0 && toolRunKey === genericRow.toolKey) {
        toolRun.push(genericRow.block);
      } else {
        flushToolRun();
        toolRun.push(genericRow.block);
        toolRunKey = genericRow.toolKey;
      }
    } else if (isFoldableBlock(b)) {
      flushEditRun();
      flushReadRun();
      flushBashRun();
      flushToolRun();
      flushAttachments();
      flushMedia();
      run.push(b);
    } else {
      flushTools();
      flushEditRun();
      flushReadRun();
      flushBashRun();
      flushToolRun();
      flushMedia();
      flushAttachments();
      out.push({ kind: "single", block: b, defaultOpen: false });
    }
  }
  flushTools();
  flushEditRun();
  flushReadRun();
  flushBashRun();
  flushToolRun();
  flushMedia();
  flushAttachments();
  return out;
}

/** A compact action capsule for a multi-block run of consecutive
 *  FOLDABLE blocks (thinking + batch tools). Single-block runs are unwrapped
 *  directly by BatchToolGroup so they don't render a redundant outer envelope. */
function MultiBatchToolGroup({
  blocks,
  beforeMap,
  turnActive = false,
  hasFollowingText = false,
  thinkingActive = false,
  projectPath,
}: {
  blocks: ProceduralBlock[];
  beforeMap?: BeforeContentMap;
  /** Whether the owning turn is still streaming. Drives the current-operation
   *  ticker on the header so the user can see what this group is executing
   *  right now. Clears when the turn ends so historical cards never show a
   *  stale operation. */
  turnActive?: boolean;
  /** Whether normal user-facing prose text has been emitted after this tool group.
   *  When true, the tool group card auto-collapses to keep the focus on the reply text. */
  hasFollowingText?: boolean;
  /** The turn is live AND this group holds the streaming tail whose last block
   *  is a thinking block — i.e. the model is thinking RIGHT NOW inside this
   *  group. Distinct from `turnActive`: without this check EVERY thinking-
   *  tailed group in the turn claims to be running (2026-11-18 fix — the
   *  header showed "思考" on all of them, in theme colour, long after those
   *  thoughts finished). Computed by the callers (wrapLiveSpine / TurnPanel /
   *  MessageBlocks) which know where the streaming tail is. */
  thinkingActive?: boolean;
  projectPath?: string | null;
}) {
  // 默认收起（2026-11-17）：运行中不再自动展开——运行态的台头本身显示当前
  // 操作名与详情（见下方 isLiveRunning 分支），过程明细按需点击展开，与运行
  // 台账「运行中过程默认收拢」同一哲学。历史回合原本就是收起的。
  const [open, setOpen] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);

  // 用户滚动监听：如果用户主动向上滚动，暂缓自动吸底；靠近底部时恢复自动吸底
  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 36;
    autoScrollRef.current = isNearBottom;
  };

  // 自动滚动到最新执行的位置
  const lastBlock = blocks[blocks.length - 1];
  const lastBlockStatus = lastBlock?.kind === "tool_use" ? lastBlock.status : undefined;
  const lastBlockTextLen = lastBlock?.kind === "thinking" ? lastBlock.text.length : 0;

  useEffect(() => {
    if (!open) return;
    const el = listRef.current;
    if (!el || !autoScrollRef.current) return;

    requestAnimationFrame(() => {
      if (listRef.current && autoScrollRef.current) {
        listRef.current.scrollTop = listRef.current.scrollHeight;
      }
    });
  }, [open, blocks.length, lastBlockStatus, lastBlockTextLen]);

  // While open, suspend the virtual list's height-triggered bottom-pinning so
  // the bar the user clicked stays put and content only grows below it.
  const holdFold = useFoldHold();
  const { t } = useI18n();

  // The newest tool currently executing inside this group (drives the header ticker).
  const runningTool = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === "tool_use" && b.status === "running") return b;
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks]);

  // "正在执行"的判定（2026-11-18 修正）：组内有 running 工具，或本组持有
  // 正在流式的思考尾。旧实现只看「末块是 thinking && turnActive」，把回合里
  // 所有 thinking 尾组（早已完结的也算）全部标成 running——满屏绿"思考"。
  const isLiveRunning = Boolean(
    turnActive && (runningTool || (thinkingActive && lastBlock?.kind === "thinking")),
  );

  // The operation the "running" header shows: an in-flight tool wins (newest
  // first), otherwise the live-tail thinking.
  const liveOp = runningTool
    ? {
        name: toolDisplayName(t, runningTool.toolName),
        detail: toolSummary(runningTool.toolName, runningTool.input),
      }
    : isLiveRunning && lastBlock?.kind === "thinking"
      ? { name: t("chatStream.thinking"), detail: summarize(lastBlock.text) }
      : null;

  // Completed-state header: per-type tally in first-appearance order, keyed by
  // the LOCALIZED display name so Bash/bash variants merge into one entry
  // (思考×1 · 执行命令×2 …). Replaces the old "last op: detail" hint — the
  // trailing thinking block used to shadow the tools that actually ran.
  // Neutral colour: the emerald theme colour is reserved for the ONE
  // genuinely-running group (2026-11-18).
  const typeCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of blocks) {
      const name = b.kind === "thinking" ? t("chatStream.thinking") : toolDisplayName(t, b.toolName);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return [...counts.entries()].map(([name, n]) => ({ name, n }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks, t]);

  // Completed groups: semantic icon from the last executed tool (any status);
  // a tool-less (pure thinking) group keeps the brain glyph.
  const lastToolBlock = useMemo(() => {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.kind === "tool_use") return b;
    }
    return null;
  }, [blocks]);

  return (
    <div className="my-0.5 [font-size:var(--chat-fs-sm)]">
      <button
        onClick={(e) => {
          holdFold(!open);
          toggleHoldPosition(e, setOpen);
        }}
        className="flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-content-muted hover:bg-surface-muted/45 hover:text-content transition-colors select-none group"
      >
        {/* Leading icon: pulse on the running group; semantic icon on settled
            ones (last executed tool, brain for pure-thinking groups). */}
        {isLiveRunning ? (
          <span className="shrink-0 h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
        ) : lastToolBlock ? (
          <ToolIcon name={lastToolBlock.toolName} className="shrink-0 text-content-subtle" />
        ) : (
          <IconBrain size={13} className="shrink-0 text-content-subtle" />
        )}

        {/* 1. Collapsed + actively executing: prominently show which
               tool/thinking is running right now. Expanded hides it — the
               open body below already shows the live cards, so the header
               falls back to the op name. */}
        {isLiveRunning && liveOp && !open ? (
          <span className="flex items-center gap-1.5 min-w-0 truncate">
            <span className="shrink-0 font-medium text-emerald-600 dark:text-emerald-400 font-mono text-xs">
              {liveOp.name}
            </span>
            {liveOp.detail && (
              <span className="min-w-0 truncate font-mono text-[11px] text-content">
                {liveOp.detail}
              </span>
            )}
          </span>
        ) : isLiveRunning && liveOp ? (
          /* 2. Expanded while running: show only the executing operation's
             name (执行命令 / 更新任务 …) — its detail lives in the open body
             right below. */
          <span className="flex items-center gap-1.5 min-w-0 truncate">
            <span className="shrink-0 whitespace-nowrap font-medium text-emerald-600 dark:text-emerald-400 font-mono text-xs">
              {liveOp.name}
            </span>
          </span>
        ) : (
          /* 3. Completed: per-type tally, neutral colour — "思考×1 · 执行命令×2".
             The emerald theme colour never appears here (2026-11-18). */
          <span className="min-w-0 truncate font-mono text-[11px] text-content-subtle">
            {typeCounts.map((c) => t("chatStream.typeCount", { name: c.name, n: String(c.n) })).join(" · ")}
          </span>
        )}

        {/* Right side aligned: chevron */}
        <Chevron open={open} className="ml-auto text-content-subtle opacity-70 group-hover:opacity-100 shrink-0" />
      </button>

      {open && (
        <div
          ref={listRef}
          onScroll={handleScroll}
          className="mt-1 ml-1.5 max-h-72 space-y-1.5 overflow-y-auto border-l border-edge/60 py-1 pl-2.5"
        >
          {groupBatchReadBlocks(blocks).map((item, idx) => {
            if (item.kind === "read_group") {
              const anyRunning = item.blocks.some((b) => b.status === "running");
              const readEntries = item.blocks
                .map((b) => ({ b, fp: extractToolFilePath(b.toolName, b.input) }))
                .filter((x): x is { b: ToolUseBlock; fp: string } => !!x.fp);
              return (
                <div
                  key={`rg:${item.blocks[0].toolCallId}`}
                  className="flex items-start gap-2 px-1.5 py-0.5 [font-size:var(--chat-fs-sm)]"
                >
                  <span className="inline-flex shrink-0 items-center gap-1.5 leading-5">
                    <ToolIcon name="Read" className="shrink-0 text-content-subtle" />
                    <span className={cn("font-medium text-content-muted", anyRunning && turnActive && "shimmer-text")}>
                      {toolDisplayName(t, "Read")}
                    </span>
                  </span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 leading-5">
                    {readEntries.map(({ b, fp }, bIdx) => (
                      <span key={b.toolCallId} className="inline-flex max-w-full items-center gap-1.5">
                        <span
                          className={cn(
                            "inline-flex max-w-full items-center font-mono",
                            b.status === "running" && turnActive && "shimmer-text",
                          )}
                        >
                          <FileLink
                            token={fp}
                            projectPath={projectPath}
                            plain
                            display={<ToolPathDisplay filePath={fp} highlightFileName />}
                          />
                        </span>
                        {bIdx < readEntries.length - 1 && (
                          <span className="select-none text-content-subtle/60">·</span>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              );
            }
            const b = item.block;
            return (
              <RenderErrorBoundary key={b.kind === "tool_use" ? `tu:${b.toolCallId}` : `th:${idx}`}>
                <BlockView
                  block={b}
                  beforeMap={beforeMap}
                  liveTurn={turnActive}
                  thinkingActive={turnActive && b.kind === "thinking" && item.originalIndex === blocks.length - 1}
                  projectPath={projectPath}
                  defaultOpen={false}
                />
              </RenderErrorBoundary>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Group consecutive successful Read tool_use blocks into horizontal pill rows
 *  so a burst of file reads doesn't stretch the process list vertically. */
function groupBatchReadBlocks(
  blocks: ReadonlyArray<ProceduralBlock>,
): Array<
  | { kind: "read_group"; blocks: ToolUseBlock[] }
  | { kind: "single"; block: ProceduralBlock; originalIndex: number }
> {
  const out: Array<
    | { kind: "read_group"; blocks: ToolUseBlock[] }
    | { kind: "single"; block: ProceduralBlock; originalIndex: number }
  > = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const isReadPill =
      b.kind === "tool_use" &&
      (b.toolName === "Read" || b.toolName === "read") &&
      b.status !== "error" &&
      !!extractToolFilePath(b.toolName, b.input);
    if (isReadPill) {
      const prev = out[out.length - 1];
      if (prev && prev.kind === "read_group") {
        prev.blocks.push(b);
      } else {
        out.push({ kind: "read_group", blocks: [b] });
      }
    } else {
      out.push({ kind: "single", block: b, originalIndex: i });
    }
  }
  return out;
}

/** Render a collapsible chevron icon (▾ when open, ▸ when closed). An optional
 *  className is merged in (e.g. "ml-auto" to pin the arrow to the row's right
 *  edge when a ticker sits between the tally and the chevron). Exported for
 *  ChatPane's live ledger head — the running turn's toggle shares the affordance
 *  with the completed TurnPanel's receipt head. */
export function Chevron({ open, className }: { open: boolean; className?: string }) {
  return (
    <IconChevronDown
      size={12}
      className={cn(
        "shrink-0 text-content-subtle transition-transform",
        !open && "-rotate-90",
        className,
      )}
    />
  );
}


/** A run of consecutive attachment blocks (paste/file/quote cards).
 *  - 1 item: renders as a standalone clean card.
 *  - 2+ items: collapses into an Apple-inspired stacked card deck (AttachmentStackDeck),
 *    which expands into a macOS-style drawer sheet list (方案 B). */
function AttachmentRow({ blocks }: { blocks: Extract<Block, { kind: "attachment" }>[] }) {
  if (blocks.length <= 1) {
    return (
      <div className="flex flex-wrap gap-1.5">
        {blocks.map((b, i) => (
          <AttachmentCard
            key={i}
            preview={b.preview}
            content={b.content}
            attachmentKind={b.attachmentKind}
            filePath={b.filePath}
            referencedSessionId={b.referencedSessionId}
            referencedProviderId={b.referencedProviderId}
            referencedProjectId={b.referencedProjectId}
            untilMessageId={b.untilMessageId}
          />
        ))}
      </div>
    );
  }
  return <AttachmentStackDeck blocks={blocks} />;
}

/** 运行中的工具行不再有行首 loading 图标(2026-11-10,用户反馈:转圈图标
 *  不够时尚):StatusIcon 圆弧整体移除,运行中改由标题文字的左→右扫光承担
 *  (`.shimmer-text`);完成态本就无 glyph(2026-10-29 移除成排对勾),error
 *  红叉仍在行尾由组件层渲染——三态的行首从此统一干净。 */

/** Freshness window within which a completed turn's TurnPanel mounts open
 *  and plays its one-shot fold-away (see TurnPanel). Sized to cover the
 *  turn.done regroup frame plus LegendList's deferred item mount; a panel
 *  mounting later than this falls back to the instant collapsed state, so
 *  slow frames degrade to today's behavior instead of a late flash. */
/** Duration of the process-surface fold (grid 1fr→0fr + inner fade). MUST
 *  match `.chat-fold`'s transition in styles.css — ChatPane derives its scroll
 *  anchoring budgets from this constant, so a mismatch would let the list snap
 *  scroll while the fold is still moving. */
export const TURN_FOLD_MS = 260;

/** Window after turn.done within which the panel treats its own mount as "the
 *  completion moment" and plays the one-shot fold. GENEROUS on purpose: for a
 *  heavy turn the mount can land well after the regroup (React commit +
 *  LegendList's deferred item mount), and a tight window made the panel mount
 *  ALREADY COLLAPSED — i.e. the process rows vanished in a single frame, which
 *  is the "卡了一下" hitch. The `foldedTurns` guard below keeps this generous
 *  window safe: the fold still plays at most once per turn, so a virtualization
 *  recycle inside the window cannot replay it. */
const JUST_COMPLETED_MS = 1200;

/** Turn keys (`startedAt:endedAt`) whose completion fold has already played —
 *  the at-most-once latch that lets JUST_COMPLETED_MS be generous. Capped so a
 *  long session can't grow it without bound. */
const foldedTurns = new Set<string>();
const FOLDED_TURNS_MAX = 400;

/** PURE check (no latch): did this turn end recently enough that this mount IS
 *  the completion moment? Feeding a mount-time constant into useState keeps the
 *  answer stable across the fold's own re-renders. */
function isCompletionFoldDue(turnMeta?: TurnMeta): boolean {
  if (turnMeta?.endedAt === undefined) return false;
  if (foldedTurns.has(`${turnMeta.startedAt}:${turnMeta.endedAt}`)) return false;
  return Date.now() - turnMeta.endedAt < JUST_COMPLETED_MS;
}

/** Latch a turn as "fold already played". Called at the moment the fold
 *  actually STARTS — not at mount — so a mount that never gets to animate
 *  (unmounted inside the rAF window) doesn't burn the one-shot. */
function markCompletionFoldPlayed(turnMeta?: TurnMeta): void {
  if (turnMeta?.endedAt === undefined) return;
  foldedTurns.add(`${turnMeta.startedAt}:${turnMeta.endedAt}`);
  if (foldedTurns.size > FOLDED_TURNS_MAX) {
    // Sets preserve insertion order — drop the oldest entries.
    const excess = foldedTurns.size - FOLDED_TURNS_MAX;
    let i = 0;
    for (const k of foldedTurns) {
      if (i++ >= excess) break;
      foldedTurns.delete(k);
    }
  }
}

/** Collapsible panel that hides a whole turn's process data (thinking +
 *  tool calls + any text the model emitted between tool calls, like "let me
 *  read this file first") behind a one-line summary header. This is the
 *  boundary between "model process" and "model output for the user":
 *  everything up to and including the last tool call lives inside this panel,
 *  while only the final reply text (after the last tool) renders outside it
 *  and stays visible.
 *
 *  Inside the expanded panel, blocks are grouped by signal value (see
 *  `groupBlocks`): low-info process blocks (Glob/Grep/Bash/task-list/web, MCP
 *  calls, skill invocations) collapse into a single "操作集合" card so a burst
 *  of 20 greps takes one line, not 20; while thinking, the file operations
 *  (Read / Write / Edit) and Task/AskUserQuestion render as their own
 *  standalone rows - the reasoning and the touched files are read for content
 *  rather than skimmed, so they must not be buried inside a collapsed group.
 *
 *  - While the turn is still running (turnMeta.endedAt undefined) the panel
 *    stays OPEN by default so the user can watch the model work; the header
 *    shows a live-ticking duration plus a "current operation" ticker (what the
 *    model is doing right now, rolling like a slot machine as it moves between
 *    commands).
 *  - The panel collapses ONLY when the turn ends (turn.done sets endedAt) -
 *    not when the final reply text starts streaming. The user can still
 *    re-expand by clicking.
 *  - 方案A「脉络」header: a LEFT-ALIGNED summary row hugging the turn's spine
 *    (replacing the old centered pill + flanking rules). Live state leads with
 *    the equalizer glyph + clock + ticking duration + current-op ticker; the
 *    done state reads as the turn's receipt line — clock · duration · N 步 ·
 *    改 N 个文件 +a −d (the stats are computed by ChatPane from the turn's
 *    process blocks + trailing turn-files card and passed via `stats`).
 *  - 无框形态（2026-09-11）: the surrounding bordered card is gone — the
 *    header IS the card, a quiet meta line styled like the pure-text turns'
 *    stat row (model badge · clock · duration), borderless, flush with the
 *    reply text below, chevron pinned to the row's right edge. Turns WITHOUT
 *    process data render the panel too (header only; ChatPane no longer
 *    falls back to a bare TurnStatRow, so every completed turn keeps the same
 *    process-card surface it had while streaming). */
/** Compact header pill toggling between bounded internal-scroll height and full
 *  unclamped height for the process area. */
export function ProcessHeightToggle({
  fullHeight,
  onToggle,
}: {
  fullHeight: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      data-active={fullHeight ? "true" : "false"}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      className="chat-process-toggle"
      title={t(fullHeight ? "chatStream.process.collapseHeight" : "chatStream.process.expandAll")}
    >
      {fullHeight ? <IconMinimize size={11} /> : <IconMaximize size={11} />}
      <span>{t(fullHeight ? "chatStream.process.collapseHeight" : "chatStream.process.expandAll")}</span>
    </button>
  );
}

function sameBlockList<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Single-scroll-surface viewport for procedural steps (thinking + tool runs).
 *  Caps height when `bounded` is true and suppresses inner vertical scrollbars
 *  via CSS (`.chat-process-viewport.is-bounded`), keeping one unified vertical
 *  scrollbar with top/bottom scroll-fade cues and sticky-bottom auto-follow
 *  during live turns. */
export const ProcessViewport = memo(function ProcessViewport({
  bounded,
  phase,
  active = true,
  autoFollow = false,
  followKey,
  stepCount = 0,
  onOverflowChange,
  children,
}: {
  bounded: boolean;
  phase: "running" | "done";
  /** When false (hidden background tab), skips ResizeObserver / scroll-follow rAFs. */
  active?: boolean;
  autoFollow?: boolean;
  followKey?: string | number;
  stepCount?: number;
  onOverflowChange?: (overflowing: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const shellRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const autoFollowRef = useRef(true);
  const userInteractingRef = useRef(false);
  const dragStartScrollTopRef = useRef(0);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const lastOverflowRef = useRef(false);
  const lastFadeRef = useRef({ top: "false", bottom: "false" });
  const lastMetricsRef = useRef({ sh: -1, ch: -1, st: -1 });
  const syncRafRef = useRef<number | null>(null);
  const followRafRef = useRef<number | null>(null);
  // Time-bounded window for ignoring the browser's own scroll event from our
  // programmatic `scrollTop = target` write. Unlike a sticky boolean flag, a
  // deadline never leaks when the write was a no-op (no scroll event fired).
  const programmaticScrollUntilRef = useRef(0);
  const programmaticTargetTopRef = useRef(0);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const [showJumpLatest, setShowJumpLatest] = useState(false);

  useEffect(() => {
    if (autoFollow) autoFollowRef.current = true;
  }, [autoFollow, phase]);

  const applyIndicatorsNow = useCallback(() => {
    const el = viewportRef.current;
    const shell = shellRef.current;
    if (!el || !shell) return;
    if (!bounded) {
      lastMetricsRef.current = { sh: -1, ch: -1, st: -1 };
      if (lastFadeRef.current.top !== "false") {
        lastFadeRef.current.top = "false";
        shell.dataset.fadeTop = "false";
      }
      if (lastFadeRef.current.bottom !== "false") {
        lastFadeRef.current.bottom = "false";
        shell.dataset.fadeBottom = "false";
      }
      setShowJumpLatest((prev) => (prev ? false : prev));
      return;
    }
    const sh = el.scrollHeight;
    const ch = el.clientHeight;
    if (ch === 0 || sh === 0) return;
    const st = el.scrollTop;
    const prevM = lastMetricsRef.current;
    const dist = sh - st - ch;
    const nextJump = Boolean(autoFollow && sh > ch + 4 && !autoFollowRef.current && dist > 12);
    if (prevM.sh === sh && prevM.ch === ch && prevM.st === st) {
      setShowJumpLatest((prev) => (prev === nextJump ? prev : nextJump));
      return;
    }
    prevM.sh = sh;
    prevM.ch = ch;
    prevM.st = st;

    const canScroll = sh > ch + 4;
    if (lastOverflowRef.current !== canScroll) {
      lastOverflowRef.current = canScroll;
      onOverflowChange?.(canScroll);
    }
    const nearTop = st <= 6;
    const nearBottom = dist <= 28;
    const nextTop = canScroll && !nearTop ? "true" : "false";
    const nextBottom = canScroll && !nearBottom ? "true" : "false";
    if (lastFadeRef.current.top !== nextTop) {
      lastFadeRef.current.top = nextTop;
      shell.dataset.fadeTop = nextTop;
    }
    if (lastFadeRef.current.bottom !== nextBottom) {
      lastFadeRef.current.bottom = nextBottom;
      shell.dataset.fadeBottom = nextBottom;
    }
    setShowJumpLatest((prev) => (prev === nextJump ? prev : nextJump));
  }, [autoFollow, bounded, onOverflowChange]);

  const scheduleSyncIndicators = useCallback(() => {
    if (!active) return;
    if (syncRafRef.current !== null) return;
    syncRafRef.current = requestAnimationFrame(() => {
      syncRafRef.current = null;
      applyIndicatorsNow();
    });
  }, [active, applyIndicatorsNow]);

  const scheduleFollowBottom = useCallback(() => {
    if (!active || !bounded || !autoFollow || !autoFollowRef.current || userInteractingRef.current) return;
    if (followRafRef.current !== null) return;
    followRafRef.current = requestAnimationFrame(() => {
      followRafRef.current = null;
      const cur = viewportRef.current;
      if (cur && autoFollowRef.current && !userInteractingRef.current && cur.clientHeight > 0) {
        const targetTop = Math.max(0, cur.scrollHeight - cur.clientHeight);
        if (targetTop > cur.scrollTop + 1) {
          programmaticScrollUntilRef.current = performance.now() + 120;
          cur.scrollTop = targetTop;
          // Record the actual clamped scrollTop so subpixel/layout differences
          // never look like an upward user scroll on the next scroll event.
          programmaticTargetTopRef.current = cur.scrollTop;
        }
        lastScrollTopRef.current = cur.scrollTop;
        lastScrollHeightRef.current = cur.scrollHeight;
        applyIndicatorsNow();
      }
    });
  }, [active, bounded, autoFollow, applyIndicatorsNow]);

  const disengageAutoFollow = useCallback(() => {
    autoFollowRef.current = false;
    programmaticScrollUntilRef.current = 0;
    if (followRafRef.current !== null) {
      cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
    scheduleSyncIndicators();
  }, [scheduleSyncIndicators]);

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      const el = viewportRef.current;
      if (!el || !bounded || !active) return;
      if (e.deltaY < 0 && el.scrollTop > 0) {
        // User scrolled upward inside the bounded process box: disengage
        // auto-follow synchronously and cancel any pending snap-to-bottom rAF.
        disengageAutoFollow();
      } else if (
        e.deltaY > 0 &&
        autoFollow &&
        !autoFollowRef.current &&
        el.scrollHeight - el.scrollTop - el.clientHeight <= 16
      ) {
        autoFollowRef.current = true;
        scheduleFollowBottom();
      }
    },
    [active, autoFollow, bounded, disengageAutoFollow, scheduleFollowBottom],
  );

  const beginUserScrollInteraction = useCallback(
    (el: HTMLDivElement, clientX: number, target: EventTarget | null, isTouch: boolean) => {
      if (userInteractingRef.current) return;
      const rect = el.getBoundingClientRect();
      const isScrollbarPress =
        target === el &&
        el.scrollHeight > el.clientHeight + 2 &&
        (clientX >= rect.left + el.clientLeft + el.clientWidth ||
          clientX < rect.left + el.clientLeft);
      if (!isTouch && !isScrollbarPress) return;

      dragCleanupRef.current?.();
      userInteractingRef.current = true;
      dragStartScrollTopRef.current = el.scrollTop;
      programmaticScrollUntilRef.current = 0;
      if (followRafRef.current !== null) {
        cancelAnimationFrame(followRafRef.current);
        followRafRef.current = null;
      }

      const finishInteraction = () => {
        dragCleanupRef.current?.();
        dragCleanupRef.current = null;
        if (!userInteractingRef.current) return;
        userInteractingRef.current = false;
        const cur = viewportRef.current;
        if (!cur || cur.clientHeight === 0) return;
        const dist = cur.scrollHeight - cur.scrollTop - cur.clientHeight;
        const draggedUp = cur.scrollTop < dragStartScrollTopRef.current - 1;
        if (autoFollow && dist <= (draggedUp ? 4 : 12)) {
          autoFollowRef.current = true;
          scheduleFollowBottom();
        } else if (dist > 4) {
          autoFollowRef.current = false;
          scheduleSyncIndicators();
        }
      };

      const onPointerMove = (ev: PointerEvent) => {
        if (ev.pointerType !== "touch" && (ev.buttons & 1) === 0) {
          finishInteraction();
        }
      };

      window.addEventListener("pointerup", finishInteraction, { capture: true, passive: true });
      window.addEventListener("pointercancel", finishInteraction, { capture: true, passive: true });
      window.addEventListener("mouseup", finishInteraction, { capture: true, passive: true });
      window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
      window.addEventListener("blur", finishInteraction, { passive: true });

      dragCleanupRef.current = () => {
        window.removeEventListener("pointerup", finishInteraction, true);
        window.removeEventListener("pointercancel", finishInteraction, true);
        window.removeEventListener("mouseup", finishInteraction, true);
        window.removeEventListener("pointermove", onPointerMove, true);
        window.removeEventListener("blur", finishInteraction);
      };
    },
    [autoFollow, scheduleFollowBottom, scheduleSyncIndicators],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const el = viewportRef.current;
      if (!el || !bounded || !active) return;
      if (e.pointerType !== "touch" && e.button !== 0) return;
      beginUserScrollInteraction(el, e.clientX, e.target, e.pointerType === "touch");
    },
    [active, beginUserScrollInteraction, bounded],
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const el = viewportRef.current;
      if (!el || !bounded || !active || e.button !== 0) return;
      beginUserScrollInteraction(el, e.clientX, e.target, false);
    },
    [active, beginUserScrollInteraction, bounded],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const el = viewportRef.current;
      if (!el || !bounded || !active) return;
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      if (
        (e.key === "ArrowUp" ||
          e.key === "PageUp" ||
          e.key === "Home" ||
          (e.key === " " && e.shiftKey)) &&
        el.scrollTop > 0
      ) {
        disengageAutoFollow();
      }
    },
    [active, bounded, disengageAutoFollow],
  );

  const handleScroll = useCallback(() => {
    const el = viewportRef.current;
    if (!el || !bounded || !active) return;
    const sh = el.scrollHeight;
    const ch = el.clientHeight;
    if (ch === 0 || sh === 0) return;
    const st = el.scrollTop;
    const dist = sh - st - ch;
    const prevSt = lastScrollTopRef.current;
    const prevSh = lastScrollHeightRef.current;
    lastScrollTopRef.current = st;
    lastScrollHeightRef.current = sh;

    // Ignore the browser's own async scroll event from our programmatic
    // `scrollTop = targetTop` write unless the user moved upward away from it.
    if (
      performance.now() <= programmaticScrollUntilRef.current &&
      !userInteractingRef.current &&
      Math.abs(st - programmaticTargetTopRef.current) <= 2
    ) {
      scheduleSyncIndicators();
      return;
    }

    // Content shrank (e.g. thinking card collapsed, rows regrouped, or
    // trailing reply split out of the viewport): browser clamping scrollTop
    // down to the new bottom is NOT an upward user scroll.
    if (!userInteractingRef.current && prevSh > 0 && sh < prevSh && dist <= 4) {
      scheduleSyncIndicators();
      return;
    }

    // Any genuine upward movement immediately overrides auto-follow.
    const movedUp = userInteractingRef.current
      ? st < prevSt - 1 && dist > 1
      : st < prevSt - 2 && dist > 4;
    if (movedUp) {
      disengageAutoFollow();
      return;
    }

    // While the user is actively holding/dragging the scrollbar or touch,
    // never snap or auto-resume until they release.
    if (userInteractingRef.current) {
      if (dist > 12) autoFollowRef.current = false;
      scheduleSyncIndicators();
      return;
    }

    // Keep auto-follow latched when true so a transient scrollHeight growth
    // before the next rAF never disengages follow without a user gesture.
    if (autoFollowRef.current) {
      if (autoFollow && dist > 2) {
        scheduleFollowBottom();
      } else {
        scheduleSyncIndicators();
      }
      return;
    }

    // Paused: only resume when the user manually scrolls down to the bottom.
    if (autoFollow && st > prevSt + 0.5 && dist <= 12) {
      autoFollowRef.current = true;
      scheduleFollowBottom();
    } else {
      scheduleSyncIndicators();
    }
  }, [active, autoFollow, bounded, disengageAutoFollow, scheduleFollowBottom, scheduleSyncIndicators]);

  useLayoutEffect(() => {
    if (!active || !bounded) {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      userInteractingRef.current = false;
      return;
    }
    const el = viewportRef.current;
    if (!el || el.clientHeight === 0) return;
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
  }, [active, bounded]);

  useEffect(() => {
    if (!active) return;
    const contentEl = contentRef.current;
    const vpEl = viewportRef.current;
    if (!contentEl || !vpEl) return;
    scheduleSyncIndicators();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      scheduleSyncIndicators();
      if (bounded && autoFollow && autoFollowRef.current && !userInteractingRef.current) {
        scheduleFollowBottom();
      }
    });
    ro.observe(contentEl);
    ro.observe(vpEl);
    return () => ro.disconnect();
  }, [active, scheduleSyncIndicators, scheduleFollowBottom, bounded, autoFollow]);

  useEffect(() => {
    if (!active || !bounded || !autoFollow || !autoFollowRef.current || userInteractingRef.current) return;
    scheduleFollowBottom();
  }, [active, bounded, autoFollow, followKey, scheduleFollowBottom]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      if (syncRafRef.current !== null) cancelAnimationFrame(syncRafRef.current);
      if (followRafRef.current !== null) cancelAnimationFrame(followRafRef.current);
    };
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    userInteractingRef.current = false;
    autoFollowRef.current = true;
    setShowJumpLatest(false);
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    programmaticTargetTopRef.current = targetTop;
    programmaticScrollUntilRef.current = performance.now() + 400;
    el.scrollTo({ top: targetTop, behavior: "smooth" });
  }, []);

  return (
    <div
      ref={shellRef}
      className="chat-process-shell"
      data-bounded={bounded ? "true" : "false"}
      data-phase={phase}
      data-fade-top="false"
      data-fade-bottom="false"
    >
      <div
        ref={viewportRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onPointerDown={handlePointerDown}
        onMouseDown={handleMouseDown}
        onKeyDown={handleKeyDown}
        className={cn("chat-process-viewport", bounded && "is-bounded")}
      >
        <div ref={contentRef}>{children}</div>
      </div>
      {showJumpLatest && (
        <button
          type="button"
          onClick={jumpToLatest}
          className="chat-process-jump"
        >
          <IconArrowDown size={12} />
          <span>
            {stepCount > 0
              ? t("chatStream.process.jumpLatestStep", { n: stepCount })
              : t("chatStream.process.jumpLatest")}
          </span>
        </button>
      )}
    </div>
  );
});

export const TurnPanel = memo(function TurnPanel({
  blocks,
  beforeMap,
  turnActive = false,
  turnEnded = false,
  defaultCollapsed = false,
  leadingAvatar,
  turnMeta,
  stats,
  onOpenPlan,
  onToggleCollapse,
  projectPath,
}: {
  /** The turn's process blocks in order: thinking, tool calls, and any text
   *  the model produced between tools. Text blocks are rendered inline inside
   *  the expanded panel (as process narration), NOT as the user-facing reply. */
  blocks: Block[];
  /** Pre-turn file contents for Write-tool diffing. Forwarded down to
   *  WriteToolCard so diffs render inside the expanded panel. */
  beforeMap?: BeforeContentMap;
  /** Whether this turn is the live streaming tail. Drives the header's
   *  "current operation" ticker (shows what the model is doing right now) and
   *  clears it when the turn ends so completed cards never show a stale
   *  operation. Does NOT control collapse - that's tied to turnMeta.endedAt
   *  so the panel stays open for the whole run. */
  turnActive?: boolean;
  /** Structural end-of-turn signal from the stream grouper (e.g. session is
   *  idle or a subsequent user turn already started). Prevents a TurnPanel
   *  from staying in running/scanning state forever if turnMeta.endedAt was
   *  never stamped. */
  turnEnded?: boolean;
  /** When true (Bot contact chats), never auto-expand thinking/process blocks
   *  while streaming or on turn completion — stay quietly collapsed unless the
   *  user explicitly clicks to expand. */
  defaultCollapsed?: boolean;
  /** Optional leading avatar rendered at the left of the reply header (e.g.
   *  Bot contact avatar). Replaces the default static status icon when done. */
  leadingAvatar?: React.ReactNode;
  /** The turn's timing metadata. `startedAt` feeds the header clock and the
   *  duration baseline; `endedAt` undefined means the turn is still running
   *  (duration ticks live via useNow). */
  turnMeta?: TurnMeta;
  /** Completed-turn receipt stats for the done-state header (step count,
   *  files touched, +/- line deltas). Computed by ChatPane; omitted for turns
   *  with no tool calls (nothing worth receipting). */
  stats?: {
    steps: number;
    files?: number;
    adds?: number;
    dels?: number;
  };
  /** Forwarded to BlockView for plan blocks (opens the PlanDrawer). */
  onOpenPlan?: (plan: string) => void;
  /** Fired the instant the panel is toggled by the user OR auto-collapsed at
   *  the reply boundary. The parent (ChatPane) uses it to briefly suspend
   *  LegendList's maintainScrollAtEnd so the height transition doesn't fight
   *  a snap-to-bottom on every transition frame ("往上挤/闪一下").
   *  `suspendDataChange: true` (the auto-collapse path only) also suspends
   *  the dataChange trigger, because the post-turn.done regroup itself IS a
   *  data change and turn-files/plan cards keep landing for a few hundred ms
   *  after the turn ends — a live dataChange snap would yank scroll against
   *  the running fold transition. */
  onToggleCollapse?: (opts?: { suspendDataChange?: boolean }) => void;
  /** Project root for file-path resolution, forwarded to BlockView. */
  projectPath?: string | null;
}) {
  const { t } = useI18n();
  const completed = Boolean(turnEnded) || turnMeta?.endedAt !== undefined;
  // A turn that JUST completed mounts OPEN for one painted frame and then
  // folds shut via the .chat-fold transition (mount effect below). While
  // streaming, the raw stream renders flat — no TurnPanel at all (see ChatPane's
  // groupMessagesForRender) — and at turn.done the regroup swaps those rows for
  // this panel in a single layout pass. Mounting already collapsed made that
  // swap instantaneous: thousands of px of process rows vanishing in one frame,
  // which read as the stream "jumping". Mounting open keeps frame #1 visually
  // continuous with the streaming view (both states are rows of collapsed
  // single-line cards), and the transition then folds it away smoothly.
  // isCompletionFoldDue() + markCompletionFoldPlayed() keep this to one play
  // per turn: hydrated history and ordinary recycle-remounts mount collapsed,
  // and the latch lands only when the fold actually starts.
  //
  // useState initializer — deliberately NOT recomputed on later renders. A
  // re-render during the fold must not flip this back (the initializer's value
  // is the mount-time answer, which is what the one-shot effect keys off).
  const [justCompleted] = useState(() => !defaultCollapsed && isCompletionFoldDue(turnMeta));
  // Defaults OPEN while the turn is still running AND the model hasn't moved
  // into its final reply yet (turnActive) — unless `defaultCollapsed` is set
  // (Bot contact chats keep internal thinking/tool steps quietly collapsed).
  const [open, setOpen] = useState(
    !defaultCollapsed && (justCompleted || (!completed && turnActive)),
  );
  const [fullHeight, setFullHeight] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  // UNMOUNT THE BODY WHEN COLLAPSED.
  //
  // The fold is a CSS clip (grid-template-rows 0fr + overflow hidden), so the
  // process body stays in the React tree AND the DOM while collapsed: every
  // tool card, every diff, every highlighted code block of every settled turn
  // in the timeline keeps its React elements, its DOM nodes and its memo
  // caches alive. With a long conversation that is the single largest
  // resident cost in the renderer — and it grows with EVERY turn, while the
  // user mostly reads the replies.
  //
  // The body is therefore unmounted once the fold transition has finished.
  // The delay matches the CSS (260ms grid-template-rows) so the collapse
  // still animates; expanding mounts it again immediately (the transition
  // then plays from the freshly mounted content).
  //
  // `mounted` also covers the just-completed turn: it mounts OPEN, plays its
  // one-shot fold, and unmounts when the transition ends.
  const [bodyMounted, setBodyMounted] = useState(open);
  useEffect(() => {
    if (open) {
      // Expanding: the body must exist for the transition to reveal it.
      setBodyMounted(true);
      return;
    }
    // Collapsing: keep the body mounted for the duration of the transition,
    // then drop it. The timer is the transition's length (260ms) plus a frame.
    const timer = window.setTimeout(() => setBodyMounted(false), 300);
    return () => window.clearTimeout(timer);
  }, [open]);

  // One-shot fold-away for the just-completed turn.
  //
  // TIMING IS THE WHOLE POINT HERE. A CSS transition needs the element to have
  // ALREADY been rendered at the start value; for an element inserted in this
  // commit that means the browser must have done a style pass with the grid
  // track at 1fr. A bare passive effect can run before that pass ever happens
  // (React flushes passive effects in a scheduler task that may land ahead of
  // the next paint), in which case the browser only ever sees the element's
  // FIRST computed value — 0fr — and no transition fires at all: the panel
  // snaps shut in one frame. That race is exactly the irregular "卡了一下"
  // hitch. Two rAFs force a painted 1fr frame before the flip, so the fold
  // always animates from a real starting position.
  //
  // onToggleCollapse runs BEFORE the flip: it suspends LegendList's
  // bottom-anchoring for the fold's duration (plus room for the turn-files /
  // plan cards landing right after turn.done), and settling that state first
  // keeps the flip's own re-render small.
  useEffect(() => {
    if (!justCompleted) return;
    onToggleCollapse?.({ suspendDataChange: true });
    let raf1 = 0;
    let raf2 = 0;
    let fallback = 0;
    let done = false;
    const fold = () => {
      if (done) return;
      done = true;
      if (fallback) window.clearTimeout(fallback);
      markCompletionFoldPlayed(turnMeta);
      setOpen(false);
    };
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(fold);
    });
    // Fallback: rAF is suspended while the window is hidden/minimized, which
    // would leave a completed turn's panel sitting EXPANDED indefinitely. The
    // timer collapses it anyway (no animation in that case — nothing is
    // watching), so the state always lands where it belongs.
    fallback = window.setTimeout(fold, 400);
    return () => {
      done = true;
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (fallback) window.clearTimeout(fallback);
    };
    // Mount-only: justCompleted is a mount-time constant by construction.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-collapse the runtime turnActive true→false edge: a remount isn't
  // guaranteed at the reply boundary (the panel often stays mounted across
  // the flip), so watch the prop directly. Collapse happens once, when the
  // model stops doing process work; a user manually re-expanding a finished
  // panel afterwards is never force-collapsed by this effect (no further
  // true→false edge occurs).
  const prevTurnActive = useRef(turnActive);
  useEffect(() => {
    if (prevTurnActive.current && !turnActive) {
      // Pause bottom-anchoring for the collapse transition too — otherwise the
      // auto-collapse at the reply boundary snaps scroll and re-flashes.
      onToggleCollapse?.();
      setOpen(false);
    }
    prevTurnActive.current = turnActive;
  }, [turnActive, onToggleCollapse]);

  const toolBlocks = blocks.filter((b): b is ToolUseBlock => b.kind === "tool_use");

  // The newest tool currently executing in this turn (drives the header
  // ticker). Reverse scan picks the most recent running tool so the ticker
  // always reflects the live operation, not a stale earlier one.
  const runningTool = useMemo(() => {
    for (let i = toolBlocks.length - 1; i >= 0; i--) {
      if (toolBlocks[i].status === "running") return toolBlocks[i];
    }
    return null;
  }, [toolBlocks]);

  // Live duration via the app-wide 1s clock (only subscribed while running so
  // completed TurnPanels never re-render on ticks).
  const now = useNow(!completed);
  const startedAt = turnMeta?.startedAt ?? now;
  const duration = Math.max(0, (turnMeta?.endedAt ?? now) - startedAt);

  // 明细里的工具调用数与思考数 —— 台头摘要汇总用。
  const liveStepCount = toolBlocks.length;
  const hasThinking = blocks.some((b) => b.kind === "thinking");
  const hasProcess = blocks.length > 0;
  const running = !completed;

  const doneSummaryText = (() => {
    if (!hasProcess) {
      return `${t("chatStream.repliedAt")} ${fmtClock(startedAt)}`;
    }
    const steps = stats?.steps ?? liveStepCount;
    if (steps > 0) {
      return hasThinking
        ? t("chatStream.thoughtAndSteps", { n: steps })
        : t("chatStream.stepsOnly", { n: steps });
    }
    return t("chatStream.thinkingOnly");
  })();

  return (
    <div className="[font-size:var(--chat-fs-sm)]">
      {/* 方案 B「极简社论导轨」：紧凑行内/胶囊触发器台头（仅步骤汇总 + 次级统计，
          模型与用时已移至正文底部复制按钮右侧）；展开体去掉多余圆点，仅保留
          1.5px 淡雅左侧导轨，保持极致呼吸感。 */}
      <div
        className="chat-ledger"
        data-phase={completed ? "done" : "running"}
        data-open={open ? "true" : "false"}
        data-empty={!hasProcess || undefined}
      >
      <div className="chat-ledger-head-row">
        <button
          type="button"
          disabled={!hasProcess}
          onClick={(e) => {
            if (!hasProcess) return;
            onToggleCollapse?.();
            toggleHoldPosition(e, setOpen);
          }}
          className="chat-ledger-head"
        >
          {leadingAvatar}
          {running ? (
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="chat-ledger-dot" aria-hidden />
              <span className="chat-ledger-live shimmer-text">
                {liveStepCount > 0
                  ? t("chatStream.liveStepProgress", { n: liveStepCount })
                  : t("chatStream.ledgerRunning")}
              </span>
              <span className="shrink-0 opacity-50">·</span>
              <span className="shrink-0 tabular-nums text-content-subtle">
                {fmtDuration(duration)}
              </span>
              <CurrentOpTicker op={runningTool} turnActive />
            </span>
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
              {!leadingAvatar &&
                (hasProcess ? (
                  <IconListDetails size={13} className="shrink-0 text-content-subtle/80" />
                ) : (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-content-subtle/50" aria-hidden />
                ))}
              <span className="font-medium text-content-muted">{doneSummaryText}</span>
              {!!stats?.files && stats.files > 0 && (
                <>
                  <span className="opacity-50">·</span>
                  <span className="chat-ledger-files-long text-content-subtle">
                    {t("chatStream.filesChanged", { n: stats.files })}
                  </span>
                  <span className="chat-ledger-files-short text-content-subtle">
                    {t("chatStream.filesChangedShort", { n: stats.files })}
                  </span>
                </>
              )}
              {!!stats?.adds && stats.adds > 0 && (
                <span className="font-semibold text-success">+{stats.adds}</span>
              )}
              {!!stats?.dels && stats.dels > 0 && (
                <span className="font-semibold text-danger">−{stats.dels}</span>
              )}
            </span>
          )}
          {hasProcess && <Chevron open={open} className="shrink-0" />}
        </button>
        {hasProcess && open && (overflowing || fullHeight) && (
          <ProcessHeightToggle
            fullHeight={fullHeight}
            onToggle={() => {
              onToggleCollapse?.();
              setFullHeight((v) => !v);
            }}
          />
        )}
      </div>
      {hasProcess && bodyMounted && (
      <div className="chat-fold" data-open={open ? "true" : "false"}>
        <div className="chat-fold-inner">
          <div className="chat-ledger-body">
            <ProcessViewport
              bounded={!fullHeight}
              phase={completed ? "done" : "running"}
              autoFollow={!completed}
              followKey={blocks.length}
              stepCount={liveStepCount}
              onOverflowChange={setOverflowing}
            >
            <div className="ml-[7px] border-l-[1.5px] border-edge/55 pl-4 space-y-1 py-1">
              {(() => {
                const segments = groupBlocks(blocks);
                const segKeys = segmentKeys(segments);
                return segments.map((seg, i) => {
                  const hasFollowingText = segments.slice(i + 1).some(
                    (s) => s.kind === "single" && s.block.kind === "text" && s.block.text.trim().length > 0,
                  );
                  if (seg.kind === "single" && seg.block.kind === "text") {
                    return (
                      <RenderErrorBoundary key={segKeys[i]}>
                        <div className="px-2 py-0.5 text-content-muted">
                          <BlockView
                            block={seg.block}
                            defaultOpen={seg.defaultOpen}
                            beforeMap={beforeMap}
                            liveTurn={turnActive}
                            thinkingActive={false}
                            onOpenPlan={onOpenPlan}
                            projectPath={projectPath}
                          />
                        </div>
                      </RenderErrorBoundary>
                    );
                  }
                  return (
                    <RenderErrorBoundary key={segKeys[i]}>
                      <div>
                        {seg.kind === "single" ? (
                          <BlockView
                            block={seg.block}
                            defaultOpen={seg.defaultOpen}
                            beforeMap={beforeMap}
                            liveTurn={turnActive}
                            thinkingActive={turnActive && seg.block.kind === "thinking" && i === segments.length - 1}
                            onOpenPlan={onOpenPlan}
                            projectPath={projectPath}
                          />
                        ) : seg.kind === "editRun" ? (
                          <EditRunRow blocks={seg.blocks} beforeMap={beforeMap} live={turnActive} projectPath={projectPath} />
                        ) : seg.kind === "readRun" ? (
                          <ReadRunRow blocks={seg.blocks} live={turnActive} projectPath={projectPath} />
                        ) : seg.kind === "bashRun" ? (
                          <BashRunRow blocks={seg.blocks} live={turnActive} />
                        ) : seg.kind === "toolRun" ? (
                          <ToolRunRow blocks={seg.blocks} live={turnActive} projectPath={projectPath} />
                        ) : seg.kind === "media" ? (
                          <MediaGallery blocks={seg.blocks} />
                        ) : seg.kind === "attachments" ? (
                          <AttachmentRow blocks={seg.blocks} />
                        ) : (
                          <BatchToolGroup
                            blocks={seg.blocks}
                            beforeMap={beforeMap}
                            turnActive={turnActive}
                            hasFollowingText={hasFollowingText}
                            thinkingActive={
                              turnActive && i === segments.length - 1 && seg.blocks[seg.blocks.length - 1].kind === "thinking"
                            }
                            projectPath={projectPath}
                          />
                        )}
                      </div>
                    </RenderErrorBoundary>
                  );
                });
              })()}
            </div>
            </ProcessViewport>
          </div>
        </div>
      </div>
      )}
        {/* 底部扫描光带：运行中表示台账"仍在写入"，结清后由 data-phase 收掉。 */}
        <span className="chat-ledger-scan" aria-hidden="true" />
      </div>
    </div>
  );
}, (prev, next) =>
  sameBlockList(prev.blocks, next.blocks) &&
  prev.beforeMap === next.beforeMap &&
  prev.turnActive === next.turnActive &&
  prev.turnEnded === next.turnEnded &&
  prev.turnMeta === next.turnMeta &&
  prev.stats?.steps === next.stats?.steps &&
  prev.stats?.files === next.stats?.files &&
  prev.stats?.adds === next.stats?.adds &&
  prev.stats?.dels === next.stats?.dels &&
  prev.onOpenPlan === next.onOpenPlan &&
  prev.onToggleCollapse === next.onToggleCollapse &&
  prev.projectPath === next.projectPath,
);

const BlockView = memo(function BlockView({
  block,
  defaultOpen = false,
  beforeMap,
  isStreamingTail,
  liveTurn,
  thinkingActive,
  onOpenPlan,
  projectPath,
  inlineFiles,
  toolMetaById,
}: {
  block: Block;
  defaultOpen?: boolean;
  beforeMap?: BeforeContentMap;
  /** Formerly drove a raw-text short-circuit for the streaming tail; now
   *  unused by the text branch (markdown renders progressively via
   *  useDeferredValue instead). Kept on the signature for interface
   *  stability - MessageBlocks still forwards it down. */
  isStreamingTail?: boolean;
  /** Whether the owning turn is still streaming. Forwarded to tool cards —
   *  while live, a running card's title text carries the left→right shimmer
   *  sweep (2026-11-10: the row-leading loading glyph is gone entirely).
   *  Undefined on display-only paths — tool cards of settled turns stay
   *  glyph-quiet except errors. */
  liveTurn?: boolean;
  /** This thinking block is the one currently streaming (turn live + it is
   *  the turn's last block) — the thinking card sweeps its label + live
   *  preview instead of showing the static brain glyph. Only the segment
   *  callers know the block's position in the turn, so they compute it;
   *  undefined = not running. */
  thinkingActive?: boolean;
  /** Forwarded to PlanStreamBlock - opens the PlanDrawer on click. */
  onOpenPlan?: (plan: string) => void;
  /** Project root for resolving file paths in text blocks and tool cards. */
  projectPath?: string | null;
  /** Files referenced inline via @-mention markers in this message's prose
   *  (issue #22). The text branch passes them to Markdown so `@<name>`
   *  occurrences render as pills titled with the full path. */
  inlineFiles?: ReadonlyArray<{ name: string; filePath: string }>;
  /** Paired tool_use metadata for media labeling (see MediaGallery). Only the
   *  message-level callers have the sibling tool_use blocks; batch paths omit
   *  it (batch runs never contain media blocks). */
  toolMetaById?: ReadonlyMap<string, ToolMeta>;
}) {
  // Known skill/command names — used to highlight /name references in text
  // blocks regardless of whether they were inserted as pills (block.skillNames)
  // or typed as plain text. See useKnownSkillNames.
  const knownSkillNames = useKnownSkillNames();
  const { t } = useI18n();
  // Hoisted ABOVE the switch so every branch calls the same hooks in the same
  // order. The text branch used to be the ONLY branch adding useDeferredValue,
  // which made the hook count kind-dependent: when a recycled list cell is
  // re-rendered with a different block kind (duplicate-key collision, LegendList
  // cell reuse), the same BlockView instance changed its hook count mid-life and
  // React threw "rendered more/fewer hooks than during the previous render" —
  // an uncaught render error with no boundary, i.e. the black screen. Deferring
  // an empty constant for non-text kinds is a no-op.
  const deferredText = useDeferredValue(block.kind === "text" ? block.text : "");
  // Memoize merged skill names so <Markdown> receives a stable array reference,
  // preventing its memo from being breached on every delta flush.
  const blockSkillNames = block.kind === "text" ? block.skillNames : undefined;
  const mergedSkillNames = useMemo(() => {
    if (!blockSkillNames || blockSkillNames.length === 0) return knownSkillNames;
    return Array.from(new Set([...blockSkillNames, ...knownSkillNames]));
  }, [blockSkillNames, knownSkillNames]);

  switch (block.kind) {
    case "text": {
      // useDeferredValue throttles the markdown re-parse: `block.text` updates
      // every delta (~60 Hz) but `deferredText` only advances when React has
      // idle time, so <Markdown> (memoized) re-renders at a paced cadence
      // instead of every frame. Markdown thus appears PROGRESSIVELY during
      // streaming and converges naturally when the turn ends - no more
      // "raw text until done, then flip to markdown" delay.
      //
      // We deliberately no longer fall back to whitespace-pre-wrap while
      // streaming (the old `isStreamingTail || isStale` short-circuit): that
      // held the whole message as plain text for the entire turn, which is
      // what users perceived as "markdown rendering lag". Shiki highlighting
      // of code blocks is itself deferred inside <Markdown> (lazy highlighter
      // singleton + LRU cache + useMemo on rawCode), so the expensive path is
      // already guarded without sacrificing live markdown formatting.
      const skillNames = mergedSkillNames;
      if (!block.text.trim()) return null;
      const isStreaming = Boolean(isStreamingTail) || Boolean(liveTurn);
      // Streaming text uses block-level incremental Markdown rendering inside
      // <Markdown> (so each frame only parses the active tail paragraph in O(1))
      // and receives paced character slices from sessionStore. Passing the live
      // text directly avoids React's useDeferredValue coalescing/stalling into
      // jerky jumps; non-streaming text keeps deferredText.
      return (
        <Markdown
          projectPath={projectPath}
          skillNames={skillNames}
          inlineFiles={inlineFiles}
          streaming={isStreaming}
          showCaret={Boolean(isStreamingTail)}
        >
          {isStreaming ? block.text : deferredText}
        </Markdown>
      );
    }

    case "thinking": {
      // Pass raw block text straight to Collapsible: when collapsed during
      // live streaming it only slices & flattens the latest ~280 chars
      // instead of regex-scanning the entire multi-KB thinking buffer at 60 Hz.
      return (
        <Collapsible
          label={t("chatStream.thinking")}
          hint=""
          defaultOpen={defaultOpen}
          running={Boolean(thinkingActive)}
        >
          {block.text}
        </Collapsible>
      );
    }

    case "tool_use":
      return <ToolCard block={block} defaultOpen={defaultOpen} beforeMap={beforeMap} liveTurn={liveTurn} projectPath={projectPath} />;

    case "attachment":
      return (
        <AttachmentCard
          preview={block.preview}
          content={block.content}
          attachmentKind={block.attachmentKind}
          filePath={block.filePath}
          referencedProjectId={block.referencedProjectId}
        />
      );;

    case "error":
      return (
        <div className="flex max-h-64 items-start gap-1.5 overflow-y-auto rounded-md border border-danger bg-danger/30 px-3 py-2 text-danger [font-size:var(--chat-fs-sm)]">
          <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
          {/* min-w-0 + flex-1 let the text shrink within the flex row so it
              wraps at the card width; pre-wrap keeps the error's own line
              breaks, break-words splits unbroken tokens (paths/stacks). */}
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
            {block.message}
          </span>
        </div>
      );

    case "turn-incomplete":
      // Gateway-truncated turn — the CLI reported "success" but the model
      // never finished (empty final response). Amber, not red: the turn's
      // context is intact and sending "继续" resumes from where it stopped.
      return (
        <div className="flex flex-col gap-1 rounded-md border border-warning/50 bg-warning/10 px-3 py-2 [font-size:var(--chat-fs-sm)]">
          <div className="flex items-center gap-1.5 font-medium text-warning">
            <IconAlertTriangle size={14} className="shrink-0" />
            <span>{t("chatStream.turnIncomplete.title")}</span>
          </div>
          <div className="text-content-muted">
            {t(
              block.incompleteKind === "empty-response"
                ? "chatStream.turnIncomplete.emptyDesc"
                : block.incompleteKind === "unfinished-text"
                  ? "chatStream.turnIncomplete.unfinishedDesc"
                  : "chatStream.turnIncomplete.danglingDesc",
            )}
          </div>
          {block.pendingToolNames.length > 0 && (
            <div className="text-content-muted">
              {t("chatStream.turnIncomplete.pendingTools", {
                tools: block.pendingToolNames.join("、"),
              })}
            </div>
          )}
        </div>
      );

    case "plan":
      // Inline read-only plan card that lives in the message stream as a
      // per-turn trailing block (drafting -> 待审阅 -> 已就绪). Clicking it
      // opens the right-side PlanDrawer to view the full plan content; the
      // actionable approve/reject sheet stays above the composer in
      // PlanApprovalPrompt.
      return (
        <PlanStreamBlock
          plan={block.plan}
          phase={block.phase}
          hasApproval={block.hasApproval}
          onOpenPlan={onOpenPlan}
          projectPath={projectPath}
        />
      );

    case "turn-files":
      // Inline "本轮修改" card that lives in the message stream as a per-turn
      // trailing block. Frozen at turn.done so each turn keeps its own card in
      // history. Every card is rewindable: the latest via the live snapshot,
      // historical ones via their persisted entries (works after session
      // reopen too). A rewound card (block.rewound) renders dimmed with no
      // button. TurnFilesCard pulls rewindTurn from the store itself.
      return (
        <TurnFilesCard
          files={block.files}
          isLatestTurn={block.isLatestTurn}
          rewound={block.rewound}
        />
      );

    case "compact-summary": {
      // Inline card shown after a context compaction (manual /compact or
      // auto). Tells the user the history was summarized and how many tokens
      // were freed, so the silence after /compact isn't confusing.
      const saved = block.postTokens != null
        ? Math.max(0, block.preTokens - block.postTokens)
        : null;
      const pct = block.postTokens != null && block.preTokens > 0
        ? Math.round((saved! / block.preTokens) * 100)
        : null;
      return (
        <div className="flex items-center gap-2 rounded-md border border-accent/40 bg-accent/10 px-3 py-2 [font-size:var(--chat-fs-sm)]">
          <IconStack2 size={14} className="shrink-0 text-accent" />
          <span className="text-content">
            {block.trigger === "manual" ? t("chatStream.compact.manual") : t("chatStream.compact.auto")}
            {saved != null && (
              <span className="text-content-muted">
                {" "}{t("chatStream.compact.freed", { n: saved.toLocaleString() })}{pct != null ? ` (${pct}%)` : ""}
              </span>
            )}
            {block.postTokens != null && (
              <span className="text-content-subtle">
                {" "}· {block.preTokens.toLocaleString()} → {block.postTokens.toLocaleString()}
              </span>
            )}
          </span>
        </div>
      );
    }

    case "context-divider":
      return (
        <div className="my-2 flex select-none items-center gap-3 px-1">
          <div className="h-px flex-1 bg-edge/70" />
          <span className="rounded-full border border-edge/70 bg-surface-muted/60 px-3 py-0.5 text-[11px] text-content-muted">
            {t("bots.contact.contextDivider")}
          </span>
          <div className="h-px flex-1 bg-edge/70" />
        </div>
      );

    case "bot-worker":
      return <BotWorkerCard card={block} />;

    case "bot-delegation":
      return <BotDelegationCard card={block} />;

    case "image":
    case "video":
      // Media blocks: either an agent-captured screenshot (browser_screenshot,
      // tied to its tool_use card) or a user-attached image (standalone on the
      // user message); or a media file a Bash window produced on disk
      // (render/tutorial scripts — the script-generated twin of the
      // screenshot). All render through the SAME unified tile + lightbox
      // (MediaGallery with a single-item run) so a lone image/video shows at
      // exactly the same tile size and interaction as media inside a run.
      return <MediaGallery blocks={[block]} toolMetaById={toolMetaById} />;
  }
});
export { BlockView };

/** A compact action capsule for a run of consecutive FOLDABLE blocks.
 *  When the run consists of a single block, it is unwrapped directly
 *  to avoid rendering a redundant outer envelope. */
export const BatchToolGroup = memo(function BatchToolGroup(props: {
  blocks: ProceduralBlock[];
  beforeMap?: BeforeContentMap;
  turnActive?: boolean;
  hasFollowingText?: boolean;
  /** The turn is live AND this run is the turn's tail (its last block is the
   *  one streaming). Only meaningful when that last block is thinking — it
   *  drives the standalone thinking card's shimmer sweep. */
  thinkingActive?: boolean;
  projectPath?: string | null;
}) {
  // 直接逐条平铺渲染（2026-11-27，用户要求）：不再把连续的思考与工具操作
  // 二次收缩进可折叠的操作组块，保持与外层过程面板内单条卡片一致的展示形态。
  return (
    <div className="space-y-[var(--chat-block-gap)] [font-size:var(--chat-fs-sm)]">
      {props.blocks.map((block, idx) => (
        <BlockView
          key={block.kind === "tool_use" ? block.toolCallId : `thinking:${idx}`}
          block={block}
          beforeMap={props.beforeMap}
          liveTurn={props.turnActive}
          thinkingActive={Boolean(props.thinkingActive) && block.kind === "thinking" && idx === props.blocks.length - 1}
          projectPath={props.projectPath}
          defaultOpen={false}
        />
      ))}
    </div>
  );
}, (prev, next) =>
  sameBlockList(prev.blocks, next.blocks) &&
  prev.beforeMap === next.beforeMap &&
  prev.turnActive === next.turnActive &&
  prev.hasFollowingText === next.hasFollowingText &&
  prev.thinkingActive === next.thinkingActive &&
  prev.projectPath === next.projectPath,
);

/** A pasted-content or file-reference attachment shown as a chip-like card in
 *  the message stream. Mirrors the composer's ContentTagChip visual language
 *  (accent theme color) so an attachment reads the same before and after
 *  sending.
 *
 *  - Paste attachments (attachmentKind="paste" or undefined): clipboard icon,
 *    one-line preview. CLICKING opens a floating `TagPopover` anchored to the
 *    chip — exactly the same UX as the composer's ContentTagChip. No
 *    "拆开" (expand-into-editor) action: once sent, the text belongs to the
 *    user's message, not to the composer, so there's no editor to inline into.
 *  - File attachments (attachmentKind="file"): file icon + name; CLICKING opens
 *    the file in the center IDE editor (markdown renders, images preview, text
 *    edits — the editor picks the view from the extension). The full path lives
 *    in the hover title. Legacy file cards without a path fall back to the
 *    paste-style popover.
 *
 *  The popover uses `position: fixed` (viewport coordinates), so scrolling the
 *  message stream does NOT move it — the popover stays put while the chip
 *  scrolls out from under it. This matches the composer behavior and avoids
 *  the fragility of an inline expand inside the (potentially virtualized)
 *  message list. The popover is dismissed on outside-click / ESC / re-click
 *  (handled by TagPopover internally + this toggle). */
function AttachmentCard({
  preview,
  content,
  attachmentKind,
  filePath,
  referencedSessionId,
  referencedProviderId,
  referencedProjectId,
  untilMessageId,
}: {
  preview: string;
  content: string;
  /** "quote" = a side-chat's reference to its parent session's latest output
   *  — rendered like a paste (inline content block, popover to expand).
   *  "session" = an explicit reference to a historical session. */
  attachmentKind?: "paste" | "file" | "quote" | "session" | "pluginMention" | "webhookNotify" | "project" | "bot";
  filePath?: string;
  referencedSessionId?: string;
  referencedProviderId?: string;
  referencedProjectId?: string;
  untilMessageId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const { t } = useI18n();
  const isFile = attachmentKind === "file";
  const isSession = attachmentKind === "session";
  const isPluginMention = attachmentKind === "pluginMention";
  const isWebhookNotify = attachmentKind === "webhookNotify";
  const isProject = attachmentKind === "project";
  const isBot = attachmentKind === "bot";
  const isImage = isFile && !!filePath && isImageFilePath(filePath);
  const isVideo = isFile && !!filePath && isVideoFilePath(filePath);
  const sessionProviderIcon =
    isSession && referencedProviderId ? getProviderIcon(referencedProviderId) : null;

  // Non-image file cards open the file in the IDE editor (per-type view
  // handled by the editor: markdown rendered, text edited). Paste cards AND
  // image file cards open the TagPopover — images render an in-popover
  // preview (loaded via api.file.readBinary), same UX as the composer chip;
  // legacy path-less file cards fall back to the popover too.
  // Workspace-outside paths (external drops) are unreadable by main's read
  // guards — the IDE would open an empty tab and the popover a failed image.
  // Ask main (pure containment check, projects ∪ worktrees) and refuse with
  // a toast instead of a broken view.
  const refuseExternal = () => {
    useToastStore.getState().push({
      kind: "info",
      title: t("chatStream.attachment.externalTitle"),
      body: t("chatStream.attachment.externalBody"),
    });
  };

  const handleClick = () => {
    if (isWebhookNotify || isBot) return;
    if (isProject) {
      if (!referencedProjectId) return;
      const snap = getActiveFilesWorkspaceSnapshot();
      if (snap.isBotContext && snap.bot) {
        openBotWorkspaceInFilesPanel(snap.bot.id, referencedProjectId);
      }
      return;
    }
    if (isFile && filePath && !isImage) {
      void api.file.isViewable({ filePath }).then((res) => {
        if (res.viewable) openFileInBotRightPanel(filePath);
        else refuseExternal();
      });
      return;
    }
    if (open) {
      setOpen(false);
      setAnchorRect(null);
      return;
    }
    if (isFile && filePath) {
      // Image file cards preview from disk via readBinary — same guard.
      void api.file.isViewable({ filePath }).then((res) => {
        if (!res.viewable) {
          refuseExternal();
          return;
        }
        const el = btnRef.current;
        setAnchorRect(el ? el.getBoundingClientRect() : null);
        setOpen(true);
      });
      return;
    }
    const el = btnRef.current;
    setAnchorRect(el ? el.getBoundingClientRect() : null);
    setOpen(true);
  };

  const closePopover = () => {
    setOpen(false);
    setAnchorRect(null);
  };

  // TagPopover expects a ContentTag; build a minimal one from the attachment.
  const tag: ContentTag = isSession && referencedSessionId
    ? {
        id: "attachment",
        kind: "session",
        preview,
        content,
        sessionMeta: {
          sessionId: referencedSessionId,
          title: content || preview,
          providerId: referencedProviderId ?? "claude-sdk",
          projectId: "",
          ...(untilMessageId ? { untilMessageId } : {}),
        },
      }
    : {
        id: "attachment",
        kind: attachmentKind === "file" ? "file" : "paste",
        preview,
        content,
        filePath,
      };

  return (
    <div className="[font-size:var(--chat-fs-sm)]">
      <button
        ref={btnRef}
        onClick={isBot ? undefined : handleClick}
        title={
          isBot || isProject
            ? preview
            : isWebhookNotify
            ? t("chatStream.webhook.mentionChipTitle")
            : isSession
            ? (open ? t("chat.tag.hidePreview") : t("chat.tag.viewSession"))
            : isFile && !isImage
            ? (filePath ?? preview)
            : open
              ? isImage
                ? t("chatStream.attachment.collapseImage")
                : t("chatStream.attachment.collapseContent")
              : isImage
                ? t("chatStream.attachment.viewImage")
                : t("chatStream.attachment.viewContent")
        }
        className={cn(
          "inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[11px] transition-all",
          open
            ? "border-accent/60 bg-accent/10 text-content ring-1 ring-accent/30 shadow-xs"
            : "border-edge/70 bg-surface-card text-content hover:bg-surface-hover/80 hover:border-edge shadow-2xs",
        )}
      >
        {isBot ? (
          <IconRobot size={12} className="shrink-0 text-indigo-400 opacity-90" />
        ) : isProject ? (
          <IconFolder size={12} className="shrink-0 text-accent opacity-90" />
        ) : isWebhookNotify ? (
          <IconBell size={12} className="shrink-0 text-amber-500 opacity-90" />
        ) : isSession ? (
          sessionProviderIcon ? (
            <sessionProviderIcon.Icon size={12} className={cn("shrink-0 opacity-90", sessionProviderIcon.color)} />
          ) : (
            <IconMessages size={12} className="shrink-0 text-accent opacity-90" />
          )
        ) : isPluginMention ? (
          <IconDatabase size={12} className="shrink-0 text-accent opacity-90" />
        ) : isFile ? (
          isImage ? (
            <IconPhoto size={12} className="shrink-0 text-violet-500 opacity-90" />
          ) : isVideo ? (
            <IconVideo size={12} className="shrink-0 text-purple-500 opacity-90" />
          ) : (
            <IconFile size={12} className="shrink-0 text-blue-500 opacity-90" />
          )
        ) : (
          <IconClipboard size={12} className="shrink-0 text-emerald-500 opacity-90" />
        )}
        <span className="max-w-[220px] truncate font-medium text-content">{preview}</span>
        {!isProject && !isWebhookNotify && (!isFile || isImage) && (
          <IconChevronDown
            size={11}
            className={cn("shrink-0 text-content-muted transition-transform", !open && "-rotate-90")}
          />
        )}
      </button>
      {open &&
        anchorRect &&
        // Render via a portal to document.body so the popover escapes the
        // virtualized list item's `contain: paint layout style` (applied by
        // @legendapp/list). That containment establishes a new containing block
        // for the popover's `position: fixed` and clips its paint, which would
        // otherwise mis-position and hide the popover. The composer achieves
        // the same effect by lifting its TagPopover out of its container.
        createPortal(
          <TagPopover tag={tag} anchorRect={anchorRect} onClose={closePopover} />,
          document.body,
        )}
    </div>
  );
}

/** A single full-width row inside the expanded AttachmentStackDeck drawer list (方案 B).
 *  Clicking opens the file in the IDE (with viewable validation) or triggers
 *  a TagPopover, with rich file-type and action cues. */
function AttachmentDrawerItem({ block }: { block: Extract<Block, { kind: "attachment" }> }) {
  const [open, setOpen] = useState(false);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const { t } = useI18n();
  const isFile = block.attachmentKind === "file";
  const isSession = block.attachmentKind === "session";
  const isPluginMention = block.attachmentKind === "pluginMention";
  const isWebhookNotify = block.attachmentKind === "webhookNotify";
  const isProject = block.attachmentKind === "project";
  const isBot = block.attachmentKind === "bot";
  const isImage = isFile && !!block.filePath && isImageFilePath(block.filePath);
  const isVideo = isFile && !!block.filePath && isVideoFilePath(block.filePath);
  const sessionProviderIcon =
    isSession && block.referencedProviderId ? getProviderIcon(block.referencedProviderId) : null;

  const refuseExternal = () => {
    useToastStore.getState().push({
      kind: "info",
      title: t("chatStream.attachment.externalTitle"),
      body: t("chatStream.attachment.externalBody"),
    });
  };

  const handleClick = () => {
    if (isWebhookNotify || isBot) return;
    if (isProject) {
      if (!block.referencedProjectId) return;
      const snap = getActiveFilesWorkspaceSnapshot();
      if (snap.isBotContext && snap.bot) {
        openBotWorkspaceInFilesPanel(snap.bot.id, block.referencedProjectId);
      }
      return;
    }
    if (isFile && block.filePath && !isImage) {
      void api.file.isViewable({ filePath: block.filePath }).then((res) => {
        if (res.viewable) openFileInBotRightPanel(block.filePath!);
        else refuseExternal();
      });
      return;
    }
    if (open) {
      setOpen(false);
      setAnchorRect(null);
      return;
    }
    if (isFile && block.filePath) {
      void api.file.isViewable({ filePath: block.filePath }).then((res) => {
        if (!res.viewable) {
          refuseExternal();
          return;
        }
        const el = rowRef.current;
        setAnchorRect(el ? el.getBoundingClientRect() : null);
        setOpen(true);
      });
      return;
    }
    const el = rowRef.current;
    setAnchorRect(el ? el.getBoundingClientRect() : null);
    setOpen(true);
  };

  const tag: ContentTag =
    isSession && block.referencedSessionId
      ? {
          id: "attachment",
          kind: "session",
          preview: block.preview,
          content: block.content,
          sessionMeta: {
            sessionId: block.referencedSessionId,
            title: block.content || block.preview,
            providerId: block.referencedProviderId ?? "claude-sdk",
            projectId: "",
            ...(block.untilMessageId ? { untilMessageId: block.untilMessageId } : {}),
          },
        }
      : {
          id: "attachment",
          kind: block.attachmentKind === "file" ? "file" : "paste",
          preview: block.preview,
          content: block.content,
          filePath: block.filePath,
        };

  const typeLabel = isBot
    ? t("bots.peerMention.typeLabel")
    : isProject
    ? t("bots.projectMention.typeLabel")
    : isWebhookNotify
    ? t("chatStream.webhook.mentionTypeLabel")
    : isSession
    ? t("chatStream.attachment.typeSession")
    : isFile
      ? isImage
        ? t("chatStream.attachment.typeImage")
        : isVideo
          ? t("chatStream.attachment.typeVideo")
          : t("chatStream.attachment.typeCode")
      : t("chatStream.attachment.typePaste");

  return (
    <div ref={rowRef} className="relative">
      <div
        onClick={handleClick}
        title={
          isFile && !isImage
            ? (block.filePath ?? block.preview)
            : open
              ? isImage
                ? t("chatStream.attachment.collapseImage")
                : t("chatStream.attachment.collapseContent")
              : isImage
                ? t("chatStream.attachment.viewImage")
                : t("chatStream.attachment.viewContent")
        }
        className={cn(
          "group flex items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-[11px] transition-colors cursor-pointer border",
          open
            ? "border-accent/50 bg-accent/10 shadow-2xs"
            : "border-transparent bg-surface-muted/50 hover:bg-surface-hover/80 hover:border-edge/60",
        )}
      >
        {/* Left: Icon with soft color background + title & type */}
        <div className="flex min-w-0 items-center gap-2">
          <div
            className={cn(
              "flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[11px]",
              isBot
                ? "bg-indigo-500/10 text-indigo-400"
                : isProject
                ? "bg-accent/10 text-accent"
                : isWebhookNotify
                ? "bg-amber-500/10 text-amber-500"
                : isSession
                ? "bg-accent/10 text-accent"
                : isFile
                ? isImage
                  ? "bg-violet-500/10 text-violet-500"
                  : isVideo
                    ? "bg-purple-500/10 text-purple-500"
                    : "bg-blue-500/10 text-blue-500"
                : "bg-emerald-500/10 text-emerald-500",
            )}
          >
            {isBot ? (
              <IconRobot size={12} />
            ) : isProject ? (
              <IconFolder size={12} />
            ) : isWebhookNotify ? (
              <IconBell size={12} />
            ) : isSession ? (
              sessionProviderIcon ? (
                <sessionProviderIcon.Icon size={12} className={sessionProviderIcon.color} />
              ) : (
                <IconMessages size={12} />
              )
            ) : isPluginMention ? (
              <IconDatabase size={12} className="text-accent" />
            ) : isFile ? (
              isImage ? (
                <IconPhoto size={12} />
              ) : isVideo ? (
                <IconVideo size={12} />
              ) : (
                <IconFile size={12} />
              )
            ) : (
              <IconClipboard size={12} />
            )}
          </div>
          <span className="truncate font-medium text-content">{block.preview}</span>
          <span className="shrink-0 rounded bg-surface/80 px-1 py-0.2 text-[10px] text-content-subtle border border-edge/40">
            {typeLabel}
          </span>
        </div>

        {/* Right: action indicator */}
        <div className="flex shrink-0 items-center gap-1 text-content-subtle group-hover:text-content-muted">
          {isFile && !isImage ? (
            <span className="text-[10px] opacity-0 group-hover:opacity-100 transition-opacity flex items-center gap-0.5">
              <span>{t("chatStream.attachment.openInIde")}</span>
              <IconChevronRight size={11} />
            </span>
          ) : (
            <IconChevronDown
              size={11}
              className={cn("transition-transform", !open && "-rotate-90")}
            />
          )}
        </div>
      </div>

      {open &&
        anchorRect &&
        createPortal(
          <TagPopover tag={tag} anchorRect={anchorRect} onClose={() => { setOpen(false); setAnchorRect(null); }} />,
          document.body,
        )}
    </div>
  );
}

/** Apple-inspired stacked cards deck with macOS Sheet List expansion (方案 B).
 *  - Collapsed: tight physical card stack with subtle shadows, count badge,
 *    and spring hover peek.
 *  - Expanded: smooth drawer list showing each attachment in a dedicated row. */
function AttachmentStackDeck({ blocks }: { blocks: Extract<Block, { kind: "attachment" }>[] }) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useI18n();
  const count = blocks.length;
  const first = blocks[0];
  const isFirstFile = first.attachmentKind === "file";
  const isFirstImage = isFirstFile && !!first.filePath && isImageFilePath(first.filePath);
  const isFirstVideo = isFirstFile && !!first.filePath && isVideoFilePath(first.filePath);

  if (!expanded) {
    return (
      <div className="py-0.5">
        <div
          onClick={() => setExpanded(true)}
          title={t("chatStream.attachment.expandTooltip", { n: count })}
          className="group relative inline-flex cursor-pointer select-none items-center"
        >
          {/* Layer 2: bottom deck layer (shown when 3+ cards) */}
          {count >= 3 && (
            <div
              className="pointer-events-none absolute inset-0 rounded-lg border border-edge/50 bg-surface-card-well shadow-2xs transition-transform duration-200 translate-y-[6px] scale-[0.93] opacity-60 group-hover:translate-y-[7px] group-hover:scale-[0.94] group-hover:opacity-80"
            />
          )}

          {/* Layer 1: middle deck layer (shown when 2+ cards) */}
          <div
            className="pointer-events-none absolute inset-0 rounded-lg border border-edge/60 bg-surface-card shadow-2xs transition-transform duration-200 translate-y-[3px] scale-[0.96] opacity-85 group-hover:translate-y-[3.5px] group-hover:scale-[0.97] group-hover:opacity-95"
          />

          {/* Top card: interactive header */}
          <div className="relative z-10 inline-flex items-center gap-1.5 rounded-lg border border-edge/80 bg-surface-card-item px-2.5 py-1 text-[11px] shadow-2xs transition-all group-hover:border-edge group-hover:bg-surface-hover/60">
            {isFirstFile ? (
              isFirstImage ? (
                <IconPhoto size={12} className="shrink-0 text-violet-500 opacity-90" />
              ) : isFirstVideo ? (
                <IconVideo size={12} className="shrink-0 text-purple-500 opacity-90" />
              ) : (
                <IconFile size={12} className="shrink-0 text-blue-500 opacity-90" />
              )
            ) : (
              <IconClipboard size={12} className="shrink-0 text-emerald-500 opacity-90" />
            )}
            <span className="max-w-[200px] truncate font-medium text-content">{first.preview}</span>
            <div className="mx-0.5 h-3 w-[1px] bg-edge/70" />
            {/* Apple-style pill count badge */}
            <span className="inline-flex items-center gap-0.5 rounded-full bg-accent/15 px-1.5 py-0.2 text-[10px] font-medium text-accent transition-transform group-hover:scale-105">
              <span>+{count - 1}</span>
              <IconChevronDown size={10} className="shrink-0 -rotate-90 opacity-70 transition-transform group-hover:translate-x-0.5" />
            </span>
          </div>
        </div>
      </div>
    );
  }

  // Expanded macOS Sheet List (方案 B)
  return (
    <div className="w-full max-w-lg rounded-xl border border-edge/80 bg-surface-card p-2 shadow-[var(--shadow-card)] space-y-1 my-1 transition-all">
      {/* Header bar */}
      <div className="flex items-center justify-between px-1.5 py-1 border-b border-edge/50 text-[11px]">
        <div className="flex items-center gap-1.5 font-medium text-content">
          <IconStack2 size={13} className="shrink-0 text-accent" />
          <span>{t("chatStream.attachment.stackSummary", { n: count })}</span>
        </div>
        <button
          type="button"
          onClick={() => setExpanded(false)}
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] text-content-muted hover:text-content hover:bg-surface-hover transition-colors"
        >
          <span>{t("chatStream.attachment.collapse")}</span>
          <IconChevronDown size={11} className="rotate-180 opacity-70" />
        </button>
      </div>

      {/* List items */}
      <div className="flex flex-col gap-0.5 max-h-72 overflow-y-auto pr-0.5">
        {blocks.map((b, i) => (
          <AttachmentDrawerItem key={i} block={b} />
        ))}
      </div>
    </div>
  );
}

/** Dispatcher for tool_use blocks. Edit and Write get dedicated renderers
 *  (diff + content preview) because their input shape is rich enough to
 *  deserve more than a JSON dump. Everything else falls through to the
 *  generic ToolCard. `defaultOpen` lets the parent ToolGroup force all
 *  contained cards to render their body at once. */
function ToolCard({
  block,
  defaultOpen = false,
  beforeMap,
  liveTurn,
  projectPath,
}: {
  block: Extract<Block, { kind: "tool_use" }>;
  defaultOpen?: boolean;
  beforeMap?: BeforeContentMap;
  liveTurn?: boolean;
  projectPath?: string | null;
}) {
  if (isAutomationProposeTool(block.toolName)) {
    const rawJson =
      typeof block.input === "string"
        ? block.input
        : JSON.stringify(block.input ?? {}, null, 2);
    if (block.status === "running" && (!block.input || typeof block.input !== "object")) {
      return null;
    }
    return <ScheduledTaskApprovalCard rawJson={rawJson} />;
  }
  const isEdit = isEditToolName(block.toolName);
  const editInput = isEdit ? getNormalizedEditInput(block.input) : null;
  if (editInput) {
    return (
      <EditToolCard
        toolName={block.toolName}
        filePath={editInput.filePath}
        hunks={editInput.hunks}
        status={block.status}
        result={block.result}
        defaultOpen={defaultOpen}
        beforeMap={beforeMap}
        live={liveTurn}
        projectPath={projectPath}
      />
    );
  }
  if (isEdit) {
    const fallbackPath = pathField(block.input);
    if (fallbackPath && lookupBeforeEntry(beforeMap, fallbackPath)) {
      return (
        <EditToolCard
          toolName={block.toolName}
          filePath={fallbackPath}
          hunks={[]}
          rawInput={block.input}
          status={block.status}
          result={block.result}
          defaultOpen={defaultOpen}
          beforeMap={beforeMap}
          live={liveTurn}
          projectPath={projectPath}
        />
      );
    }
  }
  const isWrite = isWriteToolName(block.toolName);
  const writeInput = isWrite ? getNormalizedWriteInput(block.input) : null;
  if (writeInput) {
    return (
      <WriteToolCard
        filePath={writeInput.filePath}
        content={writeInput.content}
        status={block.status}
        result={block.result}
        defaultOpen={defaultOpen}
        beforeMap={beforeMap}
        live={liveTurn}
        projectPath={projectPath}
      />
    );
  }
  if (block.toolName === "file_change") {
    const changes = extractFileChangeEntries(block.input, block.result);
    if (changes.length > 0) {
      return (
        <FileChangeToolCard
          changes={changes}
          status={block.status}
          defaultOpen={defaultOpen}
          live={liveTurn}
          projectPath={projectPath}
        />
      );
    }
  }
  return <GenericToolCard block={block} defaultOpen={defaultOpen} live={liveTurn} projectPath={projectPath} />;
}

const TOOL_CARD_SHELL_CLASS = "[font-size:var(--chat-fs-sm)]";
const TOOL_CARD_BTN_CLASS =
  "group flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-surface-hover/35";
const TOOL_CARD_BODY_CLASS = "mt-1 mb-1.5 ml-1.5 space-y-2";

/** 统一内嵌详情抽屉：用于命令行、输入参数、执行输出等过程详情展开区。 */
function ToolDetailDrawer({
  icon,
  headerTitle,
  copyText,
  copyLabel,
  headerRight,
  commandText,
  children,
}: {
  icon?: ReactNode;
  headerTitle: ReactNode;
  copyText?: string;
  copyLabel?: string;
  headerRight?: ReactNode;
  commandText?: string | null;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!copyText) return;
    try {
      await navigator.clipboard.writeText(copyText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // clipboard may be unavailable in restricted contexts
    }
  };

  const hasBody = Boolean(children);

  return (
    <div className="mt-1 mb-1.5 overflow-hidden rounded-lg border border-edge/40 bg-surface-card-well/45 text-xs">
      {commandText ? (
        <div
          className={cn(
            "flex items-start gap-2 px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed text-content",
            hasBody && "border-b border-edge/35",
          )}
        >
          <span className="select-none text-accent-strong/85">$</span>
          <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{commandText}</span>
          {(headerRight || copyText) && (
            <div className="flex shrink-0 items-center gap-1.5 pt-0.5 font-sans">
              {headerRight}
              {copyText && (
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  title={copyLabel ?? t("chatStream.drawer.copyCmd")}
                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-content"
                >
                  {copied ? <IconCheck size={11} className="text-accent" /> : <IconCopy size={11} />}
                  <span>{copied ? t("chatStream.drawer.copied") : t("common.copy")}</span>
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div
          className={cn(
            "flex items-center justify-between gap-2 bg-surface-card-header/40 px-2.5 py-1 text-[11px] text-content-subtle",
            hasBody && "border-b border-edge/40",
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-content-muted">
            {icon}
            <span className="min-w-0 truncate">{headerTitle}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {headerRight}
            {copyText && (
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-content"
              >
                {copied ? <IconCheck size={11} className="text-accent" /> : <IconCopy size={11} />}
                <span>{copied ? t("chatStream.drawer.copied") : (copyLabel ?? t("chatStream.drawer.copyContent"))}</span>
              </button>
            )}
          </div>
        </div>
      )}
      {children}
    </div>
  );
}

/** Edit tool card: line-level diff view (supports single-hunk Edit and
 *  multi-hunk Pi `edit` / Claude `MultiEdit`). Inside an expanded TurnPanel it
 *  defaults to collapsed (`defaultOpen` false); the user clicks to inspect
 *  the diff. The header stays clickable so an individual edit can still be
 *  folded away. */
function EditToolCard({
  toolName = "Edit",
  filePath,
  hunks,
  rawInput,
  status,
  result,
  defaultOpen = false,
  beforeMap,
  live,
  projectPath,
}: {
  toolName?: string;
  filePath: string;
  hunks: EditHunk[];
  rawInput?: unknown;
  status: "running" | "done" | "error";
  result?: unknown;
  defaultOpen?: boolean;
  beforeMap?: BeforeContentMap;
  /** Live-turn flag: a running card's title carries the left→right shimmer
   *  sweep (2026-11-10: the row-leading running arc is gone; settled rows
   *  stay glyph-quiet except errors). */
  live?: boolean;
  projectPath?: string | null;
}) {
  // Seed the open state from defaultOpen so ToolGroup can force-open all
  // children on group expand. The card's own state still wins after
  // first render (user can collapse an individual card even inside an
  // open group).
  const [open, setOpen] = useState(defaultOpen);
  const holdFold = useFoldHold();
  const { t } = useI18n();
  const preEntry = useMemo(() => lookupBeforeEntry(beforeMap, filePath), [beforeMap, filePath]);
  const hunkDiffs = useMemo(
    () =>
      hunks.map((h) => {
        const { diff, adds, dels } = analyzeCompactDiff(h.oldString, h.newString);
        return { oldString: h.oldString, newString: h.newString, diff, adds, dels };
      }),
    [hunks],
  );
  const { adds, dels } = useMemo(
    () => hunkDiffs.reduce((acc, d) => ({ adds: acc.adds + d.adds, dels: acc.dels + d.dels }), { adds: 0, dels: 0 }),
    [hunkDiffs],
  );

  return (
    <div className={TOOL_CARD_SHELL_CLASS}>
      <button
        onClick={(e) => {
          holdFold(!open);
          toggleHoldPosition(e, setOpen);
        }}
        className={TOOL_CARD_BTN_CLASS}
      >
        <ToolIcon name={toolName} className="shrink-0 text-content-subtle" />
        <span className={cn("shrink-0 font-medium text-content-muted", status === "running" && !!live && "shimmer-text")}>
          {toolDisplayName(t, toolName)}
        </span>
        <ToolPathDisplay filePath={filePath} className="min-w-0 flex-1" />
        {status === "error" && <span className="shrink-0 text-danger whitespace-nowrap [font-size:var(--chat-fs-xxs)]">{t("chatStream.opFailed")}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap [font-size:var(--chat-fs-xxs)]">
          {adds > 0 && <span className="text-success">+{adds}</span>}
          {dels > 0 && <span className="text-danger">−{dels}</span>}
          <Chevron open={open} />
        </span>
      </button>
      {open && (
        <div className={TOOL_CARD_BODY_CLASS}>
          {hunkDiffs.length === 0 ? (
            <MissingHunkFileDiff
              filePath={filePath}
              beforeMap={beforeMap}
              projectPath={projectPath}
              fallback={
                <div className="space-y-2">
                  <div>
                    <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">{t("chatStream.tool.input")}</div>
                    <pre className="max-h-60 overflow-auto rounded bg-surface-muted/60 p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                      {safeStringify(rawInput ?? { file_path: filePath })}
                    </pre>
                  </div>
                  {result !== undefined && (
                    <div>
                      <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">{t("chatStream.tool.result")}</div>
                      <pre className="max-h-40 overflow-auto rounded bg-surface-muted/60 p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                        {truncateResult(result)}
                      </pre>
                    </div>
                  )}
                </div>
              }
            />
          ) : hunkDiffs.length === 1 ? (
            <GitStyleDiffBlock
              filePath={filePath}
              original={hunkDiffs[0].oldString}
              modified={hunkDiffs[0].newString}
              fallbackDiff={hunkDiffs[0].diff}
              onOpenInEditor={preEntry ? () => void openFullDiffInIde(preEntry.absPath, preEntry.before) : undefined}
            />
          ) : (
            <div className="space-y-2">
              {hunkDiffs.map((hd, idx) => (
                <GitStyleDiffBlock
                  key={idx}
                  filePath={filePath}
                  original={hd.oldString}
                  modified={hd.newString}
                  fallbackDiff={hd.diff}
                  label={t("chatStream.editGroup.changeIndex", { n: idx + 1 })}
                  onOpenInEditor={
                    idx === 0 && preEntry ? () => void openFullDiffInIde(preEntry.absPath, preEntry.before) : undefined
                  }
                />
              ))}
            </div>
          )}
          {hunkDiffs.length > 0 && status === "error" && result !== undefined && (
            <div>
              <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">{t("chatStream.tool.result")}</div>
              <pre className="max-h-40 overflow-auto rounded bg-surface-muted/60 p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                {truncateResult(result)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface FileChangeEntry {
  path: string;
  kind?: string;
  diff?: string;
}

function extractFileChangeEntries(input: unknown, result: unknown): FileChangeEntry[] {
  const fromResult = Array.isArray(result) ? result : null;
  const fromInput =
    input && typeof input === "object" && Array.isArray((input as Record<string, unknown>).changes)
      ? ((input as Record<string, unknown>).changes as unknown[])
      : null;
  const rawList = fromResult && fromResult.length > 0 ? fromResult : fromInput;
  if (!rawList) return [];
  const entries: FileChangeEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.path !== "string" || !rec.path) continue;
    entries.push({
      path: rec.path,
      kind: typeof rec.kind === "string" ? rec.kind : undefined,
      diff: typeof rec.diff === "string" && rec.diff.length > 0 ? rec.diff : undefined,
    });
  }
  return entries.some((e) => e.diff !== undefined) ? entries : [];
}

/** Codex `file_change` card: renders unified patch diffs per touched file. */
function FileChangeToolCard({
  changes,
  status,
  defaultOpen = false,
  live,
  projectPath,
}: {
  changes: FileChangeEntry[];
  status: "running" | "done" | "error";
  defaultOpen?: boolean;
  live?: boolean;
  projectPath?: string | null;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const holdFold = useFoldHold();
  const { t } = useI18n();
  const parsed = useMemo(
    () =>
      changes.map((c) => {
        const diff = c.diff ? parseUnifiedDiff(c.diff) : [];
        const { adds, dels } = diffSummary(diff);
        return { ...c, diff, adds, dels };
      }),
    [changes],
  );
  const { adds, dels } = useMemo(
    () => parsed.reduce((acc, c) => ({ adds: acc.adds + c.adds, dels: acc.dels + c.dels }), { adds: 0, dels: 0 }),
    [parsed],
  );
  const firstPath = parsed[0]?.path ?? "";

  return (
    <div className={TOOL_CARD_SHELL_CLASS}>
      <button
        onClick={(e) => {
          holdFold(!open);
          toggleHoldPosition(e, setOpen);
        }}
        className={TOOL_CARD_BTN_CLASS}
      >
        <ToolIcon name="Edit" className="shrink-0 text-content-subtle" />
        <span className={cn("shrink-0 font-medium text-content-muted", status === "running" && !!live && "shimmer-text")}>
          {toolDisplayName(t, "Edit")}
        </span>
        {parsed.length === 1 ? (
          <ToolPathDisplay filePath={firstPath} className="min-w-0 flex-1" />
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-content-muted">
            {parsed.map((c) => basename(c.path)).join(" · ")}
          </span>
        )}
        {status === "error" && <span className="shrink-0 text-danger whitespace-nowrap [font-size:var(--chat-fs-xxs)]">{t("chatStream.opFailed")}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap [font-size:var(--chat-fs-xxs)]">
          {adds > 0 && <span className="text-success">+{adds}</span>}
          {dels > 0 && <span className="text-danger">−{dels}</span>}
          <Chevron open={open} />
        </span>
      </button>
      {open && (
        <div className={TOOL_CARD_BODY_CLASS}>
          {parsed.map((c, idx) => (
            <div key={`${c.path}:${idx}`} className="space-y-1">
              {parsed.length > 1 && (
                <div className="flex items-center justify-between font-mono text-content-subtle [font-size:var(--chat-fs-xxs)]">
                  <FileLink
                    token={c.path}
                    projectPath={projectPath}
                    title={c.path}
                    display={<span className="truncate font-semibold text-content hover:text-accent-strong">{basename(c.path)}</span>}
                  />
                  <span className="flex items-center gap-1.5">
                    {c.adds > 0 && <span className="text-success">+{c.adds}</span>}
                    {c.dels > 0 && <span className="text-danger">−{c.dels}</span>}
                  </span>
                </div>
              )}
              {(() => {
                const orig = c.diff
                  .filter((d) => d.op !== "insert")
                  .map((d) => d.text)
                  .join("\n");
                const mod = c.diff
                  .filter((d) => d.op !== "delete")
                  .map((d) => d.text)
                  .join("\n");
                return (
                  <GitStyleDiffBlock
                    filePath={c.path}
                    original={orig}
                    modified={mod}
                    fallbackDiff={c.diff}
                  />
                );
              })()}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Look up a file's pre-turn content from the turn.files map. The payload
 *  carries absolute paths, but the tool's file_path may be relative — try an
 *  exact match first, then a suffix match (absolute path ending with the given
 *  path segments). Undefined → no before available. Extracted from
 *  WriteToolCard so the edit-run group header can sum a Write member's
 *  +/- with the exact same semantics. */
function lookupBeforeEntry(
  beforeMap: BeforeContentMap | undefined,
  filePath: string,
): { absPath: string; before: string } | undefined {
  if (!beforeMap || beforeMap.size === 0) return undefined;
  const direct = beforeMap.get(filePath);
  if (direct !== undefined) return { absPath: filePath, before: direct };
  const normTarget = filePath.trim().replace(/\\/g, "/");
  const isWinTarget = /^[A-Za-z]:[/]/.test(normTarget) || filePath.includes("\\");
  for (const [abs, b] of beforeMap) {
    if (sameEditPath(abs, filePath)) return { absPath: abs, before: b };
    const normAbs = abs.trim().replace(/\\/g, "/");
    const winMatch = isWinTarget || /^[A-Za-z]:[/]/.test(normAbs) || abs.includes("\\");
    const lhs = winMatch ? normAbs.toLowerCase() : normAbs;
    const rhs = (winMatch ? normTarget.toLowerCase() : normTarget).replace(/^\.\//, "");
    if (lhs === rhs || lhs.endsWith("/" + rhs)) return { absPath: abs, before: b };
  }
  return undefined;
}

function lookupBefore(beforeMap: BeforeContentMap | undefined, filePath: string): string | undefined {
  return lookupBeforeEntry(beforeMap, filePath)?.before;
}

/** Write tool card: shows the new file content preview. No diff because
 *  Write is a full-file replace. Collapsed by default like the other cards —
 *  the user expands to see the content preview. */
function WriteToolCard({
  filePath,
  content,
  status,
  result,
  defaultOpen = false,
  beforeMap,
  live,
  projectPath,
}: {
  filePath: string;
  content: string;
  status: "running" | "done" | "error";
  result?: unknown;
  defaultOpen?: boolean;
  beforeMap?: BeforeContentMap;
  /** Live-turn flag: a running card's title carries the left→right shimmer
   *  sweep (2026-11-10: the row-leading running arc is gone; settled rows
   *  stay glyph-quiet except errors). */
  live?: boolean;
  projectPath?: string | null;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const holdFold = useFoldHold();
  const { t } = useI18n();
  const lineCount = content ? content.split("\n").length : 0;

  // Look up the pre-turn content for this file (undefined → no before
  // available (turn still running, or file is brand-new), and we fall back
  // to a plain new-content preview instead of a diff).
  const preEntry = useMemo(() => lookupBeforeEntry(beforeMap, filePath), [beforeMap, filePath]);
  const before = preEntry?.before;

  // Diff old (pre-turn on-disk) vs new (Write input). Recomputed only when
  // the inputs actually change. When `before` is undefined we render the
  // raw new content preview instead.
  const compactWrite = useMemo(
    () => (before !== undefined ? analyzeCompactDiff(before, content) : null),
    [before, content],
  );
  const diff = compactWrite?.diff ?? null;
  const adds = compactWrite?.adds ?? 0;
  const dels = compactWrite?.dels ?? 0;

  return (
    <div className={TOOL_CARD_SHELL_CLASS}>
      <button
        onClick={(e) => {
          holdFold(!open);
          toggleHoldPosition(e, setOpen);
        }}
        className={TOOL_CARD_BTN_CLASS}
      >
        <ToolIcon name="Write" className="shrink-0 text-content-subtle" />
        <span className={cn("shrink-0 font-medium text-content-muted", status === "running" && !!live && "shimmer-text")}>
          {toolDisplayName(t, "Write")}
        </span>
        <ToolPathDisplay filePath={filePath} className="min-w-0 flex-1" />
        {status === "error" && <span className="shrink-0 text-danger whitespace-nowrap [font-size:var(--chat-fs-xxs)]">{t("chatStream.opFailed")}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap [font-size:var(--chat-fs-xxs)]">
          {diff && adds > 0 && <span className="text-success">+{adds}</span>}
          {diff && dels > 0 && <span className="text-danger">−{dels}</span>}
          {!diff && <span className="shrink-0 whitespace-nowrap text-content-subtle">{t("chatStream.lineCount", { n: lineCount })}</span>}
          <Chevron open={open} />
        </span>
      </button>
      {open && (
        <div className={TOOL_CARD_BODY_CLASS}>
          {diff && before !== undefined ? (
            <GitStyleDiffBlock
              filePath={filePath}
              original={before}
              modified={content}
              fallbackDiff={diff}
              startLine={compactWrite?.startLine}
              fullFile
              label={before === "" ? t("chatStream.diff.newFile") : t("chatStream.diff.vsPreTurn")}
              onOpenInEditor={preEntry ? () => void openFullDiffInIde(preEntry.absPath, before) : undefined}
            />
          ) : (
            <div>
              <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">{t("chatStream.diff.newFileContent")}</div>
              <pre className="max-h-80 overflow-auto rounded bg-surface-muted/60 p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                {content || t("chatStream.emptyPlaceholder")}
              </pre>
            </div>
          )}
          {status === "error" && result !== undefined && (
            <div>
              <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">{t("chatStream.tool.result")}</div>
              <pre className="max-h-40 overflow-auto rounded bg-surface-muted/60 p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                {truncateResult(result)}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Compute structured diff/preview and +/- line counts for a single Edit or
 *  Write tool_use block. Shared by EditRunGroup's per-file tally and its
 *  expanded per-op detail view so counts and diffs never drift. */
function computeFileOpStats(
  block: ToolUseBlock,
  beforeMap: BeforeContentMap | undefined,
): {
  filePath: string;
  adds: number;
  dels: number;
  diffs: Array<ReturnType<typeof lineDiff>> | null;
  diffPairs?: Array<{ oldString: string; newString: string }>;
  writeContent?: string;
  writeBefore?: string;
  writeStartLine?: number;
  rawInput?: unknown;
} | null {
  const edit = isEditToolName(block.toolName) ? getNormalizedEditInput(block.input) : null;
  if (edit) {
    let adds = 0;
    let dels = 0;
    const diffs = edit.hunks.map((h) => {
      const compact = analyzeCompactDiff(h.oldString, h.newString);
      adds += compact.adds;
      dels += compact.dels;
      return compact.diff;
    });
    return {
      filePath: edit.filePath,
      adds,
      dels,
      diffs,
      diffPairs: edit.hunks.map((h) => ({ oldString: h.oldString, newString: h.newString })),
    };
  }
  const write = isWriteToolName(block.toolName) ? getNormalizedWriteInput(block.input) : null;
  if (write) {
    const before = lookupBefore(beforeMap, write.filePath);
    if (before !== undefined) {
      const { diff, adds, dels, startLine } = analyzeCompactDiff(before, write.content);
      return {
        filePath: write.filePath,
        adds,
        dels,
        diffs: [diff],
        diffPairs: [{ oldString: before, newString: write.content }],
        writeContent: write.content,
        writeBefore: before,
        writeStartLine: startLine,
      };
    }
    const lineCount = write.content ? write.content.split("\n").length : 0;
    return { filePath: write.filePath, adds: lineCount, dels: 0, diffs: null, writeContent: write.content };
  }
  if (isEditToolName(block.toolName) || isWriteToolName(block.toolName)) {
    const fallbackPath = pathField(block.input);
    if (fallbackPath !== null) {
      return { filePath: fallbackPath, adds: 0, dels: 0, diffs: null, rawInput: block.input };
    }
  }
  return null;
}

/** A run of ≥2 consecutive same-operation Edit or Write rows merged into ONE
 *  single-line file-chip bar: only filenames are shown (no directory paths;
 *  full path on hover), repeated ops on the same file aggregate with ×N, and
 *  clicking any filename expands that file's diff/content drawer below. A
 *  single-block run delegates to ToolCard so the length-1 path is unchanged. */
export const EditRunRow = memo(function EditRunRow({
  blocks,
  beforeMap,
  live,
  projectPath,
}: {
  blocks: ToolUseBlock[];
  beforeMap?: BeforeContentMap;
  live?: boolean;
  projectPath?: string | null;
}) {
  if (blocks.length === 1) {
    return (
      <ToolCard block={blocks[0]} defaultOpen={false} beforeMap={beforeMap} liveTurn={live} projectPath={projectPath} />
    );
  }
  return <EditRunGroup blocks={blocks} beforeMap={beforeMap} live={live} projectPath={projectPath} />;
}, (prev, next) =>
  sameBlockList(prev.blocks, next.blocks) &&
  prev.beforeMap === next.beforeMap &&
  prev.live === next.live &&
  prev.projectPath === next.projectPath,
);

/** A run of ≥2 consecutive Read rows merged into ONE single-line file-chip
 *  bar, mirroring EditRunRow. A single-block run delegates to ToolCard so
 *  the length-1 path is unchanged. */
export const ReadRunRow = memo(function ReadRunRow({
  blocks,
  live,
  projectPath,
}: {
  blocks: ToolUseBlock[];
  live?: boolean;
  projectPath?: string | null;
}) {
  if (blocks.length === 1) {
    return (
      <ToolCard block={blocks[0]} defaultOpen={false} liveTurn={live} projectPath={projectPath} />
    );
  }
  return <ReadRunGroup blocks={blocks} live={live} projectPath={projectPath} />;
}, (prev, next) =>
  sameBlockList(prev.blocks, next.blocks) &&
  prev.live === next.live &&
  prev.projectPath === next.projectPath,
);

/** A run of ≥2 consecutive shell command rows (Bash / bash / PowerShell)
 *  merged into ONE single-line collapsible summary row, matching Edit/Read. */
export const BashRunRow = memo(function BashRunRow({
  blocks,
  live,
}: {
  blocks: ToolUseBlock[];
  live?: boolean;
}) {
  if (blocks.length === 1) {
    return <ToolCard block={blocks[0]} defaultOpen={false} liveTurn={live} />;
  }
  return <BashRunGroup blocks={blocks} live={live} />;
}, (prev, next) =>
  sameBlockList(prev.blocks, next.blocks) &&
  prev.live === next.live,
);

/** A run of ≥2 consecutive same-type generic tool rows (Grep, Glob, WebSearch,
 *  WebFetch, ls, Skill, MCP tools, etc.) merged into ONE single-line
 *  collapsible summary row, matching Edit/Read. */
export const ToolRunRow = memo(function ToolRunRow({
  blocks,
  live,
  projectPath,
}: {
  blocks: ToolUseBlock[];
  live?: boolean;
  projectPath?: string | null;
}) {
  if (blocks.length === 1) {
    return (
      <ToolCard block={blocks[0]} defaultOpen={false} liveTurn={live} projectPath={projectPath} />
    );
  }
  return <ToolRunGroup blocks={blocks} live={live} />;
}, (prev, next) =>
  sameBlockList(prev.blocks, next.blocks) &&
  prev.live === next.live &&
  prev.projectPath === next.projectPath,
);

interface RunChipItem<TOp extends { block: ToolUseBlock }> {
  key: string;
  label: string;
  title: string;
  ops: TOp[];
  anyRunning: boolean;
  anyError: boolean;
}

interface AggregatedRunFile<TOp extends { block: ToolUseBlock }> extends RunChipItem<TOp> {
  fullPath: string;
  fileName: string;
}

/** Group items by a caller-supplied equality predicate, preserving first-seen
 *  order and aggregating repeated calls under one chip. */
function groupRunChips<TItem extends RunChipItem<TOp>, TOp extends { block: ToolUseBlock }>(
  blocks: ToolUseBlock[],
  extract: (block: ToolUseBlock) => { key: string; op: TOp; init: () => TItem } | null,
  sameKey: (a: string, b: string) => boolean,
): TItem[] {
  const grouped: TItem[] = [];
  for (const b of blocks) {
    const extracted = extract(b);
    if (!extracted) continue;
    let entry = grouped.find((g) => sameKey(g.key, extracted.key));
    if (!entry) {
      entry = extracted.init();
      grouped.push(entry);
    }
    entry.ops.push(extracted.op);
    if (b.status === "running") entry.anyRunning = true;
    if (b.status === "error") entry.anyError = true;
  }
  return grouped;
}

/** Group consecutive file-tool calls by normalized path (preserving first-seen
 *  order) so repeated operations on the same file aggregate under one chip. */
function groupRunFiles<TOp extends { block: ToolUseBlock }>(
  blocks: ToolUseBlock[],
  extract: (block: ToolUseBlock) => { filePath: string; op: TOp } | null,
): AggregatedRunFile<TOp>[] {
  return groupRunChips<AggregatedRunFile<TOp>, TOp>(
    blocks,
    (b) => {
      const extracted = extract(b);
      if (!extracted) return null;
      const fileName = basename(extracted.filePath);
      return {
        key: extracted.filePath,
        op: extracted.op,
        init: () => ({
          key: extracted.filePath,
          label: fileName,
          title: extracted.filePath,
          fullPath: extracted.filePath,
          fileName,
          ops: [],
          anyRunning: false,
          anyError: false,
        }),
      };
    },
    sameEditPath,
  );
}

/** Truncate a single preview item so the collapsed summary row displays
 *  multiple distinct operations instead of letting one long query fill it. */
function truncateRunPreview(text: string, max = 28): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Shared single-line collapsible summary row + vertical item list + per-item
 *  detail drawer used by BashRunGroup and ToolRunGroup (mirroring
 *  FileRunChipGroup so every consecutive tool run shares one unified rhythm). */
function CollapsibleRunGroup<TItem extends RunChipItem<TOp>, TOp extends { block: ToolUseBlock }>({
  headToolName,
  items,
  totalCalls,
  sameKey,
  anyRunning,
  live,
  headerSummary,
  renderDrawerHeader,
  renderDrawerSummary,
  renderDrawerBody,
  getCommandText,
  getCopyText,
  renderOp,
}: {
  headToolName: string;
  items: TItem[];
  totalCalls: number;
  sameKey: (a: string, b: string) => boolean;
  anyRunning: boolean;
  live?: boolean;
  headerSummary?: ReactNode;
  renderDrawerHeader: (item: TItem) => ReactNode;
  renderDrawerSummary?: (item: TItem) => ReactNode;
  renderDrawerBody?: (item: TItem, defaultRender: () => ReactNode) => ReactNode;
  getCommandText?: (item: TItem) => string | undefined;
  getCopyText?: (item: TItem) => string | undefined;
  renderOp: (op: TOp, idx: number, totalOps: number) => ReactNode;
}) {
  const [listOpen, setListOpen] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const holdFold = useFoldHold();
  const { t } = useI18n();

  const toggleList = (e: React.MouseEvent<HTMLButtonElement>) => {
    const next = !listOpen;
    holdFold(next);
    setListOpen(next);
    if (!next) setExpandedKey(null);
    holdPositionOnToggle(e.currentTarget);
  };

  const toggleItem = (e: React.MouseEvent<HTMLButtonElement>, key: string) => {
    const next = expandedKey !== null && sameKey(expandedKey, key) ? null : key;
    holdFold(listOpen || next !== null);
    setExpandedKey(next);
    holdPositionOnToggle(e.currentTarget);
  };

  const previewText = useMemo(() => {
    if (items.length === 0) return "";
    const sep = t("chatStream.fileGroup.previewSep");
    const headLabels = items.slice(0, 2).map((item) => truncateRunPreview(item.label)).join(sep);
    return items.length > 2 ? t("chatStream.fileGroup.previewMore", { names: headLabels }) : headLabels;
  }, [items, t]);

  const singleItem = items.length === 1 ? items[0] : null;
  const renderDrawerContent = (targetItem: TItem) => {
    const defaultRender = () => {
      const nodes = targetItem.ops
        .map((op, idx) => renderOp(op, idx, targetItem.ops.length))
        .filter((node) => node !== null && node !== undefined && node !== false);
      return nodes.length > 0 ? nodes : null;
    };
    const body = renderDrawerBody ? renderDrawerBody(targetItem, defaultRender) : defaultRender();
    return body ? <div className="space-y-2 px-2.5 py-2">{body}</div> : null;
  };

  return (
    <div className={TOOL_CARD_SHELL_CLASS}>
      <button
        type="button"
        onClick={toggleList}
        className={cn(TOOL_CARD_BTN_CLASS, listOpen && "bg-surface-hover/35")}
      >
        <ToolIcon name={headToolName} className="shrink-0 text-content-subtle/80" />
        <span className={cn("shrink-0 font-medium text-content-muted", anyRunning && !!live && "shimmer-text")}>
          {toolDisplayName(t, headToolName)}
        </span>
        {singleItem ? (
          <span
            className="min-w-0 flex-1 truncate font-mono text-[12px] text-content-subtle transition-colors group-hover:text-content"
            title={singleItem.title}
          >
            {singleItem.label}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-content-subtle transition-colors group-hover:text-content">
            {previewText}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap font-mono [font-size:var(--chat-fs-xxs)]">
          {singleItem ? (
            singleItem.ops.length > 1 && (
              <span className="tabular-nums text-content-subtle/85">
                {t("chatStream.editGroup.count", { n: singleItem.ops.length })}
              </span>
            )
          ) : (
            <span className="tabular-nums text-content-subtle/85">
              {t("chatStream.toolGroup.callCount", { n: totalCalls })}
            </span>
          )}
          {headerSummary}
          <Chevron open={listOpen} />
        </span>
      </button>

      {listOpen && singleItem && (
        <ToolDetailDrawer
          icon={<ToolIcon name={headToolName} className="shrink-0 text-content-subtle" />}
          headerTitle={renderDrawerHeader(singleItem)}
          headerRight={renderDrawerSummary?.(singleItem)}
          commandText={getCommandText?.(singleItem)}
          copyText={getCopyText?.(singleItem) ?? singleItem.title}
          copyLabel={getCommandText?.(singleItem) ? t("chatStream.drawer.copyCmd") : t("chatStream.drawer.copyContent")}
        >
          {renderDrawerContent(singleItem)}
        </ToolDetailDrawer>
      )}

      {listOpen && !singleItem && (
        <div className="mt-1 ml-2 space-y-0.5 border-l border-edge/55 pl-2.5">
          {items.map((item) => {
            const isActive = expandedKey !== null && sameKey(expandedKey, item.key);
            return (
              <div key={item.key}>
                <button
                  type="button"
                  title={item.title}
                  onClick={(e) => toggleItem(e, item.key)}
                  className={cn(
                    "group flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors",
                    isActive
                      ? "bg-surface-hover/40 text-content"
                      : "hover:bg-surface-hover/35",
                  )}
                >
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate font-mono text-[12px] transition-colors",
                      item.anyError ? "text-danger" : "text-content-subtle group-hover:text-content",
                      item.anyRunning && !!live && "shimmer-text",
                    )}
                  >
                    {item.label}
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap font-mono [font-size:var(--chat-fs-xxs)]">
                    {item.ops.length > 1 && (
                      <span className="tabular-nums text-content-subtle/85">
                        {t("chatStream.editGroup.count", { n: item.ops.length })}
                      </span>
                    )}
                    {item.anyError && <span className="text-danger">{t("chatStream.opFailed")}</span>}
                    <Chevron open={isActive} />
                  </span>
                </button>

                {isActive && (
                  <ToolDetailDrawer
                    icon={<ToolIcon name={headToolName} className="shrink-0 text-content-subtle" />}
                    headerTitle={renderDrawerHeader(item)}
                    headerRight={renderDrawerSummary?.(item)}
                    commandText={getCommandText?.(item)}
                    copyText={getCopyText?.(item) ?? item.title}
                    copyLabel={getCommandText?.(item) ? t("chatStream.drawer.copyCmd") : t("chatStream.drawer.copyContent")}
                  >
                    {renderDrawerContent(item)}
                  </ToolDetailDrawer>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Compute minimal distinguishing parent-directory prefixes for files that share
 *  the same basename (e.g. two `SKILL.md` files → `geo-card/` & `geo-article/`).
 *  Unique basenames get an empty prefix so the list stays uncluttered. */
function disambiguateFileDirs(files: Array<{ key: string; fileName: string; fullPath: string }>): Map<string, string> {
  const byName = new Map<string, Array<{ key: string; dirParts: string[] }>>();
  for (const f of files) {
    const normName = f.fileName.toLowerCase();
    const parts = f.fullPath.replace(/\\/g, "/").split("/").filter(Boolean);
    const dirParts = parts.slice(0, -1);
    const list = byName.get(normName);
    if (list) list.push({ key: f.key, dirParts });
    else byName.set(normName, [{ key: f.key, dirParts }]);
  }

  const result = new Map<string, string>();
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    let depth = 1;
    const maxDepth = Math.min(3, Math.max(...group.map((g) => g.dirParts.length)));
    while (depth < maxDepth) {
      const seen = new Set(group.map((g) => g.dirParts.slice(-depth).join("/").toLowerCase()));
      if (seen.size === group.length) break;
      depth += 1;
    }
    for (const g of group) {
      const prefix = g.dirParts.slice(-depth).join("/");
      if (prefix) result.set(g.key, `${prefix}/`);
    }
  }
  return result;
}

/** Single-line collapsible summary row + vertical file list + per-file detail
 *  drawer for consecutive file runs (Edit / Write / Read). Keeps the timeline
 *  strictly single-line by default, aligns with ToolCard chevrons, and
 *  disambiguates duplicate basenames when expanded. */
function FileRunChipGroup<TFile extends AggregatedRunFile<TOp>, TOp extends { block: ToolUseBlock }>({
  headToolName,
  files,
  anyRunning,
  live,
  projectPath,
  headerSummary,
  renderItemSummary,
  renderDrawerSummary,
  renderDrawerBody,
  renderOp,
}: {
  headToolName: string;
  files: TFile[];
  anyRunning: boolean;
  live?: boolean;
  projectPath?: string | null;
  headerSummary?: ReactNode;
  renderItemSummary?: (file: TFile) => ReactNode;
  renderDrawerSummary?: (file: TFile) => ReactNode;
  renderDrawerBody?: (file: TFile, defaultRender: () => ReactNode) => ReactNode;
  renderOp: (op: TOp, idx: number, totalOps: number) => ReactNode;
}) {
  const [listOpen, setListOpen] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const holdFold = useFoldHold();
  const { t } = useI18n();

  const dirPrefixes = useMemo(() => disambiguateFileDirs(files), [files]);

  const toggleList = (e: React.MouseEvent<HTMLButtonElement>) => {
    const next = !listOpen;
    holdFold(next);
    setListOpen(next);
    if (!next) setExpandedKey(null);
    holdPositionOnToggle(e.currentTarget);
  };

  const toggleItem = (e: React.MouseEvent<HTMLButtonElement>, key: string) => {
    const next = expandedKey && sameEditPath(expandedKey, key) ? null : key;
    holdFold(listOpen || next !== null);
    setExpandedKey(next);
    holdPositionOnToggle(e.currentTarget);
  };

  const previewText = useMemo(() => {
    if (files.length === 0) return "";
    const sep = t("chatStream.fileGroup.previewSep");
    const headNames = files.slice(0, 2).map((f) => f.fileName).join(sep);
    return files.length > 2 ? t("chatStream.fileGroup.previewMore", { names: headNames }) : headNames;
  }, [files, t]);

  const singleFile = files.length === 1 ? files[0] : null;

  return (
    <div className={TOOL_CARD_SHELL_CLASS}>
      <button
        type="button"
        onClick={toggleList}
        className={cn(TOOL_CARD_BTN_CLASS, listOpen && "bg-surface-hover/35")}
      >
        <ToolIcon name={headToolName} className="shrink-0 text-content-subtle/80" />
        <span className={cn("shrink-0 font-medium text-content-muted", anyRunning && !!live && "shimmer-text")}>
          {toolDisplayName(t, headToolName)}
        </span>
        {singleFile ? (
          <span
            className="min-w-0 flex-1 truncate font-mono text-[12px] text-content-subtle transition-colors group-hover:text-content"
            title={singleFile.fullPath}
          >
            {singleFile.fileName}
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-content-subtle transition-colors group-hover:text-content">
            {previewText}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap font-mono [font-size:var(--chat-fs-xxs)]">
          {singleFile ? (
            singleFile.ops.length > 1 && (
              <span className="tabular-nums text-content-subtle/85">
                {t("chatStream.editGroup.count", { n: singleFile.ops.length })}
              </span>
            )
          ) : (
            <span className="tabular-nums text-content-subtle/85">
              {t("chatStream.fileGroup.fileCount", { n: files.length })}
            </span>
          )}
          {headerSummary}
          <Chevron open={listOpen} />
        </span>
      </button>

      {listOpen && (
        <div className="mt-1 ml-2 space-y-0.5 border-l border-edge/55 pl-2.5">
          {files.map((file) => {
            const isActive = expandedKey !== null && sameEditPath(expandedKey, file.key);
            const dirPrefix = dirPrefixes.get(file.key);
            return (
              <div key={file.key}>
                <button
                  type="button"
                  title={file.fullPath}
                  onClick={(e) => toggleItem(e, file.key)}
                  className={cn(
                    "group flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors",
                    isActive
                      ? "bg-surface-hover/40 text-content"
                      : "hover:bg-surface-hover/35",
                  )}
                >
                  <span className="flex min-w-0 flex-1 items-baseline truncate font-mono text-[12px]">
                    {dirPrefix && (
                      <span className="shrink-0 text-content-subtle [font-size:var(--chat-fs-xxs)]">
                        {dirPrefix}
                      </span>
                    )}
                    <span
                      className={cn(
                        "min-w-0 truncate transition-colors",
                        file.anyError ? "text-danger" : "text-content-subtle group-hover:text-content",
                        file.anyRunning && !!live && "shimmer-text",
                      )}
                    >
                      {file.fileName}
                    </span>
                  </span>
                  <span className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap font-mono [font-size:var(--chat-fs-xxs)]">
                    {file.ops.length > 1 && (
                      <span className="tabular-nums text-content-subtle/85">
                        {t("chatStream.editGroup.count", { n: file.ops.length })}
                      </span>
                    )}
                    {renderItemSummary?.(file)}
                    <Chevron open={isActive} />
                  </span>
                </button>

                {isActive && (
                  <ToolDetailDrawer
                    icon={<ToolIcon name={headToolName} className="shrink-0 text-content-subtle" />}
                    headerTitle={
                      <span className="flex min-w-0 items-center gap-1.5">
                        <FileLink
                          token={file.fullPath}
                          projectPath={projectPath}
                          plain
                          title={file.fullPath}
                          display={
                            <span className="truncate font-semibold text-content transition-colors hover:text-accent-strong">
                              {file.fileName}
                            </span>
                          }
                        />
                        {file.fullPath !== file.fileName && (
                          <span className="min-w-0 truncate text-content-subtle [font-size:var(--chat-fs-xxs)]" title={file.fullPath}>
                            {file.fullPath}
                          </span>
                        )}
                      </span>
                    }
                    headerRight={renderDrawerSummary?.(file)}
                  >
                    <div className="space-y-2 p-2.5">
                      {(() => {
                        const defaultRender = () =>
                          file.ops.map((op, idx) => renderOp(op, idx, file.ops.length));
                        return renderDrawerBody ? renderDrawerBody(file, defaultRender) : defaultRender();
                      })()}
                    </div>
                  </ToolDetailDrawer>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface AggregatedEditOp {
  block: ToolUseBlock;
  adds: number;
  dels: number;
  diffs: Array<ReturnType<typeof lineDiff>> | null;
  diffPairs?: Array<{ oldString: string; newString: string }>;
  writeContent?: string;
  writeBefore?: string;
  writeStartLine?: number;
  rawInput?: unknown;
}

interface AggregatedEditFile extends AggregatedRunFile<AggregatedEditOp> {
  adds: number;
  dels: number;
}

/** The ≥2-member group body (split from EditRunRow so the length-1 fast path
 *  stays hook-free). */
function EditRunGroup({
  blocks,
  beforeMap,
  live,
  projectPath,
}: {
  blocks: ToolUseBlock[];
  beforeMap?: BeforeContentMap;
  live?: boolean;
  projectPath?: string | null;
}) {
  const { t } = useI18n();
  const head = blocks[0];

  const { files, totalAdds, totalDels } = useMemo(() => {
    let totalAdds = 0;
    let totalDels = 0;
    const baseFiles = groupRunFiles<AggregatedEditOp>(blocks, (b) => {
      const stats = computeFileOpStats(b, beforeMap);
      if (!stats) return null;
      return {
        filePath: stats.filePath,
        op: {
          block: b,
          adds: stats.adds,
          dels: stats.dels,
          diffs: stats.diffs,
          diffPairs: stats.diffPairs,
          writeContent: stats.writeContent,
          writeBefore: stats.writeBefore,
          writeStartLine: stats.writeStartLine,
          rawInput: stats.rawInput,
        },
      };
    });
    const grouped: AggregatedEditFile[] = baseFiles.map((f) => {
      let adds = 0;
      let dels = 0;
      for (const op of f.ops) {
        adds += op.adds;
        dels += op.dels;
      }
      totalAdds += adds;
      totalDels += dels;
      return { ...f, adds, dels };
    });
    return { files: grouped, totalAdds, totalDels };
  }, [blocks, beforeMap]);

  const anyRunning = blocks.some((b) => b.status === "running");
  const anyError = blocks.some((b) => b.status === "error");

  return (
    <FileRunChipGroup<AggregatedEditFile, AggregatedEditOp>
      headToolName={head.toolName}
      files={files}
      anyRunning={anyRunning}
      live={live}
      projectPath={projectPath}
      headerSummary={
        (anyError || totalAdds > 0 || totalDels > 0) ? (
          <>
            {anyError && <span className="text-danger">{t("chatStream.opFailed")}</span>}
            {totalAdds > 0 && <span className="text-success">+{totalAdds}</span>}
            {totalDels > 0 && <span className="text-danger">−{totalDels}</span>}
          </>
        ) : undefined
      }
      renderItemSummary={(file) =>
        (file.anyError || file.adds > 0 || file.dels > 0) ? (
          <>
            {file.anyError && <span className="text-danger">{t("chatStream.opFailed")}</span>}
            {file.adds > 0 && <span className="text-success">+{file.adds}</span>}
            {file.dels > 0 && <span className="text-danger">−{file.dels}</span>}
          </>
        ) : null
      }
      renderDrawerSummary={(file) =>
        (file.adds > 0 || file.dels > 0) ? (
          <span className="flex items-center gap-1 font-mono">
            {file.adds > 0 && <span className="text-success">+{file.adds}</span>}
            {file.dels > 0 && <span className="text-danger">−{file.dels}</span>}
          </span>
        ) : null
      }
      renderDrawerBody={(file, defaultRender) => {
        const hasAnyInlineDiff = file.ops.some(
          (op) => (op.diffPairs && op.diffPairs.length > 0) || op.writeContent !== undefined,
        );
        if (!hasAnyInlineDiff) {
          return (
            <MissingHunkFileDiff
              filePath={file.fullPath}
              beforeMap={beforeMap}
              projectPath={projectPath}
              count={file.ops.length}
              fallback={defaultRender()}
            />
          );
        }
        return defaultRender();
      }}
      renderOp={(op, idx, totalOps) => {
        const preEntry = lookupBeforeEntry(beforeMap, op.block.input ? (pathField(op.block.input) ?? "") : "");
        return (
          <div key={op.block.toolCallId} className="space-y-1">
            {totalOps > 1 && (
              <div className="flex items-center justify-between font-mono text-content-subtle [font-size:var(--chat-fs-xxs)]">
                <span>{t("chatStream.editGroup.changeIndex", { n: idx + 1 })}</span>
                <span className="flex items-center gap-1.5">
                  {op.block.status === "error" && <span className="text-danger">{t("chatStream.opFailed")}</span>}
                  {op.adds > 0 && <span className="text-success">+{op.adds}</span>}
                  {op.dels > 0 && <span className="text-danger">−{op.dels}</span>}
                </span>
              </div>
            )}
            {op.diffPairs && op.diffPairs.length > 0 ? (
              <div className="space-y-1.5">
                {op.diffPairs.map((pair, dIdx) => (
                  <GitStyleDiffBlock
                    key={dIdx}
                    filePath={preEntry?.absPath ?? pathField(op.block.input) ?? ""}
                    original={pair.oldString}
                    modified={pair.newString}
                    fallbackDiff={op.diffs?.[dIdx]}
                    fullFile={op.writeBefore !== undefined}
                    startLine={op.writeStartLine}
                    label={
                      op.writeBefore !== undefined
                        ? op.writeBefore === ""
                          ? t("chatStream.diff.newFile")
                          : t("chatStream.diff.vsPreTurn")
                        : op.diffPairs!.length > 1
                          ? t("chatStream.editGroup.changeIndex", { n: dIdx + 1 })
                          : undefined
                    }
                    onOpenInEditor={
                      dIdx === 0 && preEntry
                        ? () => void openFullDiffInIde(preEntry.absPath, preEntry.before)
                        : undefined
                    }
                  />
                ))}
              </div>
            ) : op.writeContent !== undefined ? (
              <div>
                <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">
                  {t("chatStream.diff.newFileContent")}
                </div>
                <pre className="max-h-80 overflow-auto rounded border border-edge/50 bg-surface-card p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                  {op.writeContent || t("chatStream.emptyPlaceholder")}
                </pre>
              </div>
            ) : (
              <MissingHunkFileDiff
                filePath={pathField(op.block.input) ?? ""}
                beforeMap={beforeMap}
                projectPath={projectPath}
                fallback={
                  <div>
                    <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">
                      {t("chatStream.tool.input")}
                    </div>
                    <pre className="max-h-60 overflow-auto rounded border border-edge/50 bg-surface-card p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                      {safeStringify(op.rawInput)}
                    </pre>
                  </div>
                }
              />
            )}
            {op.block.result !== undefined && (op.block.status === "error" || (op.diffs === null && op.writeContent === undefined && !preEntry)) && (
              <div>
                <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">
                  {t("chatStream.tool.result")}
                </div>
                <pre className="max-h-40 overflow-auto rounded border border-edge/50 bg-surface-card p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                  {truncateResult(op.block.result)}
                </pre>
              </div>
            )}
          </div>
        );
      }}
    />
  );
}

/** The ≥2-member group body for consecutive Read calls (split from ReadRunRow
 *  so the length-1 fast path stays hook-free). */
function ReadRunGroup({
  blocks,
  live,
  projectPath,
}: {
  blocks: ToolUseBlock[];
  live?: boolean;
  projectPath?: string | null;
}) {
  const { t } = useI18n();
  const head = blocks[0];

  const files = useMemo(
    () =>
      groupRunFiles<{ block: ToolUseBlock }>(blocks, (b) => {
        const filePath = pathField(b.input);
        return filePath === null ? null : { filePath, op: { block: b } };
      }),
    [blocks],
  );

  const anyRunning = blocks.some((b) => b.status === "running");
  const anyError = blocks.some((b) => b.status === "error");

  return (
    <FileRunChipGroup<AggregatedRunFile<{ block: ToolUseBlock }>, { block: ToolUseBlock }>
      headToolName={head.toolName}
      files={files}
      anyRunning={anyRunning}
      live={live}
      projectPath={projectPath}
      headerSummary={
        anyError ? <span className="text-danger">{t("chatStream.opFailed")}</span> : undefined
      }
      renderItemSummary={(file) =>
        file.anyError ? <span className="text-danger">{t("chatStream.opFailed")}</span> : null
      }
      renderOp={({ block: b }, idx, totalOps) => (
        <div key={b.toolCallId} className="space-y-1">
          {totalOps > 1 && (
            <div className="flex items-center justify-between font-mono text-content-subtle [font-size:var(--chat-fs-xxs)]">
              <span>{t("chatStream.readGroup.readIndex", { n: idx + 1 })}</span>
              {b.status === "error" && <span className="text-danger">{t("chatStream.opFailed")}</span>}
            </div>
          )}
          <div>
            <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">
              {t("chatStream.tool.input")}
            </div>
            <pre className="max-h-60 overflow-auto rounded border border-edge/50 bg-surface-card p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
              {safeStringify(b.input)}
            </pre>
          </div>
          {b.result !== undefined && (
            <div>
              <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">
                {t("chatStream.tool.result")}
              </div>
              <pre className="max-h-60 overflow-auto rounded border border-edge/50 bg-surface-card p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                {resultPreview(b.result)}
              </pre>
            </div>
          )}
        </div>
      )}
    />
  );
}

interface AggregatedBashItem extends RunChipItem<{ block: ToolUseBlock; rawCommand: string }> {
  fullCommand: string;
}

const sameExactKey = (a: string, b: string) => a === b;

/** The ≥2-member group body for consecutive shell commands. Collapses repeated
 *  identical commands with ×N, truncates long commands inside each chip so
 *  multiple commands stay compact on one row, and shows the full unwrapped
 *  command + per-run output inside the expandable drawer. */
function BashRunGroup({
  blocks,
  live,
}: {
  blocks: ToolUseBlock[];
  live?: boolean;
}) {
  const { t } = useI18n();
  const head = blocks[0];

  const items = useMemo(
    () =>
      groupRunChips<AggregatedBashItem, { block: ToolUseBlock; rawCommand: string }>(
        blocks,
        (b) => {
          const rawCommand = extractCommandText(b.input);
          if (rawCommand === null) return null;
          const singleLine = rawCommand.replace(/\s+/g, " ");
          const desc =
            b.input && typeof b.input === "object" && typeof (b.input as { description?: unknown }).description === "string"
              ? (b.input as { description: string }).description.trim()
              : "";
          const title = desc ? `${desc}\n$ ${rawCommand}` : rawCommand;
          return {
            key: singleLine,
            op: { block: b, rawCommand },
            init: () => ({
              key: singleLine,
              label: singleLine,
              title,
              fullCommand: rawCommand,
              ops: [],
              anyRunning: false,
              anyError: false,
            }),
          };
        },
        sameExactKey,
      ),
    [blocks],
  );

  const anyRunning = blocks.some((b) => b.status === "running");
  const anyError = blocks.some((b) => b.status === "error");

  return (
    <CollapsibleRunGroup<AggregatedBashItem, { block: ToolUseBlock; rawCommand: string }>
      headToolName={head.toolName}
      items={items}
      totalCalls={blocks.length}
      sameKey={sameExactKey}
      anyRunning={anyRunning}
      live={live}
      headerSummary={
        anyError ? <span className="text-danger">{t("chatStream.opFailed")}</span> : undefined
      }
      renderDrawerHeader={(activeCmd) =>
        activeCmd.ops.length > 1
          ? `${toolDisplayName(t, head.toolName)} · ${t("chatStream.drawer.multiCallsTitle", { n: activeCmd.ops.length })}`
          : toolDisplayName(t, head.toolName)
      }
      getCommandText={(activeCmd) => activeCmd.fullCommand}
      getCopyText={(activeCmd) => activeCmd.fullCommand}
      renderOp={({ block: b }, idx, totalOps) => {
        const output = b.result !== undefined ? resultPreview(b.result) : "";
        const hasOutput = output.trim().length > 0;
        if (totalOps === 1 && !hasOutput) return null;
        return (
          <div key={b.toolCallId} className="space-y-1">
            {totalOps > 1 && (
              <div className="flex items-center justify-between font-mono text-content-subtle [font-size:var(--chat-fs-xxs)]">
                <span>{t("chatStream.bashGroup.runIndex", { n: idx + 1 })}</span>
                {b.status === "error" && <span className="text-danger">{t("chatStream.opFailed")}</span>}
              </div>
            )}
            {hasOutput ? (
              <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all font-mono text-content-muted [font-size:var(--chat-fs-xs)]">
                {output}
              </pre>
            ) : (
              <div className="font-mono text-content-subtle [font-size:var(--chat-fs-xs)]">
                {t("chatStream.emptyPlaceholder")}
              </div>
            )}
          </div>
        );
      }}
    />
  );
}

interface AggregatedToolItem extends RunChipItem<{ block: ToolUseBlock }> {
  fullSummary: string;
}

/** The ≥2-member group body for consecutive same-type generic tool calls
 *  (Grep, Glob, WebSearch, WebFetch, ls, Skill, MCP tools, etc.). Mirrors
 *  EditRunGroup/ReadRunGroup/BashRunGroup as a single-line collapsible row. */
function ToolRunGroup({
  blocks,
  live,
}: {
  blocks: ToolUseBlock[];
  live?: boolean;
}) {
  const { t } = useI18n();
  const head = blocks[0];
  const emptyLabel = t("chatStream.emptyPlaceholder");

  const items = useMemo(
    () =>
      groupRunChips<AggregatedToolItem, { block: ToolUseBlock }>(
        blocks,
        (b) => {
          const raw = toolSummary(b.toolName, b.input).trim();
          const singleLine = raw ? raw.replace(/\s+/g, " ") : emptyLabel;
          return {
            key: singleLine,
            op: { block: b },
            init: () => ({
              key: singleLine,
              label: singleLine,
              title: raw || emptyLabel,
              fullSummary: raw || emptyLabel,
              ops: [],
              anyRunning: false,
              anyError: false,
            }),
          };
        },
        sameExactKey,
      ),
    [blocks, emptyLabel],
  );

  const anyRunning = blocks.some((b) => b.status === "running");
  const anyError = blocks.some((b) => b.status === "error");

  return (
    <CollapsibleRunGroup<AggregatedToolItem, { block: ToolUseBlock }>
      headToolName={head.toolName}
      items={items}
      totalCalls={blocks.length}
      sameKey={sameExactKey}
      anyRunning={anyRunning}
      live={live}
      headerSummary={
        anyError ? <span className="text-danger">{t("chatStream.opFailed")}</span> : undefined
      }
      renderDrawerHeader={(activeItem) => activeItem.fullSummary}
      getCopyText={(activeItem) => activeItem.fullSummary}
      renderOp={({ block: b }, idx, totalOps) => (
        <div key={b.toolCallId} className="space-y-1">
          {totalOps > 1 && (
            <div className="flex items-center justify-between font-mono text-content-subtle [font-size:var(--chat-fs-xxs)]">
              <span>{t("chatStream.toolGroup.callIndex", { n: idx + 1 })}</span>
              {b.status === "error" && <span className="text-danger">{t("chatStream.opFailed")}</span>}
            </div>
          )}
          <div>
            <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">
              {t("chatStream.tool.input")}
            </div>
            <pre className="max-h-40 overflow-auto rounded border border-edge/50 bg-surface-card p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
              {safeStringify(b.input)}
            </pre>
          </div>
          {b.result !== undefined && (
            <div>
              <div className="mb-0.5 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">
                {t("chatStream.tool.result")}
              </div>
              <pre className="max-h-60 overflow-auto rounded border border-edge/50 bg-surface-card p-2 text-content-muted [font-size:var(--chat-fs-xs)]">
                {resultPreview(b.result)}
              </pre>
            </div>
          )}
        </div>
      )}
    />
  );
}

/** Generic tool card for everything not Edit/Write (Bash, Read, Grep…). */
/** True when an ExitPlanMode tool card's error is an approval-CHANNEL failure
 *  (transport broke before the approval prompt reached this app), as opposed
 *  to a real user rejection or a model-side input error. Matched on the
 *  result text because both the CLI's own error ("Tool permission request
 *  failed: AbortError: Stream closed") and the adapter's synthesized
 *  fallback mention permission/stream failures — a user rejection through
 *  the real approval sheet says "Plan rejected by user" instead. */
function isPlanApprovalChannelFailure(block: Extract<Block, { kind: "tool_use" }>): boolean {
  if (block.toolName !== "ExitPlanMode" || block.status !== "error") return false;
  return /permission denied|permission request failed|stream closed|approval channel/i.test(
    resultPreview(block.result),
  );
}

const GenericToolCard = memo(function GenericToolCard({
  block,
  defaultOpen = false,
  live,
  projectPath,
}: {
  block: Extract<Block, { kind: "tool_use" }>;
  defaultOpen?: boolean;
  /** Live-turn flag: a running card's title carries the left→right shimmer
   *  sweep (2026-11-10: the row-leading running arc is gone; settled rows
   *  stay glyph-quiet except errors). */
  live?: boolean;
  projectPath?: string | null;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const holdFold = useFoldHold();
  const { t } = useI18n();
  // The Read tool (and any file-bearing tool routed here) shows a file_path in
  // its summary line - linkify it. Bash/Grep/Glob summaries are commands or
  // patterns, not paths, so they stay plain text.
  const summaryToolPath = extractToolFilePath(block.toolName, block.input);
  const commandText = isCommandToolName(block.toolName) ? extractCommandText(block.input) : null;
  const approvalBroken = isPlanApprovalChannelFailure(block);

  return (
    <div className={TOOL_CARD_SHELL_CLASS}>
      <button
        onClick={(e) => {
          holdFold(!open);
          toggleHoldPosition(e, setOpen);
        }}
        className={TOOL_CARD_BTN_CLASS}
      >
        <ToolIcon name={block.toolName} className="shrink-0 text-content-subtle/80" />
        <span className={cn("shrink-0 font-medium text-content-muted", block.status === "running" && !!live && "shimmer-text")}>
          {toolDisplayName(t, block.toolName)}
        </span>
        {summaryToolPath ? (
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-content-subtle transition-colors group-hover:text-content">
            <FileLink
              token={summaryToolPath}
              projectPath={projectPath}
              plain
              display={<ToolPathDisplay filePath={summaryToolPath} highlightFileName />}
            />
          </span>
        ) : (
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-content-subtle transition-colors group-hover:text-content">
            {toolSummary(block.toolName, block.input)}
          </span>
        )}
        {block.status === "error" && <span className="shrink-0 text-danger whitespace-nowrap [font-size:var(--chat-fs-xxs)]">{t("chatStream.opFailed")}</span>}
        <Chevron open={open} className="ml-auto shrink-0" />
      </button>
      {approvalBroken && (
        // Amber (not red): the turn's context is intact and the model usually
        // self-recovers by writing the plan file — the user just approves via
        // chat. Mirrors the turn-incomplete warning card's tone.
        <div className="mb-1.5 flex flex-col gap-0.5 rounded-md border border-warning/50 bg-warning/10 px-2.5 py-1.5">
          <div className="flex items-center gap-1.5 font-medium text-warning">
            <IconAlertTriangle size={13} className="shrink-0" />
            <span>{t("chatStream.planApprovalBroken.title")}</span>
          </div>
          <div className="text-content-muted">{t("chatStream.planApprovalBroken.desc")}</div>
        </div>
      )}
      {open && (() => {
        const resultText = block.result !== undefined ? resultPreview(block.result) : "";
        const hasResult = resultText.trim().length > 0;
        const showBody = !commandText || hasResult;
        return (
          <ToolDetailDrawer
            icon={<ToolIcon name={block.toolName} className="shrink-0 text-content-subtle" />}
            headerTitle={summaryToolPath ?? toolDisplayName(t, block.toolName)}
            commandText={commandText}
            copyText={commandText ?? (block.result !== undefined ? resultText : safeStringify(block.input))}
            copyLabel={commandText ? t("chatStream.drawer.copyCmd") : t("chatStream.drawer.copyContent")}
          >
            {showBody ? (
              <div className="space-y-2 px-2.5 py-2">
                {!commandText && (
                  <div>
                    <div className="mb-1 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">{t("chatStream.tool.input")}</div>
                    <pre className="max-h-60 overflow-auto rounded-md bg-surface-card/60 p-2 font-mono text-content-muted [font-size:var(--chat-fs-xs)]">
                      {safeStringify(block.input)}
                    </pre>
                  </div>
                )}
                {block.result !== undefined && (hasResult || !commandText) && (
                  <div>
                    {!commandText && (
                      <div className="mb-1 uppercase text-content-subtle [font-size:var(--chat-fs-xxs)]">{t("chatStream.tool.result")}</div>
                    )}
                    <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all font-mono text-content-muted [font-size:var(--chat-fs-xs)]">
                      {resultText}
                    </pre>
                  </div>
                )}
              </div>
            ) : null}
          </ToolDetailDrawer>
        );
      })()}
    </div>
  );
});

/** Max raw chars sliced for the collapsed 2-line thinking preview so long
 *  streaming reasoning blocks stay O(1) per frame instead of regex-flattening
 *  tens of KB at 60 Hz. */
const THINKING_PREVIEW_SLICE = 280;

/** Build a compact 2-line preview of a thinking block. While `running` is true
 *  we show the LATEST trailing slice (so the user sees live reasoning progress
 *  instead of frozen opening lines); once settled we show the opening summary. */
function buildThinkingPreview(raw: string, running: boolean): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (running && trimmed.length > THINKING_PREVIEW_SLICE) {
    let start = trimmed.length - THINKING_PREVIEW_SLICE;
    // Prefer starting on a clean line/word boundary within the first 40 chars
    // of the window so the preview doesn't begin mid-word.
    const nl = trimmed.indexOf("\n", start);
    if (nl !== -1 && nl - start < 60) {
      start = nl + 1;
    } else {
      const sp = trimmed.indexOf(" ", start);
      if (sp !== -1 && sp - start < 24) start = sp + 1;
    }
    const tail = flattenFileCitations(trimmed.slice(start)).replace(/\s+/g, " ").trim();
    return tail ? `… ${tail}` : "";
  }
  const head =
    trimmed.length > THINKING_PREVIEW_SLICE
      ? trimmed.slice(0, THINKING_PREVIEW_SLICE)
      : trimmed;
  return flattenFileCitations(head).replace(/\s+/g, " ").trim();
}

/** 方案 B「极简社论」思考块：标题 + 1~2 行柔和摘要预览，点击展开完整推理段落。 */
const Collapsible = memo(function Collapsible({
  label,
  hint,
  defaultOpen = false,
  running = false,
  children,
}: {
  label: string;
  hint: string;
  defaultOpen?: boolean;
  running?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const holdFold = useFoldHold();
  const rawBody = typeof children === "string" ? children : "";
  // Only flatten the full body when actually expanded; collapsed mode slices
  // a bounded O(1) window (latest tail while streaming, head once settled).
  const fullText = useMemo(() => {
    if (!open) return "";
    const trimmed = rawBody.trim();
    return trimmed ? flattenFileCitations(trimmed) : hint;
  }, [open, rawBody, hint]);
  const preview = useMemo(() => {
    if (open) return "";
    return buildThinkingPreview(rawBody, running) || hint;
  }, [open, rawBody, running, hint]);
  const previewBoxRef = useRef<HTMLSpanElement>(null);

  // 折叠态高度在 1~2 行间自适应（min-h-[1.6em] + max-h-[3.2em]，行高 leading-[1.6]）：
  // 一行思考不再预留第二行空白；流式阶段贴底滚动展示最新两行，收尾后回到顶部并由内层
  // line-clamp-2 截断。代价是预览从 1 行长到 2 行时高度变化一次（与正文流式换行同性质）。
  useLayoutEffect(() => {
    const el = previewBoxRef.current;
    if (!el || open) return;
    el.scrollTop = running ? Math.max(0, el.scrollHeight - el.clientHeight) : 0;
  }, [open, running, preview]);

  useEffect(() => {
    const el = previewBoxRef.current;
    if (!el || open || !running || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, running]);

  return (
    <div className="px-2 py-1 [font-size:var(--chat-fs-sm)]">
      <button
        type="button"
        onClick={(e) => {
          holdFold(!open);
          toggleHoldPosition(e, setOpen);
        }}
        className="group inline-flex items-center gap-1.5 text-left text-[12px] font-medium text-content-muted transition-colors hover:text-content"
      >
        <IconBrain size={13} className="shrink-0 text-content-subtle/85" />
        <span className={cn("whitespace-nowrap", running && "shimmer-text")}>{label}</span>
        <Chevron open={open} className="opacity-65 group-hover:opacity-100" />
      </button>
      {open ? (
        <div className="mt-1 max-h-80 overflow-y-auto whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-content-muted">
          {fullText}
        </div>
      ) : (
        <button
          type="button"
          onClick={(e) => {
            holdFold(true);
            toggleHoldPosition(e, setOpen);
          }}
          className="mt-0.5 block w-full text-left text-[12.5px] leading-[1.6] text-content-subtle transition-colors hover:text-content-muted"
        >
          <span
            ref={previewBoxRef}
            className="block min-h-[1.6em] max-h-[3.2em] w-full overflow-hidden"
          >
            <span
              className={cn(
                "w-full break-words",
                running ? "block" : "line-clamp-2",
              )}
            >
              {preview}
            </span>
          </span>
        </button>
      )}
    </div>
  );
});

/* ──────────────────────────── helpers ──────────────────────────── */

function summarize(text: string): string {
  const t = text.trim();
  return t.length > 60 ? t.slice(0, 60) + "…" : t;
}

/** Format a wall-clock ms timestamp as HH:MM:SS (local time). Mirrors the
 *  same-named helper in ChatPane — duplicated here so TurnPanel is
 *  self-contained (ChatPane will stop rendering TurnStatRow above the
 *  panel, so the formatting ownership moves into the panel header). */
function fmtClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Format a duration (ms) compactly: <1s → "<1s", <60s → "12.3s",
 *  <60m → "1m 23s", else → "1h 05m". Mirrors ChatPane's helper. */
function fmtDuration(ms: number): string {
  if (ms < 1000) return "<1s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${h}h ${String(mm).padStart(2, "0")}m`;
}

/** Resolve a left-glyph icon for a tool-use block by its name. Unknown names
 *  (incl. MCP `mcp__*` tools) fall back to the generic robot (`IconRobot`).
 *
 *  Mapping rationale:
 *   - Read / Glob   -> file-search (looking up files by path or pattern)
 *   - Write         -> file-plus  (creating / overwriting a file)
 *   - Edit          -> replace    (string-replace edit)
 *   - MultiEdit     -> replace    (batched string-replace edits)
 *   - NotebookEdit  -> notebook   (Jupyter notebook edit)
 *   - Bash / shell  -> terminal   (command shell)
 *   - Grep          -> search     (content search)
 *   - TodoWrite et al -> list-check (task list)
 *   - Task          -> robot      (subagent spawn)
 *   - WebSearch     -> world-search
 *   - WebFetch      -> world      (fetch a URL)
 *   - AskUserQuestion -> help-circle
 *   - Enter/ExitPlanMode -> clipboard (matches the plan card glyph)
 *   - default       -> robot      (generic agent) */
const TOOL_ICON_MAP: Record<string, ComponentType<{ size?: number; className?: string }>> = {
  Read: IconFileSearch,
  Glob: IconFileSearch,
  Write: IconFilePlus,
  Edit: IconEdit,
  MultiEdit: IconEdit,
  NotebookEdit: IconNotebook,
  Bash: IconTerminal,
  PowerShell: IconTerminal,
  Grep: IconSearch,
  TodoWrite: IconListCheck,
  TaskCreate: IconListCheck,
  TaskUpdate: IconListCheck,
  Task: PiRobot,
  task: PiRobot,
  WebSearch: IconWorldSearch,
  WebFetch: IconWorldWww,
  AskUserQuestion: IconHelpCircle,
  EnterPlanMode: IconClipboard,
  ExitPlanMode: IconClipboard,
  thinking: IconBrain,
  // Pi (lowercase) aliases — Pi's tool names are lowercase (read/grep/bash/…);
  // map them to the same glyphs as their Claude equivalents so pi tool cards
  // get semantic icons instead of falling back to the generic tools glyph.
  read: IconFileSearch,
  find: IconFileSearch, // Pi's glob equivalent
  ls: IconFileSearch,
  bash: IconTerminal,
  grep: IconSearch,
  edit: IconEdit,
  write: IconFilePlus,
};

/** The left-side glyph of an action card. Sized 13 to sit between the 12px
 *  status icon and the label without dominating the row. Exported so the
 *  current-operation ticker (CurrentOpTicker) can reuse the same
 *  icon mapping instead of duplicating it. */
export function ToolIcon({ name, className }: { name: string; className?: string }) {
  const Icon = TOOL_ICON_MAP[name] ?? IconRobot;
  return <Icon size={13} className={cn("shrink-0", className)} />;
}

/** A one-line hint for common tools (Read/Edit/Bash etc.) shown on the card header.
 *  Exported for reuse by the floating "current operation" card. */
export function toolSummary(name: string, input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const obj = input as Record<string, unknown>;
  switch (name) {
    case "Read":
    case "read":
    case "Write":
    case "write":
    case "Edit":
    case "edit": {
      const raw = String(obj.file_path ?? obj.path ?? obj.filePath ?? "");
      return raw ? formatPathWithMaxDirsText(raw) : "";
    }
    case "Bash":
    case "PowerShell":
      return String(obj.command ?? obj.description ?? "");
    case "Glob":
    case "find":
      return String(obj.pattern ?? obj.path ?? "");
    case "Grep":
    case "grep":
      return String(obj.pattern ?? "");
    case "WebSearch":
      return String(obj.query ?? "");
    case "WebFetch":
      return String(obj.url ?? "");
    case "TodoWrite":
      return "todos";
    case "Task":
    case "task": {
      const desc =
        typeof obj.description === "string"
          ? obj.description
          : typeof obj.prompt === "string"
          ? obj.prompt.slice(0, 60)
          : "";
      const type = typeof obj.subagent_type === "string" ? ` [${obj.subagent_type}]` : "";
      return desc ? `${desc}${type}` : "";
    }
    case "AskUserQuestion": {
      // input is { questions: [{ header, question, multiSelect, options }] }
      // (or a { item: [...] } wrapper). Show the first question's text so the
      // collapsed card reads as an actual question, not "[object Object]".
      const raw = (obj.questions ?? obj.item) as unknown;
      const first = Array.isArray(raw) ? raw[0] : null;
      if (first && typeof first === "object") {
        const q = (first as Record<string, unknown>).question;
        if (typeof q === "string") return q;
      }
      return "";
    }
    // Pi (lowercase) tool names. read/write/edit/find/grep share the cases
    // above; ls is Pi-only.
    case "bash":
      return String(obj.command ?? obj.description ?? "");
    case "ls":
      return String(obj.path ?? "");
    default:
      return Object.values(obj).slice(0, 1).map(String).join("").slice(0, 60);
  }
}

function safeStringify(v: unknown): string {
  try {
    return typeof v === "string" ? v : JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/** Locale-aware text for module-level helper functions (no hook access).
 *  Reads the current locale at call time — these helpers run during render of
 *  components subscribed via useI18n, so a locale flip re-renders them with
 *  fresh strings. */
function tr(key: MessageId): string {
  return translate(useSessionStore.getState().locale, key);
}

function truncateResult(v: unknown): string {
  const s = safeStringify(v);
  return s.length > 2000 ? s.slice(0, 2000) + "\n…" + tr("chatStream.truncatedSuffix") : s;
}

/**
 * Like truncateResult, but strips image content blocks (which carry raw base64
 * that would flood the card as thousands of chars of JSON). When a screenshot
 * was captured, the image itself renders as an inline `kind:"image"` block next
 * to the card; here we only need a short textual stand-in so the Result panel
 * stays readable. Handles both MCP (`{type:"image",data,mimeType}`) and
 * Anthropic (`{type:"image",source:{...}}`) image shapes.
 */
function isImageBlock(b: unknown): boolean {
  return !!b && typeof b === "object" && (b as { type?: string }).type === "image";
}
function resultPreview(v: unknown): string {
  // Normalize: Pi forwards the AgentToolResult wrapper { content: [...], details }
  // as the tool result; unwrap to the content array so the image-stripping below
  // works uniformly for both Pi and Claude.
  const blocks = Array.isArray(v)
    ? v
    : v && typeof v === "object" && Array.isArray((v as { content?: unknown }).content)
      ? (v as { content: unknown[] }).content
      : null;
  if (blocks) {
    const filtered = blocks.filter((b) => !isImageBlock(b));
    if (filtered.length !== blocks.length) {
      // Had at least one image — render the remaining text blocks, plus a
      // marker so the user knows a screenshot was elided (rendered above).
      const texts = filtered
        .filter((b) => b && typeof b === "object" && (b as { type?: string }).type === "text")
        .map((b) => (b as { text?: string }).text ?? "");
      return texts.length > 0 ? truncateResult(texts.join("\n")) + "\n" + tr("chatStream.imageRenderedAbove") : tr("chatStream.imageRenderedAbove");
    }
    // No image: stringify the (possibly unwrapped) content array for display.
    return truncateResult(blocks);
  }
  return truncateResult(v);
}

/* ─── type guards & input normalizers ───
 * Edit and Write have well-known input shapes from Claude Agent SDK and
 * OpenCode/Pi SDK. We normalize their shapes here so EditToolCard / WriteToolCard
 * can render structured diffs and content previews instead of falling back to raw JSON. */

interface EditHunk {
  oldString: string;
  newString: string;
}

interface NormalizedEditInput {
  filePath: string;
  hunks: EditHunk[];
}

interface NormalizedWriteInput {
  filePath: string;
  content: string;
}

function extractEditHunk(raw: unknown): EditHunk | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const oldString =
    typeof o.old_string === "string" ? o.old_string :
    typeof o.oldString === "string" ? o.oldString :
    typeof o.oldText === "string" ? o.oldText :
    typeof o.old_str === "string" ? o.old_str :
    typeof o.TargetContent === "string" ? o.TargetContent : null;
  const newString =
    typeof o.new_string === "string" ? o.new_string :
    typeof o.newString === "string" ? o.newString :
    typeof o.newText === "string" ? o.newText :
    typeof o.new_str === "string" ? o.new_str :
    typeof o.ReplacementContent === "string" ? o.ReplacementContent : null;
  if (oldString !== null && newString !== null) {
    return { oldString, newString };
  }
  return null;
}

function getNormalizedEditInput(i: unknown): NormalizedEditInput | null {
  if (!i || typeof i !== "object") return null;
  const o = i as Record<string, unknown>;
  const filePath = pathField(o);
  if (!filePath) return null;
  if (Array.isArray(o.edits)) {
    const hunks: EditHunk[] = [];
    for (const item of o.edits) {
      const h = extractEditHunk(item);
      if (h) hunks.push(h);
    }
    if (hunks.length > 0) return { filePath, hunks };
  }
  const single = extractEditHunk(o);
  if (single) return { filePath, hunks: [single] };
  return null;
}

function getNormalizedWriteInput(i: unknown): NormalizedWriteInput | null {
  if (!i || typeof i !== "object") return null;
  const o = i as Record<string, unknown>;
  const filePath = pathField(o);
  const content =
    typeof o.content === "string" ? o.content :
    typeof o.contents === "string" ? o.contents :
    typeof o.text === "string" ? o.text : null;
  if (filePath && content !== null) {
    return { filePath, content };
  }
  return null;
}

/** Pull a single-file path out of a tool input, accepting Claude's `file_path`,
 *  OpenCode's `path`/`filePath`, or Pi's `path`. Used by extractToolFilePath to
 *  decide whether the card's summary line should render as a clickable file link. */
function pathField(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const o = input as Record<string, unknown>;
  if (typeof o.file_path === "string") return o.file_path;
  if (typeof o.path === "string") return o.path;
  if (typeof o.filePath === "string") return o.filePath;
  return null;
}

/** Extract a `file_path` from a tool's input when the tool is one that
 *  operates on a single file (Read / Write / Edit). Returns null for tools
 *  whose summary is not a path (Bash, Grep, Glob, etc.) so GenericToolCard
 *  renders their plain-text summary instead of a link. Accepts both Claude
 *  (capitalized) and OpenCode/Pi (lowercase) tool names. */
function extractToolFilePath(toolName: string, input: unknown): string | null {
  const normEdit = getNormalizedEditInput(input);
  if (isEditToolName(toolName)) return normEdit?.filePath ?? pathField(input);
  const normWrite = getNormalizedWriteInput(input);
  if (isWriteToolName(toolName)) return normWrite?.filePath ?? pathField(input);
  if (toolName === "Read" || toolName === "read") return pathField(input);
  if (toolName === "find" || toolName === "Glob") return pathField(input);
  return null;
}
