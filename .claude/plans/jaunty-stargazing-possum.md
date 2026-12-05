# 关闭窗口拦截:有任务运行时弹确认框

## Context(为什么做)

点击右上角原生 X 按钮当前直接退出应用,正在执行的 GUI 会话回合(模型回合、审批等待中)被硬中断,CLI 子进程被 `killDescendants` 杀掉,任务半途而废。用户确认的需求:

- **有 GUI 会话回合在跑时拦截关闭**,弹确认框「N 个会话正在执行任务,退出会中断」→ [退出(danger)] [取消] + 「记住选择,以后直接退出」复选框;无任务时保持现有直接关闭,零行为变化
- **拦截范围仅 chat 家族回合**(kind `chat` + `side`,含审批等待):不含定时任务(automation)、orch-worker、后台命令/服务、终端 PTY(用户明确排除)
- 偏好 `app.quitPolicy`: `"ask"`(默认)| `"force"`(跳过确认直接退),settings 表持久化,main 在关闭时读取
- macOS 不拦截(darwin 的 window-all-closed 本来就不退出,关窗不打断任务)

## 现状关键事实(已核实)

- **没有任何 `mainWindow.on("close")` 处理器**。X 是原生 titleBarOverlay 按钮(`window.ts:138-139`),不经过 renderer
- 退出链:X → window `close`(无拦截)→ `window-all-closed` → `app.quit()`(`index.ts:276-278`)→ `before-quit` 两段式(`index.ts:305-348`):第一段 preventDefault + 3s 竞速(cookie vault 落盘 + `killDescendants` 进程树收割),**再次 `app.quit()`(:334)**;第二段同步 teardown
- **⚠️ 头号陷阱**:用户确认退出后走 `requestQuit()` 时窗口仍存活,`before-quit` 第二段不 preventDefault → Electron 关窗 → **`close` 事件重新触发** → 若无确认旗标,拦截器再次 preventDefault → **应用永远退不掉**。必须用 `quitConfirmed` 旗标放行
- **⚠️ OOM 对话框**(`window.ts:305`)直接 `app.quit()`,窗口存活、可能还有回合在跑 → 必须改走 `requestQuit()`,否则 OOM 退出被自己拦截卡死
- `quitAndInstall`(`updater.ts:329-330`)已置 `quittingForUpdateInstall`,probe 里 `isQuittingForUpdate()` 短路即可
- **循环依赖约束**:`RuntimeManager.ts:8` import 了 `window.ts` 的 `sendToRenderer` → window.ts **不能** import RuntimeManager/SettingRepo/updater,用依赖注入(`setQuitProbe`)
- `RuntimeManager.runningSessionIds()`(`RuntimeManager.ts:489-495`)是现成的运行回合查询;`SessionRuntime` 无 kind 字段,kind 经 `SessionRepo.get(id)?.kind` 查(`Session` kind 联合:`contracts/session.ts:101`);`runtimeManager` 是模块级单例(`RuntimeManager.ts:1199`),index.ts 已 import `SessionRepo` 与 `isQuittingForUpdate`
- push 事件模式:`MainToRendererMessage` 联合(`ipc.ts:4510-4528`)+ `IPC` 常量 + preload `on.xxx`(`preload/index.ts:858-1055`)+ `sendToRenderer`(`window.ts:428-438`);webApi 的 `on` 字面量需显式加 no-op 桩(`webApi.ts:932-959`),`api.app` 命名空间缺失由 Proxy 自动 `webUnsupported`(`webApi.ts:995-1006`),零额外工作
- renderer 不感知关闭(App.tsx 无 beforeunload);App 仅桌面挂载(`main.tsx:57`),手机壳天然不受影响

## 实现(按依赖顺序)

### 1. 契约 `packages/contracts/src/ipc.ts`

- 设置键 + schema(设置键区块 ~:1684-1695 后):
  ```ts
  export const QUIT_POLICY_SETTING_KEY = "app.quitPolicy";
  export const QuitPolicySchema = z.enum(["ask", "force"]);
  export type QuitPolicy = z.infer<typeof QuitPolicySchema>;
  ```
- push 消息接口 + 加入 `MainToRendererMessage` 联合:
  ```ts
  export interface AppQuitRequestMessage {
    channel: "app:quitRequest";
    runningSessions: number;
    titles: string[]; // 最多 3 个,超出由 renderer 显示「…等 N 个」
  }
  ```
- RpcMap 增加 `"app.confirmQuit": () => Promise<void>;`
- IPC 常量:`APP_QUIT_REQUEST: "app:quitRequest"`、`APP_CONFIRM_QUIT: "app:confirmQuit"`

### 2. 主窗口 `apps/desktop/src/main/window.ts`

- 模块级状态 + 两个导出(不新增任何 import):
  ```ts
  type QuitProbeResult = { count: number; titles: string[] };
  type QuitProbe = () => QuitProbeResult | null; // null = 放行
  let quitConfirmed = false;
  let quitProbe: QuitProbe | null = null;
  export function setQuitProbe(fn: QuitProbe | null): void;
  /** 置确认旗标后退出;绕过 close 拦截(before-quit 二段关窗重触发 close)。 */
  export function requestQuit(): void { quitConfirmed = true; app.quit(); }
  ```
- `createMainWindow()` 内、`closed` 处理器(:186-188)之后加 `close` 处理器:
  1. `quitConfirmed` → 放行;`darwin` → 放行
  2. `quitProbe?.()`,null → 放行(无任务 / force 策略 / 更新安装)
  3. 有任务 → `e.preventDefault()`;renderer 可渲染(`!webContents.isCrashed() && !isLoading()`)时 `show()+focus()`(最小化窗口也要看到弹框)后 `sendToRenderer(IPC.APP_QUIT_REQUEST, { channel, runningSessions, titles })`
  4. renderer 崩溃/加载中 → **native `dialog.showMessageBox` 兜底**(双语按钮,仿 OOM 对话框 :279-308 的样式,response 0 → `requestQuit()`)——关闭永远不可能被卡死
- OOM 对话框 Quit 分支(:305):`app.quit()` → `requestQuit()`

### 3. 组装 `apps/desktop/src/main/index.ts`

- `createMainWindow();`(:198)之后接线 probe:
  ```ts
  setQuitProbe(() => {
    if (isQuittingForUpdate()) return null;
    let policy: string | null = null;
    try { policy = SettingRepo.get(QUIT_POLICY_SETTING_KEY); } catch { /* DB 未就绪 → ask */ }
    if (policy === "force") return null;
    try {
      const chat = runtimeManager.runningSessionIds().filter((id) => {
        const kind = SessionRepo.get(id)?.kind;
        return kind === "chat" || kind === "side"; // 排除 orch-worker/automation/terminal
      });
      if (chat.length === 0) return null;
      return { count: chat.length, titles: chat.slice(0, 3).map((id) => SessionRepo.get(id)?.title ?? id) };
    } catch { return null; } // 关闭时 DB 异常 → 放行,绝不卡用户
  });
  ```
- `before-quit` 二次进入(:334):`app.quit()` → `requestQuit()`(确认退出路径下窗口存活,close 会重触发,旗标必须已在)
- import 扩展:`setQuitProbe, requestQuit`(window.js 已有 import)、`runtimeManager`、`QUIT_POLICY_SETTING_KEY`

### 4. IPC handler `apps/desktop/src/main/ipc/app.ts`

`registerAppHandlers` 内加:
```ts
ipcMain.handle(IPC.APP_CONFIRM_QUIT, () => { requestQuit(); });
```
(`window.ts` 不 import ipc/*,无循环。注:DB-guard 包装会让它排队 `awaitDb()`,可接受——确认时 DB 必已就绪,兜底路径根本不走 RPC)

### 5. Preload `apps/desktop/src/preload/index.ts`

- `app` 命名空间(:286-297)加 `confirmQuit: (() => ipcRenderer.invoke(IPC.APP_CONFIRM_QUIT)) as RpcMap["app.confirmQuit"]`
- `on` 对象按 `windowFocusChanged` 模板(:1004-1012)加 `appQuitRequest`

### 6. web 桩 `apps/desktop/src/renderer/lib/webApi.ts`

`on` 字面量加 `appQuitRequest: () => () => {}`(修改 preload 后 typecheck 会强制要求)

### 7. 渲染端确认框(新文件)`renderer/components/layout/QuitConfirmDialog.tsx`

- 自包含组件,本地 state `{ open, count, titles, remember }`;`useEffect` 订阅 `api.on.appQuitRequest`(弹框开着时再点 X → 事件刷新状态 + `show()+focus`,幂等)
- 复用 `ConfirmDialog`(`ui/confirm-dialog.tsx`):`danger`、`confirmText=t("layout.quitConfirmButton")`;**「记住选择」复选框嵌在 `description` ReactNode 里**(零改 ConfirmDialog)。⚠️ `Dialog.Description` 渲染 `<p>`,子元素只能是 phrasing 内容(span/label/button)——用现有 `Switch`(`ui/switch.tsx`,button 元素,合法),**不要 div**
- 确认回调**先 await 后发**(两通道顺序无保证):`remember` 时 `await api.setting.set({key: QUIT_POLICY_SETTING_KEY, value: "force"})` → `void api.app.confirmQuit()`
- 取消/Esc/点背景 → 仅关框,应用与回合照旧

### 8. 挂载 `renderer/App.tsx`

`<VoiceListeningOverlay />`(:543-545)之后渲染 `<QuitConfirmDialog />`(App 仅桌面树,手机壳不渲染)

### 9. i18n(zh 源,en 镜像,缺键过不了 typecheck)

`zh/layout.ts` + `en/layout.ts`:
- `layout.quitConfirmTitle`:「退出 Mcode」/ "Quit Mcode"
- `layout.quitConfirmDesc`:「{n} 个会话正在执行任务,退出会中断」/ "{n} session(s) still running; quitting will interrupt them"
- `layout.quitConfirmButton`:「退出」/ "Quit"
- `layout.quitConfirmRemember`:「记住选择,以后直接退出」/ "Remember; don't ask again"
- `layout.quitConfirmMore`:「…等 {n} 个会话」/ "…and {n} more"

`zh/settings.ts` + `en/settings.ts`(设置行):`settings.general.quitPolicy`(「关闭行为」)、`quitPolicyDesc`、`quitPolicyAsk`(「每次询问」)、`quitPolicyForce`(「直接退出」)

### 10. 设置项 `renderer/components/settings/GeneralPanel.tsx`

「基础」SettingsSection 内加一行 `SettingRow` + 双项 `Select`(ask/force),沿用 TerminalPanel.tsx:60-82 的**局部 get/set 模式**(挂载时 `api.setting.get` + 变更 `api.setting.set`,`QuitPolicySchema.safeParse` 校验),**不动 sessionStore**(无需水合——该偏好只在 main 关闭时读,设置页显示用局部 state 即可,不进 first-paint 批量)

## 边界情况速查

| 场景 | 处理 |
|---|---|
| before-quit 二段关窗重触发 close | `quitConfirmed` 旗标放行(index.ts:334 与 OOM 均走 `requestQuit()`) |
| renderer 崩溃/加载中 | native `dialog.showMessageBox` 兜底,永不卡死 |
| 弹框开着再点 X | 再次 preventDefault + 推事件,renderer 幂等刷新 + `show()+focus()` |
| DB 未就绪/异常 | try/catch → ask → 此刻不可能有回合(DB 就绪前回合 IPC 全部 await)→ 放行 |
| 更新安装 quitAndInstall | probe 里 `isQuittingForUpdate()` 短路;`autoInstallOnAppQuit` 作用于 will-quit 之后,不受影响 |
| macOS | darwin 早退,关窗本来就不退出 |
| 范围过滤 | 只数 `chat`/`side`;automation(调度器派发)、orch-worker、终端 PTY、后台命令均不计 |
| 单实例第二启动 | :107 的 app.quit() 发生在窗口创建前,无 close 事件,不受影响 |

## 验证

构建:`cd apps/desktop && npx tsc --noEmit -p tsconfig.json` + `pnpm build`。(主进程 close 拦截依赖真实 Electron 运行时,不加冒烟脚本——probe 的 kind 过滤逻辑极小,人工清单覆盖)

Windows 手动清单(`pnpm dev`):
1. 无运行回合 → X 直接退出(原行为不变)
2. 发起一个会话回合 → X → 弹框「1 个会话正在执行任务…」→ 取消 → 应用存活、回合继续;再点 X → 弹框重现
3. 弹框 → 退出 → 正常退出,main.log 里 `quit: reaped …` 仍在(两段式退出链未被卡住)
4. 勾选「记住选择」→ 退出 → 重启 → 有回合时 X 直接退出;设置 → 常规 → 关闭行为改回「每次询问」→ 弹框恢复
5. side chat 回合运行 → 计入;定时任务运行中 → **不**弹框;终端 PTY → **不**弹框
6. 检查更新 → 退出并安装 → 无弹框,安装器正常
7. 弹框开着按 Esc / 点背景 → 仅关框
8. DevTools console 无 validateDOMNesting 警告(Switch 在 `<p>` 内)
9. 手机壳/网页壳打开无报错(webApi 桩编译通过)
