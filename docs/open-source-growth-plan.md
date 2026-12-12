# Mcode 开源增长与产品重塑计划（方向 A）

> 制定日期：2026-12-12  
> 定位方向：**多 Agent 并行指挥中心（Claude Code + Codex + Antigravity），支持手机随时遥控**  
> 目标周期：30 天（按阶段里程碑推进）

---

## 一、诊断基线快照（2026-12-12）

用于 30 天后做 Before / After 复盘对比：

| 指标 | 当前基线 | 30 天目标 |
| :--- | :--- | :--- |
| GitHub Stars | 50 | 500+ |
| GitHub Forks | 8 | 50+ |
| 估算周活用户（`latest.yml` / 下载） | ~15–25 | 100+ |
| 近 30 天外部新增 Issue / PR | 0（10 月 28 日后停滞） | 稳定持续流入 |
| 安装包体积（macOS dmg / Win exe） | 301–310 MB / 254 MB | < 150 MB |
| GitHub `homepage` / 独立官网 | 无 | 已上线并挂载 |
| 海外社群（Discord） | 无 | 已建立 |

**核心病根摘要**：
1. **定位失焦与功能堆砌**：试图同时做 5 个 Agent 客户端 + 全能 IDE + 浏览器 + 手机端 + 18 项设置，缺乏 1 个锋利的 100 分记忆点。
2. **门面转化硬伤**：Repo Description 为纯中文且含过时信息（“基于 Agent SDK”与 README 矛盾、“ADE”自造词）；英文 README 贴全中文截图且包含内部推广文档痕迹；339 行篇幅过长且缺少竞品对比表。
3. **冷启动死亡摩擦**：300MB 未签名安装包（macOS Gatekeeper / Windows SmartScreen 拦截）+ 较高的本地 CLI 前置门槛。
4. **渠道与节奏失配**：过去集中在中文泛流量平台（小红书/知乎/掘金），在核心开发者社区（Linux.do / V2EX / Reddit / Show HN / X）近乎隐身；平均 1.8 天发一版的碎版节奏缺乏传播故事点。

---

## 二、分阶段执行清单

### 阶段 1：重塑核心定位与视觉素材（最优先）

- [x] **1.1 锁定核心叙事与 4 大王牌卖点**
  - **内容**：定稿 1 句英文 Slogan + 1 句中文 Slogan + 4 大核心卖点文案（① 多引擎统一驾驶舱 & 复用订阅/Antigravity 多账号；② 多 Agent 自动编排画布 + Git Worktree 并行；③ 手机端远程审批与遥控；④ 内置浏览器元素拾取）。弱化“全能 IDE / 设置大全”叙事。
  - **定稿结论（方案 A）**：
    - EN: `Command Claude Code, Codex & Antigravity from one cockpit — and your phone.`
    - ZH: `一个指挥舱，并行调度 Claude Code、Codex 与 Antigravity，手机随时遥控。`
  - **分工**：AI 起草多版方案 → 作者拍板。
  - **验收**：中英文定位与 4 大卖点正式定稿。

- [ ] **1.2 更新 GitHub 仓库元数据**
  - **内容**：更新 Repo Description（纯英文、去掉“Agent SDK”和“ADE”）、优化 Topics、设计 1280×640 的 GitHub Social Preview 封面图。
  - **分工**：AI 提供文案与封面图 → 作者在 GitHub Settings 填入。
  - **验收**：GitHub 仓库页与外部社交分享卡片（X / Reddit）呈现专业英文信息。

- [x] **1.3 重拍专业级英文截图与核心演示视频**
  - **内容**：使用**英文界面 + 干净的真实开源演示项目**（`pulse-board`）：
    1. 已用隔离英文环境拍摄 `hero-cockpit.png`、`orchestration-canvas.png`、`mobile-remote.png`；
    2. 已录制并编码高清 MP4 演示视频 `docs/images/mcode-demo.mp4`（约 513 KB）。
  - **分工**：AI 启动隔离实例并自动化完成截图与录屏。
  - **验收**：陌生开发者 15 秒内看懂 Mcode 核心能力。

---

### 阶段 2：重构 GitHub 门面与社区承接

- [x] **2.1 重写双语 README（`README.md` + `README.zh-CN.md`）**
  - **内容**：
    - 首屏：Slogan → 45s 演示视频 → 一键安装入口；
    - 紧跟：**竞品对比表**（Mcode vs Claude Desktop vs Cursor vs Opcode）；
    - 正文：聚焦 4 大王牌场景，精简次要功能；
    - 减负：将 10 张设置面板截图及完整功能清单移入 `docs/features.md` 或折叠区。
  - **分工**：AI 直接修改 → 作者审核提交。
  - **验收**：README 篇幅砍半，首屏 10 秒内回答“为什么选 Mcode”。（注：45s 视频与新截图将在 1.3 完成后替换顶部 Banner）

- [ ] **2.2 搭建极简官网（Landing Page）** *(暂缓：暂无独立官网资源，先集中打磨 GitHub 仓库门面)*
  - **内容**：制作单页静态落地页（Hero + 45s 视频 + 竞品对比 + 下载入口 + Discord/微信社群），免费托管于 GitHub Pages 或 Vercel，并填入仓库 `homepage`。
  - **分工**：AI 生成页面代码并协助部署 → 作者绑定域名/开启 Pages。
  - **验收**：GitHub 顶部展示可访问的官方主页。

- [x] **2.3 补齐开源社区基础设施** *(仓库模板已完成；Discord 链接待创建后补入 README)*
  - **内容**：
    1. 建立 **Discord** 服务器（承接海外用户，补充易过期的微信群二维码）；
    2. 新增 `.github/ISSUE_TEMPLATE/`（Bug Report / Feature Request）与 `CONTRIBUTING.md`。
  - **分工**：作者创建 Discord → AI 提交仓库模板文件。
  - **验收**：海外与国内用户均有稳定、长期有效的反馈通道。

---

### 阶段 3：砍掉冷启动“死亡摩擦”

- [x] **3.1 安装包 300MB 体积审计与瘦身**
  - **内容**：审计发现 36 个纯前端重型依赖（`mermaid` 116.6MB、`monaco-editor` 93.4MB、`react-icons` 84.2MB、`@tabler/icons-react` 62.8MB、`lxgw-wenkai-webfont` 28.5MB 等）误置于 `dependencies` 导致被 `electron-builder` 重复塞入 `app.asar`。已安全迁移至 `devDependencies`（保留 `main`/`preload` 实际运行时依赖含 `pdfjs-dist`）。
  - **验收**：`tsc --noEmit` 与 `pnpm run build` 全量通过。

- [x] **3.2 降低未签名安装阻力**
  - **内容**：审计发现 `cask/mcode.rb` 停留在 `0.1.13` 且未配置自动更新 Tap，已修正其 `desc` 描述，并同步从 README 中暂撤不可用的 `brew install --cask mcode`（避免第一分钟报错流失）；后续如建好 `huangbh2020/homebrew-mcode` 仓库再恢复。
  - **验收**：README 中所有安装命令真实可用、无死链。

- [x] **3.3 优化首次打开 60 秒体验**
  - **内容**：升级 `EmptyThreadWelcome.tsx` 与双语 i18n 词条，新增轻巧的引擎就绪条（实时探测 `Claude Code`、`Antigravity` 与 `Codex / Pi` 状态，未安装时支持一键复制 `npm i -g @anthropic-ai/claude-code`）。
  - **验收**：新用户首屏 1 分钟内清晰掌握可用引擎与安装指引。

---

### 阶段 4：调整发版节奏 + 种子用户深访

- [ ] **4.1 调整发版节奏（碎版 → 周更）**
  - **内容**：停止“一天发 2~3 版”的高频碎版模式，改为**每周聚合发布 1 个有明确主题的 Release**，配清晰的更新亮点与演示动图。
  - **分工**：作者执行节奏 → AI 提供 Release Notes 模板。
  - **验收**：每个 Release 都有清晰的可传播故事点。

- [ ] **4.2 种子用户 1 对 1 深度访谈**
  - **内容**：在现有微信群中邀请 5~10 名活跃用户进行 15 分钟 1 对 1 访谈，围绕核心问题收集真实反馈（日常最高频功能、为什么没换成 Cursor/官方端、当前最大卡点、推荐意愿）。
  - **分工**：AI 准备访谈提纲 → 作者执行访谈并汇总结论。
  - **验收**：整理出真实用户原话与痛点清单，用于校准 README 与后续路线图。

---

### 阶段 5：精准社区冷启动与数据复盘

> **执行前提**：必须先完成阶段 1–3，确保流量进入的是重构后的专业门面与低摩擦安装包。

- [ ] **5.1 国内精准社区首波发布**
  - **内容**：按社区调性定制首发内容（讲真实痛点与技术取舍，拒绝软文味）：
    1. **Linux.do**：主打多引擎统一管理 + Antigravity 多账号配额监控 + 第三方中转站 + 手机远程遥控；
    2. **V2EX（创造者节点）**：主打直连 CLI 无 SDK 协议 + 桌面端工程实践。
  - **分工**：AI 起草定制草稿 → 作者以个人口吻发布并积极回复评论。
  - **验收**：收获首批 50~100+ 真实开发者试用与高质量反馈，快速修复暴露的明显 Bug。

- [ ] **5.2 海外核心社区主波发布**
  - **内容**：消化国内首波反馈后，集中一周内引爆英语开发者社区：
    1. **Reddit**：`r/ClaudeAI`、`r/ClaudeCode`、`r/vibecoding`；
    2. **Hacker News**：Show HN；
    3. **X (Twitter)**：发布 45 秒演示视频帖；
    4. **Product Hunt**：正式 Launch。
  - **分工**：AI 起草原生英文发布稿与评论区常见 QA → 作者发布互动。
  - **验收**：打通英语开发者自然流量池。

- [ ] **5.3 7 日漏斗复盘与下阶段决策**
  - **内容**：汇总 GitHub Traffic（访问量）→ Release 下载量 → Stars → 新增外部 Issue 转化率，定位下一阶段瓶颈，评估后续产品迭代与商业化切入时机。
  - **分工**：作者导出数据 → AI 协助分析并输出复盘报告。
  - **验收**：形成数据驱动的迭代闭环。

---

## 三、执行日志

| 日期 | 完成项 | 关键产出 / 备注 |
| :--- | :--- | :--- |
| 2026-12-12 | 诊断完成 & 计划落地 | 创建 `docs/open-source-growth-plan.md`，确立方向 A 五阶段计划 |
| 2026-12-12 | 1.1 定稿 | 选定方案 A（多引擎指挥舱 + 并行编排 + 手机遥控） |
| 2026-12-12 | 1.2 物料 / 1.3 / 2.1 / 2.3 | 生成 `social-preview.png`；隔离英文环境完成截图与 `mcode-demo.mp4`；重写双语 README + `docs/features.md`；新增 Issue 模板与 `CONTRIBUTING.md` |
| 2026-12-12 | 阶段 3 完成 | 将 36 个纯前端依赖移至 `devDependencies`；移除 README 失效的 brew 死链并更新 `cask/mcode.rb`；新增首屏引擎就绪状态条；`tsc` & `build` 通过 |
