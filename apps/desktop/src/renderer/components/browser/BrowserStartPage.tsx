import { useCallback, useEffect, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import {
  IconRefresh,
  IconStar,
  IconClock,
  IconTrash,
  IconTerminal2,
  IconWorld,
} from "@renderer/lib/icons.js";
import type {
  BrowserBookmarkEntry,
  BrowserHistoryEntry,
  BrowserLocalServerInfo,
} from "@contracts/ipc";
import { useI18n } from "@renderer/lib/i18n/index.js";

function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "") || url;
  } catch {
    return url;
  }
}

function SiteBadge({ url }: { url: string }) {
  const host = hostOf(url);
  const letter = (host.match(/[a-z0-9]/i)?.[0] ?? "?").toUpperCase();
  let hash = 0;
  for (let i = 0; i < host.length; i++) hash = (hash * 31 + host.charCodeAt(i)) | 0;
  return (
    <span
      aria-hidden
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[11px] font-bold text-white"
      style={{ background: `hsl(${Math.abs(hash) % 360} 42% 42%)` }}
    >
      {letter}
    </span>
  );
}

export interface BrowserStartPageProps {
  bookmarks: BrowserBookmarkEntry[];
  history: BrowserHistoryEntry[];
  onNavigate: (url: string) => void;
  onRemoveBookmark: (url: string) => void;
}

/** Crisp native-DOM Start Page rendered when a tab is on a blank URL
 *  (WebContentsView stays hidden, so there is zero white flash and instant
 *  rendering). Offers live local dev-server discovery, bookmarks, and recent
 *  history. */
export function BrowserStartPage({
  bookmarks,
  history,
  onNavigate,
  onRemoveBookmark,
}: BrowserStartPageProps) {
  const { t } = useI18n();
  const [servers, setServers] = useState<BrowserLocalServerInfo[]>([]);
  const [scanning, setScanning] = useState(false);

  const scan = useCallback(() => {
    setScanning(true);
    void api.browser
      .detectLocalServers()
      .then((res) => {
        setServers(res?.servers ?? []);
      })
      .catch(() => {
        setServers([]);
      })
      .finally(() => setScanning(false));
  }, []);

  useEffect(() => {
    scan();
  }, [scan]);

  const recent = history.slice(0, 8);

  return (
    <div className="flex h-full w-full flex-col overflow-y-auto bg-surface px-4 py-6 text-content">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-5">
        {/* Header */}
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-content">
            <IconWorld size={16} className="text-accent" />
            <span>{t("browser.startTitle")}</span>
          </div>
          <p className="text-xs text-content-muted">{t("browser.startSubtitle")}</p>
        </div>

        {/* Local Dev Servers */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-content-muted">
              <IconTerminal2 size={13} />
              <span>{t("browser.localServers")}</span>
            </div>
            <button
              type="button"
              onClick={scan}
              disabled={scanning}
              title={t("browser.localServersRefresh")}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-content-subtle transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-50"
            >
              <IconRefresh size={12} className={cn(scanning && "animate-spin")} />
            </button>
          </div>
          {servers.length === 0 ? (
            <div className="rounded-lg border border-dashed border-edge px-3 py-2.5 text-xs text-content-subtle">
              {t("browser.localServersEmpty")}
            </div>
          ) : (
            <div className="flex flex-wrap gap-2">
              {servers.map((srv) => (
                <button
                  key={srv.port}
                  type="button"
                  onClick={() => onNavigate(srv.url)}
                  className="flex items-center gap-2 rounded-lg border border-edge bg-surface-muted/60 px-3 py-1.5 text-xs font-medium text-content transition-colors hover:border-accent/50 hover:bg-surface-hover"
                >
                  <span className="h-2 w-2 rounded-full bg-emerald-500" />
                  <span className="font-mono">localhost:{srv.port}</span>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Bookmarks */}
        <section className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-content-muted">
            <IconStar size={13} />
            <span>{t("browser.bookmarks")}</span>
          </div>
          {bookmarks.length === 0 ? (
            <div className="rounded-lg border border-dashed border-edge px-3 py-2.5 text-xs text-content-subtle">
              {t("browser.bookmarkEmpty")}
            </div>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-2">
              {bookmarks.slice(0, 12).map((b) => (
                <div
                  key={b.url}
                  onClick={() => onNavigate(b.url)}
                  title={b.url}
                  className="group flex cursor-pointer items-center gap-2 rounded-lg border border-edge bg-surface-muted/50 px-2.5 py-2 transition-colors hover:border-accent/40 hover:bg-surface-hover"
                >
                  <SiteBadge url={b.url} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium text-content">
                      {b.title || hostOf(b.url)}
                    </div>
                    <div className="truncate text-[10px] text-content-subtle">
                      {hostOf(b.url)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemoveBookmark(b.url);
                    }}
                    title={t("browser.removeBookmark")}
                    className="hidden shrink-0 rounded p-1 text-content-subtle hover:bg-surface hover:text-danger group-hover:flex"
                  >
                    <IconTrash size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Recent History */}
        {recent.length > 0 && (
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-content-muted">
              <IconClock size={13} />
              <span>{t("browser.recentVisits")}</span>
            </div>
            <div className="flex flex-col divide-y divide-edge/50 overflow-hidden rounded-lg border border-edge bg-surface-muted/30">
              {recent.map((entry) => (
                <button
                  key={entry.url}
                  type="button"
                  onClick={() => onNavigate(entry.url)}
                  title={entry.url}
                  className="flex items-center gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-surface-hover"
                >
                  <SiteBadge url={entry.url} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs text-content">
                      {entry.title || hostOf(entry.url)}
                    </div>
                    <div className="truncate text-[10px] text-content-subtle">{entry.url}</div>
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
