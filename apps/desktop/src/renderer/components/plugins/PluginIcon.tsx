/**
 * Plugin Platform v2 — Safe plugin-defined icon renderer.
 *
 * Supports:
 *  - `mask`: monochrome SVG data URL (`currentColor`) rendered via CSS mask so it
 *    inherits Mcode's active/muted theme color automatically
 *  - `image`: PNG/WebP/multi-color SVG data URL rendered via `<img>` (never executes SVG scripts)
 *  - `builtin`: semantic built-in icon name (e.g. "todo", "checklist", "database", "sql", "board")
 *  - `text`: emoji / short glyph
 *  - fallback: `IconPuzzle`
 */
import type { ComponentType } from "react";
import type { ResolvedPluginIcon } from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import {
  IconBook2,
  IconBookmark,
  IconChartBar,
  IconClipboard,
  IconClock,
  IconCode,
  IconDatabase,
  IconLayoutGrid,
  IconListCheck,
  IconPuzzle,
  IconSparkles,
  IconTable,
  IconTerminal2,
  IconWorld,
  type TablerIconProps,
} from "@renderer/lib/icons.js";

const BUILTIN_ICONS: Record<string, ComponentType<TablerIconProps>> = {
  todo: IconListCheck,
  todos: IconListCheck,
  checklist: IconListCheck,
  list: IconListCheck,
  database: IconDatabase,
  db: IconDatabase,
  sql: IconDatabase,
  table: IconTable,
  code: IconCode,
  terminal: IconTerminal2,
  sparkles: IconSparkles,
  ai: IconSparkles,
  notes: IconClipboard,
  clipboard: IconClipboard,
  chart: IconChartBar,
  clock: IconClock,
  timer: IconClock,
  globe: IconWorld,
  web: IconWorld,
  board: IconLayoutGrid,
  kanban: IconLayoutGrid,
  book: IconBook2,
  docs: IconBook2,
  bookmark: IconBookmark,
  puzzle: IconPuzzle,
};

export function PluginIcon({
  icon,
  size = 16,
  className,
}: {
  icon?: ResolvedPluginIcon;
  size?: number;
  className?: string;
}) {
  if (!icon) {
    return <IconPuzzle size={size} className={cn("shrink-0", className)} />;
  }

  if (icon.kind === "mask") {
    return (
      <span
        aria-hidden
        className={cn("inline-block shrink-0 bg-current", className)}
        style={{
          width: size,
          height: size,
          maskImage: `url("${icon.value}")`,
          WebkitMaskImage: `url("${icon.value}")`,
          maskSize: "contain",
          WebkitMaskSize: "contain",
          maskRepeat: "no-repeat",
          WebkitMaskRepeat: "no-repeat",
          maskPosition: "center",
          WebkitMaskPosition: "center",
        }}
      />
    );
  }

  if (icon.kind === "image") {
    return (
      <img
        src={icon.value}
        alt=""
        draggable={false}
        className={cn("shrink-0 object-contain", className)}
        style={{ width: size, height: size }}
      />
    );
  }

  if (icon.kind === "builtin") {
    const Comp = BUILTIN_ICONS[icon.value.toLowerCase()] ?? IconPuzzle;
    return <Comp size={size} className={cn("shrink-0", className)} />;
  }

  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center justify-center leading-none", className)}
      style={{ width: size, height: size, fontSize: Math.max(12, size - 2) }}
    >
      {icon.value}
    </span>
  );
}
