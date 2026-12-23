import {
  useSessionStore,
  PASTE_TAG_THRESHOLD_CHARS_MIN,
  PASTE_TAG_THRESHOLD_CHARS_MAX,
} from "@renderer/stores/sessionStore.js";
import { Select, Input, Switch, Button } from "@renderer/components/ui/index.js";
import { IconList, IconListDetails, IconGripHorizontal, IconX } from "@renderer/lib/icons.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import {
  QUIT_POLICY_SETTING_KEY,
  QuitPolicySchema,
  type ChatDensity,
  type AutoArchiveConfig,
  type Locale,
  type QuitPolicy,
} from "@contracts/ipc";
import { useEffect, useState, type ReactNode } from "react";
import { SettingRow } from "./SettingRow.js";
import { PanelHeader } from "./PanelHeader.js";
import { SettingsSection } from "./SettingsSection.js";
import { TitleGenPanel } from "./TitleGenPanel.js";
import { OutputStylePanel } from "./OutputStylePanel.js";
import { ToolApprovalPanel } from "./ToolApprovalPanel.js";
import { CustomPromptSection } from "./AgentsPanel.js";

/**
 * "常规" (General) settings panel.
 *
 * Hosts general-purpose preferences that aren't tied to a specific feature
 * area. Currently:
 *  - 基础 (SettingsSection): 界面语言 + 中间面板显示模式 + 对话紧凑度 + 长文本折叠阈值
 *    (语言与显示合并为一组——单行小节不值得独占一张卡)
 *  - 会话自动归档 (SettingsSection): 开关 + 默认不活跃天数 + 按项目覆盖
 *  - 工具自动允许 (ToolApprovalPanel, renders its own SettingsSection)
 *  - 会话标题生成 (TitleGenPanel, renders its own SettingsSection)
 *  - 输出风格 (OutputStylePanel, renders its own SettingsSection)
 *  - 自定义提示词 (CustomPromptSection, moved from the hidden orchestration tab)
 *
 * Card-grouped layout: a sticky PanelHeader toolbar on top, then one
 * SettingsSection per functional category. TitleGenPanel / OutputStylePanel
 * are dropped in as sibling sections — the outer space-y-4 keeps the cards
 * apart.
 */

const DENSITY_OPTIONS: { value: ChatDensity; labelKey: MessageId; icon: ReactNode }[] = [
  { value: "compact", labelKey: "settings.general.densityCompact", icon: <IconList size={14} className="text-content-muted" /> },
  { value: "comfortable", labelKey: "settings.general.densityComfortable", icon: <IconListDetails size={14} className="text-content-muted" /> },
  { value: "cozy", labelKey: "settings.general.densityCozy", icon: <IconGripHorizontal size={14} className="text-content-muted" /> },
];

/** Inactivity day thresholds. Labels are built via t("common.dayCount") at
 *  render time — the numeric value IS the label, only the unit word localizes. */
const AUTO_ARCHIVE_DAY_VALUES = [7, 14, 30, 60, 90];

/** Sentinel value for the per-project override select, distinct from the
 *  numeric day options. */
const NEVER_OVERRIDE = "0";

export function GeneralPanel() {
  const { t } = useI18n();

  // ── UI language ──
  const locale = useSessionStore((s) => s.locale);
  const setLocale = useSessionStore((s) => s.setLocale);

  // ── Message-stream density ──
  const chatDensity = useSessionStore((s) => s.chatDensity);
  const setChatDensity = useSessionStore((s) => s.setChatDensity);

  // ── Paste-to-card threshold ──
  const pasteTagThresholdChars = useSessionStore((s) => s.pasteTagThresholdChars);
  const setPasteTagThresholdChars = useSessionStore((s) => s.setPasteTagThresholdChars);

  // ── Paste as plain text (issue #23) ──
  const pastePlainText = useSessionStore((s) => s.pastePlainText);
  const setPastePlainText = useSessionStore((s) => s.setPastePlainText);

  // ── Inline @-mention markers (issue #22) ──
  const inlineFileMention = useSessionStore((s) => s.inlineFileMention);
  const setInlineFileMention = useSessionStore((s) => s.setInlineFileMention);

  // ── Stream-tail quick replies ──
  const quickRepliesConfig = useSessionStore((s) => s.quickRepliesConfig);
  const setQuickRepliesConfig = useSessionStore((s) => s.setQuickRepliesConfig);

  // ── Quit policy (close button while sessions run) ──
  // Local get/set like the other single-consumer settings — the preference is
  // read by the MAIN process at close time, so it needs no sessionStore
  // hydration; this Select only mirrors it for editing.
  const [quitPolicy, setQuitPolicy] = useState<QuitPolicy>("ask");
  useEffect(() => {
    if (!window.api) return;
    let cancelled = false;
    void window.api.setting
      .get({ key: QUIT_POLICY_SETTING_KEY })
      .then(({ value }) => {
        if (cancelled) return;
        const parsed = QuitPolicySchema.safeParse(value).success ? (value as QuitPolicy) : "ask";
        setQuitPolicy(parsed);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);
  const changeQuitPolicy = (v: QuitPolicy) => {
    setQuitPolicy(v);
    if (!window.api) return;
    void window.api.setting.set({ key: QUIT_POLICY_SETTING_KEY, value: v });
  };

  // ── Session auto-archive rules ──
  const autoArchiveConfig = useSessionStore((s) => s.autoArchiveConfig);
  const setAutoArchiveConfig = useSessionStore((s) => s.setAutoArchiveConfig);
  const projects = useSessionStore((s) => s.projects);

  const dayLabel = (val: string) =>
    AUTO_ARCHIVE_DAY_VALUES.some((d) => String(d) === val)
      ? t("common.dayCount", { n: val })
      : t("settings.general.archiveNever");

  const patchAutoArchive = (patch: Partial<AutoArchiveConfig>) =>
    void setAutoArchiveConfig({ ...autoArchiveConfig, ...patch });

  const setProjectOverride = (projectId: string, value: string) => {
    const days = Number(value);
    if (!Number.isFinite(days) || days < 0) return;
    patchAutoArchive({ overrides: { ...autoArchiveConfig.overrides, [projectId]: days } });
  };

  const addProjectOverride = (projectId: string) => {
    // Start the new override at the current default; the user then adjusts it.
    patchAutoArchive({
      overrides: { ...autoArchiveConfig.overrides, [projectId]: autoArchiveConfig.defaultDays },
    });
  };

  const removeProjectOverride = (projectId: string) => {
    const overrides = { ...autoArchiveConfig.overrides };
    delete overrides[projectId];
    patchAutoArchive({ overrides });
  };

  const activeProjects = projects.filter((p) => !p.archived);
  // Only projects WITH a custom override are listed; the rest stay hidden
  // behind the "add" picker so the panel stays compact.
  const overriddenProjects = activeProjects.filter(
    (p) => autoArchiveConfig.overrides[p.id] !== undefined,
  );
  const addableProjects = activeProjects.filter(
    (p) => autoArchiveConfig.overrides[p.id] === undefined,
  );

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4">
      <PanelHeader
        title={t("settings.general.title")}
      />

      {/* ── 基础(语言 + 显示与布局合并为一组) ── */}
      <SettingsSection title={t("settings.general.sectionBasics")}>
        <SettingRow
          title={t("settings.general.language")}
          desc={t("settings.general.languageDesc")}
          htmlFor="setting-locale"
        >
          <Select.Root
            value={locale}
            onValueChange={(v) => void setLocale(v as Locale)}
          >
            <Select.Trigger id="setting-locale" className="w-full">
              <Select.Value>
                {(val: Locale) =>
                  val === "en"
                    ? t("settings.general.languageEn")
                    : t("settings.general.languageZh")
                }
              </Select.Value>
            </Select.Trigger>
            <Select.Portal>
              <Select.Positioner>
                <Select.Popup>
                  <Select.List>
                    <Select.Item value="zh">
                      <Select.ItemText>{t("settings.general.languageZh")}</Select.ItemText>
                    </Select.Item>
                    <Select.Item value="en">
                      <Select.ItemText>{t("settings.general.languageEn")}</Select.ItemText>
                    </Select.Item>
                  </Select.List>
                </Select.Popup>
              </Select.Positioner>
            </Select.Portal>
          </Select.Root>
        </SettingRow>

        {/* ── Message-stream density (vertical rhythm) ── */}
        <SettingRow
          title={t("settings.general.density")}
          desc={t("settings.general.densityDesc")}
          htmlFor="setting-chatdensity"
        >
          <Select.Root
            value={chatDensity}
            onValueChange={(v) => void setChatDensity(v as ChatDensity)}
          >
            <Select.Trigger id="setting-chatdensity" className="w-full">
              <Select.Value>
                {(val: ChatDensity) => {
                  const o =
                    DENSITY_OPTIONS.find((x) => x.value === val) ??
                    DENSITY_OPTIONS[1];
                  return (
                    <span className="flex items-center gap-1.5">
                      {o.icon}
                      {t(o.labelKey)}
                    </span>
                  );
                }}
              </Select.Value>
            </Select.Trigger>
            <Select.Portal>
              <Select.Positioner>
                <Select.Popup>
                  <Select.List>
                    {DENSITY_OPTIONS.map((o) => (
                      <Select.Item key={o.value} value={o.value}>
                        {o.icon}
                        <Select.ItemText>{t(o.labelKey)}</Select.ItemText>
                      </Select.Item>
                    ))}
                  </Select.List>
                </Select.Popup>
              </Select.Positioner>
            </Select.Portal>
          </Select.Root>
        </SettingRow>

        {/* ── Long-text paste folding threshold ── */}
        <SettingRow
          title={t("settings.general.pasteThreshold")}
          desc={t("settings.general.pasteThresholdDesc", {
            min: PASTE_TAG_THRESHOLD_CHARS_MIN,
            max: PASTE_TAG_THRESHOLD_CHARS_MAX,
          })}
          htmlFor="setting-paste-threshold"
        >
          <Input
            id="setting-paste-threshold"
            type="number"
            min={PASTE_TAG_THRESHOLD_CHARS_MIN}
            max={PASTE_TAG_THRESHOLD_CHARS_MAX}
            step={50}
            value={pasteTagThresholdChars}
            onChange={(e) => void setPasteTagThresholdChars(Number(e.target.value))}
            className="w-full"
          />
        </SettingRow>

        {/* ── Paste as plain text (issue #23) ── */}
        <SettingRow
          title={t("settings.general.pastePlainText")}
          desc={t("settings.general.pastePlainTextDesc")}
        >
          <Switch
            id="setting-paste-plain-text"
            checked={pastePlainText}
            onCheckedChange={(v) => setPastePlainText(v)}
            label={pastePlainText ? t("settings.general.pastePlainTextOn") : t("settings.general.pastePlainTextOff")}
          />
        </SettingRow>

        {/* ── Inline @-mention markers (issue #22) ── */}
        <SettingRow
          title={t("settings.general.inlineFileMention")}
          desc={t("settings.general.inlineFileMentionDesc")}
        >
          <Switch
            id="setting-inline-file-mention"
            checked={inlineFileMention}
            onCheckedChange={(v) => setInlineFileMention(v)}
            label={inlineFileMention ? t("settings.general.inlineFileMentionOn") : t("settings.general.inlineFileMentionOff")}
          />
        </SettingRow>

        {/* ── Stream-tail quick replies ── */}
        <SettingRow
          title={t("settings.general.quickReplies")}
          desc={t("settings.general.quickRepliesDesc")}
        >
          <div className="flex items-center gap-2">
            <Switch
              id="setting-quick-replies"
              checked={quickRepliesConfig.enabled}
              onCheckedChange={(v) =>
                setQuickRepliesConfig({ ...quickRepliesConfig, enabled: v })
              }
              label={
                quickRepliesConfig.enabled
                  ? t("settings.general.quickRepliesOn")
                  : t("settings.general.quickRepliesOff")
              }
            />
            {quickRepliesConfig.items !== null && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  setQuickRepliesConfig({ ...quickRepliesConfig, items: null })
                }
              >
                {t("settings.general.quickRepliesReset")}
              </Button>
            )}
          </div>
        </SettingRow>

        {/* ── Quit policy: close-button behavior while sessions run ── */}
        <SettingRow
          title={t("settings.general.quitPolicy")}
          desc={t("settings.general.quitPolicyDesc")}
          htmlFor="setting-quit-policy"
        >
          <Select.Root value={quitPolicy} onValueChange={(v) => changeQuitPolicy(v as QuitPolicy)}>
            <Select.Trigger id="setting-quit-policy" className="w-full">
              <Select.Value>
                {(val: QuitPolicy) =>
                  val === "force"
                    ? t("settings.general.quitPolicyForce")
                    : t("settings.general.quitPolicyAsk")
                }
              </Select.Value>
            </Select.Trigger>
            <Select.Portal>
              <Select.Positioner>
                <Select.Popup>
                  <Select.List>
                    <Select.Item value="ask">
                      <Select.ItemText>{t("settings.general.quitPolicyAsk")}</Select.ItemText>
                    </Select.Item>
                    <Select.Item value="force">
                      <Select.ItemText>{t("settings.general.quitPolicyForce")}</Select.ItemText>
                    </Select.Item>
                  </Select.List>
                </Select.Popup>
              </Select.Positioner>
            </Select.Portal>
          </Select.Root>
        </SettingRow>
      </SettingsSection>

      {/* ── 会话自动归档 ── */}
      <SettingsSection title={t("settings.general.sectionArchive")}>
        <SettingRow
          title={t("settings.general.archiveEnabled")}
          desc={t("settings.general.archiveEnabledDesc")}
        >
          <Switch
            id="setting-autoarchive-enabled"
            checked={autoArchiveConfig.enabled}
            onCheckedChange={(v) => patchAutoArchive({ enabled: v })}
            label={autoArchiveConfig.enabled ? t("settings.general.archiveOn") : t("settings.general.archiveOff")}
          />
        </SettingRow>

        <SettingRow
          title={t("settings.general.archiveDefaultDays")}
          desc={t("settings.general.archiveDefaultDaysDesc")}
          htmlFor="setting-autoarchive-default-days"
        >
          <Select.Root
            value={String(autoArchiveConfig.defaultDays)}
            onValueChange={(v) => patchAutoArchive({ defaultDays: Number(v) })}
          >
            <Select.Trigger id="setting-autoarchive-default-days" className="w-full">
              <Select.Value>
                {(val: string) =>
                  AUTO_ARCHIVE_DAY_VALUES.some((d) => String(d) === val)
                    ? t("common.dayCount", { n: val })
                    : t("common.dayCount", { n: 30 })
                }
              </Select.Value>
            </Select.Trigger>
            <Select.Portal>
              <Select.Positioner>
                <Select.Popup>
                  <Select.List>
                    {AUTO_ARCHIVE_DAY_VALUES.map((d) => (
                      <Select.Item key={d} value={String(d)}>
                        <Select.ItemText>{t("common.dayCount", { n: d })}</Select.ItemText>
                      </Select.Item>
                    ))}
                  </Select.List>
                </Select.Popup>
              </Select.Positioner>
            </Select.Portal>
          </Select.Root>
        </SettingRow>

        {overriddenProjects.map((p) => (
          <SettingRow
            key={p.id}
            title={p.name}
            desc={t("settings.general.archiveOverrideDesc")}
            htmlFor={`setting-autoarchive-project-${p.id}`}
          >
            <div className="flex items-center gap-2">
              <Select.Root
                value={String(autoArchiveConfig.overrides[p.id])}
                onValueChange={(v) => setProjectOverride(p.id, v as string)}
              >
                <Select.Trigger id={`setting-autoarchive-project-${p.id}`} className="min-w-0 flex-1">
                  <Select.Value>{(val: string) => dayLabel(val)}</Select.Value>
                </Select.Trigger>
                <Select.Portal>
                  <Select.Positioner>
                    <Select.Popup>
                      <Select.List>
                        <Select.Item value={NEVER_OVERRIDE}>
                          <Select.ItemText>{t("settings.general.archiveNever")}</Select.ItemText>
                        </Select.Item>
                        {AUTO_ARCHIVE_DAY_VALUES.map((d) => (
                          <Select.Item key={d} value={String(d)}>
                            <Select.ItemText>{t("common.dayCount", { n: d })}</Select.ItemText>
                          </Select.Item>
                        ))}
                      </Select.List>
                    </Select.Popup>
                  </Select.Positioner>
                </Select.Portal>
              </Select.Root>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => removeProjectOverride(p.id)}
                aria-label={t("settings.general.archiveRemoveOverrideAria", { name: p.name })}
                title={t("settings.general.archiveRemoveOverrideTitle")}
              >
                <IconX size={14} />
              </Button>
            </div>
          </SettingRow>
        ))}

        {addableProjects.length > 0 && (
          <SettingRow
            title={t("settings.general.archiveAddOverride")}
            desc={t("settings.general.archiveAddOverrideDesc")}
          >
            <Select.Root value={null} onValueChange={(v) => addProjectOverride(v as string)}>
              <Select.Trigger className="w-full">
                <Select.Value placeholder={t("settings.general.archivePickProject")} />
              </Select.Trigger>
              <Select.Portal>
                <Select.Positioner>
                  <Select.Popup>
                    <Select.List>
                      {addableProjects.map((p) => (
                        <Select.Item key={p.id} value={p.id}>
                          <Select.ItemText>{p.name}</Select.ItemText>
                        </Select.Item>
                      ))}
                    </Select.List>
                  </Select.Popup>
                </Select.Positioner>
              </Select.Portal>
            </Select.Root>
          </SettingRow>
        )}
      </SettingsSection>

      {/* ── 工具自动允许(全局 always-allow 名单,self-contained section) ── */}
      <ToolApprovalPanel />

      {/* ── 会话标题生成 (self-contained section) ── */}
      <TitleGenPanel />

      {/* ── 输出风格 (self-contained section) ── */}
      <OutputStylePanel />

      {/* ── 自定义提示词 (全局系统提示词, self-contained section) ── */}
      <CustomPromptSection />
    </section>
  );
}
