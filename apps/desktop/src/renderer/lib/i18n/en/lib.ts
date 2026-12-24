/** English mirror of `zh/lib.ts`. */
export const en = {
  /* ── shared ── */
  "lib.untitledSession": "Untitled session",

  /* ── lib/gestures.ts + useMouseGestures (gesture badge) ── */
  "lib.gestures.unrecognized": "No matching gesture",

  /* ── lib/commands.ts (command palette labels) ── */
  "lib.commands.closeTab": "Close current tab",
  "lib.commands.closeSession": "Close current session",
  "lib.commands.closeFocusedFile": "Close current file",
  "lib.commands.closeFocusedPlan": "Close plan tab",
  "lib.commands.openPalette": "Open command palette",
  "lib.commands.rightPanelFiles": "Right panel: files",
  "lib.commands.rightPanelPrevTab": "Right panel: previous tab",
  "lib.commands.rightPanelNextTab": "Right panel: next tab",
  "lib.commands.searchFiles": "Search files",
  "lib.commands.rightPanelGit": "Right panel: Git",
  "lib.commands.rightPanelTurns": "Right panel: turn flow",
  "lib.commands.openSettings": "Open settings",
  "lib.commands.openSchedCenter": "Open Scheduled Tasks Center",
  "lib.commands.newSchedTask": "New scheduled task",
  "lib.commands.navBack": "Editor: go back",
  "lib.commands.navForward": "Editor: go forward",
  "lib.commands.focusComposer": "Focus chat input",
  "lib.commands.voiceDictation": "Voice input (hold to talk / tap to toggle)",
  "lib.commands.toggleLeft": "Toggle left sidebar",
  "lib.commands.toggleRight": "Toggle right sidebar",
  "lib.commands.toggleTerminal": "Toggle bottom terminal",
  "lib.commands.toggleBrowser": "Toggle browser panel",
  "lib.commands.openSideChat": "Sub-sessions (won't interrupt the session)",
  "lib.commands.toggleWide": "Toggle wide mode (chat + panel)",
  "lib.commands.editorPlacementCenter": "Editor layout: center pane (full)",
  "lib.commands.editorPlacementCenterSplit": "Editor layout: center split (with chat)",
  "lib.commands.editorPlacementSidebar": "Editor layout: right sidebar preview",
  "lib.commands.themeLight": "Theme: light",
  "lib.commands.themeDark": "Theme: dark",
  "lib.commands.themeToggle": "Toggle light/dark theme",
  "lib.commands.switchToSession": "Switch to session: {title}",
  "lib.commands.prevSessionTab": "Switch to previous session tab",
  "lib.commands.nextSessionTab": "Switch to next session tab",
  "lib.commands.switchTabIndex": "Switch to session tab {n}",
  "lib.commands.switchTabLast": "Switch to last session tab",

  /* ── lib/contextWindow.ts ── */
  "lib.context.title": "Context usage",
  "lib.context.input": "Input",
  "lib.context.cacheRead": "Cache read",
  "lib.context.cacheHit": "Cache hit",
  "lib.context.output": "Output",
  "lib.context.processed": "Processed this turn",

  /* ── lib/time.ts ── */
  "lib.time.justNow": "Just now",
  "lib.time.minutesAgo": "{n} min ago",
  "lib.time.hoursAgo": "{n} hr ago",
  "lib.time.daysAgo": "{n} days ago",
  "lib.time.monthsAgo": "{n} mo ago",
  "lib.time.yearsAgo": "{n} yr ago",

  /* ── lib/slashCommands.ts (built-in / commands shown in the picker) ── */
  "lib.slash.compact": "Compact the conversation (summarize and release context)",
  "lib.slash.init": "Generate the project guide file AGENTS.md",
  "lib.slash.browser": "Open a page in the built-in browser (navigate/snapshot/click/screenshot)",
  "lib.slash.sidechat": "Open sub-sessions (won't interrupt this session)",
  "lib.slash.schedule": "Create a scheduled task: configure a trigger rule; this send creates a task session",
  "lib.slash.orch": "Enable orchestration planning mode: decompose your goal into a multi-task DAG canvas",
  "lib.slash.plugin": "Create or edit an Mcode app extension plugin (injects Plugin Platform v2 spec & Host API reference)",

  /* ── lib/imageResize.ts (send-time errors surfaced as toasts) ── */
  "lib.image.invalidData": "{name}: not valid image data",
  "lib.image.decodeFailed": "{name}: image failed to decode",
  "lib.image.canvasFailed": "{name}: unable to create a canvas",
  "lib.image.compressFailed": "{name}: image compression failed",
  "lib.image.stillTooLarge": "{name}: still too large after compression, please pick a smaller image",

  /* ── lib/webApi.ts (phone-side errors) ── */
  "lib.web.pairFailed": "Pairing failed ({status})",
  "lib.web.notPaired": "Not paired — generate a QR code on the computer first",
  "lib.web.deviceRevoked": "This device was removed on the computer — please pair again",
  "lib.web.rpcFailed": "Request failed ({status})",
  "lib.web.timeout": "Request timed out ({sec} s) — the computer may be restarting or the network is unstable, please retry later",
  "lib.web.unavailable": "api.{name} is not available on mobile",
  "lib.web.pickerFailed": "Unable to open the file picker",
  "lib.web.pasteUnsupported": "Pasting external files is not supported on mobile, images only",
  "lib.web.uploadFailed": "Upload failed ({status})",
  "lib.web.uploadAborted": "Upload cancelled",
} as const;
