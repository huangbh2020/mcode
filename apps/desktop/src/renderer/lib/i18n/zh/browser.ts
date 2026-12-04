/**
 * browser area messages. Keys follow the area's prefix convention.
 * zh is the source of truth for `MessageId`.
 */
export const zh = {
  /* ── tab strip ── */
  "browser.newTab": "新标签页",
  "browser.createTab": "新建标签页",
  "browser.closeTabAria": "关闭标签页",

  /* ── toolbar ── */
  "browser.backToWorkspace": "返回工作台",
  "browser.switchToSidebar": "切换到侧边栏",
  "browser.expandFullscreen": "展开为 PC 全屏",
  "browser.back": "后退",
  "browser.forward": "前进",
  "browser.addressPlaceholder": "输入网址、本地文件路径或搜索…",
  "browser.history": "历史记录",
  "browser.removeHistoryEntry": "删除该记录",
  "browser.clearHistory": "清空历史记录…",
  "browser.exitPick": "退出元素选择",
  "browser.pickElement": "选择页面元素",
  "browser.collapseDeviceToolbar": "收起设备工具栏",
  "browser.deviceToolbar": "设备工具栏 (切换尺寸)",
  "browser.moreMenu": "更多",
  "browser.bookmarks": "收藏",
  "browser.bookmarkPage": "收藏此页",
  "browser.unbookmarkPage": "取消收藏此页",
  "browser.bookmarkEmpty": "暂无收藏",
  "browser.removeBookmark": "删除该收藏",
  "browser.historyEmpty": "暂无历史记录",
  "browser.openInNewTab": "在新标签页打开",
  "browser.today": "今天",
  "browser.yesterday": "昨天",
  "browser.earlier": "更早",
  "browser.downloads": "下载",
  "browser.downloadActive": "{n} 项下载中",
  "browser.privacy": "隐私与缓存",
  "browser.clearCache": "清除浏览缓存…",
  "browser.clearCookies": "清除登录状态(Cookie)…",
  "browser.clearCookiesConfirm": "将退出所有网站的登录状态,并清空记忆的登录信息,重启后不会恢复。确定继续?",

  /* ── panel ── */
  "browser.selectProjectFirst": "请先选择一个项目",
  "browser.pickSidebarHint": "点击页面元素直接添加到输入框 · 按 Esc 退出",
  "browser.pickOverlayHint": "点击页面元素以添加到输入框 · 按 Esc 退出",
  "browser.addedToInput": "已添加到输入框",
  "browser.pickedToList": "已拾取到列表",

  /* ── basic auth prompt ── */
  "browser.authTitle": "需要登录 — {host}",
  "browser.authDesc": "站点 {origin} 请求用户名和密码（HTTP Basic Auth）。",
  "browser.username": "用户名",
  "browser.password": "密码",
  "browser.signIn": "登录",

  /* ── device toolbar ── */
  "browser.device": "设备",
  "browser.desktopDevice": "桌面端",
  "browser.customDevice": "自定义",
  "browser.fullWidth": "全宽",
  "browser.deviceTitle": "设备: {label} {dims}",
  "browser.customWidthTitle": "自定义宽度 (px)",
  "browser.customWidthAria": "自定义宽度",
  "browser.customHeightTitle": "自定义高度 (px)",
  "browser.customHeightAria": "自定义高度",
  "browser.rotateToPortrait": "切换为竖屏",
  "browser.rotateToLandscape": "切换为横屏",
  "browser.collapse": "收起",

  /* ── picked elements bar ── */
  "browser.pickedCount": "已拾取 {n} 个元素",
  "browser.clearPickedHint": "清空拾取列表",
  "browser.clear": "清空",
  "browser.add": "添加",
  "browser.addAndReturn": "添加到输入框并返回主面板",

  /* ── download bar ── */
  "browser.downloadBarLabel": "下载",
  "browser.downloadStateProgressing": "下载中",
  "browser.downloadStateCompleted": "已完成",
  "browser.downloadStateCancelled": "已取消",
  "browser.downloadStateInterrupted": "已中断",
  "browser.downloadOpenFile": "打开文件",
  "browser.downloadRevealFolder": "在文件夹中显示",
  "browser.downloadDismiss": "移除",

  /* ── P0/P1/P2 browser upgrades ── */
  "browser.stop": "停止加载",
  "browser.copyUrl": "复制当前网址",
  "browser.urlCopied": "已复制网址",
  "browser.openInSystemBrowser": "在外部浏览器打开",
  "browser.devTools": "开发者工具 (DevTools)",
  "browser.findInPage": "页内查找 (Ctrl+F)",
  "browser.findPlaceholder": "在页面中查找…",
  "browser.findNoMatches": "无匹配",
  "browser.findPrev": "上一个匹配",
  "browser.findNext": "下一个匹配",
  "browser.findMatchCase": "区分大小写",
  "browser.zoom": "缩放",
  "browser.zoomIn": "放大",
  "browser.zoomOut": "缩小",
  "browser.zoomReset": "重置缩放 (100%)",
  "browser.clearCookiesTitle": "清除登录状态 (Cookie)",
  "browser.clearCookiesConfirmBtn": "清除 Cookie",
  "browser.reopenClosedTab": "重新打开关闭的标签页",
  "browser.pickBannerExit": "退出",

  /* ── start page ── */
  "browser.startTitle": "快速访问",
  "browser.startSubtitle": "输入网址、localhost:端口、本地文件路径或搜索关键词",
  "browser.localServers": "本地开发服务",
  "browser.localServersEmpty": "未检测到正在运行的本地端口",
  "browser.localServersRefresh": "重新扫描本地端口",
  "browser.recentVisits": "最近访问",

  /* ── load error & crash ── */
  "browser.loadFailedTitle": "无法打开此页面",
  "browser.loadFailedRefused": "连接被拒绝，本地开发服务可能尚未启动或端口未监听。",
  "browser.loadFailedDns": "找不到该服务器地址，请检查拼写或网络连接。",
  "browser.loadFailedTimeout": "连接超时，目标服务器响应过慢或网络不可达。",
  "browser.crashedTitle": "页面意外崩溃",
  "browser.crashedDesc": "渲染进程已终止，可点击下方按钮重新加载此页面。",
  "browser.retry": "重试",
  "browser.backToStart": "返回起始页",

  /* ── console errors drawer ── */
  "browser.consoleErrors": "页面控制台报错",
  "browser.consoleErrorCount": "{n} 条控制台报错/警告",
  "browser.consoleEmpty": "暂无报错或警告",
  "browser.consoleClear": "清空",
  "browser.consoleSendToAi": "发送到对话排错",
  "browser.consoleSentToAi": "已添加报错到输入框",
  "browser.deviceScaleFit": "适配缩放 {pct}%",
} as const;
