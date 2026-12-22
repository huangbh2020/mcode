import { useSessionStore, EMPTY_USAGE } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { isElectron } from "@renderer/lib/platform.js";
import { cn } from "@renderer/lib/cn.js";
import { IconChartBar, IconSparkles } from "@renderer/lib/icons.js";
import { ModelDropdown } from "./ModelDropdown.js";
import { PermissionChip } from "./EffortPermissionControl.js";
import { ContextRing } from "./ContextRing.js";
import { AttachMenuButton } from "./AttachMenuButton.js";

/** Temporarily hidden in the composer UI; flip to true to restore. */
const SHOW_ORCH_COMPOSER_TOGGLE: boolean = false;

/**
 * In-composer session-config controls — the mini pill (prototypes/
 * composer-redesign.html 方案 B, single-pill revision). One implementation,
 * two presentations:
 *
 * - layout="pill" (default): the ONLY inline presentation, rendered at every
 *   composer width. One bordered container whose segments are, in order:
 *   attach "+" → model+effort (ONE merged segment — the popup pairs the
 *   model list with the thinking slider, so picking either never costs a
 *   second click) → permission → context ring. Every segment is its own
 *   trigger opening the very same menus/popovers as before, so "which
 *   model / level / permission" stays readable AND directly clickable no
 *   matter how narrow the card gets; the + and the ring persist through
 *   every tier (the user-facing requirement). `compact` (tier 1, see
 *   useComposerRowFit) collapses the segment labels through animatable grid
 *   shells (`.composer-lblwrap`) — icons + permission color remain; the
 *   ring's % number collapses the same way, the ring itself stays. The
 *   thinking level lives INSIDE the model segment now (effort no longer has
 *   a pill segment of its own).
 *
 * - layout="row": the vertical settings list hosted inside the collapsed
 *   hosts' toggle popup ({@link ComposerToolbarToggle} — side-chat panel /
 *   phone shell). Each control becomes a full-width labelled row — field
 *   name on the left, current value on the right — so the whole next-turn
 *   config is scannable at a glance without opening any dropdown, and hit
 *   targets span the panel width. The merged model row reads
 *   "model · level"; its popup carries both surfaces. The dropdowns fly out
 *   to the RIGHT of their row (cascading, like a context menu) so the list
 *   itself stays visible while choosing; on phone-class viewports — where
 *   panel + menu can't sit side by side — they open upward instead (see
 *   useNarrowViewport). The ContextRing closes the list as a read-only
 *   status row behind a top border — it indicates, it doesn't select.
 *
 * NOTE: the SDK picker ({@link ProviderDropdown}) is deliberately NOT part
 * of the pill — it lives directly to the left of the send button in
 * ChatPane, so it stays visible (and locked per-session) regardless of the
 * pill's compactness.
 */
export function ComposerToolbar({
  sessionId,
  layout = "pill",
  compact = false,
  keepModelLabel = false,
  hideModelEffort = false,
  attachDisabled = false,
  onPickFiles,
  onPickImages,
  onPickVideos,
  onPickLocalFiles,
  onPickSessions,
  onSlashCommand,
}: {
  sessionId: string;
  /** Presentation: inline mini pill ("pill") vs vertical settings list
   *  ("row"). */
  layout?: "pill" | "row";
  /** Pill only: collapse secondary segment labels to icons. */
  compact?: boolean;
  /** Pill only: keep the model label visible even when `compact` collapses
   *  the other segments (tier 1 on desktop & mobile composer). */
  keepModelLabel?: boolean;
  /** Pill only: when `keepModelLabel` is active and width is tight, fold the
   *  effort suffix first so the model name stays readable. */
  hideModelEffort?: boolean;
  /** Pill only: forwarded to the attach segment's disabled state (input is
   *  blocked while an approval / question prompt owns the composer). */
  attachDisabled?: boolean;
  /** Pill only: attach-segment actions (same callbacks the standalone
   *  AttachMenuButton took in ChatPane). */
  onPickFiles?: () => void;
  onPickImages?: () => void;
  onPickVideos?: () => void;
  onPickLocalFiles?: () => void;
  onPickSessions?: () => void;
  onSlashCommand?: () => void;
}) {
  const { t } = useI18n();
  // Context-window snapshot for THIS pane's session. Drives the ring segment
  // (pill) / status row (row layout). Undefined until the first
  // token-usage.updated event arrives (or a persisted snapshot is hydrated
  // from the session row). Reading the pane's own sessionId (not the global
  // activeSessionId) means a backgrounded tab's toolbar no longer
  // re-renders when the foreground tab changes — each toolbar tracks its own
  // session.
  const contextSnapshot = useSessionStore((s) => s.contextSnapshotBySession[sessionId]);
  // Per-session finalized-turn usage records, feeding the ring's history view.
  // `?? EMPTY_USAGE` keeps the selector's return stable across renders (a
  // bare `?? []` would create a new array each time and trip re-renders).
  const usageHistory = useSessionStore((s) => s.usageHistoryBySession[sessionId] ?? EMPTY_USAGE);
  // Pill only: which segments render (a provider may declare no permission
  // modes — dividers must not dangle around an absent segment). Effort has
  // no segment of its own anymore: it's merged into the model segment.
  const providerId = useSessionStore((s) => s.providerId);
  const providers = useSessionStore((s) => s.providers);
  const caps = providers.find((p) => p.id === providerId)?.capabilities;
  const hasPerm = (caps?.permissionModes?.length ?? 0) > 0;
  const orchAuto = useSessionStore((s) => !!s.orchAutoBySession[sessionId]);
  const setOrchAuto = useSessionStore((s) => s.setOrchAuto);
  const supportsOrchPlanning = caps ? Boolean(caps.supportsOrchestrationPlanning) : true;
  const orchActive = orchAuto && supportsOrchPlanning;

  if (layout === "row") {
    return (
      <div className="flex w-72 flex-col items-stretch gap-0.5">
        <ModelDropdown layout="row" sessionId={sessionId} />
        <PermissionChip layout="row" />
        {SHOW_ORCH_COMPOSER_TOGGLE && isElectron && (
          <button
            type="button"
            disabled={!supportsOrchPlanning}
            onClick={() => setOrchAuto(sessionId, !orchAuto)}
            title={supportsOrchPlanning ? t("orch.composer.autoOn") : t("orch.composer.autoUnsupported")}
            className={cn(
              "flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-[13px] font-medium transition-colors",
              !supportsOrchPlanning
                ? "cursor-not-allowed text-content-subtle opacity-50"
                : orchActive
                  ? "bg-accent/12 text-accent"
                  : "text-content-muted hover:bg-surface-hover hover:text-content",
            )}
          >
            <span className="flex items-center gap-2">
              <IconSparkles size={14} className="shrink-0 opacity-80" />
              {t("orch.composer.auto")}
            </span>
            <span className="text-[11px]">{orchActive ? "ON" : "OFF"}</span>
          </button>
        )}
        {contextSnapshot && (
          <div className="mt-1 flex items-center justify-between gap-2 border-t border-edge/60 px-2.5 pt-2">
            <span className="flex items-center gap-2 text-[13px] font-medium text-content-muted">
              <IconChartBar size={14} className="shrink-0 opacity-80" />
              {t("chat.context.rowLabel")}
            </span>
            <ContextRing snapshot={contextSnapshot} history={usageHistory} />
          </div>
        )}
      </div>
    );
  }

  // The mini pill: attach → model(+effort) → permission → orch → ring
  const hasAttach = !!onPickFiles && !!onPickImages && !!onSlashCommand;
  return (
    <div
      className="composer-minipill"
      data-compact={compact ? "1" : "0"}
      data-keep-model-label={keepModelLabel ? "1" : undefined}
    >
      {hasAttach && (
        <>
          <AttachMenuButton
            segment
            disabled={attachDisabled}
            onPickFiles={onPickFiles}
            onPickImages={onPickImages}
            onPickVideos={onPickVideos}
            onPickLocalFiles={onPickLocalFiles}
            onPickSessions={onPickSessions}
            onSlashCommand={onSlashCommand}
          />
          <span className="composer-minipill-mid" aria-hidden />
        </>
      )}
      <ModelDropdown
        layout="pill"
        sessionId={sessionId}
        keepLabel={keepModelLabel}
        hideEffort={hideModelEffort}
      />
      {hasPerm && (
        <>
          <span className="composer-minipill-mid" aria-hidden />
          <PermissionChip layout="pill" />
        </>
      )}
      {SHOW_ORCH_COMPOSER_TOGGLE && isElectron && (
        <>
          <span className="composer-minipill-mid" aria-hidden />
          <button
            type="button"
            className="composer-minipill-seg"
            data-active={orchActive ? "1" : undefined}
            aria-pressed={orchActive}
            disabled={!supportsOrchPlanning}
            onClick={() => setOrchAuto(sessionId, !orchAuto)}
            title={supportsOrchPlanning ? t("orch.composer.autoOn") : t("orch.composer.autoUnsupported")}
          >
            <IconSparkles size={13} className="shrink-0" />
            <span className="composer-lblwrap">
              <span>{t("orch.composer.auto")}</span>
            </span>
          </button>
        </>
      )}
      {contextSnapshot && (
        <>
          <span className="composer-minipill-mid" aria-hidden />
          <span className="composer-minipill-ringseg">
            <ContextRing snapshot={contextSnapshot} history={usageHistory} />
          </span>
        </>
      )}
    </div>
  );
}
