/**
 * Plugins settings panel — App Extensions (`PluginAppsPane`) only.
 * Legacy Claude/v1 plugins ("已安装" / "插件市场") have been removed.
 */
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconPuzzle } from "@renderer/lib/icons.js";
import { PanelHeader } from "./PanelHeader.js";
import { PluginAppsPane } from "./PluginAppsPanel.js";

const PANEL_COLUMN = "mx-auto w-full max-w-3xl";

export function PluginsPanel() {
  const { t } = useI18n();

  return (
    <section className="flex h-full min-h-0 flex-col">
      <PanelHeader
        className={PANEL_COLUMN}
        title={t("settings.plugins.title")}
        icon={IconPuzzle}
      />
      <div className="min-h-0 flex-1 overflow-y-auto pt-4 pb-8">
        <PluginAppsPane className={PANEL_COLUMN} />
      </div>
    </section>
  );
}
