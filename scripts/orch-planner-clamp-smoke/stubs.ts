/**
 * Stubs for orchestrator/planTool.ts runtime dependencies (electron / SQLite /
 * provider stores). Mirrors production capabilities declarations.
 */
export const pushedEvents: Array<{ channel: string; event: unknown }> = [];
export function sendToRenderer(_channel: string, msg: { channel: string; event: unknown }): void {
  pushedEvents.push(msg);
}

export const log = { info: () => {}, warn: () => {} };

export let lastCreateRun: Record<string, unknown> | null = null;
let planningRun: Record<string, unknown> | null = null;

export const orchestrator = {
  start: async () => {},
  getSettings: () => ({ defaultWorktreePolicy: "auto", triggerMode: "off", concurrency: 4, budgetUsd: 0 }),
  findLatestPlanningRun(parentSessionId: string): Record<string, unknown> | undefined {
    return planningRun && planningRun.parentSessionId === parentSessionId ? planningRun : undefined;
  },
  createRun(input: Record<string, unknown>): { run: Record<string, unknown> } | { error: string } {
    lastCreateRun = input;
    if (!Array.isArray(input.tasks) || input.tasks.length === 0) return { error: "no tasks" };
    planningRun = {
      id: "run_smoke_1",
      parentSessionId: input.parentSessionId,
      projectId: input.projectId,
      goal: input.goal,
      title: String(input.goal ?? "").slice(0, 40),
      status: input.autoStart === false ? "planning" : "running",
      tasks: (input.tasks as Array<Record<string, unknown>>).map((t) => ({ ...t, status: "pending" })),
    };
    return { run: planningRun };
  },
  replacePlanningRun(
    runId: string,
    input: { goal: string; tasks: Array<Record<string, unknown>> },
  ): { run: Record<string, unknown> } | { error: string } {
    if (!planningRun || planningRun.id !== runId) return { error: "not found" };
    planningRun = {
      ...planningRun,
      goal: input.goal,
      title: input.goal.slice(0, 40),
      tasks: input.tasks.map((t) => ({ ...t, status: "pending" })),
    };
    return { run: planningRun };
  },
};

export const coordinatorSession = {
  id: "s1",
  projectId: "p1",
  kind: "chat",
  providerId: "claude-sdk",
  model: "deepseek-v4-pro",
  effort: "high",
  permissionMode: "default",
  customModelId: "cfg1",
};

export const SessionRepo = { get: (id: string) => (id === "s1" ? coordinatorSession : null) };
export const ProjectRepo = { get: () => ({ id: "p1", path: "/tmp/p1" }) };

export const CustomModelStore = {
  listPublic: () => [
    { id: "cfg1", name: "主网关", models: [{ id: "deepseek-v4-pro" }, { id: "glm-5" }] },
    { id: "cfg2", name: "备用网关", models: [{ id: "other-gateway-model" }] },
  ],
};

export function detectClaudeCliModelConfig(): null {
  return null;
}

export const PiModelsStore = {
  listPublic: async () => ({
    "pi-remote": { models: [{ id: "pi-large", name: "Pi Large" }] },
  }),
};

export const CodexModelsStore = {
  listPublic: async () => [{ models: [{ id: "gpt-5.2-codex", label: "GPT Codex" }] }],
};

export function getCachedOpenCodeModels(): Array<{ id: string; label: string }> {
  return [];
}

export function getCachedAntigravityModels(): Array<{ id: string; label: string }> {
  return [];
}

const claudeCaps = {
  builtinModels: [
    { id: "default", label: "Auto" },
    { id: "sonnet", label: "Sonnet" },
    { id: "opus", label: "Opus" },
    { id: "fable", label: "Fable" },
  ],
  thinkingLevels: [
    { value: "default", label: "Auto" },
    { value: "low", label: "Low" },
    { value: "medium", label: "Med" },
    { value: "high", label: "High" },
    { value: "xhigh", label: "XHigh" },
    { value: "max", label: "Max" },
  ],
  permissionModes: [
    { value: "default", label: "Default" },
    { value: "acceptEdits", label: "Edit Auto" },
    { value: "plan", label: "Plan" },
    { value: "bypassPermissions", label: "Bypass" },
  ],
};

const piCaps = {
  builtinModels: [] as Array<{ id: string; label: string }>,
  thinkingLevels: [
    { value: "default", label: "Auto" },
    { value: "off", label: "Off" },
    { value: "minimal", label: "Minimal" },
    { value: "low", label: "Low" },
    { value: "medium", label: "Med" },
    { value: "high", label: "High" },
    { value: "xhigh", label: "XHigh" },
    { value: "max", label: "Max" },
  ],
  permissionModes: [
    { value: "default", label: "Default" },
    { value: "acceptEdits", label: "Edit Auto" },
    { value: "plan", label: "Plan" },
    { value: "bypassPermissions", label: "Bypass" },
  ],
};

const codexCaps = {
  builtinModels: [] as Array<{ id: string; label: string }>,
  thinkingLevels: [
    { value: "default", label: "Default" },
    { value: "minimal", label: "Minimal" },
    { value: "low", label: "Low" },
    { value: "medium", label: "Med" },
    { value: "high", label: "High" },
    { value: "xhigh", label: "XHigh" },
    { value: "max", label: "Max" },
    { value: "ultra", label: "Ultra" },
  ],
  permissionModes: [
    { value: "read-only", label: "Read Only" },
    { value: "default", label: "Default" },
    { value: "full-access", label: "Full Access" },
  ],
};

const capsById: Record<string, typeof claudeCaps> = {
  "claude-sdk": claudeCaps,
  "pi-sdk": piCaps,
  "codex-sdk": codexCaps,
};

export const providerRegistry = {
  get: (id: string) => (capsById[id] ? { id, capabilities: capsById[id] } : undefined),
  list: () => Object.entries(capsById).map(([id, capabilities]) => ({ id, capabilities })),
  resolve: () => ({ id: "claude-sdk", capabilities: claudeCaps }),
};
