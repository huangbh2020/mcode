import { contextBridge, ipcRenderer, webUtils } from "electron";
import { IPC } from "@contracts/ipc";
import type { RpcMap } from "@contracts/ipc";
import type { MainToRendererMessage } from "@contracts/ipc";

/**
 * The typed API exposed to the renderer via contextBridge.
 * This is the ONLY bridge into Node — the renderer cannot require() anything.
 */
const api = {
  // ── RPC (renderer → main) ──
  claude: {
    startSession: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_START_SESSION, input)) as RpcMap["claude.startSession"],
    listSideChats: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_LIST_SIDE_CHATS, input)) as RpcMap["claude.listSideChats"],
    sendTurn: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_SEND_TURN, input)) as RpcMap["claude.sendTurn"],
    interrupt: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_INTERRUPT, input)) as RpcMap["claude.interrupt"],
    stopTask: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_STOP_TASK, input)) as RpcMap["claude.stopTask"],
    clearSettledTasks: ((input) =>
      ipcRenderer.invoke(
        IPC.CLAUDE_CLEAR_SETTLED_TASKS,
        input,
      )) as RpcMap["claude.clearSettledTasks"],
    approve: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_APPROVE, input)) as RpcMap["claude.approve"],
    listGlobalAllowedTools: (() =>
      ipcRenderer.invoke(IPC.CLAUDE_LIST_GLOBAL_ALLOWED_TOOLS)) as RpcMap["claude.listGlobalAllowedTools"],
    saveGlobalAllowedTools: ((input) =>
      ipcRenderer.invoke(
        IPC.CLAUDE_SAVE_GLOBAL_ALLOWED_TOOLS,
        input,
      )) as RpcMap["claude.saveGlobalAllowedTools"],
    listTrustedBrowserDomains: (() =>
      ipcRenderer.invoke(
        IPC.CLAUDE_LIST_TRUSTED_BROWSER_DOMAINS,
      )) as RpcMap["claude.listTrustedBrowserDomains"],
    saveTrustedBrowserDomains: ((input) =>
      ipcRenderer.invoke(
        IPC.CLAUDE_SAVE_TRUSTED_BROWSER_DOMAINS,
        input,
      )) as RpcMap["claude.saveTrustedBrowserDomains"],
    respondQuestion: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_RESPOND_QUESTION, input)) as RpcMap["claude.respondQuestion"],
    respondPlanApproval: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_RESPOND_PLAN_APPROVAL, input)) as RpcMap["claude.respondPlanApproval"],
    rewindTurn: ((input) =>
      ipcRenderer.invoke(IPC.CLAUDE_REWIND_TURN, input)) as RpcMap["claude.rewindTurn"],
    reviseConversation: ((input) =>
      ipcRenderer.invoke(
        IPC.CLAUDE_REVISE_CONVERSATION,
        input,
      )) as RpcMap["claude.reviseConversation"],
  },
  project: {
    create: ((input) =>
      ipcRenderer.invoke(IPC.PROJECT_CREATE, input)) as RpcMap["project.create"],
    list: (() => ipcRenderer.invoke(IPC.PROJECT_LIST)) as RpcMap["project.list"],
    sessions: ((input) =>
      ipcRenderer.invoke(IPC.PROJECT_SESSIONS, input)) as RpcMap["project.sessions"],
    delete: ((input) =>
      ipcRenderer.invoke(IPC.PROJECT_DELETE, input)) as RpcMap["project.delete"],
    archive: ((input) =>
      ipcRenderer.invoke(IPC.PROJECT_ARCHIVE, input)) as RpcMap["project.archive"],
    setGroup: ((input) =>
      ipcRenderer.invoke(IPC.PROJECT_SET_GROUP, input)) as RpcMap["project.setGroup"],
    reorder: ((input) =>
      ipcRenderer.invoke(IPC.PROJECT_REORDER, input)) as RpcMap["project.reorder"],
    setPinned: ((input) =>
      ipcRenderer.invoke(IPC.PROJECT_PIN, input)) as RpcMap["project.pin"],
    rename: ((input) =>
      ipcRenderer.invoke(IPC.PROJECT_RENAME, input)) as RpcMap["project.rename"],
  },
  session: {
    /** Cross-project session title search (Ctrl+K unified search). */
    search: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_SEARCH, input)) as RpcMap["session.search"],
    searchBookmarks: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_SEARCH_BOOKMARKS, input)) as RpcMap["session.searchBookmarks"],
    messages: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_MESSAGES, input)) as RpcMap["session.messages"],
    turnFileBefore: ((input) =>
      ipcRenderer.invoke(
        IPC.SESSION_TURN_FILE_BEFORE,
        input,
      )) as RpcMap["session.turnFileBefore"],
    saveMessages: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_SAVE_MESSAGES, input)) as RpcMap["session.saveMessages"],
    upsertMessages: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_UPSERT_MESSAGES, input)) as RpcMap["session.upsertMessages"],
    truncateAndInsertMessages: ((input) =>
      ipcRenderer.invoke(
        IPC.SESSION_TRUNCATE_AND_INSERT_MESSAGES,
        input,
      )) as RpcMap["session.truncateAndInsertMessages"],
    updateSettings: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_UPDATE_SETTINGS, input)) as RpcMap["session.updateSettings"],
    delete: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_DELETE, input)) as RpcMap["session.delete"],
    archive: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_ARCHIVE, input)) as RpcMap["session.archive"],
    rename: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_RENAME, input)) as RpcMap["session.rename"],
    pin: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_PIN, input)) as RpcMap["session.pin"],
    updateBookmarks: ((input) =>
      ipcRenderer.invoke(
        IPC.SESSION_UPDATE_BOOKMARKS,
        input,
      )) as RpcMap["session.updateBookmarks"],
    listPinned: (() =>
      ipcRenderer.invoke(IPC.SESSION_LIST_PINNED)) as RpcMap["session.listPinned"],
    listAll: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_LIST_ALL, input)) as RpcMap["session.listAll"],
    get: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_GET, input)) as RpcMap["session.get"],
    fork: ((input) =>
      ipcRenderer.invoke(IPC.SESSION_FORK, input)) as RpcMap["session.fork"],
    contextPreview: ((input) =>
      ipcRenderer.invoke(
        IPC.SESSION_CONTEXT_PREVIEW,
        input,
      )) as RpcMap["session.contextPreview"],
  },
  setting: {
    get: ((input) =>
      ipcRenderer.invoke(IPC.SETTING_GET, input)) as RpcMap["setting.get"],
    set: ((input) =>
      ipcRenderer.invoke(IPC.SETTING_SET, input)) as RpcMap["setting.set"],
    getMany: ((input) =>
      ipcRenderer.invoke(IPC.SETTING_GET_MANY, input)) as RpcMap["setting.getMany"],
  },

  /** Notification preferences + OS notification click handling + outbound webhooks. */
  notification: {
    getPrefs: (() =>
      ipcRenderer.invoke(IPC.NOTIFICATION_GET_PREFS)) as RpcMap["notification.getPrefs"],
    setPrefs: ((input) =>
      ipcRenderer.invoke(IPC.NOTIFICATION_SET_PREFS, input)) as RpcMap["notification.setPrefs"],
    focusSession: ((input) =>
      ipcRenderer.invoke(IPC.NOTIFICATION_FOCUS_SESSION, input)) as RpcMap["notification.focusSession"],
    webhookList: (() =>
      ipcRenderer.invoke(IPC.NOTIFICATION_WEBHOOK_LIST)) as RpcMap["notification.webhookList"],
    webhookSave: ((input) =>
      ipcRenderer.invoke(IPC.NOTIFICATION_WEBHOOK_SAVE, input)) as RpcMap["notification.webhookSave"],
    webhookDelete: ((input) =>
      ipcRenderer.invoke(IPC.NOTIFICATION_WEBHOOK_DELETE, input)) as RpcMap["notification.webhookDelete"],
    webhookTest: ((input) =>
      ipcRenderer.invoke(IPC.NOTIFICATION_WEBHOOK_TEST, input)) as RpcMap["notification.webhookTest"],
    webhookSend: ((input) =>
      ipcRenderer.invoke(IPC.NOTIFICATION_WEBHOOK_SEND, input)) as RpcMap["notification.webhookSend"],
    webhookLogs: (() =>
      ipcRenderer.invoke(IPC.NOTIFICATION_WEBHOOK_LOGS)) as RpcMap["notification.webhookLogs"],
    setSessionNotifyOnce: ((input) =>
      ipcRenderer.invoke(IPC.NOTIFICATION_SET_SESSION_NOTIFY_ONCE, input)) as RpcMap["notification.setSessionNotifyOnce"],
    getSessionNotifyOnce: ((input) =>
      ipcRenderer.invoke(IPC.NOTIFICATION_GET_SESSION_NOTIFY_ONCE, input)) as RpcMap["notification.getSessionNotifyOnce"],
  },

  /** Provider list — returns all registered backends with capabilities. */
  provider: {
    list: (() => ipcRenderer.invoke(IPC.PROVIDER_LIST)) as RpcMap["provider.list"],
  },

  /** Custom-model configs (user-defined Anthropic-compatible endpoints).
   *  Keys are encrypted at rest; the renderer only ever receives a masked form. */
  customModel: {
    list: (() => ipcRenderer.invoke(IPC.CUSTOM_MODEL_LIST)) as RpcMap["customModel.list"],
    save: ((input) =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_SAVE, input)) as RpcMap["customModel.save"],
    delete: ((input) =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_DELETE, input)) as RpcMap["customModel.delete"],
    test: ((input) =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_TEST, input)) as RpcMap["customModel.test"],
    fetchModels: ((input) =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_FETCH_MODELS, input)) as RpcMap["customModel.fetchModels"],
    /** Settings UI eye-icon only — returns cleartext token for display. */
    getToken: ((input) =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_GET_TOKEN, input)) as RpcMap["customModel.getToken"],
    getSyncState: (() =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_GET_SYNC_STATE)) as RpcMap["customModel.getSyncState"],
    setActive: ((input) =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_SET_ACTIVE, input)) as RpcMap["customModel.setActive"],
    setSyncTarget: ((input) =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_SET_SYNC_TARGET, input)) as RpcMap["customModel.setSyncTarget"],
    importSettings: ((input) =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_IMPORT_SETTINGS, input)) as RpcMap["customModel.importSettings"],
    claudeCli: (() =>
      ipcRenderer.invoke(IPC.CUSTOM_MODEL_CLAUDE_CLI)) as RpcMap["customModel.claudeCli"],
  },

  /** Pi models visual editor — reads/writes ~/.pi/agent/models.json.
   *  apiKey fields are $ENV_VAR references (never plaintext), so returning
   *  them to the renderer is safe. */
  piModels: {
    list: (() => ipcRenderer.invoke(IPC.PI_MODELS_LIST)) as RpcMap["piModels.list"],
    save: ((input) =>
      ipcRenderer.invoke(IPC.PI_MODELS_SAVE, input)) as RpcMap["piModels.save"],
    delete: ((input) =>
      ipcRenderer.invoke(IPC.PI_MODELS_DELETE, input)) as RpcMap["piModels.delete"],
    listAvailable: (() => ipcRenderer.invoke(IPC.PI_MODELS_LIST_AVAILABLE)) as RpcMap["piModels.listAvailable"],
    /** Settings UI eye-icon only — returns cleartext apiKey for display. */
    getApiKey: ((input) =>
      ipcRenderer.invoke(IPC.PI_MODELS_GET_API_KEY, input)) as RpcMap["piModels.getApiKey"],
  },

  /** Terminal Pi session import (~/.pi/agent/sessions → chat sessions). */
  piSessions: {
    scan: ((input) =>
      ipcRenderer.invoke(IPC.PI_SCAN_SESSIONS, input)) as RpcMap["piSessions.scan"],
  },

  /** Codex model providers — third-party Responses-API endpoints driving the
   *  Codex harness (materialized into <CODEX_HOME>/config.toml). Cleartext
   *  keys stay in the encrypted settings map; getApiKey is the settings-UI
   *  eye-icon carve-out only. */
  codexModels: {
    list: (() => ipcRenderer.invoke(IPC.CODEX_MODELS_LIST)) as RpcMap["codexModels.list"],
    save: ((input) =>
      ipcRenderer.invoke(IPC.CODEX_MODELS_SAVE, input)) as RpcMap["codexModels.save"],
    delete: ((input) =>
      ipcRenderer.invoke(IPC.CODEX_MODELS_DELETE, input)) as RpcMap["codexModels.delete"],
    getApiKey: ((input) =>
      ipcRenderer.invoke(IPC.CODEX_MODELS_GET_API_KEY, input)) as RpcMap["codexModels.getApiKey"],
  },

  /** OpenCode (v2) — official-login provider. No endpoint config: login
   *  state lives inside opencode itself (shared with the terminal CLI);
   *  connectKey/logout are desktop-only affordances. */
  opencode: {
    listModels: ((input) =>
      ipcRenderer.invoke(IPC.OPENCODE_LIST_MODELS, input)) as RpcMap["opencode.listModels"],
    authStatus: (() => ipcRenderer.invoke(IPC.OPENCODE_AUTH_STATUS)) as RpcMap["opencode.authStatus"],
    connectKey: ((input) =>
      ipcRenderer.invoke(IPC.OPENCODE_CONNECT_KEY, input)) as RpcMap["opencode.connectKey"],
    logout: ((input) =>
      ipcRenderer.invoke(IPC.OPENCODE_LOGOUT, input)) as RpcMap["opencode.logout"],
  },

  /** Antigravity (`agy acp`) — local CLI probe + model listing + quota usage + accounts. */
  antigravity: {
    listModels: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_LIST_MODELS, input)) as RpcMap["antigravity.listModels"],
    cliStatus: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_CLI_STATUS, input)) as RpcMap["antigravity.cliStatus"],
    usage: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_USAGE, input)) as RpcMap["antigravity.usage"],
    listAccounts: (() =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_LIST_ACCOUNTS)) as RpcMap["antigravity.listAccounts"],
    selectAccount: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_SELECT_ACCOUNT, input)) as RpcMap["antigravity.selectAccount"],
    saveAccount: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_SAVE_ACCOUNT, input)) as RpcMap["antigravity.saveAccount"],
    captureGoogleAccount: ((input) =>
      ipcRenderer.invoke(
        IPC.ANTIGRAVITY_CAPTURE_GOOGLE_ACCOUNT,
        input,
      )) as RpcMap["antigravity.captureGoogleAccount"],
    probeGoogleLogin: (() =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_PROBE_GOOGLE_LOGIN)) as RpcMap["antigravity.probeGoogleLogin"],
    startGoogleLogin: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_START_GOOGLE_LOGIN, input)) as RpcMap["antigravity.startGoogleLogin"],
    submitGoogleLoginCode: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_SUBMIT_GOOGLE_LOGIN_CODE, input)) as RpcMap["antigravity.submitGoogleLoginCode"],
    cancelGoogleLogin: (() =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_CANCEL_GOOGLE_LOGIN)) as RpcMap["antigravity.cancelGoogleLogin"],
    getGoogleLoginState: (() =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_GET_GOOGLE_LOGIN_STATE)) as RpcMap["antigravity.getGoogleLoginState"],
    renameAccount: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_RENAME_ACCOUNT, input)) as RpcMap["antigravity.renameAccount"],
    getApiKey: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_GET_API_KEY, input)) as RpcMap["antigravity.getApiKey"],
    deleteAccount: ((input) =>
      ipcRenderer.invoke(IPC.ANTIGRAVITY_DELETE_ACCOUNT, input)) as RpcMap["antigravity.deleteAccount"],
  },

  /** Color scheme: get/set the preference; theme.changed fires when the
   *  effective theme changes (incl. OS-side changes in 'system' mode). */
  theme: {
    get: (() => ipcRenderer.invoke(IPC.THEME_GET)) as RpcMap["theme.get"],
    set: ((input) =>
      ipcRenderer.invoke(IPC.THEME_SET, input)) as RpcMap["theme.set"],
  },

  /** Fonts for the UI font picker: installed family names enumerated by the
   *  main process (Chromium's queryLocalFonts is unavailable in Electron). */
  fonts: {
    listSystemFamilies: ((input) =>
      ipcRenderer.invoke(
        IPC.FONTS_LIST_SYSTEM_FAMILIES,
        input,
      )) as RpcMap["fonts.listSystemFamilies"],
  },

  /** App + runtime info (version, Electron/Node/Chromium, platform) for the
   *  About panel. Parameterless RPC. */
  app: {
    info: (() => ipcRenderer.invoke(IPC.APP_INFO)) as RpcMap["app.info"],
    /** Check for updates on the GitHub Releases channel. */
    checkForUpdates: (() =>
      ipcRenderer.invoke(IPC.APP_CHECK_FOR_UPDATES)) as RpcMap["app.checkForUpdates"],
    /** Start downloading the pending update (user opted in). */
    downloadUpdate: (() =>
      ipcRenderer.invoke(IPC.APP_DOWNLOAD_UPDATE)) as RpcMap["app.downloadUpdate"],
    /** Quit and install a downloaded update. */
    quitAndInstall: (() =>
      ipcRenderer.invoke(IPC.APP_QUIT_AND_INSTALL)) as RpcMap["app.quitAndInstall"],
    /** Confirm quitting from the quit-confirm dialog (app:quitRequest). Main
     *  sets its quit-confirmed flag and quits. */
    confirmQuit: (() => ipcRenderer.invoke(IPC.APP_CONFIRM_QUIT)) as RpcMap["app.confirmQuit"],
    windowMinimize: (() =>
      ipcRenderer.invoke(IPC.APP_WINDOW_MINIMIZE)) as RpcMap["app.windowMinimize"],
    windowToggleMaximize: (() =>
      ipcRenderer.invoke(IPC.APP_WINDOW_TOGGLE_MAXIMIZE)) as RpcMap["app.windowToggleMaximize"],
    windowClose: (() => ipcRenderer.invoke(IPC.APP_WINDOW_CLOSE)) as RpcMap["app.windowClose"],
    windowIsMaximized: (() =>
      ipcRenderer.invoke(IPC.APP_WINDOW_IS_MAXIMIZED)) as RpcMap["app.windowIsMaximized"],
    /** Fire-and-forget renderer perf mark / longtask entry forwarded to main.log. */
    perfLog: ((input) => ipcRenderer.send(IPC.APP_PERF_LOG, input)) as RpcMap["app.perfLog"],
  },

  /** Open a project root in the OS file manager. Main refuses any path that
   *  isn't an exact match for a known project root, so only directories the
   *  user has added as projects can be opened. */
  shell: {
    openPath: ((input) =>
      ipcRenderer.invoke(IPC.SHELL_OPEN_PATH, input)) as RpcMap["shell.openPath"],
    /** Reveal a file or directory inside a project root in the OS file
     *  manager, selecting it. Used by the file-tree context menu. */
    showItemInFolder: ((input) =>
      ipcRenderer.invoke(
        IPC.SHELL_SHOW_ITEM_IN_FOLDER,
        input,
      )) as RpcMap["shell.showItemInFolder"],
    /** Open a file inside a project root with the OS default application
     *  (e.g. .docx in Word, .pdf in Preview). Used by the editor's
     *  unsupported-file pane. */
    openFile: ((input) =>
      ipcRenderer.invoke(IPC.SHELL_OPEN_FILE, input)) as RpcMap["shell.openFile"],
    /** Reveal a chat image in the OS file manager, selecting the file. The
     *  renderer passes the bytes it is displaying (image blocks carry no
     *  path); main resolves them to the file it saved earlier, or to a cache
     *  copy under userData. Used by the image lightbox's control bar. */
    showImageInFolder: ((input) =>
      ipcRenderer.invoke(
        IPC.SHELL_SHOW_IMAGE_IN_FOLDER,
        input,
      )) as RpcMap["shell.showImageInFolder"],
  },

  /** Filesystem operations for the IDE right panel + diff rendering. Every
   *  path must resolve inside a known project root (main enforces this);
   *  read/list degrade to empty on refusal or failure, write returns ok:false. */
  file: {
    readFile: ((input) =>
      ipcRenderer.invoke(IPC.FILE_READ, input)) as RpcMap["file.readFile"],
    /** Read a binary file as a base64 data URL (image preview). */
    readBinary: ((input) =>
      ipcRenderer.invoke(IPC.FILE_READ_BINARY, input)) as RpcMap["file.readBinary"],
    /** Read a bundled pdf.js asset (CJK CMap / font / wasm) as base64 (PDF
     *  preview) — the file:// renderer can't fetch package files itself. */
    /** Path containment check (no disk access): attachment card click-to-view. */
    isViewable: ((input) =>
      ipcRenderer.invoke(IPC.FILE_IS_VIEWABLE, input)) as RpcMap["file.isViewable"],
    /** Resolve a path/filename against readable external artifacts. */
    resolveExternal: ((input) =>
      ipcRenderer.invoke(IPC.FILE_RESOLVE_EXTERNAL, input)) as RpcMap["file.resolveExternal"],
    /** OS dialog image picker → base64 images (composer 图片 button). */
    pickImages: ((input) =>
      ipcRenderer.invoke(IPC.FILE_PICK_IMAGES, input)) as RpcMap["file.pickImages"],
    /** List one level of a directory (non-recursive) for the file tree. */
    listDir: ((input) =>
      ipcRenderer.invoke(IPC.FILE_LIST_DIR, input)) as RpcMap["file.listDir"],
    /** Recursive file search under a project root (composer @ / add-context). */
    search: ((input) =>
      ipcRenderer.invoke(IPC.FILE_SEARCH, input)) as RpcMap["file.search"],
    /** Grep file contents under a project root (line-level matches). */
    grep: ((input) =>
      ipcRenderer.invoke(IPC.FILE_GREP, input)) as RpcMap["file.grep"],
    /** Write utf-8 content to a file (creates parent dirs). Returns ok. */
    writeFile: ((input) =>
      ipcRenderer.invoke(IPC.FILE_WRITE, input)) as RpcMap["file.writeFile"],
    /** Write base64 binary bytes to a file (creates parent dirs). Returns ok. */
    writeBinary: ((input) =>
      ipcRenderer.invoke(IPC.FILE_WRITE_BINARY, input)) as RpcMap["file.writeBinary"],
    /** Create a directory (recursive). Returns ok. */
    mkdir: ((input) =>
      ipcRenderer.invoke(IPC.FILE_MKDIR, input)) as RpcMap["file.mkdir"],
    /** Delete a file or directory (moves to system trash). Returns ok. */
    delete: ((input) =>
      ipcRenderer.invoke(IPC.FILE_DELETE, input)) as RpcMap["file.delete"],
    /** Rename a file or directory in place. Returns ok. */
    rename: ((input) =>
      ipcRenderer.invoke(IPC.FILE_RENAME, input)) as RpcMap["file.rename"],
    /** Copy a file into a directory (auto-renames on name clash). Returns ok. */
    copy: ((input) =>
      ipcRenderer.invoke(IPC.FILE_COPY, input)) as RpcMap["file.copy"],
    pasteFromClipboard: ((input) =>
      ipcRenderer.invoke(
        IPC.FILE_PASTE_FROM_CLIPBOARD,
        input,
      )) as RpcMap["file.pasteFromClipboard"],
    pasteImagesFromClipboard: ((input) =>
      ipcRenderer.invoke(
        IPC.FILE_PASTE_IMAGES_FROM_CLIPBOARD,
        input,
      )) as RpcMap["file.pasteImagesFromClipboard"],
    /** Resolve a File from an OS drag-and-drop to its absolute filesystem
     *  path (composer external drop). Electron 32 removed File.path; only
     *  the preload can touch webUtils (the sandboxed renderer cannot
     *  require("electron")). "" when the drag has no file backing (web page
     *  drags / virtual items) — callers fall back to the paste pipeline. */
    getPathForFile: (file: File): string => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return "";
      }
    },
  },

  /** ripgrep availability + one-click install (search dialog banner). */
  rg: {
    status: (() => ipcRenderer.invoke(IPC.RG_STATUS)) as RpcMap["rg.status"],
    install: (() => ipcRenderer.invoke(IPC.RG_INSTALL)) as RpcMap["rg.install"],
  },

  /** Clipboard-pasted external files (images / files copied from the OS) →
   *  materialized to a temp path the agent can read (composer paste). */
  clipboardFile: {
    save: ((input) =>
      ipcRenderer.invoke(IPC.CLIPBOARD_SAVE_FILE, input)) as RpcMap["clipboard.saveFile"],
    /** Copy an image data URL onto the OS clipboard (image lightbox 复制). */
    writeImage: ((input) =>
      ipcRenderer.invoke(
        IPC.CLIPBOARD_WRITE_IMAGE,
        input,
      )) as RpcMap["clipboard.writeImage"],
    /** Copy a local file reference onto the OS clipboard (file-tree 复制). */
    writeFile: ((input) =>
      ipcRenderer.invoke(
        IPC.CLIPBOARD_WRITE_FILE,
        input,
      )) as RpcMap["clipboard.writeFile"],
    /** Check whether the OS clipboard currently holds file references. */
    hasFiles: (() =>
      ipcRenderer.invoke(IPC.CLIPBOARD_HAS_FILES)) as RpcMap["clipboard.hasFiles"],
  },

  /** Git operations for the Git panel. All paths must resolve inside a known
   *  project root (main enforces this). Auth for push/pull is handled by the
   *  system's git configuration (SSH keys, credential helpers). */
  git: {
    discoverRepos: ((input) =>
      ipcRenderer.invoke(IPC.GIT_DISCOVER_REPOS, input)) as RpcMap["git.discoverRepos"],
    status: ((input) =>
      ipcRenderer.invoke(IPC.GIT_STATUS, input)) as RpcMap["git.status"],
    stage: ((input) =>
      ipcRenderer.invoke(IPC.GIT_STAGE, input)) as RpcMap["git.stage"],
    unstage: ((input) =>
      ipcRenderer.invoke(IPC.GIT_UNSTAGE, input)) as RpcMap["git.unstage"],
    commit: ((input) =>
      ipcRenderer.invoke(IPC.GIT_COMMIT, input)) as RpcMap["git.commit"],
    push: ((input) =>
      ipcRenderer.invoke(IPC.GIT_PUSH, input)) as RpcMap["git.push"],
    pull: ((input) =>
      ipcRenderer.invoke(IPC.GIT_PULL, input)) as RpcMap["git.pull"],
    diff: ((input) =>
      ipcRenderer.invoke(IPC.GIT_DIFF, input)) as RpcMap["git.diff"],
    fileBlob: ((input) =>
      ipcRenderer.invoke(IPC.GIT_FILE_BLOB, input)) as RpcMap["git.fileBlob"],
    discard: ((input) =>
      ipcRenderer.invoke(IPC.GIT_DISCARD, input)) as RpcMap["git.discard"],
    generateCommitMessage: ((input) =>
      ipcRenderer.invoke(IPC.GIT_GENERATE_COMMIT, input)) as RpcMap["git.generateCommitMessage"],
    cancelGenerateCommitMessage: ((input) =>
      ipcRenderer.invoke(IPC.GIT_CANCEL_GENERATE_COMMIT, input)) as RpcMap["git.cancelGenerateCommitMessage"],
    log: ((input) =>
      ipcRenderer.invoke(IPC.GIT_LOG, input)) as RpcMap["git.log"],
    showCommit: ((input) =>
      ipcRenderer.invoke(IPC.GIT_SHOW_COMMIT, input)) as RpcMap["git.showCommit"],
    showFile: ((input) =>
      ipcRenderer.invoke(IPC.GIT_SHOW_FILE, input)) as RpcMap["git.showFile"],
    listBranches: ((input) =>
      ipcRenderer.invoke(IPC.GIT_LIST_BRANCHES, input)) as RpcMap["git.listBranches"],
    checkout: ((input) =>
      ipcRenderer.invoke(IPC.GIT_CHECKOUT, input)) as RpcMap["git.checkout"],
    deleteBranch: ((input) =>
      ipcRenderer.invoke(IPC.GIT_DELETE_BRANCH, input)) as RpcMap["git.deleteBranch"],
    mergePreview: ((input) =>
      ipcRenderer.invoke(IPC.GIT_MERGE_PREVIEW, input)) as RpcMap["git.mergePreview"],
    merge: ((input) =>
      ipcRenderer.invoke(IPC.GIT_MERGE, input)) as RpcMap["git.merge"],
    mergeAbort: ((input) =>
      ipcRenderer.invoke(IPC.GIT_MERGE_ABORT, input)) as RpcMap["git.mergeAbort"],
    worktreeList: ((input) =>
      ipcRenderer.invoke(IPC.GIT_WORKTREE_LIST, input)) as RpcMap["git.worktreeList"],
    worktreeStatus: ((input) =>
      ipcRenderer.invoke(IPC.GIT_WORKTREE_STATUS, input)) as RpcMap["git.worktreeStatus"],
    worktreeMergeBack: ((input) =>
      ipcRenderer.invoke(IPC.GIT_WORKTREE_MERGE_BACK, input)) as RpcMap["git.worktreeMergeBack"],
    worktreeRemove: ((input) =>
      ipcRenderer.invoke(IPC.GIT_WORKTREE_REMOVE, input)) as RpcMap["git.worktreeRemove"],
  },

  /** Integrated terminal (xterm in renderer ↔ node-pty in main). Paths on
   *  create must resolve inside a known project root (main enforces this). */
  terminal: {
    create: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_CREATE, input)) as RpcMap["terminal.create"],
    write: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_WRITE, input)) as RpcMap["terminal.write"],
    resize: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_RESIZE, input)) as RpcMap["terminal.resize"],
    kill: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_KILL, input)) as RpcMap["terminal.kill"],
    list: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_LIST, input)) as RpcMap["terminal.list"],
    resolveShell: (() =>
      ipcRenderer.invoke(IPC.TERMINAL_RESOLVE_SHELL)) as RpcMap["terminal.resolveShell"],
    cliProbe: (() =>
      ipcRenderer.invoke(IPC.TERMINAL_CLI_PROBE)) as RpcMap["terminal.cliProbe"],
    /** Terminal-CLI management (设置 → Agent → 终端会话类型). */
    cliList: (() =>
      ipcRenderer.invoke(IPC.TERMINAL_CLI_LIST)) as RpcMap["terminal.cliList"],
    cliCheckUpdates: (() =>
      ipcRenderer.invoke(IPC.TERMINAL_CLI_CHECK_UPDATES)) as RpcMap["terminal.cliCheckUpdates"],
    cliInstall: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_CLI_INSTALL, input)) as RpcMap["terminal.cliInstall"],
    cliUninstall: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_CLI_UNINSTALL, input)) as RpcMap["terminal.cliUninstall"],
    saveHistory: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_HISTORY_SAVE, input)) as RpcMap["terminal.saveHistory"],
    loadHistory: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_HISTORY_LOAD, input)) as RpcMap["terminal.loadHistory"],
    suggestTitle: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_SUGGEST_TITLE, input)) as RpcMap["terminal.suggestTitle"],
    resolvePath: ((input) =>
      ipcRenderer.invoke(IPC.TERMINAL_RESOLVE_PATH, input)) as RpcMap["terminal.resolvePath"],
  },

  /** Embedded browser (WebContentsView in main ↔ browser panel in renderer).
   *  The view is an OS-level surface overlaid on the main window; the renderer
   *  measures a placeholder div and syncs pixel bounds via setBounds. Pick mode
   *  injects a script into the page's main world to capture clicked elements. */
  browser: {
    create: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_CREATE, input)) as RpcMap["browser.create"],
    loadUrl: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_LOAD_URL, input)) as RpcMap["browser.loadUrl"],
    goBack: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_GO_BACK, input)) as RpcMap["browser.goBack"],
    goForward: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_GO_FORWARD, input)) as RpcMap["browser.goForward"],
    reload: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_RELOAD, input)) as RpcMap["browser.reload"],
    stop: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_STOP, input)) as RpcMap["browser.stop"],
    setZoom: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_SET_ZOOM, input)) as RpcMap["browser.setZoom"],
    openDevTools: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_OPEN_DEVTOOLS, input)) as RpcMap["browser.openDevTools"],
    findInPage: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_FIND_IN_PAGE, input)) as RpcMap["browser.findInPage"],
    stopFindInPage: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_STOP_FIND_IN_PAGE, input)) as RpcMap["browser.stopFindInPage"],
    openExternal: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_OPEN_EXTERNAL, input)) as RpcMap["browser.openExternal"],
    detectLocalServers: (() =>
      ipcRenderer.invoke(IPC.BROWSER_DETECT_LOCAL_SERVERS)) as RpcMap["browser.detectLocalServers"],
    setBounds: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_SET_BOUNDS, input)) as RpcMap["browser.setBounds"],
    setPickMode: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_SET_PICK_MODE, input)) as RpcMap["browser.setPickMode"],
    syncPickPins: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_SYNC_PICK_PINS, input)) as RpcMap["browser.syncPickPins"],
    focusPickPin: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_FOCUS_PICK_PIN, input)) as RpcMap["browser.focusPickPin"],
    show: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_SHOW, input)) as RpcMap["browser.show"],
    hide: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_HIDE, input)) as RpcMap["browser.hide"],
    setSuppressed: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_SET_SUPPRESSED, input)) as RpcMap["browser.setSuppressed"],
    close: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_CLOSE, input)) as RpcMap["browser.close"],
    captureFrame: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_CAPTURE_FRAME, input)) as RpcMap["browser.captureFrame"],
    bookmarkAdd: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_BOOKMARK_ADD, input)) as RpcMap["browser.bookmarkAdd"],
    bookmarkRemove: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_BOOKMARK_REMOVE, input)) as RpcMap["browser.bookmarkRemove"],
    setDevice: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_SET_DEVICE, input)) as RpcMap["browser.setDevice"],
    clearCache: (() =>
      ipcRenderer.invoke(IPC.BROWSER_CLEAR_CACHE)) as RpcMap["browser.clearCache"],
    clearCookies: (() =>
      ipcRenderer.invoke(IPC.BROWSER_CLEAR_COOKIES)) as RpcMap["browser.clearCookies"],
    historyRemove: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_HISTORY_REMOVE, input)) as RpcMap["browser.historyRemove"],
    historyClear: (() =>
      ipcRenderer.invoke(IPC.BROWSER_HISTORY_CLEAR)) as RpcMap["browser.historyClear"],
    authRespond: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_AUTH_RESPOND, input)) as RpcMap["browser.authRespond"],
    downloadAction: ((input) =>
      ipcRenderer.invoke(IPC.BROWSER_DOWNLOAD_ACTION, input)) as RpcMap["browser.downloadAction"],
    chromeRelayStatus: (() =>
      ipcRenderer.invoke(IPC.BROWSER_CHROME_RELAY_STATUS)) as RpcMap["browser.chromeRelayStatus"],
    chromeRelaySetEnabled: ((input) =>
      ipcRenderer.invoke(
        IPC.BROWSER_CHROME_RELAY_SET_ENABLED,
        input,
      )) as RpcMap["browser.chromeRelaySetEnabled"],
    chromeRelayResetToken: (() =>
      ipcRenderer.invoke(IPC.BROWSER_CHROME_RELAY_RESET_TOKEN)) as RpcMap["browser.chromeRelayResetToken"],
  },

  /** Language servers (LSP): install/enable per language, then sync documents
   *  and forward capability requests (definition/references/hover) to the
   *  server process running in main. All paths must resolve inside a known
   *  project root (main enforces this). */
  lsp: {
    list: (() => ipcRenderer.invoke(IPC.LSP_LIST)) as RpcMap["lsp.list"],
    install: ((input) =>
      ipcRenderer.invoke(IPC.LSP_INSTALL, input)) as RpcMap["lsp.install"],
    installFromFile: ((input) =>
      ipcRenderer.invoke(IPC.LSP_INSTALL_FROM_FILE, input)) as RpcMap["lsp.installFromFile"],
    uninstall: ((input) =>
      ipcRenderer.invoke(IPC.LSP_UNINSTALL, input)) as RpcMap["lsp.uninstall"],
    toggle: ((input) =>
      ipcRenderer.invoke(IPC.LSP_TOGGLE, input)) as RpcMap["lsp.toggle"],
    setPath: ((input) =>
      ipcRenderer.invoke(IPC.LSP_SET_PATH, input)) as RpcMap["lsp.setPath"],
    healthCheck: ((input) =>
      ipcRenderer.invoke(IPC.LSP_HEALTH_CHECK, input)) as RpcMap["lsp.healthCheck"],
    prewarm: ((input) =>
      ipcRenderer.invoke(IPC.LSP_PREWARM, input)) as RpcMap["lsp.prewarm"],
    restart: ((input) =>
      ipcRenderer.invoke(IPC.LSP_RESTART, input)) as RpcMap["lsp.restart"],
    openDocument: ((input) =>
      ipcRenderer.invoke(IPC.LSP_OPEN_DOC, input)) as RpcMap["lsp.openDocument"],
    closeDocument: ((input) =>
      ipcRenderer.invoke(IPC.LSP_CLOSE_DOC, input)) as RpcMap["lsp.closeDocument"],
    didChange: ((input) =>
      ipcRenderer.invoke(IPC.LSP_DID_CHANGE, input)) as RpcMap["lsp.didChange"],
    didSave: ((input) =>
      ipcRenderer.invoke(IPC.LSP_DID_SAVE, input)) as RpcMap["lsp.didSave"],
    request: ((input) =>
      ipcRenderer.invoke(IPC.LSP_REQUEST, input)) as RpcMap["lsp.request"],
  },

  /** GitHub PR / issue management panel. owner/repo travel explicitly from
   *  the renderer (resolved there from project remotes via getContext); main
   *  stays stateless over the REST API. Mutating calls return
   *  `{ ok, error? }` instead of throwing. */
  github: {
    getContext: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_GET_CONTEXT, input)) as RpcMap["github.getContext"],
    getRepo: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_GET_REPO, input)) as RpcMap["github.getRepo"],
    listPulls: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_LIST_PULLS, input)) as RpcMap["github.listPulls"],
    listIssues: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_LIST_ISSUES, input)) as RpcMap["github.listIssues"],
    getPull: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_GET_PULL, input)) as RpcMap["github.getPull"],
    getIssue: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_GET_ISSUE, input)) as RpcMap["github.getIssue"],
    mergePull: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_MERGE_PULL, input)) as RpcMap["github.mergePull"],
    createComment: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_CREATE_COMMENT, input)) as RpcMap["github.createComment"],
    setIssueState: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_SET_ISSUE_STATE, input)) as RpcMap["github.setIssueState"],
    createIssue: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_CREATE_ISSUE, input)) as RpcMap["github.createIssue"],
    createPull: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_CREATE_PULL, input)) as RpcMap["github.createPull"],
    listBranches: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_LIST_BRANCHES, input)) as RpcMap["github.listBranches"],
    setToken: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_SET_TOKEN, input)) as RpcMap["github.setToken"],
    verifyToken: (() =>
      ipcRenderer.invoke(IPC.GITHUB_VERIFY_TOKEN)) as RpcMap["github.verifyToken"],
    startDeviceFlow: (() =>
      ipcRenderer.invoke(IPC.GITHUB_START_DEVICE_FLOW)) as RpcMap["github.startDeviceFlow"],
    pollDeviceFlow: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_POLL_DEVICE_FLOW, input)) as RpcMap["github.pollDeviceFlow"],
    generateIssue: ((input) =>
      ipcRenderer.invoke(IPC.GITHUB_GENERATE_ISSUE, input)) as RpcMap["github.generateIssue"],
  },

  // ── Main-only helpers ──
  /** Open a native folder picker; returns the chosen path or null. */
  pickFolder: (): Promise<{ path: string | null }> =>
    ipcRenderer.invoke("dialog:pickFolder"),
  /** Open a native multi-file picker (project-external files allowed).
   *  Returns the selected absolute paths; empty when the user cancels. */
  pickFiles: ((input) =>
    ipcRenderer.invoke(IPC.DIALOG_PICK_FILES, input)) as RpcMap["dialog.pickFiles"],

  /** Skill discovery + management. `list` scans ~/.mcode/skills + the active
   *  project's .claude/skills; read/save/delete operate on a single skill.
   *  scanSources/import support importing skills from external tools. */
  skills: {
    list: ((input) =>
      ipcRenderer.invoke(IPC.SKILLS_LIST, input)) as RpcMap["skills.list"],
    read: ((input) =>
      ipcRenderer.invoke(IPC.SKILLS_READ, input)) as RpcMap["skills.read"],
    save: ((input) =>
      ipcRenderer.invoke(IPC.SKILLS_SAVE, input)) as RpcMap["skills.save"],
    delete: ((input) =>
      ipcRenderer.invoke(IPC.SKILLS_DELETE, input)) as RpcMap["skills.delete"],
    scanSources: ((input) =>
      ipcRenderer.invoke(IPC.SKILLS_SCAN_SOURCES, input)) as RpcMap["skills.scanSources"],
    import: ((input) =>
      ipcRenderer.invoke(IPC.SKILLS_IMPORT, input)) as RpcMap["skills.import"],
  },

  /** MCP server management (settings panel): list the three server sources
   *  (user config file / project .mcp.json / built-in browser server), toggle
   *  them, add/remove user-scope servers, and import from the local Claude
   *  CLI config. Changes take effect on the next turn. */
  /** Desktop computer-use (`mcode-desktop` / `cua-driver`) management & kill switch. */
  desktop: {
    status: ((input) =>
      ipcRenderer.invoke(IPC.DESKTOP_STATUS, input)) as RpcMap["desktop.status"],
    checkUpdate: (() =>
      ipcRenderer.invoke(IPC.DESKTOP_CHECK_UPDATE)) as RpcMap["desktop.checkUpdate"],
    install: ((input) =>
      ipcRenderer.invoke(IPC.DESKTOP_INSTALL, input)) as RpcMap["desktop.install"],
    installLocal: ((input) =>
      ipcRenderer.invoke(IPC.DESKTOP_INSTALL_LOCAL, input)) as RpcMap["desktop.installLocal"],
    uninstall: (() =>
      ipcRenderer.invoke(IPC.DESKTOP_UNINSTALL)) as RpcMap["desktop.uninstall"],
    rollback: (() =>
      ipcRenderer.invoke(IPC.DESKTOP_ROLLBACK)) as RpcMap["desktop.rollback"],
    trustedAppsList: (() =>
      ipcRenderer.invoke(IPC.DESKTOP_TRUSTED_APPS_LIST)) as RpcMap["desktop.trustedAppsList"],
    trustedAppsSave: ((input) =>
      ipcRenderer.invoke(IPC.DESKTOP_TRUSTED_APPS_SAVE, input)) as RpcMap["desktop.trustedAppsSave"],
    emergencyStop: (() =>
      ipcRenderer.invoke(IPC.DESKTOP_EMERGENCY_STOP)) as RpcMap["desktop.emergencyStop"],
    resume: (() =>
      ipcRenderer.invoke(IPC.DESKTOP_RESUME)) as RpcMap["desktop.resume"],
  },

  mcp: {
    list: ((input) =>
      ipcRenderer.invoke(IPC.MCP_LIST, input)) as RpcMap["mcp.list"],
    toggle: ((input) =>
      ipcRenderer.invoke(IPC.MCP_TOGGLE, input)) as RpcMap["mcp.toggle"],
    authorize: ((input) =>
      ipcRenderer.invoke(IPC.MCP_AUTHORIZE, input)) as RpcMap["mcp.authorize"],
    unauthorize: ((input) =>
      ipcRenderer.invoke(IPC.MCP_UNAUTHORIZE, input)) as RpcMap["mcp.unauthorize"],
    save: ((input) =>
      ipcRenderer.invoke(IPC.MCP_SAVE, input)) as RpcMap["mcp.save"],
    remove: ((input) =>
      ipcRenderer.invoke(IPC.MCP_REMOVE, input)) as RpcMap["mcp.remove"],
    scanImport: ((input) =>
      ipcRenderer.invoke(IPC.MCP_SCAN_IMPORT, input)) as RpcMap["mcp.scanImport"],
    import: ((input) =>
      ipcRenderer.invoke(IPC.MCP_IMPORT, input)) as RpcMap["mcp.import"],
  },

  /** Output styles (settings panel): list built-in + user styles. The
   *  selection is persisted via the generic setting channels and applies to
   *  Claude sessions from the next turn. */
  outputStyle: {
    list: ((input) =>
      ipcRenderer.invoke(IPC.OUTPUT_STYLE_LIST, input)) as RpcMap["outputStyle.list"],
  },

  /** Usage stats (settings panel): aggregated token/cost usage over the
   *  persisted per-turn history (summary + per-model + per-day heatmap). */
  usage: {
    stats: ((input) =>
      ipcRenderer.invoke(IPC.USAGE_STATS, input)) as RpcMap["usage.stats"],
  },

  /** Probe whether the default provider is functional. */
  claudeHealthCheck: (): Promise<{
    installed: boolean;
    source: string | null;
    command: string | null;
  }> => ipcRenderer.invoke("claude:healthCheck"),

  /** Mobile companion (LAN pairing + device management) — drives the PC-side
   *  "connect phone" dialog. The mobile HTTP server + pairing handshake itself
   *  lives in main; this only exposes start/cancel/list/revoke/status. */
  mobile: {
    startPairing: ((input) =>
      ipcRenderer.invoke(IPC.MOBILE_START_PAIRING, input)) as RpcMap["mobile.startPairing"],
    getPairing: (() => ipcRenderer.invoke(IPC.MOBILE_GET_PAIRING)) as RpcMap["mobile.getPairing"],
    cancelPairing: (() => ipcRenderer.invoke(IPC.MOBILE_CANCEL_PAIRING)) as RpcMap["mobile.cancelPairing"],
    listDevices: (() => ipcRenderer.invoke(IPC.MOBILE_LIST_DEVICES)) as RpcMap["mobile.listDevices"],
    revokeDevice: ((input) =>
      ipcRenderer.invoke(IPC.MOBILE_REVOKE_DEVICE, input)) as RpcMap["mobile.revokeDevice"],
    getStatus: (() => ipcRenderer.invoke(IPC.MOBILE_GET_STATUS)) as RpcMap["mobile.getStatus"],
    setHostName: ((input) =>
      ipcRenderer.invoke(IPC.MOBILE_SET_HOST_NAME, input)) as RpcMap["mobile.setHostName"],
    getActiveCount: (() => ipcRenderer.invoke(IPC.MOBILE_GET_ACTIVE_COUNT)) as RpcMap["mobile.getActiveCount"],
  },

  /** Remote Mcode computers — discover on shared VPS, pair, and open in
   *  independent desktop windows isolated from this PC's local IPC. */
  remoteHosts: {
    list: (() => ipcRenderer.invoke(IPC.REMOTE_HOSTS_LIST)) as RpcMap["remoteHosts.list"],
    discover: ((input) =>
      ipcRenderer.invoke(IPC.REMOTE_HOSTS_DISCOVER, input)) as RpcMap["remoteHosts.discover"],
    probe: ((input) =>
      ipcRenderer.invoke(IPC.REMOTE_HOSTS_PROBE, input)) as RpcMap["remoteHosts.probe"],
    pair: ((input) =>
      ipcRenderer.invoke(IPC.REMOTE_HOSTS_PAIR, input)) as RpcMap["remoteHosts.pair"],
    rename: ((input) =>
      ipcRenderer.invoke(IPC.REMOTE_HOSTS_RENAME, input)) as RpcMap["remoteHosts.rename"],
    remove: ((input) =>
      ipcRenderer.invoke(IPC.REMOTE_HOSTS_REMOVE, input)) as RpcMap["remoteHosts.remove"],
    openWindow: ((input) =>
      ipcRenderer.invoke(IPC.REMOTE_HOSTS_OPEN_WINDOW, input)) as RpcMap["remoteHosts.openWindow"],
    listOpen: (() =>
      ipcRenderer.invoke(IPC.REMOTE_HOSTS_LIST_OPEN)) as RpcMap["remoteHosts.listOpen"],
  },

  /** Relay (SSH-based remote access via user's own VPS) — drives the PC-side
   *  "remote access" panel. Save/read VPS config, connect/disconnect. */
  relay: {
    saveConfig: ((input) =>
      ipcRenderer.invoke(IPC.RELAY_SAVE_CONFIG, input)) as RpcMap["relay.saveConfig"],
    getConfig: (() => ipcRenderer.invoke(IPC.RELAY_GET_CONFIG)) as RpcMap["relay.getConfig"],
    connect: (() => ipcRenderer.invoke(IPC.RELAY_CONNECT)) as RpcMap["relay.connect"],
    disconnect: (() => ipcRenderer.invoke(IPC.RELAY_DISCONNECT)) as RpcMap["relay.disconnect"],
    status: (() => ipcRenderer.invoke(IPC.RELAY_STATUS)) as RpcMap["relay.status"],
  },

  /** Automations (scheduled tasks): CRUD + manual run + paged run history.
   *  Lifecycle changes arrive over `on.automationEvent`; the page re-lists
   *  on each push (the task table is small — no diff protocol). */
  automation: {
    list: (() => ipcRenderer.invoke(IPC.AUTOMATION_LIST)) as RpcMap["automation.list"],
    save: ((input) =>
      ipcRenderer.invoke(IPC.AUTOMATION_SAVE, input)) as RpcMap["automation.save"],
    remove: ((input) =>
      ipcRenderer.invoke(IPC.AUTOMATION_DELETE, input)) as RpcMap["automation.delete"],
    restore: ((input) =>
      ipcRenderer.invoke(IPC.AUTOMATION_RESTORE, input)) as RpcMap["automation.restore"],
    setEnabled: ((input) =>
      ipcRenderer.invoke(IPC.AUTOMATION_SET_ENABLED, input)) as RpcMap["automation.setEnabled"],
    runNow: ((input) =>
      ipcRenderer.invoke(IPC.AUTOMATION_RUN_NOW, input)) as RpcMap["automation.runNow"],
    parseIntent: ((input) =>
      ipcRenderer.invoke(IPC.AUTOMATION_PARSE_INTENT, input)) as RpcMap["automation.parseIntent"],
  },

  /** Agent runtimes (settings panel): the download-on-demand codex/pi
   *  payloads. install() resolves when the whole pipeline finished; live
   *  progress arrives over `on.runtimesEvent`. checkUpdates is the manual
   *  "check for updates" click (registry latest + compat list verdicts);
   *  rollback deletes the newest managed version to fall back to the
   *  previous one. claudeCli reports the USER'S Claude CLI (installed /
   *  version / meets the minimum) — the provider picker's availability gate
   *  for claude-sdk, since sessions spawn that CLI directly. */
  runtimes: {
    claudeCli: ((input) =>
      ipcRenderer.invoke(IPC.RUNTIMES_CLAUDE_CLI, input)) as RpcMap["runtimes.claudeCli"],
    piCli: ((input) =>
      ipcRenderer.invoke(IPC.RUNTIMES_PI_CLI, input)) as RpcMap["runtimes.piCli"],
    codexCli: ((input) =>
      ipcRenderer.invoke(IPC.RUNTIMES_CODEX_CLI, input)) as RpcMap["runtimes.codexCli"],
  },

  /** Plugin Apps v2 (docs/plugin-platform-v2-plan.md): themes/syntaxes/panels/customEditors/trusted-worker. */
  pluginApps: {
    list: (() => ipcRenderer.invoke(IPC.PLUGIN_APPS_LIST)) as RpcMap["pluginApps.list"],
    getDataContributions: (() =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_GET_DATA_CONTRIBUTIONS)) as RpcMap["pluginApps.getDataContributions"],
    installLocal: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_INSTALL_LOCAL, input)) as RpcMap["pluginApps.installLocal"],
    installGit: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_INSTALL_GIT, input)) as RpcMap["pluginApps.installGit"],
    installMarketplace: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_INSTALL_MARKETPLACE, input)) as RpcMap["pluginApps.installMarketplace"],
    approve: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_APPROVE, input)) as RpcMap["pluginApps.approve"],
    setEnabled: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_SET_ENABLED, input)) as RpcMap["pluginApps.setEnabled"],
    remove: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_REMOVE, input)) as RpcMap["pluginApps.remove"],
    devAdd: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_DEV_ADD, input)) as RpcMap["pluginApps.devAdd"],
    devRemove: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_DEV_REMOVE, input)) as RpcMap["pluginApps.devRemove"],
    discoverInProject: ((input) =>
      ipcRenderer.invoke(
        IPC.PLUGIN_APPS_DISCOVER_IN_PROJECT,
        input,
      )) as RpcMap["pluginApps.discoverInProject"],
    catalogList: ((input) =>
      ipcRenderer.invoke(
        IPC.PLUGIN_APPS_CATALOG_LIST,
        input ?? {},
      )) as RpcMap["pluginApps.catalogList"],
    catalogInstall: ((input) =>
      ipcRenderer.invoke(
        IPC.PLUGIN_APPS_CATALOG_INSTALL,
        input,
      )) as RpcMap["pluginApps.catalogInstall"],
    getSettings: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_GET_SETTINGS, input)) as RpcMap["pluginApps.getSettings"],
    setSettings: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_SET_SETTINGS, input)) as RpcMap["pluginApps.setSettings"],
    registerFrame: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_REGISTER_FRAME, input)) as RpcMap["pluginApps.registerFrame"],
    editorOpen: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_EDITOR_OPEN, input)) as RpcMap["pluginApps.editorOpen"],
    editorClose: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_EDITOR_CLOSE, input)) as RpcMap["pluginApps.editorClose"],
    editorFlush: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_EDITOR_FLUSH, input)) as RpcMap["pluginApps.editorFlush"],
    editorSave: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_EDITOR_SAVE, input)) as RpcMap["pluginApps.editorSave"],
    editorReload: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_EDITOR_RELOAD, input)) as RpcMap["pluginApps.editorReload"],
    workerAction: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_WORKER_ACTION, input)) as RpcMap["pluginApps.workerAction"],
    resync: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_RESYNC, input)) as RpcMap["pluginApps.resync"],
    update: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_UPDATE, input)) as RpcMap["pluginApps.update"],
    checkUpdates: ((input) =>
      ipcRenderer.invoke(
        IPC.PLUGIN_APPS_CHECK_UPDATES,
        input ?? {},
      )) as RpcMap["pluginApps.checkUpdates"],
    listMentions: (() =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_LIST_MENTIONS)) as RpcMap["pluginApps.listMentions"],
    searchMention: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_SEARCH_MENTION, input)) as RpcMap["pluginApps.searchMention"],
    resolveMention: ((input) =>
      ipcRenderer.invoke(IPC.PLUGIN_APPS_RESOLVE_MENTION, input)) as RpcMap["pluginApps.resolveMention"],
  },

  /** Persistent local AI coordinators (Bots). */
  bot: {
    list: (() => ipcRenderer.invoke(IPC.BOT_LIST)) as RpcMap["bot.list"],
    get: ((input) => ipcRenderer.invoke(IPC.BOT_GET, input)) as RpcMap["bot.get"],
    templates: (() => ipcRenderer.invoke(IPC.BOT_TEMPLATES)) as RpcMap["bot.templates"],
    create: ((input) => ipcRenderer.invoke(IPC.BOT_CREATE, input)) as RpcMap["bot.create"],
    update: ((input) => ipcRenderer.invoke(IPC.BOT_UPDATE, input)) as RpcMap["bot.update"],
    delete: ((input) => ipcRenderer.invoke(IPC.BOT_DELETE, input)) as RpcMap["bot.delete"],
    pin: ((input) => ipcRenderer.invoke(IPC.BOT_PIN, input)) as RpcMap["bot.pin"],
    reorder: ((input) => ipcRenderer.invoke(IPC.BOT_REORDER, input)) as RpcMap["bot.reorder"],
    readHomeFiles: ((input) =>
      ipcRenderer.invoke(IPC.BOT_READ_HOME_FILES, input)) as RpcMap["bot.readHomeFiles"],
    saveHomeFile: ((input) =>
      ipcRenderer.invoke(IPC.BOT_SAVE_HOME_FILE, input)) as RpcMap["bot.saveHomeFile"],
    restoreMemory: ((input) =>
      ipcRenderer.invoke(IPC.BOT_RESTORE_MEMORY, input)) as RpcMap["bot.restoreMemory"],
    openHomeChat: ((input) =>
      ipcRenderer.invoke(IPC.BOT_OPEN_HOME_CHAT, input)) as RpcMap["bot.openHomeChat"],
    bootstrapSoul: ((input) =>
      ipcRenderer.invoke(IPC.BOT_BOOTSTRAP_SOUL, input)) as RpcMap["bot.bootstrapSoul"],
    startChat: ((input) =>
      ipcRenderer.invoke(IPC.BOT_START_CHAT, input)) as RpcMap["bot.startChat"],
    listSessions: ((input) =>
      ipcRenderer.invoke(IPC.BOT_LIST_SESSIONS, input)) as RpcMap["bot.listSessions"],
    listItems: ((input) =>
      ipcRenderer.invoke(IPC.BOT_ITEMS_LIST, input)) as RpcMap["bot.listItems"],
    needsYouCounts: (() =>
      ipcRenderer.invoke(IPC.BOT_ITEMS_COUNTS)) as RpcMap["bot.needsYouCounts"],
    needsYouSummaries: (() =>
      ipcRenderer.invoke(IPC.BOT_ITEMS_SUMMARIES)) as RpcMap["bot.needsYouSummaries"],
    answerItem: ((input) =>
      ipcRenderer.invoke(IPC.BOT_ITEM_ANSWER, input)) as RpcMap["bot.answerItem"],
    setItemStatus: ((input) =>
      ipcRenderer.invoke(IPC.BOT_ITEM_SET_STATUS, input)) as RpcMap["bot.setItemStatus"],
    deleteItem: ((input) =>
      ipcRenderer.invoke(IPC.BOT_ITEM_DELETE, input)) as RpcMap["bot.deleteItem"],
    stopWorker: ((input) =>
      ipcRenderer.invoke(IPC.BOT_WORKER_STOP, input)) as RpcMap["bot.stopWorker"],
    stopDelegation: ((input) =>
      ipcRenderer.invoke(IPC.BOT_DELEGATION_STOP, input)) as RpcMap["bot.stopDelegation"],
    resetContext: ((input) =>
      ipcRenderer.invoke(IPC.BOT_RESET_CONTEXT, input)) as RpcMap["bot.resetContext"],
    switchSessionProvider: ((input) =>
      ipcRenderer.invoke(
        IPC.BOT_SWITCH_SESSION_PROVIDER,
        input,
      )) as RpcMap["bot.switchSessionProvider"],
    getMemorySnapshot: ((input) =>
      ipcRenderer.invoke(IPC.BOT_GET_MEMORY_SNAPSHOT, input)) as RpcMap["bot.getMemorySnapshot"],
    readMemoryTopic: ((input) =>
      ipcRenderer.invoke(IPC.BOT_READ_MEMORY_TOPIC, input)) as RpcMap["bot.readMemoryTopic"],
    saveMemoryTopic: ((input) =>
      ipcRenderer.invoke(IPC.BOT_SAVE_MEMORY_TOPIC, input)) as RpcMap["bot.saveMemoryTopic"],
    listBlocklist: ((input) =>
      ipcRenderer.invoke(IPC.BOT_LIST_BLOCKLIST, input)) as RpcMap["bot.listBlocklist"],
    removeBlocklist: ((input) =>
      ipcRenderer.invoke(IPC.BOT_REMOVE_BLOCKLIST, input)) as RpcMap["bot.removeBlocklist"],
    listSkills: ((input) =>
      ipcRenderer.invoke(IPC.BOT_LIST_SKILLS, input)) as RpcMap["bot.listSkills"],
    listGuardAudit: ((input) =>
      ipcRenderer.invoke(IPC.BOT_LIST_GUARD_AUDIT, input)) as RpcMap["bot.listGuardAudit"],
    previewContext: ((input) =>
      ipcRenderer.invoke(IPC.BOT_PREVIEW_CONTEXT, input)) as RpcMap["bot.previewContext"],
    listDelegations: ((input) =>
      ipcRenderer.invoke(IPC.BOT_LIST_DELEGATIONS, input)) as RpcMap["bot.listDelegations"],
    // Phase 3: External IM Channels
    listChannels: ((input) =>
      ipcRenderer.invoke(IPC.BOT_LIST_CHANNELS, input)) as RpcMap["bot.listChannels"],
    saveChannel: ((input) =>
      ipcRenderer.invoke(IPC.BOT_SAVE_CHANNEL, input)) as RpcMap["bot.saveChannel"],
    deleteChannel: ((input) =>
      ipcRenderer.invoke(IPC.BOT_DELETE_CHANNEL, input)) as RpcMap["bot.deleteChannel"],
    toggleChannel: ((input) =>
      ipcRenderer.invoke(IPC.BOT_TOGGLE_CHANNEL, input)) as RpcMap["bot.toggleChannel"],
    reconnectChannel: ((input) =>
      ipcRenderer.invoke(IPC.BOT_RECONNECT_CHANNEL, input)) as RpcMap["bot.reconnectChannel"],
    testChannel: ((input) =>
      ipcRenderer.invoke(IPC.BOT_TEST_CHANNEL, input)) as RpcMap["bot.testChannel"],
    createChannelPairCode: ((input) =>
      ipcRenderer.invoke(IPC.BOT_CREATE_CHANNEL_PAIR_CODE, input)) as RpcMap["bot.createChannelPairCode"],
    addMember: ((input) =>
      ipcRenderer.invoke(IPC.BOT_ADD_MEMBER, input)) as RpcMap["bot.addMember"],
    removeMember: ((input) =>
      ipcRenderer.invoke(IPC.BOT_REMOVE_MEMBER, input)) as RpcMap["bot.removeMember"],
    // Phase 4: Proactive Bot Routines & Loops
    listRoutines: ((input) =>
      ipcRenderer.invoke(IPC.BOT_LIST_ROUTINES, input)) as RpcMap["bot.listRoutines"],
    upsertRoutine: ((input) =>
      ipcRenderer.invoke(IPC.BOT_UPSERT_ROUTINE, input)) as RpcMap["bot.upsertRoutine"],
    toggleRoutine: ((input) =>
      ipcRenderer.invoke(IPC.BOT_TOGGLE_ROUTINE, input)) as RpcMap["bot.toggleRoutine"],
    runRoutineNow: ((input) =>
      ipcRenderer.invoke(IPC.BOT_RUN_ROUTINE_NOW, input)) as RpcMap["bot.runRoutineNow"],
    deleteRoutine: ((input) =>
      ipcRenderer.invoke(IPC.BOT_DELETE_ROUTINE, input)) as RpcMap["bot.deleteRoutine"],
    configureBuiltinLoop: ((input) =>
      ipcRenderer.invoke(IPC.BOT_CONFIGURE_BUILTIN_LOOP, input)) as RpcMap["bot.configureBuiltinLoop"],
    runBuiltinLoopNow: ((input) =>
      ipcRenderer.invoke(IPC.BOT_RUN_BUILTIN_LOOP_NOW, input)) as RpcMap["bot.runBuiltinLoopNow"],
  },

  // ── Push events (main → renderer) ──
  on: {
    pluginAppsEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "pluginApps:event" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.PLUGIN_APPS_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.PLUGIN_APPS_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.PLUGIN_APPS_EVENT, listener);
      };
    },
    /** Subscribe to claude:event push channel. Returns an unsubscribe fn. */
    claudeEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "claude:event" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.CLAUDE_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.CLAUDE_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.CLAUDE_EVENT, listener);
      };
    },
    /** Automation lifecycle pushes: a task row changed (run started/finished,
     *  status flip, prune). `automationId` is null for list-level churn. */
    automationEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "automation:event" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.AUTOMATION_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.AUTOMATION_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.AUTOMATION_EVENT, listener);
      };
    },
    /** Subscribe to session:titleUpdated push channel. Fired when the main
     *  process's background title-gen routine overwrites a session's title.
     *  The renderer patches its in-memory session lists from this; no IPC
     *  round-trip needed (the DB is already updated). */
    sessionTitleUpdated(handler: (msg: Extract<MainToRendererMessage, { channel: "session:titleUpdated" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.SESSION_TITLE_UPDATED) handler(msg);
      };
      ipcRenderer.on(IPC.SESSION_TITLE_UPDATED, listener);
      return () => {
        ipcRenderer.off(IPC.SESSION_TITLE_UPDATED, listener);
      };
    },
    terminalData(handler: (msg: Extract<MainToRendererMessage, { channel: "terminal:data" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.TERMINAL_DATA) handler(msg);
      };
      ipcRenderer.on(IPC.TERMINAL_DATA, listener);
      return () => {
        ipcRenderer.off(IPC.TERMINAL_DATA, listener);
      };
    },
    /** Fires when a PTY exits (shell `exit`, crash, or kill). */
    terminalExit(handler: (msg: Extract<MainToRendererMessage, { channel: "terminal:exit" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.TERMINAL_EXIT) handler(msg);
      };
      ipcRenderer.on(IPC.TERMINAL_EXIT, listener);
      return () => {
        ipcRenderer.off(IPC.TERMINAL_EXIT, listener);
      };
    },
    /** LSP push events: diagnostics, server log messages, and running-state
     *  changes. Filter by `msg.type` in the handler. */
    lspEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "lsp:event" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.LSP_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.LSP_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.LSP_EVENT, listener);
      };
    },
    /** Browser push events: navigation (URL/title/back/forward), loading state,
     *  pickResult (a clicked element's data), and crashed. Filter by `msg.type`
     *  and `msg.browserId` in the handler. */
    browserEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "browser:event" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.BROWSER_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.BROWSER_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.BROWSER_EVENT, listener);
      };
    },
    /** Fires when the effective theme changes (user picked one, or OS changed
     *  while in 'system' mode). */
    themeChanged(handler: (msg: Extract<MainToRendererMessage, { channel: "theme:changed" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.THEME_CHANGED) handler(msg);
      };
      ipcRenderer.on(IPC.THEME_CHANGED, listener);
      return () => {
        ipcRenderer.off(IPC.THEME_CHANGED, listener);
      };
    },
    /** Fires when the updater finds a newer version on the release channel.
     *  autoDownload is off, so the renderer should prompt the user to download. */
    updateAvailable(handler: (msg: Extract<MainToRendererMessage, { channel: "update:available" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.UPDATE_AVAILABLE) handler(msg);
      };
      ipcRenderer.on(IPC.UPDATE_AVAILABLE, listener);
      return () => {
        ipcRenderer.off(IPC.UPDATE_AVAILABLE, listener);
      };
    },
    /** Fires repeatedly while an update downloads, carrying percent + byte
     *  counts so the About panel can render a progress bar. */
    updateDownloadProgress(handler: (msg: Extract<MainToRendererMessage, { channel: "update:downloadProgress" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.UPDATE_DOWNLOAD_PROGRESS) handler(msg);
      };
      ipcRenderer.on(IPC.UPDATE_DOWNLOAD_PROGRESS, listener);
      return () => {
        ipcRenderer.off(IPC.UPDATE_DOWNLOAD_PROGRESS, listener);
      };
    },
    /** Fires when a downloaded update is ready to install. */
    updateDownloaded(handler: (msg: Extract<MainToRendererMessage, { channel: "update:downloaded" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.UPDATE_DOWNLOADED) handler(msg);
      };
      ipcRenderer.on(IPC.UPDATE_DOWNLOADED, listener);
      return () => {
        ipcRenderer.off(IPC.UPDATE_DOWNLOADED, listener);
      };
    },
    /** Fires when the main window gains or loses focus (app switch, minimize,
     *  restore). The renderer uses this to decide whether background events
     *  warrant an OS notification or just an in-app badge. */
    windowFocusChanged(handler: (msg: Extract<MainToRendererMessage, { channel: "window:focusChanged" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.WINDOW_FOCUS_CHANGED) handler(msg);
      };
      ipcRenderer.on(IPC.WINDOW_FOCUS_CHANGED, listener);
      return () => {
        ipcRenderer.off(IPC.WINDOW_FOCUS_CHANGED, listener);
      };
    },
    /** Fires when the main window maximizes or unmaximizes (syncs custom window controls). */
    windowMaximizedChanged(handler: (msg: Extract<MainToRendererMessage, { channel: "window:maximizedChanged" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.WINDOW_MAXIMIZED_CHANGED) handler(msg);
      };
      ipcRenderer.on(IPC.WINDOW_MAXIMIZED_CHANGED, listener);
      return () => {
        ipcRenderer.off(IPC.WINDOW_MAXIMIZED_CHANGED, listener);
      };
    },
    /** Fires when the user clicks an OS notification. Main has already shown +
     *  focused the window; this event tells the renderer which session to
     *  navigate to. */
    notificationFocusSession(handler: (msg: Extract<MainToRendererMessage, { channel: "notification:focusSession" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.NOTIFICATION_FOCUS_SESSION) handler(msg);
      };
      ipcRenderer.on(IPC.NOTIFICATION_FOCUS_SESSION, listener);
      return () => {
        ipcRenderer.off(IPC.NOTIFICATION_FOCUS_SESSION, listener);
      };
    },
    /** Relay state changes (connecting, deployed, connected, error). */
    relayEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "relay:event" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.RELAY_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.RELAY_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.RELAY_EVENT, listener);
      };
    },
    /** Fires when the user closes the window while GUI chat turns are still
     *  running — main has intercepted the close and waits for
     *  `app.confirmQuit` before quitting. The renderer shows the confirm
     *  dialog. */
    appQuitRequest(handler: (msg: Extract<MainToRendererMessage, { channel: "app:quitRequest" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.APP_QUIT_REQUEST) handler(msg);
      };
      ipcRenderer.on(IPC.APP_QUIT_REQUEST, listener);
      return () => {
        ipcRenderer.off(IPC.APP_QUIT_REQUEST, listener);
      };
    },
    /** Desktop computer-use driver install progress & live activity events. */
    desktopEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "desktop:event" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.DESKTOP_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.DESKTOP_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.DESKTOP_EVENT, listener);
      };
    },
    /** Antigravity in-app Google OAuth login progress & completion events. */
    antigravityLoginEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "antigravity:loginEvent" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.ANTIGRAVITY_LOGIN_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.ANTIGRAVITY_LOGIN_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.ANTIGRAVITY_LOGIN_EVENT, listener);
      };
    },
    /** Bot lifecycle / files / items / channel status push events. */
    botEvent(handler: (msg: Extract<MainToRendererMessage, { channel: "bot:event" }>) => void): () => void {
      const listener = (_e: unknown, msg: MainToRendererMessage) => {
        if (msg.channel === IPC.BOT_EVENT) handler(msg);
      };
      ipcRenderer.on(IPC.BOT_EVENT, listener);
      return () => {
        ipcRenderer.off(IPC.BOT_EVENT, listener);
      };
    },
  },
} as const;

contextBridge.exposeInMainWorld("api", api);
// Explicit Electron marker — read by renderer/lib/platform.ts to pick the
// desktop vs. web shell. Deliberately NOT derived from UA: Electron-based
// third-party webviews (which have no preload) would otherwise be mis-classed
// as the desktop shell. Only a real Mcode window (with this preload) carries
// the marker, and it's set before any page script runs, so the check is
// immune to module-evaluation order.
contextBridge.exposeInMainWorld("mcodeElectron", true);

// Type declaration so the renderer sees `window.api`.
export type Api = typeof api;
