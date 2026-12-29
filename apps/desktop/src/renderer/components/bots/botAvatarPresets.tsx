/**
 * Bundled cute role mascot avatar presets (256x256 WebP).
 *
 * Previews render directly from Vite asset URLs to keep memory light; choosing a
 * preset converts the WebP asset to a base64 `data:image/webp;base64,...` URL so
 * it satisfies `BotAvatarSchema.imageUrl` and persists cleanly in SQLite.
 */
import productManagerUrl from "@renderer/assets/bot-avatars/product-manager.webp";
import fullstackDevUrl from "@renderer/assets/bot-avatars/fullstack-dev.webp";
import prReviewerUrl from "@renderer/assets/bot-avatars/pr-reviewer.webp";
import bugHunterUrl from "@renderer/assets/bot-avatars/bug-hunter.webp";
import dailyOpsUrl from "@renderer/assets/bot-avatars/daily-ops.webp";
import uiuxDesignerUrl from "@renderer/assets/bot-avatars/uiux-designer.webp";
import architectUrl from "@renderer/assets/bot-avatars/architect.webp";
import qaTesterUrl from "@renderer/assets/bot-avatars/qa-tester.webp";
import devopsSreUrl from "@renderer/assets/bot-avatars/devops-sre.webp";
import dataAnalystUrl from "@renderer/assets/bot-avatars/data-analyst.webp";
import xiaohongshuOpsUrl from "@renderer/assets/bot-avatars/xiaohongshu-ops.webp";
import xOpsUrl from "@renderer/assets/bot-avatars/x-ops.webp";
import { cn } from "@renderer/lib/cn.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";

export interface BotAvatarPreset {
  readonly id: string;
  readonly labelKey: MessageId;
  /** Accent glow color matched to each mascot's pastel backdrop. */
  readonly color: string;
  readonly url: string;
}

export const BOT_AVATAR_PRESETS: readonly BotAvatarPreset[] = [
  { id: "product-manager", labelKey: "bots.avatar.preset.product-manager", color: "#2563eb", url: productManagerUrl },
  { id: "fullstack-dev", labelKey: "bots.avatar.preset.fullstack-dev", color: "#6d28d9", url: fullstackDevUrl },
  { id: "pr-reviewer", labelKey: "bots.avatar.preset.pr-reviewer", color: "#10b981", url: prReviewerUrl },
  { id: "bug-hunter", labelKey: "bots.avatar.preset.bug-hunter", color: "#15803d", url: bugHunterUrl },
  { id: "daily-ops", labelKey: "bots.avatar.preset.daily-ops", color: "#0ea5e9", url: dailyOpsUrl },
  { id: "uiux-designer", labelKey: "bots.avatar.preset.uiux-designer", color: "#db2777", url: uiuxDesignerUrl },
  { id: "architect", labelKey: "bots.avatar.preset.architect", color: "#4c1d95", url: architectUrl },
  { id: "qa-tester", labelKey: "bots.avatar.preset.qa-tester", color: "#0f766e", url: qaTesterUrl },
  { id: "devops-sre", labelKey: "bots.avatar.preset.devops-sre", color: "#ea580c", url: devopsSreUrl },
  { id: "data-analyst", labelKey: "bots.avatar.preset.data-analyst", color: "#0891b2", url: dataAnalystUrl },
  { id: "xiaohongshu-ops", labelKey: "bots.avatar.preset.xiaohongshu-ops", color: "#f43f5e", url: xiaohongshuOpsUrl },
  { id: "x-ops", labelKey: "bots.avatar.preset.x-ops", color: "#334155", url: xOpsUrl },
] as const;

const dataUrlCache = new Map<string, string>();

/** Convert a bundled preset WebP asset URL into a base64 data URL accepted by `BotAvatarSchema`. */
export async function presetAvatarToDataUrl(preset: BotAvatarPreset): Promise<string> {
  const cached = dataUrlCache.get(preset.id);
  if (cached) return cached;

  const res = await fetch(preset.url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Unexpected FileReader result"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read preset image"));
    reader.readAsDataURL(blob);
  });

  if (!/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
    throw new Error("Invalid preset image format");
  }
  if (dataUrl.length >= 380_000) {
    throw new Error("Preset image exceeds size limit");
  }
  dataUrlCache.set(preset.id, dataUrl);
  return dataUrl;
}

export function BotAvatarPresetGrid({
  selectedPresetId,
  loadingPresetId,
  onSelect,
  columns = 4,
}: {
  selectedPresetId: string | null;
  loadingPresetId?: string | null;
  onSelect: (preset: BotAvatarPreset) => void;
  columns?: 4 | 6;
}) {
  const { t } = useI18n();
  return (
    <div
      className={cn(
        "grid gap-1.5",
        columns === 6 ? "grid-cols-6" : "grid-cols-4",
      )}
    >
      {BOT_AVATAR_PRESETS.map((preset) => {
        const label = t(preset.labelKey);
        const selected = selectedPresetId === preset.id;
        const loading = loadingPresetId === preset.id;
        return (
          <button
            key={preset.id}
            type="button"
            title={label}
            aria-label={label}
            aria-pressed={selected}
            disabled={loading}
            onClick={() => onSelect(preset)}
            className={cn(
              "group relative aspect-square w-full overflow-hidden rounded-[10px] border bg-surface transition-all",
              selected
                ? "border-accent ring-2 ring-accent/45 ring-offset-1 ring-offset-surface"
                : "border-edge/55 hover:scale-[1.04] hover:border-accent/60",
              loading && "opacity-60",
            )}
          >
            <img
              src={preset.url}
              alt={label}
              draggable={false}
              loading="lazy"
              className="h-full w-full object-cover"
            />
          </button>
        );
      })}
    </div>
  );
}
