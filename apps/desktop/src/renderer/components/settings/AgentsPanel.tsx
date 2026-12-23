/**
 * 全局 Agent 自定义提示词配置块 (CustomPromptSection)。
 * 原 AgentsPanel 中的任务编排调度设置已随编排器一并移除。
 */
import { useEffect, useState, useCallback, useMemo } from "react";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { AGENT_CUSTOM_PROMPT_SETTING_KEY } from "@contracts/ipc";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import { Button } from "@renderer/components/ui/index.js";
import {
  IconPrompt,
  IconCheck,
  IconPlus,
  IconSparkles,
} from "@renderer/lib/icons.js";
import { SettingsSection } from "./SettingsSection.js";
import { SettingRow } from "./SettingRow.js";

const MAX_PROMPT_LENGTH = 100_000;

/** 常用预设快捷指令 */
interface PresetRule {
  id: string;
  labelKey: MessageId;
  content: string;
}

const PRESET_RULES: PresetRule[] = [
  {
    id: "chinese",
    labelKey: "settings.agents.presetChinese",
    content: "请始终使用简体中文与我沟通和回复。",
  },
  {
    id: "comments",
    labelKey: "settings.agents.presetPreserveComments",
    content: "修改代码时，严格保留无关代码段原有的注释与文档说明。",
  },
  {
    id: "planFirst",
    labelKey: "settings.agents.presetPlanFirst",
    content: "在执行多步重大修改前，先清晰列出实施计划与改动点。",
  },
  {
    id: "typecheck",
    labelKey: "settings.agents.presetTypecheck",
    content: "在完成代码修改后，优先运行类型检查确保无类型错误。",
  },
  {
    id: "kiss",
    labelKey: "settings.agents.presetKiss",
    content: "恪守 KISS 极简设计原则，避免过度设计与冗余封装。",
  },
];

/** 全局 Agent 自定义提示词配置块 */
export function CustomPromptSection() {
  const { t } = useI18n();
  const [initialText, setInitialText] = useState("");
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<"saved" | "error" | null>(null);

  // 加载已存储的设置
  useEffect(() => {
    setFeedback(null);
    void (async () => {
      const { value } = await api.setting.get({ key: AGENT_CUSTOM_PROMPT_SETTING_KEY });
      const val = value ?? "";
      setInitialText(val);
      setText(val);
      setLoaded(true);
    })();
  }, []);

  const isDirty = useMemo(() => text !== initialText, [text, initialText]);

  const save = useCallback(async () => {
    if (saving || !loaded) return;
    setSaving(true);
    try {
      await api.setting.set({ key: AGENT_CUSTOM_PROMPT_SETTING_KEY, value: text });
      setInitialText(text);
      setFeedback("saved");
    } catch {
      setFeedback("error");
    } finally {
      setSaving(false);
    }
  }, [saving, loaded, text]);

  // 支持 Ctrl+S / ⌘S 快捷保存
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "s") {
      e.preventDefault();
      void save();
    }
  };

  // 快捷追加预设指令
  const handleAppendPreset = (presetContent: string) => {
    setFeedback(null);
    setText((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) {
        return presetContent;
      }
      if (trimmed.includes(presetContent)) {
        return prev;
      }
      return `${trimmed}\n${presetContent}`;
    });
  };

  return (
    <SettingsSection
      title={t("settings.agents.customPromptSection")}
      desc={t("settings.agents.customPromptDesc")}
      icon={IconPrompt}
    >
      <SettingRow
        layout="vertical"
        title={
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{t("settings.agents.customPromptLabel")}</span>
            <div className="flex items-center gap-1.5 text-[0.7143em] text-content-subtle">
              <span className="rounded border border-edge bg-surface-muted/50 px-1.5 py-0.5">
                Claude SDK
              </span>
              <span className="rounded border border-edge bg-surface-muted/50 px-1.5 py-0.5">
                Pi SDK
              </span>
              <span className="rounded border border-edge bg-surface-muted/50 px-1.5 py-0.5">
                Codex
              </span>
            </div>
          </div>
        }
        desc={t("settings.agents.customPromptHint")}
        htmlFor="setting-agent-custom-prompt"
      >
        <div className="space-y-3">
          {/* 快捷常用预设标签胶囊 */}
          <div className="space-y-1.5">
            <div className="flex items-center gap-1 text-[0.75em] text-content-subtle">
              <IconSparkles size={13} className="text-accent" />
              <span>{t("settings.agents.customPromptPillsLabel")}</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {PRESET_RULES.map((preset) => {
                const isContained = text.includes(preset.content);
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => handleAppendPreset(preset.content)}
                    disabled={isContained || !loaded}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors",
                      isContained
                        ? "border-edge bg-surface-muted/40 text-content-subtle cursor-default"
                        : "border-edge bg-surface text-content hover:border-accent hover:text-accent hover:bg-surface-hover active:scale-[0.98]",
                    )}
                    title={preset.content}
                  >
                    {!isContained && <IconPlus size={11} className="shrink-0" />}
                    {isContained && <IconCheck size={11} className="shrink-0 text-accent" />}
                    <span>{t(preset.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 文本输入区 */}
          <div className="relative rounded-lg border border-edge bg-surface transition-colors focus-within:border-accent">
            <textarea
              id="setting-agent-custom-prompt"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setFeedback(null);
              }}
              onKeyDown={handleKeyDown}
              placeholder={t("settings.agents.customPromptPlaceholder")}
              spellCheck={false}
              disabled={!loaded}
              maxLength={MAX_PROMPT_LENGTH}
              rows={9}
              className="w-full resize-y rounded-lg bg-transparent px-3 py-2.5 font-mono text-xs leading-relaxed text-content outline-none placeholder:text-content-subtle disabled:opacity-50"
            />

            {/* 字符数指示器 */}
            <div className="flex justify-end px-3 pb-2 text-[0.7143em] text-content-subtle">
              {t("settings.agents.charCount", {
                count: text.length.toLocaleString(),
                max: MAX_PROMPT_LENGTH.toLocaleString(),
              })}
            </div>
          </div>

          {/* 底部操作与反馈 */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div className="flex items-center gap-2">
              {isDirty && !feedback && (
                <span className="flex items-center gap-1.5 text-xs text-amber-500">
                  <span className="h-1.5 w-1.5 rounded-full bg-amber-500 animate-pulse" />
                  {t("settings.agents.customPromptUnsaved")}
                </span>
              )}

              {feedback && (
                <span
                  className={cn(
                    "text-xs flex items-center gap-1",
                    feedback === "saved" ? "text-accent" : "text-danger",
                  )}
                >
                  {feedback === "saved" && <IconCheck size={13} />}
                  {feedback === "saved"
                    ? t("settings.agents.customPromptSaved")
                    : t("settings.agents.customPromptSaveFailed")}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {isDirty && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setText(initialText);
                    setFeedback(null);
                  }}
                  disabled={saving || !loaded}
                >
                  {t("settings.agents.customPromptReset")}
                </Button>
              )}

              <Button
                variant="primary"
                size="sm"
                onClick={() => void save()}
                disabled={saving || !loaded || !isDirty}
              >
                {saving ? t("settings.saving") : t("common.save")}
              </Button>
            </div>
          </div>
        </div>
      </SettingRow>
    </SettingsSection>
  );
}
