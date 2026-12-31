/**
 * SQLite repositories for Bots, Bot Items, Channel Links, and Delivery Receipts.
 *
 * Kept in a dedicated module alongside `repositories.ts` so Bot persistence
 * evolves cleanly across Phases 1–4 without bloating the core file.
 */
import type {
  Bot,
  BotAllowedMember,
  BotAvatar,
  BotChannelBinding,
  BotChannelLink,
  BotItem,
  BotItemComment,
  BotItemLink,
  BotItemQuestion,
  BotItemStatus,
  BotNeedsYouSummary,
  BotPrefs,
  BotProjectScope,
} from "@contracts/bot";
import { getDb, persist } from "./db.js";

type BindValue = string | number | bigint | Buffer | null;
function v(x: unknown): BindValue {
  if (x === undefined || x === null) return null;
  if (typeof x === "boolean") return x ? 1 : 0;
  return x as BindValue;
}

function run(sql: string, ...params: BindValue[]): void {
  getDb().prepare(sql).run(...params);
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/* ─────────────────────────────── Bots ─────────────────────────────── */

interface BotRow {
  id: string;
  slug: string;
  name: string;
  avatar: string;
  description: string;
  provider_id: string;
  model: string;
  custom_model_id: string | null;
  antigravity_account_id: string | null;
  effort: string;
  permission_mode: string;
  default_project_id: string | null;
  allowed_project_ids: string;
  project_scope: string;
  home_session_id: string | null;
  paused: number;
  sort_order: number;
  pinned_at: number | null;
  folder_group: string | null;
  first_run_completed: number;
  members_json: string;
  channels_json: string;
  prefs_json: string;
  created_at: number;
  updated_at: number;
}

const DEFAULT_AVATAR: BotAvatar = { icon: "robot", color: "#6366f1" };

function parseScope(raw: string): BotProjectScope {
  if (raw === "bound" || raw === "selected" || raw === "all") return raw;
  return "bound";
}

function rowToBot(r: BotRow): Bot {
  const parsedAvatar = parseJson<Partial<BotAvatar>>(r.avatar, DEFAULT_AVATAR);
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    avatar: {
      icon: typeof parsedAvatar.icon === "string" && parsedAvatar.icon ? parsedAvatar.icon : DEFAULT_AVATAR.icon,
      color: typeof parsedAvatar.color === "string" && parsedAvatar.color ? parsedAvatar.color : DEFAULT_AVATAR.color,
      ...(typeof parsedAvatar.imageUrl === "string" && parsedAvatar.imageUrl
        ? { imageUrl: parsedAvatar.imageUrl }
        : {}),
    },
    description: r.description ?? "",
    providerId: r.provider_id || "claude-sdk",
    model: r.model || "default",
    customModelId: r.custom_model_id ?? null,
    antigravityAccountId: r.antigravity_account_id ?? null,
    effort: r.effort || "default",
    permissionMode: r.permission_mode || "default",
    defaultProjectId: r.default_project_id ?? null,
    allowedProjectIds: parseJson<string[]>(r.allowed_project_ids, []),
    projectScope: parseScope(r.project_scope),
    homeSessionId: r.home_session_id ?? null,
    paused: !!r.paused,
    sortOrder: r.sort_order ?? 0,
    pinnedAt: r.pinned_at ?? null,
    folderGroup: r.folder_group && r.folder_group.length > 0 ? r.folder_group : null,
    firstRunCompleted: !!r.first_run_completed,
    members: parseJson<BotAllowedMember[]>(r.members_json, []),
    channels: parseJson<BotChannelBinding[]>(r.channels_json, []),
    prefs: parseJson<BotPrefs>(r.prefs_json, {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export const BotRepo = {
  list(): Bot[] {
    const rows = getDb()
      .prepare(
        "SELECT * FROM bots ORDER BY (pinned_at IS NULL) ASC, pinned_at DESC, sort_order ASC, created_at ASC",
      )
      .all() as unknown as BotRow[];
    return rows.map(rowToBot);
  },

  /** Registered bot folder slugs — lightweight query used by pathGuard. */
  listSlugs(): string[] {
    const rows = getDb().prepare("SELECT slug FROM bots").all() as unknown as Array<{
      slug: string;
    }>;
    const out: string[] = [];
    for (const row of rows) {
      if (row.slug) out.push(row.slug);
    }
    return out;
  },

  get(id: string): Bot | null {
    const row = getDb().prepare("SELECT * FROM bots WHERE id = ?").get(v(id)) as
      | BotRow
      | undefined;
    return row ? rowToBot(row) : null;
  },

  getBySlug(slug: string): Bot | null {
    const row = getDb().prepare("SELECT * FROM bots WHERE slug = ?").get(v(slug)) as
      | BotRow
      | undefined;
    return row ? rowToBot(row) : null;
  },

  create(bot: Bot): Bot {
    const db = getDb();
    const nextOrder = (
      db.prepare("SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM bots").get() as {
        next: number;
      }
    ).next;
    run(
      `INSERT INTO bots (
        id, slug, name, avatar, description, provider_id, model, custom_model_id,
        antigravity_account_id, effort, permission_mode, default_project_id,
        allowed_project_ids, project_scope, home_session_id, paused, sort_order,
        pinned_at, folder_group, first_run_completed, members_json, channels_json,
        prefs_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      v(bot.id),
      v(bot.slug),
      v(bot.name),
      v(JSON.stringify(bot.avatar)),
      v(bot.description),
      v(bot.providerId),
      v(bot.model),
      v(bot.customModelId),
      v(bot.antigravityAccountId),
      v(bot.effort),
      v(bot.permissionMode),
      v(bot.defaultProjectId),
      v(JSON.stringify(bot.allowedProjectIds)),
      v(bot.projectScope),
      v(bot.homeSessionId),
      v(bot.paused ? 1 : 0),
      v(nextOrder),
      v(bot.pinnedAt),
      v(bot.folderGroup),
      v(bot.firstRunCompleted ? 1 : 0),
      v(JSON.stringify(bot.members)),
      v(JSON.stringify(bot.channels)),
      v(JSON.stringify(bot.prefs)),
      v(bot.createdAt),
      v(bot.updatedAt),
    );
    persist();
    return BotRepo.get(bot.id)!;
  },

  update(id: string, patch: Partial<Omit<Bot, "id" | "slug" | "createdAt">>): Bot | null {
    const cols: string[] = ["updated_at"];
    const params: BindValue[] = [v(Date.now())];
    const set = (col: string, val: unknown, json = false): void => {
      cols.push(col);
      params.push(v(json ? JSON.stringify(val) : val));
    };
    if (patch.name !== undefined) set("name", patch.name);
    if (patch.avatar !== undefined) set("avatar", patch.avatar, true);
    if (patch.description !== undefined) set("description", patch.description);
    if (patch.providerId !== undefined) set("provider_id", patch.providerId);
    if (patch.model !== undefined) set("model", patch.model);
    if (patch.customModelId !== undefined) set("custom_model_id", patch.customModelId);
    if (patch.antigravityAccountId !== undefined) set("antigravity_account_id", patch.antigravityAccountId);
    if (patch.effort !== undefined) set("effort", patch.effort);
    if (patch.permissionMode !== undefined) set("permission_mode", patch.permissionMode);
    if (patch.defaultProjectId !== undefined) set("default_project_id", patch.defaultProjectId);
    if (patch.allowedProjectIds !== undefined) set("allowed_project_ids", patch.allowedProjectIds, true);
    if (patch.projectScope !== undefined) set("project_scope", patch.projectScope);
    if (patch.homeSessionId !== undefined) set("home_session_id", patch.homeSessionId);
    if (patch.paused !== undefined) set("paused", patch.paused ? 1 : 0);
    if (patch.pinnedAt !== undefined) set("pinned_at", patch.pinnedAt);
    if (patch.folderGroup !== undefined) set("folder_group", patch.folderGroup);
    if (patch.firstRunCompleted !== undefined) set("first_run_completed", patch.firstRunCompleted ? 1 : 0);
    if (patch.members !== undefined) set("members_json", patch.members, true);
    if (patch.channels !== undefined) set("channels_json", patch.channels, true);
    if (patch.prefs !== undefined) set("prefs_json", patch.prefs, true);

    params.push(v(id));
    run(`UPDATE bots SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`, ...params);
    persist();
    return BotRepo.get(id);
  },

  setPinned(id: string, pinned: boolean): Bot | null {
    run("UPDATE bots SET pinned_at = ? WHERE id = ?", v(pinned ? Date.now() : null), v(id));
    persist();
    return BotRepo.get(id);
  },

  reorder(orderedIds: string[]): void {
    const db = getDb();
    const stmt = db.prepare("UPDATE bots SET sort_order = ? WHERE id = ?");
    db.exec("BEGIN");
    try {
      for (let i = 0; i < orderedIds.length; i++) {
        stmt.run(v(i), v(orderedIds[i]));
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
    persist();
  },

  delete(id: string): void {
    run("DELETE FROM bots WHERE id = ?", v(id));
    persist();
  },

  /** Clear `antigravity_account_id` back to NULL on every bot referencing a
   *  deleted Antigravity account profile, returning affected bot ids. */
  clearAntigravityAccountId(accountId: string): string[] {
    const rows = getDb()
      .prepare("SELECT id FROM bots WHERE antigravity_account_id = ?")
      .all(v(accountId)) as unknown as Array<{ id: string }>;
    if (rows.length === 0) return [];
    run(
      "UPDATE bots SET antigravity_account_id = NULL, updated_at = ? WHERE antigravity_account_id = ?",
      v(Date.now()),
      v(accountId),
    );
    persist();
    return rows.map((r) => r.id);
  },
};

/* ─────────────────────────────── Bot Items ─────────────────────────────── */

interface BotItemRow {
  id: string;
  bot_id: string;
  number: number;
  title: string;
  description: string | null;
  done_means: string | null;
  status: string;
  source_session_id: string;
  question_json: string | null;
  wait_note: string | null;
  close_note: string | null;
  links_json: string;
  comments_json: string;
  version: number;
  snoozed_until: number | null;
  last_activity_at: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

function rowToBotItem(r: BotItemRow): BotItem {
  return {
    id: r.id,
    botId: r.bot_id,
    number: r.number,
    title: r.title,
    description: r.description ?? null,
    doneMeans: r.done_means ?? null,
    status: r.status as BotItemStatus,
    sourceSessionId: r.source_session_id,
    question: r.question_json ? parseJson<BotItemQuestion | null>(r.question_json, null) : null,
    waitNote: r.wait_note ?? null,
    closeNote: r.close_note ?? null,
    links: parseJson<BotItemLink[]>(r.links_json, []),
    comments: parseJson<BotItemComment[]>(r.comments_json, []),
    version: r.version ?? 1,
    snoozedUntil: r.snoozed_until ?? null,
    lastActivityAt: r.last_activity_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    closedAt: r.closed_at ?? null,
  };
}

export const BotItemRepo = {
  listByBot(botId: string): BotItem[] {
    const rows = getDb()
      .prepare("SELECT * FROM bot_items WHERE bot_id = ? ORDER BY updated_at DESC, number DESC")
      .all(v(botId)) as unknown as BotItemRow[];
    return rows.map(rowToBotItem);
  },

  countNeedsYouByBot(): Record<string, number> {
    const rows = getDb()
      .prepare("SELECT bot_id, COUNT(*) AS n FROM bot_items WHERE status = 'needs-you' GROUP BY bot_id")
      .all() as unknown as Array<{ bot_id: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.bot_id] = r.n;
    return out;
  },

  /** Lightweight read-only projection of all `needs-you` items across Bots.
   *  Zero write side effects (does not run `markStaleItems`). Malformed
   *  `question_json` safely degrades to `firstQuestion: null, askCount: 0`. */
  listNeedsYouSummaries(): BotNeedsYouSummary[] {
    const rows = getDb()
      .prepare(
        "SELECT id, bot_id, number, title, source_session_id, question_json, updated_at FROM bot_items WHERE status = 'needs-you' ORDER BY updated_at DESC, number DESC",
      )
      .all() as unknown as Array<{
      id: string;
      bot_id: string;
      number: number;
      title: string;
      source_session_id: string;
      question_json: string | null;
      updated_at: number;
    }>;
    return rows.map((r) => {
      const parsed = r.question_json ? parseJson<BotItemQuestion | null>(r.question_json, null) : null;
      const asks = parsed && typeof parsed === "object" && Array.isArray(parsed.asks) ? parsed.asks : [];
      const firstRaw = asks[0] && typeof asks[0] === "object" ? asks[0].question : undefined;
      const firstQuestion =
        typeof firstRaw === "string" && firstRaw.trim().length > 0 ? firstRaw.trim() : null;
      return {
        id: r.id,
        botId: r.bot_id,
        number: r.number,
        title: r.title,
        sourceSessionId: r.source_session_id,
        firstQuestion,
        askCount: asks.length,
        updatedAt: r.updated_at,
      };
    });
  },

  get(id: string): BotItem | null {
    const row = getDb().prepare("SELECT * FROM bot_items WHERE id = ?").get(v(id)) as
      | BotItemRow
      | undefined;
    return row ? rowToBotItem(row) : null;
  },

  getByNumber(botId: string, num: number): BotItem | null {
    const row = getDb()
      .prepare("SELECT * FROM bot_items WHERE bot_id = ? AND number = ?")
      .get(v(botId), v(num)) as BotItemRow | undefined;
    return row ? rowToBotItem(row) : null;
  },

  nextNumber(botId: string): number {
    const row = getDb()
      .prepare("SELECT COALESCE(MAX(number), 0) + 1 AS next FROM bot_items WHERE bot_id = ?")
      .get(v(botId)) as { next: number };
    return row.next;
  },

  create(item: BotItem): BotItem {
    run(
      `INSERT INTO bot_items (
        id, bot_id, number, title, description, done_means, status, source_session_id,
        question_json, wait_note, close_note, links_json, comments_json, version,
        snoozed_until, last_activity_at, created_at, updated_at, closed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      v(item.id),
      v(item.botId),
      v(item.number),
      v(item.title),
      v(item.description),
      v(item.doneMeans),
      v(item.status),
      v(item.sourceSessionId),
      v(item.question ? JSON.stringify(item.question) : null),
      v(item.waitNote),
      v(item.closeNote),
      v(JSON.stringify(item.links)),
      v(JSON.stringify(item.comments)),
      v(item.version),
      v(item.snoozedUntil),
      v(item.lastActivityAt),
      v(item.createdAt),
      v(item.updatedAt),
      v(item.closedAt),
    );
    persist();
    return BotItemRepo.get(item.id)!;
  },

  /** In-place patch with optional optimistic-concurrency check (`expectedVersion`).
   *  Always increments `version`, `updated_at`, and `last_activity_at`. */
  update(
    id: string,
    patch: Partial<Omit<BotItem, "id" | "botId" | "number" | "createdAt" | "version">>,
    expectedVersion?: number,
  ): BotItem | null {
    const now = Date.now();
    const cols: string[] = ["updated_at", "last_activity_at"];
    const params: BindValue[] = [v(now), v(now)];
    const set = (col: string, val: unknown, json = false): void => {
      cols.push(col);
      params.push(v(json ? JSON.stringify(val) : val));
    };
    if (patch.title !== undefined) set("title", patch.title);
    if (patch.description !== undefined) set("description", patch.description);
    if (patch.doneMeans !== undefined) set("done_means", patch.doneMeans);
    if (patch.status !== undefined) set("status", patch.status);
    if (patch.question !== undefined) set("question_json", patch.question ? JSON.stringify(patch.question) : null);
    if (patch.waitNote !== undefined) set("wait_note", patch.waitNote);
    if (patch.closeNote !== undefined) set("close_note", patch.closeNote);
    if (patch.links !== undefined) set("links_json", patch.links, true);
    if (patch.comments !== undefined) set("comments_json", patch.comments, true);
    if (patch.snoozedUntil !== undefined) set("snoozed_until", patch.snoozedUntil);
    if (patch.closedAt !== undefined) set("closed_at", patch.closedAt);

    const assignments = [...cols.map((c) => `${c} = ?`), "version = version + 1"].join(", ");
    if (expectedVersion !== undefined) {
      params.push(v(id), v(expectedVersion));
      const res = getDb()
        .prepare(`UPDATE bot_items SET ${assignments} WHERE id = ? AND version = ?`)
        .run(...params);
      if (res.changes === 0) return null;
    } else {
      params.push(v(id));
      run(`UPDATE bot_items SET ${assignments} WHERE id = ?`, ...params);
    }
    persist();
    return BotItemRepo.get(id);
  },

  delete(id: string): void {
    run("DELETE FROM bot_items WHERE id = ?", v(id));
    persist();
  },
};

/* ───────────────────────── Channel Links & Receipts ───────────────────────── */

interface BotChannelLinkRow {
  id: string;
  bot_id: string;
  channel_id: string;
  source: string;
  external_id: string;
  session_id: string;
  place_label: string | null;
  meta_json: string;
  created_at: number;
  updated_at: number;
}

function rowToChannelLink(r: BotChannelLinkRow): BotChannelLink {
  return {
    id: r.id,
    botId: r.bot_id,
    channelId: r.channel_id,
    source: r.source as BotChannelLink["source"],
    externalId: r.external_id,
    sessionId: r.session_id,
    placeLabel: r.place_label ?? null,
    meta: parseJson<Record<string, unknown>>(r.meta_json, {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export const BotChannelLinkRepo = {
  find(channelId: string, source: string, externalId: string): BotChannelLink | null {
    const row = getDb()
      .prepare(
        "SELECT * FROM bot_channel_links WHERE channel_id = ? AND source = ? AND external_id = ?",
      )
      .get(v(channelId), v(source), v(externalId)) as BotChannelLinkRow | undefined;
    return row ? rowToChannelLink(row) : null;
  },

  findBySession(sessionId: string): BotChannelLink | null {
    const row = getDb()
      .prepare("SELECT * FROM bot_channel_links WHERE session_id = ?")
      .get(v(sessionId)) as BotChannelLinkRow | undefined;
    return row ? rowToChannelLink(row) : null;
  },

  listByBot(botId: string): BotChannelLink[] {
    const rows = getDb()
      .prepare("SELECT * FROM bot_channel_links WHERE bot_id = ? ORDER BY updated_at DESC")
      .all(v(botId)) as unknown as BotChannelLinkRow[];
    return rows.map(rowToChannelLink);
  },

  listByChannel(botId: string, channelId: string): BotChannelLink[] {
    const rows = getDb()
      .prepare(
        "SELECT * FROM bot_channel_links WHERE bot_id = ? AND channel_id = ? ORDER BY updated_at DESC",
      )
      .all(v(botId), v(channelId)) as unknown as BotChannelLinkRow[];
    return rows.map(rowToChannelLink);
  },

  upsert(link: BotChannelLink): BotChannelLink {
    run(
      `INSERT INTO bot_channel_links
       (id, bot_id, channel_id, source, external_id, session_id, place_label, meta_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel_id, source, external_id) DO UPDATE SET
         session_id = excluded.session_id,
         place_label = excluded.place_label,
         meta_json = excluded.meta_json,
         updated_at = excluded.updated_at`,
      v(link.id),
      v(link.botId),
      v(link.channelId),
      v(link.source),
      v(link.externalId),
      v(link.sessionId),
      v(link.placeLabel ?? null),
      v(JSON.stringify(link.meta ?? {})),
      v(link.createdAt),
      v(link.updatedAt),
    );
    persist();
    return this.find(link.channelId, link.source, link.externalId) ?? link;
  },

  updateMeta(
    id: string,
    patch: { placeLabel?: string | null; meta?: Record<string, unknown> },
  ): void {
    const cols: string[] = ["updated_at"];
    const params: BindValue[] = [v(Date.now())];
    if (patch.placeLabel !== undefined) {
      cols.push("place_label");
      params.push(v(patch.placeLabel));
    }
    if (patch.meta !== undefined) {
      cols.push("meta_json");
      params.push(v(JSON.stringify(patch.meta)));
    }
    params.push(v(id));
    run(
      `UPDATE bot_channel_links SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`,
      ...params,
    );
    persist();
  },

  deleteByChannel(botId: string, channelId: string): void {
    run(
      "DELETE FROM bot_channel_links WHERE bot_id = ? AND channel_id = ?",
      v(botId),
      v(channelId),
    );
    persist();
  },

  tryClaimDelivery(source: string, deliveryId: string, action: string): boolean {
    const res = getDb()
      .prepare(
        "INSERT OR IGNORE INTO bot_delivery_receipts (source, delivery_id, action, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(v(source), v(deliveryId), v(action), v(Date.now()));
    return res.changes > 0;
  },

  pruneOldDeliveries(maxAgeMs = 7 * 24 * 60 * 60 * 1000): void {
    const cutoff = Date.now() - maxAgeMs;
    run("DELETE FROM bot_delivery_receipts WHERE created_at < ?", v(cutoff));
  },
};
