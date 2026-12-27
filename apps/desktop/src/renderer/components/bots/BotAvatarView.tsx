/**
 * Shared Bot avatar rendering, glyph catalog, color palette, and client-side
 * image cropper used consistently across the sidebar tree, Scheme C contact
 * header, welcome card, peer delegation card, create modal, and detail dialog.
 *
 * Design contract:
 * - Uniform squircle shape across all sizes (never overwrites a custom image
 *   with a spinner/lock — live state sits in the bottom-right corner badge).
 * - Uploaded local images are center-cropped to a compact 256x256 WebP/PNG
 *   data URL so they persist cleanly inside `bots.avatar` without bloating SQLite.
 */
import type { BotAvatar } from "@contracts/bot";
import { cn } from "@renderer/lib/cn.js";
import {
  IconBug,
  IconChartBar,
  IconClipboard,
  IconCode,
  IconGitPullRequest,
  IconLoader2,
  IconLock,
  IconRobot,
  IconShield,
  IconSpeakerphone,
  IconSparkles,
  IconTerminal2,
} from "@renderer/lib/icons.js";

export const BOT_COLOR_PRESETS = [
  "#6366f1",
  "#0ea5e9",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#8b5cf6",
  "#f43f5e",
  "#14b8a6",
] as const;

export const BOT_ICON_CHOICES = [
  "robot",
  "code",
  "git-pull-request",
  "bug",
  "clipboard",
  "sparkles",
  "terminal",
  "chart",
  "megaphone",
  "shield",
] as const;

export function renderBotGlyph(icon: string, size = 14) {
  switch (icon) {
    case "code":
      return <IconCode size={size} className="shrink-0" />;
    case "git-pull-request":
      return <IconGitPullRequest size={size} className="shrink-0" />;
    case "clipboard":
      return <IconClipboard size={size} className="shrink-0" />;
    case "bug":
      return <IconBug size={size} className="shrink-0" />;
    case "sparkles":
      return <IconSparkles size={size} className="shrink-0" />;
    case "terminal":
      return <IconTerminal2 size={size} className="shrink-0" />;
    case "chart":
      return <IconChartBar size={size} className="shrink-0" />;
    case "megaphone":
      return <IconSpeakerphone size={size} className="shrink-0" />;
    case "shield":
      return <IconShield size={size} className="shrink-0" />;
    default:
      return <IconRobot size={size} className="shrink-0" />;
  }
}

export type BotAvatarStatus = "online" | "running" | "approval" | "paused";

/** Compute a proportional squircle corner radius so small and large avatars
 *  share the same visual silhouette (sidebar 28-30px -> ~9px, welcome 56px -> ~16px). */
function squircleRadius(size: number): number {
  return Math.max(5, Math.round(size * 0.3));
}

export function BotAvatarView({
  avatar,
  name,
  size = 30,
  radius,
  paused = false,
  status,
  className,
}: {
  avatar: Pick<BotAvatar, "icon" | "color" | "imageUrl">;
  name: string;
  size?: number;
  radius?: number;
  paused?: boolean;
  /** Optional bottom-right live badge; never replaces the avatar body or custom image. */
  status?: BotAvatarStatus;
  className?: string;
}) {
  const r = radius ?? squircleRadius(size);
  const iconSize = Math.max(9, Math.round(size * 0.52));
  const hasImage = Boolean(avatar.imageUrl && avatar.imageUrl.length > 0);
  const isSmallBadge = size <= 24;

  return (
    <span className={cn("relative inline-flex shrink-0", className)}>
      <span
        className={cn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden text-white transition-opacity",
          paused && "opacity-55 grayscale-[35%]",
        )}
        style={{
          width: size,
          height: size,
          borderRadius: r,
          backgroundColor: avatar.color,
          boxShadow: `0 2px 8px color-mix(in srgb, ${avatar.color} 28%, transparent), inset 0 1px 0 rgb(255 255 255 / 0.16)`,
        }}
      >
        {hasImage ? (
          <img
            src={avatar.imageUrl ?? undefined}
            alt={name}
            draggable={false}
            className="h-full w-full object-cover"
          />
        ) : (
          renderBotGlyph(avatar.icon, iconSize)
        )}
      </span>

      {status && (
        <span
          aria-hidden
          className={cn(
            "absolute -bottom-0.5 -right-0.5 inline-flex items-center justify-center rounded-full ring-2 ring-surface",
            status === "approval"
              ? cn(isSmallBadge ? "h-3 w-3" : "h-3.5 w-3.5", "animate-pulse bg-amber-500 text-zinc-950")
              : status === "running"
                ? cn(isSmallBadge ? "h-3 w-3" : "h-3.5 w-3.5", "bg-accent text-zinc-950")
                : status === "paused"
                  ? "h-2 w-2 bg-content-subtle/60"
                  : "h-2 w-2 bg-emerald-500",
          )}
        >
          {status === "approval" ? (
            <IconLock size={isSmallBadge ? 7.5 : 8.5} />
          ) : status === "running" ? (
            <IconLoader2 size={isSmallBadge ? 8 : 9} className="animate-spin" />
          ) : null}
        </span>
      )}
    </span>
  );
}

/** Center-crop an uploaded image file to a square 256x256 WebP (or PNG fallback)
 *  data URL that fits comfortably within `BotAvatarSchema.imageUrl`'s cap. */
export async function cropAvatarImageFile(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Unsupported file type");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode image"));
      el.src = objectUrl;
    });

    const target = 256;
    const canvas = document.createElement("canvas");
    canvas.width = target;
    canvas.height = target;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    const side = Math.min(srcW, srcH);
    const sx = Math.max(0, (srcW - side) / 2);
    const sy = Math.max(0, (srcH - side) / 2);

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, sx, sy, side, side, 0, 0, target, target);

    const webp = canvas.toDataURL("image/webp", 0.86);
    if (webp.startsWith("data:image/webp;base64,") && webp.length < 380_000) {
      return webp;
    }
    const png = canvas.toDataURL("image/png");
    if (png.length < 380_000) return png;
    const jpeg = canvas.toDataURL("image/jpeg", 0.82);
    if (jpeg.length >= 380_000) {
      throw new Error("Image is too large after compression");
    }
    return jpeg;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
