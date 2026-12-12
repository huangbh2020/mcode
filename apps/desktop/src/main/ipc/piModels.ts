/**
 * IPC handlers for the Pi models visual editor (~/.pi/agent/models.json).
 *
 * - list          : return all custom providers (with hasApiKey flag, never cleartext)
 * - save          : create/update one provider. Encrypted apiKey is stored in
 *                   the settings table (piProviderKeys); the models.json file
 *                   is credential-free.
 * - delete        : remove a provider from both models.json and the encrypted map
 * - getApiKey     : main-process only — returns the cleartext apiKey for the
 *                   given provider. Used by PiAgentSdkProvider at turn time.
 * - listAvailable : returns the pi ModelRuntime's getAvailable() projected
 *                   into BuiltinModelOption[] for the composer's model picker.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { IpcMain } from "electron";
import {
  IPC,
  SavePiProviderSchema,
  DeletePiProviderSchema,
  GetPiApiKeySchema,
  PiScanSessionsSchema,
} from "@contracts/ipc";
import type { BuiltinModelOption } from "@contracts/provider";
import { PI_1M_CONTEXT_WINDOW } from "@contracts/piModel";
import type { PiProviderConfig } from "@contracts/piModel";
import { PiModelsStore } from "@main/lib/piModelsStore.js";
import { scanPiSessions } from "@main/lib/piSessionImport.js";
import { log } from "@main/lib/logger.js";

/** Best-effort projection of a pi Model into BuiltinModelOption.
 *  `providerId/modelId` shape lets the picker send a single string to
 *  `req.model` that Pi understands. `supplier` carries the models.json
 *  provider name so the picker can group models by vendor instead of dumping
 *  the `provider/modelId` prefix in front of the user. Only 1M-context models
 *  carry a hint ("1M"); everything else shows no trailing text after the
 *  model name (threshold matches the settings panel's 1M toggle). */
function projectModel(model: { id: string; name?: string; provider: string; contextWindow?: number }): BuiltinModelOption {
  const hint =
    model.contextWindow && model.contextWindow >= PI_1M_CONTEXT_WINDOW ? "1M" : undefined;
  return {
    id: `${model.provider}/${model.id}`,
    label: model.name ?? model.id,
    hint,
    supplier: model.provider,
  };
}

function readAuthJsonProviders(): Set<string> {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent");
  const authPath = path.join(agentDir, "auth.json");
  if (!existsSync(authPath)) return new Set();
  try {
    const parsed = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
    return new Set(Object.keys(parsed ?? {}));
  } catch {
    return new Set();
  }
}

/** Shared listAvailable core — reads user-configured providers directly from
 *  PiModelsStore (`~/.pi/agent/models.json` + encrypted `piProviderKeys`)
 *  and `~/.pi/agent/auth.json` without loading the Pi SDK. Non-fatal on
 *  failure: returns [] so the picker just shows nothing for pi. */
export async function listAvailablePiModels(): Promise<BuiltinModelOption[]> {
  try {
    const publicProviders = await PiModelsStore.listPublic();
    const authJsonProviders = readAuthJsonProviders();
    const out: BuiltinModelOption[] = [];
    for (const [provider, pub] of Object.entries(publicProviders)) {
      const hasCredential =
        pub.hasApiKey ||
        (typeof pub.apiKey === "string" && pub.apiKey.trim().length > 0) ||
        authJsonProviders.has(provider);
      if (!hasCredential) continue;
      for (const m of pub.models ?? []) {
        if (!m.id?.trim()) continue;
        out.push(
          projectModel({
            id: m.id,
            name: m.name,
            provider,
            contextWindow: m.contextWindow,
          }),
        );
      }
    }
    return out;
  } catch (err) {
    log.warn(`piModels.listAvailable failed: ${(err as Error).message}`);
    return [];
  }
}

export function registerPiModelsHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC.PI_MODELS_LIST, async () => {
    const providers = await PiModelsStore.listPublic();
    return { providers };
  });

  ipcMain.handle(IPC.PI_MODELS_SAVE, async (_evt, raw) => {
    const input = SavePiProviderSchema.parse(raw) as {
      name: string;
      config: unknown;
      apiKey?: string;
    };
    const providers = await PiModelsStore.saveProvider(
      input.name,
      input.config as PiProviderConfig,
      input.apiKey,
    );
    return { providers };
  });

  ipcMain.handle(IPC.PI_MODELS_DELETE, async (_evt, raw) => {
    const input = DeletePiProviderSchema.parse(raw);
    const providers = await PiModelsStore.deleteProvider(input.name);
    return { providers };
  });

  ipcMain.handle(IPC.PI_MODELS_GET_API_KEY, async (_evt, raw) => {
    const input = GetPiApiKeySchema.parse(raw);
    return { apiKey: PiModelsStore.resolveApiKey(input.name) };
  });

  ipcMain.handle(IPC.PI_MODELS_LIST_AVAILABLE, async () => {
    return { models: await listAvailablePiModels() };
  });

  // Manual "scan Pi terminal sessions" trigger (project context menu). Runs
  // inline so the toast can report real numbers; the files are small and the
  // scan is sync, so no spinner is needed.
  ipcMain.handle(IPC.PI_SCAN_SESSIONS, (_evt, raw) => {
    const input = PiScanSessionsSchema.parse(raw);
    return scanPiSessions(input.projectId);
  });
}
