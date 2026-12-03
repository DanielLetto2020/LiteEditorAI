<div align="center">

# ▍ LiteEditorAI

### 代码由智能体来写，而你在这里盯着它们。

一个以终端为核心的桌面工作台，写给**指挥 AI 编程智能体**
（Claude Code、Antigravity CLI `agy`、Codex、Gemini CLI、Qwen…）而不是自己敲每一行代码的开发者。

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-green.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/DanielLetto2020/LiteEditorAI?include_prereleases&sort=semver)](https://github.com/DanielLetto2020/LiteEditorAI/releases)
[![Platform](https://img.shields.io/badge/platform-Linux-blue.svg)](#安装)
[![Built with Electron](https://img.shields.io/badge/Electron-42-47848F.svg?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![Status: alpha](https://img.shields.io/badge/status-alpha-orange.svg)](#状态)

[English](README.md) · [Русский](README.ru.md) · **简体中文**

</div>

![LiteEditorAI](assets/screenshots/hero.png)

*三个项目里跑着三个智能体：`web-shop` 已完成工作并汇总了 MCP 检查，`api-gateway` 正在向你提问，`dashboard`
仍在运行。琥珀色圆点表示正在等你的智能体，顶部徽标会汇总数量。标签页自动以任务命名；终端下方是项目文件夹、
带改动数的 git 分支与快捷栏。*

> [!NOTE]
> 界面语言可在**设置 → 外观**中实时切换：简体中文、English、Русский（无需重启）。语言包为可插拔的
> [`locales/`](locales/) JSON 文件，欢迎社区补充与润色。

## 为什么会有这个东西

传统编辑器是围绕「一个人敲代码」设计的。而今天这个人大部分时间在**阅读、引导和检查智能体**。
形态已经不合适了：

- 工作的中心不再是文件，而是**终端里的一段对话**。
- 完整的 IDE 为此过于笨重；而裸终端又是「瞎」的：哪个智能体干完了？哪个卡在等你回答？
  它刚刚改了你的哪些文件？
- 同时在三个项目里跑智能体，到中午你就已经跟不上了。

LiteEditorAI 把终端放在正中间，其他一切都只隔一个按键。打开文件夹就能开始干活 —
没有项目向导，也不用配置语言服务器。

## 有什么不一样

### 1. 一眼看清每个智能体

![切换项目时的实时智能体状态](assets/screenshots/demo.gif)

每个项目都有自己的**活的 shell 标签页** — 一个跑智能体，一个跑开发服务器，还有一个执行临时命令。
标签页会**用终端标题给自己命名**，对智能体来说这就是「它此刻正在做的任务」。

一个信号灯让你不必切换就知道状态：**工作中**（转圈）·**在等你回答**（琥珀色）·**已完成**（绿色）·
**尚未启动**（虚线）。项目行汇总它下面所有标签页的状态，终端顶栏还带一个计数器 —— *有多少个智能体正卡在你
身上*，点击即可跳到下一个。通知也是内置的。对 Claude Code 和 Antigravity CLI（`agy`），信号灯不靠输出噪声去猜：
Claude Code 读取本地会话状态文件（`~/.claude/sessions/<pid>.json`）与终端标题，`agy` 使用 OSC 7501 协议 ——
因此状态栏刷新和打字不会触发转圈；只有当它真正请求权限、提问或弹出对话框时才亮琥珀色。

多终端工作流同样高效：`Ctrl+V` 可直接把剪贴板截图粘入终端（自动保存到 `.lite/shots/` 并排除出 git），拖放文件/目录
自动插入带引号的路径，支持**提示词队列**、活跃 TCP 端口芯片（如 `:5173`，点击即打开浏览器）、OSC 8 超链接与
`文件:行号`跳转，也可把任意标签页拆出为独立窗口。

项目很多，真正有智能体在跑的只有两三个？「收藏」标题上的**眼睛**只保留终端里确实有智能体（Claude Code、Codex、
Gemini、Antigravity CLI、Aider…）在运行的项目，而不是仅仅开着一个 shell。旁边的按钮会关闭什么都没在运行的终端：误点打开的 shell
不再亮绿灯，项目本身仍留在列表中。

终端下方是当前项目的**文件夹**（菜单：打开「项目」窗口、文件管理器、复制路径）和**带改动文件数的 git
分支** —— 点击查看文件列表，点文件即可打开。动图里还能看到「更多」菜单、模块目录、外观面板和单终端模式。
[完整视频](assets/screenshots/demo.mp4)。

### 2. 看清智能体改了什么

![代码与 Git 在同一个窗口里](assets/screenshots/workspace.png)

**项目**窗口（或直接在主窗口右侧停靠 **`Ctrl+Shift+E`**）把轻量化 IDE 编辑器和 Git 并排放在终端旁：
智能体改文件时**文件树自动刷新**，支持 35+ 种语言高亮、代码缩略图、符号与导入路径自动补全、
跳转到定义 (`F12`)、文件内重命名 (`F2`)、**blame** 标注、支持单块回退的可编辑 **HEAD 并排 diff**、
行号旁可点击改动条（`F7` / 一键回退改动块）、侧边面板（全项目查找替换、大纲、TODO、书签）、
**智能体模式**（代码上的作者归属层，右键「问智能体」）以及保险网——**带回滚的本地文件历史**，
覆盖智能体在你提交之前所做的一切改动。代码周围还有：显示分支与 Pull / Push 提交计数的工具栏、
通用快速跳转 `Ctrl+P`（文件、`#项目符号`、`@文件大纲`、`:行号`）、命令面板 `Ctrl+Shift+P`、
带预览/固定模式的水平标签页、**向右分屏编辑**、路径与符号面包屑，以及显示位置、缩进、编码和换行符的状态栏。

Git 就在同一个窗口里：「提交」面板（列表/目录树视图、复选框选择性暂存、提交前缀、提交说明历史、
amend、commit / push / pull / fetch）与底部的 Git 面板（带**彩色 SVG 分支拓扑图**的提交历史、
提交详情、单文件历史、cherry-pick / revert、三栏冲突解决、分支管理与 stash）。

### 3. 让智能体的上下文井井有条

**上下文**模块把项目的 `CLAUDE.md` 按章节展示在画布上：每一块以及整个文件所占的 token 量一目了然。
编辑章节会直接写入文件，旧版本进入历史记录——保留 50 份副本，可加锁防止轮换、为版本写备注、
与当前文件对比差异。智能体自己所做的修改也会被察觉并保存，因此可以像回滚自己的修改一样回滚它。

旁边还有三个标签页：**记忆**——Claude Code 记住的项目事实（事实之间的链接、与索引的差异、可恢复的
回收站）；**文件**——项目 `.claude` 与 `~/.claude` 的目录树，带编辑器、副本历史和大文件分段查看；
**对话分析**——从你与智能体的历史对话中提炼长期规则，写入 `CLAUDE.md` 或生成技能与命令的草稿。

### 4. Zero-Trust MCP Hub 与 MCP Store

![MCP 工具栏：实时调用记录与审批卡片](assets/screenshots/mcp.png)

让终端里的智能体按权限受控地访问数据库、服务器与容器 —— **无需把密码写入共享 MCP 配置**。本地 Unix 套接字中心
（`~/.LiteEditorAI/run/mcp.sock`）运行在主进程中，为每个项目终端 PTY 注入独立的一次性加密令牌（`LITEEDITOR_MCP_TOKEN`）：

- **右侧「MCP 工具」栏（`Ctrl+Shift+M`）**：可调节宽度的面板紧邻终端，支持按*会话 / 项目 / 全部*筛选调用记录；
  当智能体访问未绑定资源或 `PROD` 目标时，实时弹出人工审批卡片（*允许并绑定*、*本会话允许*、*仅此一次*、*拒绝*）。
- **模块化 MCP Store**：自由开关各模块套件与单个工具 —— **数据库**（9 个只读结构/表/DDL/查询工具）、**服务器与 SSH**
  （11 个只读指标/systemd/日志/SFTP 工具）、**容器**（8 个只读 Docker/Podman 工具）、**RabbitMQ**（7）、
  **Kafka**（7）、**对象存储 S3/MinIO**（6）、**Jira**（6）、**笔记与任务**（2）、**跨项目代码与 Git**
  （5 个只读工具，内置符号链接、`.gitignore` 与敏感文件保护）以及 **Quorum v3**（33 个工具，全面管理 R&D 会话、假设树、看板 v2、四格记忆、孵化器、部门与人才库，全局模式下按 `cwd` 自动识别项目）。
- **项目策略与 `noCloud` 保护**：支持**严格 Zero-Trust**、**允许所有非生产数据库与本地容器（只读）**预设或**自定义**绑定；
  标记 `noCloud` 的敏感库禁止向云端 CLI 模型（`claude`、`agy`、`codex`、`gemini`、`openrouter`）返回行数据，输出自动脱敏并记入
  `logs/mcp-audit-*.jsonl` 审计日志。一站式配置向导支持 Claude Code、`agy`、Codex 与 Gemini CLI。

![MCP Store 模块套件目录](assets/screenshots/mcp-store.png)

### 5. Quorum v3 — 内置 AI R&D 实验室（`Ctrl+Shift+Q`）

![Quorum v3 R&D 实验室假设树与实时检视面板](assets/screenshots/quorum-lab.png)

**Quorum v3** 是内置于 LiteEditorAI 的零外部依赖 Node.js 科研工作室（位于 `quorum/`，支持编排 `agy` CLI 的 `Gemini 4 Neon` + `Gemini 4 Hydrogen`，以及路由至 `Codex` 和 `Claude`）：

- **三大工作空间**：**项目**（与 LiteEditor 侧边栏、分组及收藏自动同步，所有数据集中存储在 `~/.LiteEditorAI/quorum-data/`，不污染目标仓库）、**创意孵化器**（在沙箱中验证全新创意并一键提升为独立 git 项目）以及**自我演进**（受 *Protected Core* 保护的独立研究模式，打包版默认只读）。
- **假设树 R&D 实验室**：智能体在隔离的 git worktree（`experiments/<nodeId>/`）中从左到右展开假设树（`branch`、`deepen`、`hybrid`），运行真实基准测试与单元测试，淘汰失败路线并记录原因，通过盲测 A/B 对决比较方案，结合 CPU / GPU / VRAM 实时负载调度，并将胜出方案导出至看板、项目记忆或 ADR。
- **项目看板 v2 与四格记忆**：5 列看板（*待办*、*进行中*、*待验收*、*已完成*、*已拒绝*）支持从卡片直接启动 R&D 会话，验收或拒绝自动沉淀到项目记忆；四格记忆（**规则与架构**、**已知陷阱**、**可用积木**、**环境信息**）支持语义去重、条目固定与 `AGENTS.md` 幂等同步。
- **部门、人才库与 33 个 MCP 工具**：支持多部门 AI 团队配置、成员独立模型与 DNA 提示词、基于评价与失误记点的进化轮换机制，并可通过 **Quorum v3** MCP 套件在任意终端智能体中完整操控。

<details>
<summary><b>更多 Quorum v3 界面</b>（看板 v2、四格记忆、部门与团队）</summary>

![Quorum 看板 v2](assets/screenshots/quorum-board.png)

![Quorum 四格项目记忆](assets/screenshots/quorum-memory.png)

![Quorum 部门与人才库](assets/screenshots/quorum-team.png)

</details>

### 6. 一切都只需点一下

侧边栏里是你的项目和三个入口：**在所有项目中查找**、**模块**和**更多**。「更多」会从侧边栏旁滑出，
里面是其余全部菜单 —— 文件夹、最近打开的项目、你自己的模块、视图与工具、帮助，以及所有内置模块。
`Ctrl+\` 会把侧边栏折叠成一条窄栏，只显示项目首字母，每个智能体的状态依然可见。

![「更多」菜单](assets/screenshots/more.png)

## 安装

预编译的安装包在 [**Releases**](https://github.com/DanielLetto2020/LiteEditorAI/releases) 页面。

| 系统 | 怎么装 |
|---|---|
| **Ubuntu / Debian**（x64） | `sudo apt install ./liteeditor-ai_*.deb` — 系统级安装；更新时会询问一次管理员密码。 |
| **Linux 便携版**（x64） | 下载 `LiteEditorAI-*-linux-x64.tar.gz`，解压到主目录任意位置，运行 `liteeditor-ai`。无需 root，**更新一键完成**。 |
| **从源码运行** | `npm install && npm start`（需要 Node.js 22+） |

**一键更新。** 编辑器会在后台检查 GitHub 发布页，下载新版本，并在侧边栏底部显示 **「重启」** 提示条（版本号旁的小圆点表示有新版本）：
点击后编辑器关闭并以新版本重新打开，无需前往下载页面。便携版（Linux `tar.gz`）
更新无需密码；`.deb` 安装则会询问一次管理员密码。更新方式见 **设置 → 更新**。

## 还有 20 多个工具模块，让你不必离开工作台

![模块目录](assets/screenshots/modules.png)

**模块**是编辑器旁边的一个独立窗口。可以从**模块**目录（带搜索的磁贴，磁贴上就能「固定到快捷栏」和
「启动时打开」）、**更多**菜单、`Ctrl+K` 或终端下方的快捷栏打开。可以同时打开多个 —— 每个窗口都记住自己的
大小和位置，下次启动时会一并恢复。绑定项目的模块会跟随当前项目。

<details>
<summary><b>内置模块完整列表</b>（点击展开）</summary>

| 模块 | 做什么 |
|---|---|
| 👁 **项目**（查看器 + Git） | 代码与 Git 同处一窗 —— 见[上文](#2-看清智能体改了什么)。另有 Markdown / 图片 / HTML 预览、全项目替换（`Ctrl+Shift+R`，支持正则与 `$1` 分组）、历史搜索、收藏分支、文件树内的 Git 状态。 |
| 🌿 **Git 图** | 在画布上只读浏览仓库历史：最新的在上方，每个分支是一条彩色线，从 `main` 向侧边分出再向上延伸，每个提交是一个圆点并配有卡片（分支和标签、提交信息、哈希、作者、时间）。像 Figma 一样平移和缩放，悬停高亮整条分支，点击查看完整信息、父提交和带差异的更改文件（合并提交显示它带入的更改）。可按信息 / 哈希 / 作者搜索，远程分支和标签可开关，附小地图；历史分批加载，提交或检出后自动刷新。可从终端下方的分支弹窗、「模块」、`Ctrl+K` 和「项目」窗口打开。 |
| 🧠 **上下文** | 按章节展示 `CLAUDE.md`、记忆、`.claude` 文件、对话分析 —— 见[上文](#3-让智能体的上下文井井有条)。 |
| ✅ **任务** | 带状态与优先级的 TODO，列表**和看板**（拖动改状态）、搜索、带进度的子任务清单、Markdown 预览、项目/共享两个标签页、把任务直接发进终端、键盘布局切换与终端复制文本的换行合并、JSON 导出 / Markdown 复制与 JSON 导入。另有**日历**标签页：截止日期、**系统提醒**、月视图 —— 以及一个内置的 **MCP 服务器**（`lite-tasks`），让终端里的智能体自己读写提醒。 |
| 🔍 **审计** | 项目快速透视：文件类型、按行数/体积排出的最大文件（带异常标记）、按体积排列的媒体、卫生状况（git 里的垃圾、重复文件、压缩产物、孤立文件）、技术债（TODO/FIXME 与可疑密钥 —— 点击直达代码行）、历史（按 git churn 排出的热点文件、长期未动的文件）。可导出报告。 |
| 🌐 **网站/SEO 审计** | 独立的站点分析器（本地开发服务器**或**公网域名）：安全响应头评分、TLS 证书、暴露的 `.git`/`.env`、从**渲染后**页面提取的 SEO 元信息（无头 Chromium）、Core Web Vitals 与页面体积、截图、技术栈、死链、robots/sitemap、DNS · SPF/DMARC · WHOIS · 地理位置。自带站点列表与带差异的审计历史。 |
| 🐳 **容器** | Docker **和** Podman 同处一个面板：按 compose 项目分组的容器（折叠分组时每个容器的状态以圆点显示在彩色标题里）、pod、镜像、卷、磁盘占用；单个或整组启动 / 停止 / 重启 / 删除；状态实时刷新、**实时日志**、**exec 终端**、容器内文件浏览器（文件可在查看器中打开）。能识别**数据库、RabbitMQ、Kafka、MinIO 和 Web 服务** —— **一键**在对应模块里打开并自动填好连接；带 Web 界面的容器还有「在浏览器中打开」按钮。也支持**远程主机**：通过 SSH 隧道连到宿主机的 docker/podman socket，权限不足时还能一键「用 SSH 修复」。 |
| 🗄 **数据库** | Postgres / MySQL · MariaDB / SQLite 客户端：直连或**通过 SSH 隧道**、连接标签页、结构树、带分页的表数据与单元格选择、**SQL 控制台**（`Ctrl+Enter`）、CSV / JSON / SQL 导出、AST 校验的只读模式、`isProd` / `noCloud` 保护与内置 **AI SQL 对话**（Claude Code / Codex / Gemini / Antigravity `agy` / OpenRouter）及 Zero-Trust MCP 工具。密码存放在系统 `safeStorage`。 |
| 🐰 **RabbitMQ** | 基于 management API 的 broker 客户端：带 **PRODUCTION** 保护的服务器配置、多 broker 标签页、带**实时图表**的总览（队列消息数、publish / deliver 速率）、带深度迷你图和「无消费者」标记的队列、**不消费即预览消息**、带路由校验的发布、以及 exchange 的**实时跟踪**（后台标签页里也照样跑）；purge / delete 需确认。 |
| 📨 **Kafka** | 基于 kafkajs 的集群客户端：带 PRODUCTION 保护的配置（SASL / TLS）、多集群标签页、吞吐与**消费组总延迟**实时图表、带 **ISR 健康度**的主题（创建 / 删除 / DeleteRecords / 分区 / retention / 配置）、**无痕预览消息**（临时消费组）、带 key 与 headers 的生产、**带延迟趋势的消费组**、偏移量重置、**实时跟踪**。 |
| 🔌 **远程主机** | 按分类管理的 **SSH / SFTP / FTP** 配置，一键登录、多个活动会话以标签页并存（密码或系统密钥、keepalive）、**SFTP/FTP 文件树**（按类型显示图标，展示权限 `rwxr-xr-x` 与八进制、属主与属组、大小和日期，并解析符号链接）；文件会在**带行号和语法高亮的代码编辑器**中打开，可用 `Ctrl+S` **直接保存回主机**，还支持复制和**下载**（含二进制文件），**任意文件夹都能打包成一个 ZIP 下载**（显示进度，可取消）。**「服务」**按钮会扫描主机端口，并**通过 SSH 隧道**在各自模块里打开 Postgres / MySQL / RabbitMQ / Kafka。密码永不离开后端。 |
| 🖥 **服务器** | 基于常驻 SSH 连接池的基础设施仪表盘（无需在服务器安装代理）：CPU / 内存 / 磁盘 / 负载实时图表、活跃项目与 compose 栈、开放端口、Docker/Podman 容器、systemd 单元与 `journalctl`、TLS 证书到期检查，以及内置的**站点**监控标签页（支持智能体编写的自定义检测，即使关闭窗口也会在后台继续运行）。可一键跳转至远程主机与容器。 |
| ☁️ **对象存储** | S3 浏览器，内置 **11 家服务商预设**（AWS、MinIO、Cloudflare R2、Yandex、Backblaze B2、DO Spaces、Wasabi、GCS、Selectel、VK、Timeweb）：项目级与共享连接、存储桶与目录树、带排序/筛选/多选的对象表格（批量下载与删除）、**直接从桶里预览文件**、「在编辑器查看器中打开」、拖拽上传、带进度与取消的文件**及整个目录**下载（大文件走分片）、目录 / 重命名 / 复制 / 移动 / 删除。**隐私可控**：匿名模式访问他人的公开桶、单个对象的公开/私有一键切换、可选有效期的**预签名链接**。密钥存放在系统钥匙串；只读模式在后端强制生效。 |
| 🔑 **密码保险箱** | 用主密码解锁 KeePass `.kdbx` 数据库：搜索条目、复制密码 / 令牌 / 任意字段、**20 秒后自动清空剪贴板**。数据库 / RabbitMQ / Kafka / 远程主机 / 对象存储的连接表单里都有**「从保险箱」/「存入保险箱」**按钮。解密全程在本地完成 —— 主密码不会离开这台机器。 |
| 🧩 **Jira** | 同时接入多个 Jira 账号（支持 Cloud 与 Server/DC）：支持预设或自定义 JQL、按状态手风琴分组、可拖拽排序的收藏列表、1–60 分钟自动刷新与未读高亮、按看板/迭代/状态/类型筛选。卡片内可直接流转状态并记录工时；动态发现工作流与自定义字段，令牌经 `safeStorage` 加密，不暴露给渲染进程。 |
| 📋 **IterFlow** | 把 [IterFlow](https://iter-flow.ru) 跟踪器搬进编辑器：创建和编辑迭代与任务、截止日期、看板改状态、迭代阶段流转（提交 / 审批 / 验收）、项目笔记。对需要与客户确认范围的自由职业者和工作室很方便。 |
| ✍️ **文本处理** | Obsidian 风格的 AI 文档编辑器：项目文档树侧边栏、标签页、**富文本 ⇄ Markdown** 双模式、**KaTeX 公式**、格式工具条。选中一段文字要求改写 —— 由**无需 API 密钥的本地智能体**处理（Claude Code / Codex / Gemini / Antigravity `agy`），回答实时流式返回；智能体角色来自项目的 `Roles/*.md`，并带自动保存。 |
| 💬 **OpenRouter 聊天** | 用你自己的密钥：任意模型（附价格与上下文长度）、**流式**回答带 Markdown 与代码高亮、每个密钥多个会话、图片、密钥余额。密钥只留在本地。 |
| 🍅 **番茄钟** | 为「智能体自己在干活」的工作台准备的工作/休息计时器：休息时会有一层半透明遮罩盖住终端 —— 输入被锁住，**智能体继续运行**，输出依然可见。经典 25/5、52/17、超昼夜 90/20 或自定义方案，习惯统计带连续天数，终端顶栏有带暂停和休息操作的计时器胶囊。倒计时在后台运行。 |
| 🔊 **朗读** | 智能体的回答可以听，而不必读：选中终端输出，在右键菜单中点 **「朗读」**（或开启监听剪贴板），自然的俄语语音按句朗读——暂停、按句跳转、高亮当前句、点击某句即从该处开始读。终端杂质（边框字符、ANSI 残留、加载动画、Markdown）会被清除，数字和版本号读成文字，多音词的重音自动标注。语音引擎为 **Silero v5**，运行在独立的 Python 进程中，**不随应用分发**（CC BY-NC-SA 许可）：需要装有 `torch` 的 Python，模型（145 MB）一键下载。仅支持俄语。 |
| 📈 **资源监视器** | 编辑器吃掉多少内存和 CPU —— 按进程（窗口、GPU、内核）**以及按终端里的智能体**（PTY 进程树）分别显示，带内存迷你图，可把摘要复制到剪贴板。 |
| 🖳 **系统终端** | 项目之外的独立 shell（家目录），支持多标签页，用来跑一次性的系统命令。 |
| 🔧 **开发工具** | 一把离线瑞士军刀：**Base64 ↔ 图片**（拖入文件即可）、**JSON 查看器**、Base64 / URL / Hex / HTML 实体、**JSON ↔ YAML**、query ↔ JSON、CSV ↔ JSON、JSONPath、哈希（MD5 / SHA-1/256/512）、**JWT 解码**、Unix **时间戳**与 **cron**（带解释和下次运行时间）、**行拼接**（被终端换行撕碎的文本重新拼回段落，保留列表、表格和代码）、大小写 / 转写、字符串操作、正则测试、文本差异、Lorem 与假数据生成、颜色转换。 |
| 🚀 **HTTP 客户端** | 内置 REST / GraphQL 客户端：项目/全局集合、`safeStorage` 加密的 `{{var}}` 环境与保险箱填充、详细阶段耗时、**cURL** / **`.http`** / **OpenAPI 3 & Swagger 2** 导入导出、本地端口与 OpenAPI 自动发现，并支持一键发送结果给终端智能体或查看器。 |
| 🤖 **智能体中心** | 所有活跃终端智能体的任务总控台：实时卡片网格（项目、Git 分支、状态、输出尾部）、无需切换标签的快速回复（`是`/`否`/`Enter` + 文本输入）、一键跳转对应会话及本地 30 天工作/等待统计。 |
| 🏛️ **Quorum** | 内置 AI R&D 实验室（`Ctrl+Shift+Q`）：隔离 git worktree 中的假设树（`branch`/`deepen`/`hybrid`）、CPU/GPU/VRAM 调度器、5 列看板 v2、四格项目记忆 + `AGENTS.md` 同步、创意孵化器、全局部门与人才库及 33 个 MCP 工具。 |

</details>

**🧩 自己写模块。** *模块 → 我的模块 → 创建模块* 会生成一个插件骨架，并**在它的目录里打开一个终端**，
**你自己的 AI 智能体**就在那里按随附的规范写代码（`GUIDE.md` 和提示词会一起放在旁边）。
写好的模块出现在「我的模块」下，可热重载。作者规范见 [`module-kit/`](module-kit/)。

## 外观

只有一套主题 —— **石墨（Graphite）**：深色窗口上的圆角卡片，窗口背景和终端略微透明，菜单和按钮保持不透明。
颜色由你决定：强调色、六种基础颜色、状态颜色，以及另外 16 种可手动设置的颜色，还有圆角、侧边栏宽度、项目行
高度、终端字体和背景不透明度。这些都在**外观**面板（侧边栏底部的调色板按钮）里实时生效，模块窗口也会同步
换色（包括透明度）；主题还可以作为文本复制和粘贴，方便分享。

![外观面板](assets/screenshots/appearance.png)

## 快捷键

| 按键 | 作用 |
|---|---|
| `Ctrl+Shift+T` / `Ctrl+Shift+W` | 新建 / 关闭终端标签页 |
| `Ctrl+PageUp` / `Ctrl+PageDown` | 切换终端标签页 |
| `Ctrl+Enter` | 在终端里换行（继续输入，不执行） |
| `Ctrl+C` / `Ctrl+V` | 复制选中内容 / 粘贴（任意键盘布局都可用） |
| `Ctrl+\` | 单终端模式 |
| `Ctrl+Shift+D` | 切换终端垂直分屏 |
| `Ctrl+Shift+E` | 在主窗口中固定/隐藏右侧「项目」面板 |
| `Ctrl+Shift+M` | 显示/隐藏右侧「MCP 工具」面板 |
| `Ctrl+Shift+B` | 显示/隐藏右侧实时预览面板（Live Preview） |
| `Ctrl+Shift+Q` | 打开 Quorum AI R&D 实验室 |
| `Ctrl+K` | 命令面板 |
| `Ctrl+P` / `Ctrl+Shift+P` | 快速跳转（文件、`#符号`、`@大纲`、`:行号`）/ 项目编辑器命令面板 |
| `Ctrl+F` / `Ctrl+Shift+F` | 在终端或文件中搜索 / 在所有项目中查找（文件与终端输出） |
| `Ctrl+S` | 保存文件 |
| `Ctrl+Shift+R` | 全项目替换（项目窗口内） |
| `Ctrl+1..9` / `Ctrl+Tab` / `Ctrl+Shift+Tab` | 切换项目 |
| `Ctrl+,` | 设置 |
| `Ctrl + =/−` · `F11` | 字号 · 全屏 |

所有快捷键都可以在**设置 → 快捷键**中实时自定义或禁用。

## 状态

**Alpha**，在积极开发中。项目可以开任意多个终端标签页，标签页的**名字**能在完整重启后保留；
窗口重载时活动会话及其最近 128 KB 终端屏幕输出会无缝接管（且当智能体仍在运行时关闭窗口会触发确认保护）。
内置「项目」IDE 查看器支持水平多标签、分屏编辑与未保存保护，跳过大于 2 MB 的文件 —— 它被刻意设计为
终端旁轻量趁手的编辑查看器，而非笨重的重量级 IDE。

**v1.1.173 之后已移除：Android 遥控端及其中继服务器。** `.apk`、电脑端的中继客户端以及 `relay/` 目录下的
自建中继都已从项目中删除。最后一个包含它们的发行版是
[v1.1.173](https://github.com/DanielLetto2020/LiteEditorAI/releases/tag/v1.1.173)：可以从那里下载，
或按该标签恢复源码。

缺陷与想法请提到 [Issues](https://github.com/DanielLetto2020/LiteEditorAI/issues)。

## 从源码构建

```bash
npm install        # 依赖 + 为 Electron 重新编译 node-pty
npm start          # 打包前端并启动
```

需要 Node.js 22+（Linux x64）。发布版本仅提供 Linux。
更多开发者信息见 [CONTRIBUTING.md](CONTRIBUTING.md)。

### Pull request

不需要仓库写权限 —— 通过 fork 参与。请 fork 本仓库，从 **`contrib`** 分支切出，
并把 PR 提到 **`contrib`**（不是 `main`）。被接受的改动会被合入开发线，
并在接下来的某个版本中发布；评审由维护者手动进行。详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

**翻译也非常欢迎**：语言文件就是 [`locales/`](locales/) 里的 `<代码>.json`，
改一个文件就能让整个界面变成你的语言。

## 致谢

这个项目在很大程度上是靠社区长起来的 —— 感谢每一位帮过忙的人。

**Pull request**
- [@Ainour108](https://github.com/Ainour108) —— 重新设计「文本处理」模块：文档树侧边栏、标签页、智能体回答的实时流式显示、原生文件对话框（[#6](https://github.com/DanielLetto2020/LiteEditorAI/pull/6)）、「智能体」模式、上下文回形针、「目录」标签页、可配置的智能体列表以及页面缩放修复（[#10](https://github.com/DanielLetto2020/LiteEditorAI/pull/10)）
- [@anupamme](https://github.com/anupamme) —— 中继服务器的 `/reports` 端点从查询串密钥改为 `Authorization` 头（[#9](https://github.com/DanielLetto2020/LiteEditorAI/pull/9)）

**缺陷报告**
- [@Eurgen](https://github.com/Eurgen) —— 状态栏里的 emoji（[#1](https://github.com/DanielLetto2020/LiteEditorAI/issues/1)）、发行包缺少文件导致的崩溃（[#5](https://github.com/DanielLetto2020/LiteEditorAI/issues/5)）

**想法与建议**
- [@Eurgen](https://github.com/Eurgen) —— 终端 shell 选择（[#2](https://github.com/DanielLetto2020/LiteEditorAI/issues/2)）、`Ctrl+Enter` 换行（[#4](https://github.com/DanielLetto2020/LiteEditorAI/issues/4)）以及其他建议（[#3](https://github.com/DanielLetto2020/LiteEditorAI/issues/3)）

## 安全与隐私

LiteEditorAI 完全在本地运行 —— 无遥测统计、无需账号、无云端同步。凭据与策略密钥保留在主进程并由系统 `safeStorage` 保护，SSH 连接校验主机指纹（`known_hosts` TOFU），只读数据库查询经 AST SQL 校验并受 `noCloud` 约束，Zero-Trust MCP Hub 按项目与会话隔离访问。详情与漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 许可

[Apache License 2.0](LICENSE) © 2026 Maksim Kuzminskiy。使用及衍生作品请保留署名（见 [NOTICE](NOTICE)）。

基于 [Electron](https://www.electronjs.org/)、[xterm.js](https://xtermjs.org/)、
[node-pty](https://github.com/microsoft/node-pty) 和 [CodeMirror 6](https://codemirror.net/) 构建。
