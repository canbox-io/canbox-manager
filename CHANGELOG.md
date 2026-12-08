# Changelog

本文件记录项目的所有版本变更。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/)。

## [0.4.2] - 2026-12-08

### fix | 问题修复 / Bug Fixes

修复 Gitee 仓库默认分支探测失败：info/refs 匿名访问返回 401 时改用平台 API 的 default_branch，package.json 404 时自动尝试 main / master
放宽 release 资产匹配规则，兼容 APP id 变更后的历史资产名，修复 Gitee 托管 APP（如 cb-airwar）安装时报“未找到 release 下载资产”

Fix default-branch detection for Gitee repos: fall back to the platform API default_branch when anonymous info/refs returns 401, and retry main / master when package.json is missing
Relax release asset matching to tolerate historical asset names after an app id change, fixing the "release asset not found" error when installing Gitee-hosted apps such as cb-airwar

### feat | 新功能 / Features

增加管理器退出可靠性机制：前端关闭监听就绪后才走确认流程，渲染进程异常或页面不可用时直接放行关闭

Add exit reliability to the manager: the close confirmation flow only runs after the renderer registers its close handler, and the window closes directly if the renderer is crashed or unavailable

### chore | 维护 / Maintenance

package.json 补充仓库地址与问题反馈入口
版本号升级至 0.4.2

Add repository and issue tracker links to package.json
Bump the version to 0.4.2

## [0.4.1] - 2026-11-27

### feat | 新功能 / Features

catalog 数据契约改为兼容区间校验（v2~v3），修复 GitHub 官方源数据升级到 v3 后应用仓库报“数据格式版本不兼容”
v3 数据源自动启用系统筛选（platforms 字段），v2 数据源与本地旧缓存的展示不受影响

Catalog schema validation now accepts a v2–v3 range, fixing the "incompatible data format version" error in the app store after the official GitHub source moved to v3
Sources on v3 enable OS filtering through the platforms field, while v2 sources and existing local caches keep working unchanged

### chore | 维护 / Maintenance

版本号升级至 0.4.1

Bump the version to 0.4.1

## [0.4.0] - 2026-11-27

### feat | 新功能 / Features

新增网页应用设置窗口（Ctrl+,）：支持页面缩放、独立的设置窗口缩放、全部快捷键说明和关于信息
设置窗口会记住上次的位置与尺寸，禁止最大化，并放大了界面字号
未启用菜单栏的网页应用在窗口右上角显示齿轮按钮，可随时打开设置
网页应用外壳的菜单开关不再影响快捷键，刷新、前进/后退、全屏等在无菜单时同样可用
网页应用缩放统一作用于所有标签页并持久保存，设置窗口缩放独立保存
网页应用外壳界面（菜单、标签栏、下载面板、设置窗口）跟随系统语言显示中文或英文
设置窗口的快捷键列表按可用宽度自动调整为 1 至 4 列
网页应用外壳版本升级至 v6，已创建的应用可在 manager 中升级外壳获得以上能力

Add a settings window (Ctrl+,) for web apps, with page zoom, independent settings-window zoom, a full shortcut reference and about info
The settings window remembers its last position and size, cannot be maximized, and uses a larger UI font
Web apps without a menu bar now show a gear button in the top-right corner that opens settings
Toggling the menu bar no longer disables shortcuts; reload, back/forward and full screen keep working without a menu
Web app zoom applies to all tabs and persists, while the settings-window zoom is stored independently
The web app shell UI (menu, tab bar, downloads panel, settings) follows the system language (Chinese or English)
The shortcut list in settings automatically reflows between 1 and 4 columns based on available width
The web app shell version is bumped to v6; existing apps can upgrade the shell in manager to get these capabilities

### fix | 问题修复 / Bug Fixes

修复刷新快捷键在焦点位于下载面板时刷新错误对象、切换标签页后缩放值不同步的问题

Fix reload affecting the downloads panel instead of the current page, and zoom getting out of sync after switching tabs

### chore | 维护 / Maintenance

版本号升级至 0.4.0

Bump the version to 0.4.0

## [0.3.9] - 2026-11-26

### feat | 新功能 / Features

新增 Gitee 社区内置数据源，开箱即可浏览社区应用目录
新增 canbox-core 运行时兼容性校验，运行时不兼容时给出原因与更新说明
网页应用内的链接现在会立即在新标签页打开，消除此前的打开延迟
升级后展示更新内容弹窗，网页应用支持一键批量升级外壳至最新版本
网页应用标签页显示 SPA 页面标题，悬停可查看完整标题
新增网页应用外壳版本展示：应用卡片常显外壳版本（落后时显示 v3 → v4 并可直接升级），关于页展示当前内置的最新外壳版本
应用筛选支持多选：分类与系统分别收进下拉浮层，支持三态全选、反选、重置筛选与筛选空态提示，系统按“任一匹配”过滤

Add a built-in Gitee community catalog source, making community apps browsable out of the box
Add canbox-core runtime compatibility checks with the reason and update guidance when the runtime is incompatible
Links inside web apps now open in a new tab immediately, removing the previous delay
Show a "What's New" dialog after upgrading, and support upgrading all web app shells in one click
Show SPA page titles on web app tabs, with the full title available on hover
Show web app shell versions: app cards now always display the shell version (outdated ones show v3 → v4 and can be upgraded in place), while the About page shows the latest bundled shell version
Multi-select filters: categories and systems are grouped into dropdown popovers with tri-state select-all, invert, reset, empty-state hints, and OR matching for systems

### refactor | 重构 / Refactoring

移除 view-preload.js，改由主进程轮询同步 SPA 页面标题，简化网页应用注入逻辑
“我的应用”的数据刷新改为静默模式，切换页面时不再出现列表闪烁

Remove view-preload.js and sync SPA page titles by polling from the main process, simplifying web app injection
Refresh "My Apps" data silently so switching pages no longer flashes the list

### style | 样式 / Styling

统一各页面标题字号为 20px，修复“应用仓库”等标题偏小的问题

Unify page title font size to 20px, fixing the smaller title on pages such as "App Repository"

### build | 构建 / Build

版本号升级至 0.3.9

Bump version to 0.3.9

## [0.3.8] - 2026-11-12

### feat | 新功能 / Features

为 Canbox 网页应用新增下载管理与下载面板：实时展示下载进度，任务完成后发送系统通知，并支持在文件管理器中定位已下载文件
新增可拖动的下载浮动按钮替换原下载按钮，可随时打开下载面板
新增网页应用外壳升级功能：检测到新外壳时展示升级徽标，可一键升级运行框架，且不修改网址、窗口尺寸等配置、不清理应用数据
下载面板尺寸与缩放比例随当前标签页缩放同步，包括页面自身触发的缩放（如 Ctrl + 滚轮）

Add download management and a download panel for Canbox web apps with real-time progress, a system notification on completion, and revealing downloaded files in the file manager
Add a draggable floating download button replacing the previous download button to open the download panel at any time
Add web app shell upgrade: show an upgrade badge when a newer shell is available and upgrade the runtime shell in one click without changing URL or window size settings or clearing app data
Sync the download panel size and zoom with the active tab's zoom level, including zoom triggered by the page itself such as Ctrl + mouse wheel

### fix | 问题修复 / Bug Fixes

修复标签页悬停时不显示标题的问题

Fix tab titles not being shown when hovering over a tab

### build | 构建 / Build

版本号升级至 0.3.8

Bump version to 0.3.8

## [0.3.7] - 2026-11-04

### perf | 性能 / Performance

将目录自动刷新周期从 24 小时缩短为 10 分钟（附加随机抖动），后台检查间隔调整为 5 分钟，缩短新版本在桌面端可见的延迟
catalog.json 返回 304 时复用本地分片缓存，跳过分片条件请求，无变化检查的网络请求从 1+N 降为 1
识别旧版本写入的 24 小时刷新周期，升级后立即刷新一次并改写为新周期
目录内容变化后自动复查已安装应用，发现可更新时即时提示
手动刷新冷却时间由 60 分钟缩短至 5 分钟

Shorten the automatic catalog refresh interval from 24 hours to 10 minutes with random jitter, and adjust the background check cadence to 5 minutes, reducing the delay before new versions appear on desktop
Reuse cached shards when catalog.json returns 304 and skip conditional shard requests, cutting an unchanged check from 1+N requests to 1
Detect the legacy 24-hour refresh interval written by older versions, refresh once immediately after upgrade, and rewrite the meta with the new interval
Automatically re-check installed apps after catalog content changes and notify immediately when updates are available
Reduce the manual refresh cooldown from 60 minutes to 5 minutes

## [0.3.6] - 2026-10-29

### refactor | 重构 / Refactoring

重构更新检查与安装逻辑，引入 Catalog 版本准绳：只有数据源版本高于本机版本才判定为可更新，本机版本高于数据源版本不再误报升级提示
安装目标版本严格取自展示的 Catalog 版本，probe 仅补全元数据、不再覆盖目标版本；本机版本不低于目标版本时直接返回已是最新，避免重复下载
“我的应用”更新检查优先采用 Catalog 中的 appVersion，默认组与 Catalog 未收录的仓库回退到仓库探测
复用语义化版本比较工具 compareVersions，消除基于字符串不等式的版本误判
制品缺失提示补充“或等待数据源同步到新版本”的中英文文案

Refactor update checking and installation with the catalog version as the authority: an update is reported only when the source version is higher than the local version, so a newer local version no longer shows a false upgrade prompt
Install exactly the version displayed by the catalog; probing now only fills metadata and no longer overrides the target version, and installation returns "already up to date" when the local version is not lower, avoiding duplicate downloads
The "My Apps" update check now prefers the catalog appVersion and falls back to probing for default-group repos or repos missing from the catalog
Reuse the semantic compareVersions helper to eliminate version misjudgments caused by plain string inequality
Extend the missing-release-asset message in both Chinese and English to suggest waiting for the data source to sync

### build | 构建 / Build

版本号升级至 0.3.6

Bump version to 0.3.6

## [0.3.5] - 2026-10-26

### feat | 新功能 / Features

新增 displayName 字段用于应用展示：仓库与目录中的应用名称统一优先展示 displayName，缺失时回退 name；读取时兼容修正旧版本误将 description 写入 displayName 的数据
新增 release 资产未找到的结构化错误码与国际化提示：主进程返回 errorCode/errorParams，渲染层按当前界面语言翻译错误文案

Add a displayName field for app display: app names in repositories and the catalog now prefer displayName with a fallback to name, and legacy data where description was mistakenly stored as displayName is corrected on read
Add a structured error code and localized message for missing release assets: the main process returns errorCode/errorParams and the renderer translates them into the current UI language

### docs | 文档 / Documentation

新增简体中文 README 文档并更新英文 README 内容

Add a Simplified Chinese README and update the English README

### chore | 维护 / Maintenance

版本号升级至 0.3.5

Bump version to 0.3.5

### style | 样式 / Styling

增大网页应用多标签页标签栏的高度与字号（均增加 50%），优化显示效果

Increase the height and font size (both by 50%) of the tab bar in multi-tab web apps

## [0.3.4] - 2026-10-21

### feat | 新功能 / Features

为仓库探测的 GitHub 请求增加“直连优先 + 第三方镜像兜底”的网络策略，直连不可达时自动切换镜像线路，并记忆最近可用线路

Add a "direct-first + mirror fallback" network strategy for GitHub requests in repo probing, automatically switching to mirrors and remembering the last working route

### fix | 问题修复 / Bug Fixes

修复应用安装/更新时可能按旧版本下载资产的问题，确保按最新版本获取下载资产

Fix APP install/update sometimes downloading assets of an older version; downloads now use the latest release

### refactor | 重构 / Refactoring

“我的应用”界面将分类筛选状态提升至 store，路由切换返回后保持原有筛选

Move the category filter state of the My Apps view into the store so the selection persists after route switches

### style | 样式 / Styling

增大“我的应用”“应用仓库”卡片中 APP 名称的字体大小

Increase APP name font size in the My Apps and Repositories cards

## [0.3.3] - 2026-10-18

### feat | 新功能 / Features

网页应用改为多标签页架构：使用 Electron WebContentsView 承载多页面，自动拦截页面 target=_blank / window.open 链接在应用内新建标签页，无需手动新建入口
标签栏采用独立一行并保留系统原生标题栏；主页标签固定不可关闭，仅当标签数大于 1 时显示标签栏，单标签时自动隐藏以最大化内容区
新增标签切换与关闭的键盘操作，窗口大小/位置自动记忆恢复；补全导航（Alt+←/→）、缩放（Ctrl+滚轮、Ctrl+=/-、Ctrl+0）与开发者工具（F12）等菜单项
网页应用源码统一打包为 app.asar，磁盘存储结构与普通 APP 一致（外部仅保留 package.json、.canbox-app 与 logo.png）；编辑保存时重新打包并清理旧格式残留的散落源码文件
引入 @electron/asar 作为运行时依赖，并纳入 Linux/Windows 构建脚本的运行时依赖复制清单

Web apps now use a multi-tab architecture: pages are hosted in Electron WebContentsView, and target=_blank / window.open links are intercepted to open tabs inside the app, with no manual "new tab" entry
The tab bar occupies its own row while keeping the native title bar; the home tab is pinned and unclosable, the bar only appears when more than one tab exists, and auto-hides with a single tab to maximize the content area
Add keyboard support for switching and closing tabs plus window bounds persistence; complete menu items for navigation (Alt+←/→), zoom (Ctrl+wheel, Ctrl+=/-, Ctrl+0) and DevTools (F12)
Web app sources are now packed into app.asar so on-disk storage matches regular APPs (only package.json, .canbox-app and logo.png stay outside); editing regenerates the archive and cleans up leftover loose source files from the legacy layout
Introduce @electron/asar as a runtime dependency and add it to the runtime dependency copy list of the Linux/Windows build scripts

## [0.3.2] - 2026-10-17

### feat | 新功能 / Features

关于页面顶部新增 GitHub 仓库与项目主页入口，项目主页地址更新为 canbox-pages 官网，并补充中英文文案
网页应用信息抓取支持非 PWA 页面回退解析 HTML

Add GitHub repository and homepage entries to the About page header, update the homepage URL to the canbox-pages site, and add Chinese and English translations
Web app metadata scraping now falls back to parsing HTML for non-PWA pages

### fix | 问题修复 / Bug Fixes

调整 refreshInstallStates 调用参数为对象格式，修复更新 APP 后“已下载/可更新”徽标未刷新的问题

Fix the stale installed-badge after updating an APP by passing an object argument to refreshInstallStates

## [0.3.1] - 2026-10-14

### feat | 新功能 / Features

新增 APP 分类功能：应用仓库、我的应用、Catalog 浏览均支持按分类筛选与展示
仓库探测与 APP 列表读取 `.canbox-app` 的 `category` 字段并归一化，缺失或非法值归为 other
补充中英文分类名称文案

Add APP category support: Repositories, My Apps and Catalog now support filtering and displaying apps by category
Repo probe and app list read and normalize the `category` field from `.canbox-app`; missing or invalid values fall back to other
Add Chinese and English category name translations

## [0.3.0] - 2026-10-10

### fix | 问题修复 / Bug Fixes

修复“我的应用”页手动导入已安装 APP 的新版本时未覆盖旧版本、而是生成重复应用的问题，现按 APP 标识复用原安装目录执行覆盖式更新

Fix duplicate app entries being created instead of overwriting when manually importing a newer version of an already-installed APP; the import now reuses the existing install directory by APP identifier

### chore | 维护 / Maintenance

版本号升级至 0.3.0，并将 Node.js 版本要求调整为 >=24.15.0

Bump version to 0.3.0 and adjust the required Node.js version to >=24.15.0

## [0.2.9] - 2026-10-08

### fix | 问题修复 / Bug Fixes

修复“我的应用”页点击更新按钮时调用已移除的旧接口、导致无法下载与更新失败的问题，并补充失败提示

Fix the "My Apps" update button calling a removed legacy API, which prevented download and caused updates to fail, and add failure prompts

### refactor | 重构 / Refactoring

统一下载、安装、更新与导入流程的日志输出，由 console 改为核心 logger，并补充各环节关键日志，便于排查问题

Unify logging across the download, install, update and import flows by switching from console to the core logger and adding key step logs for troubleshooting

## [0.2.8] - 2026-10-04

### feat | 新功能 / Features

数据源拉取失败时在界面提示当前显示的是本地缓存数据
按 nextRefresh 定时后台刷新数据源，刷新完成后自动更新界面

Show a hint in the UI when the data source fails to fetch and cached data is displayed
Refresh catalog sources periodically based on nextRefresh and update the UI automatically

### fix | 问题修复 / Bug Fixes

修复数据源拉取无法访问 raw.githubusercontent.com 时长期沿用旧缓存、数据滞后的问题，新增镜像线路兜底
更新失效的 GitHub 镜像列表为可用镜像（ghfast.top / ghproxy.net / gh-proxy.com）

Fix stale catalog data when raw.githubusercontent.com is unreachable by adding mirror fallback routes
Replace dead GitHub mirrors with working ones (ghfast.top / ghproxy.net / gh-proxy.com)

### chore | 维护 / Maintenance

新增数据源拉取过程日志，便于排查失败原因

Add logging for catalog fetch failures to ease troubleshooting

## [0.2.7] - 2026-09-25

### feat | 新功能 / Features

更新检查新增 SourceForge 镜像通道，与 GitHub 接口并发竞速自动选择最快来源，更新包亦经 SourceForge 下载，显著改善国内网络环境下的更新检查与下载体验
新增侧边栏页面切换快捷键 Alt+1 ~ Alt+5，菜单项提示中展示对应快捷键，并在设置页新增“快捷键”栏目列出全部快捷键及说明

Add a SourceForge mirror channel for update checks that races against the GitHub API and automatically uses the fastest source, with update packages also downloaded via SourceForge, greatly improving update-check and download experience for users in China
Add Alt+1 ~ Alt+5 shortcuts for sidebar page navigation, show key hints in menu item tooltips, and add a "Shortcuts" section in Settings listing all shortcuts with descriptions

### fix | 问题修复 / Bug Fixes

关于页改用 appVersion 变量显示版本号

Use the appVersion variable to display the version number on the About page

### docs | 文档 / Documentation

修正更新提示文案的位置错误

Fix the incorrect placement of the update notice text

### refactor | 重构 / Refactoring

更新模块改用可注入的 logger 替代控制台日志，并重构更新检查逻辑

Replace console logging in the updater module with an injectable logger, and refactor the update-check logic

### chore | 维护 / Maintenance

发布流水线支持将产物按版本子目录上传至 SourceForge，并自动生成各平台最新版本元数据文件

Update the release pipeline to upload artifacts to SourceForge under per-version subdirectories and automatically generate per-platform latest-version metadata files

## [0.2.6] - 2026-09-22

### refactor | 重构 / Refactoring

调整内置目录数据源地址：GitHub 官方源改用 `canbox-catalog-data` 仓库，Gitee 官方源改用其 Gitee 镜像仓库，数据获取统一走各平台独立的数据工程目录
数据源地址不再内嵌平台子目录（`data/github`、`data/gitee`），改由各平台独立数据仓库在根目录提供

Update builtin catalog source URLs: the GitHub official source now uses the `canbox-catalog-data` repository, and the Gitee official source uses its Gitee mirror, so catalog data is fetched from each platform's standalone data project
Source URLs no longer embed platform subdirectories (`data/github`, `data/gitee`); each platform's data repository serves them from its root

### chore | 维护 / Maintenance

移除 Gitee 官方内置源

Remove Gitee official builtin catalog source

## [0.2.5] - 2026-09-20

### feat | 新功能 / Features

支持 Gitee 仓库 README 渲染：统一由主进程通过 repo-probe 归一化返回 platform/owner/repo/branch/rawBase/webBase 字段，渲染层不再自行解析平台
新增 `getWebBaseUrl` 与 `getRepoContext` 接口
新增 Gitee 官方目录源

Add Gitee repo README rendering: unify normalization via repo-probe in main process returning platform/owner/repo/branch/rawBase/webBase fields, renderer no longer parses platform itself
Add `getWebBaseUrl` and `getRepoContext` APIs
Add official Gitee catalog source

### ci | 持续集成 / Continuous Integration

新增 GitHub Release 后的 SourceForge FRS 上传步骤，产物（Linux 与 Windows installer）与 GitHub Releases 并行分发至 SourceForge（同步 Gitee 镜像站点下载）
修正 SourceForge 上传路径：去掉 `/linux/`、`/windows/` 子目录，产物直接覆盖上传到项目根目录（靠文件名区分平台），与 `site-config.js` 固定直链形态保持一致

Add SourceForge FRS upload step after GitHub Release, distribute Linux and Windows installer to SourceForge in parallel with GitHub Releases (mirror for Gitee site downloads)
Fix SourceForge upload path: remove `/linux/` and `/windows/` subdirectories, upload artifacts directly to project root (distinguished by filename), aligned with fixed-URL form in `site-config.js`

## [0.2.4] - 2026-09-07

### feat | 新功能 / Features

新增 Windows 系统下的 electron 签名支持
- 安装时自动对 electron 运行时进行签名，通过 Windows 安全校验
- 解决 Windows 11 24H2+ 版本中 APP 启动缓慢的问题（此前需等待数秒白屏）
- 对用户完全透明，安装后即生效

Added electron signing support for Windows
- Automatically signs the electron runtime during installation to pass Windows security verification
- Resolves slow APP startup on Windows 11 24H2+ (previously several seconds of white screen)
- Fully transparent to users, takes effect immediately after install

## [0.2.3] - 2026-08-25

### refactor | 重构 / Refactoring

重构仓库 logo 与 README 存储逻辑，logo 外置为二进制文件、readme 外置为 md 文件，repos.json 不再内联 base64/文本，体积大幅下降；渲染端通过 canbox-repo-logo 自定义协议直接读取二进制流

Refactor repo logo and README storage: logos are externalized as binary files and READMEs as md files; repos.json no longer inlines base64/text, drastically reducing size; renderer reads binary streams directly via the canbox-repo-logo custom protocol

### ci | 持续集成 / Continuous Integration

修复 GitHub Release 工作流的正则匹配行首逻辑

Fix regex line-start matching logic in GitHub Release workflow

## [0.2.2] - 2026-08-25

### feat | 新功能 / Features

新增 cross-env 依赖，修复 Windows 下 npm run start 的 NODE_ENV 环境变量问题
新增安装状态缓存与批量查询接口（manager.catalog.getInstallState/getInstallStates）
仓库源组 APP Card 显示版本号

Add cross-env dependency to fix NODE_ENV issue with npm run start on Windows
Add install state cache and batch query API (manager.catalog.getInstallState/getInstallStates)
Display version number on catalog source APP cards

### fix | 问题修复 / Bug Fixes

修复 Electron 环境下文件操作锁死问题（EPERM），统一使用 original-fs 避免 asar 补丁干扰
修复 APP 卸载后安装状态不同步问题
修复下载失败提示不明确问题，区分网络超时/DNS失败/HTTP状态码错误
修复已安装 APP 仍显示下载按钮的问题

Fix EPERM file operation lock issue in Electron by using original-fs to avoid asar patch interference
Fix install state not syncing after APP uninstall
Fix unclear download failure messages, distinguish network timeout/DNS failure/HTTP status errors
Fix download button still showing for already-installed apps

### refactor | 重构 / Refactoring

重构仓库下载逻辑，引入统一下载追踪表 catalog-repos.json，以 repoUrl 为主键统一三组数据源下载入口
将仓库操作按钮替换为图标按钮，优化布局与样式
移除"应用仓库"卡片启动按钮，明确应用仓库与我的应用职责边界
缓存提示从页面顶部移到底部页脚

Refactor repo download logic, introduce unified download tracking table catalog-repos.json with repoUrl as primary key
Replace repo action buttons with icon buttons, optimize layout and styling
Remove launch button from app repo cards, clarify responsibility boundary between App Repos and My Apps
Move cache notice from page top to footer

### style | 样式 / Styling

更新多语言文案"添加到我的仓库"为"下载"

Update i18n text from "Add to My Repos" to "Download"

### chore | 维护 / Maintenance

将版本号从 0.2.1 升级至 0.2.2

Bump version from 0.2.1 to 0.2.2

## [0.2.1] - 2026-08-09

### feat | 新功能 / Features

新增应用目录（Catalog）功能，支持数据源管理与目录拉取
拦截新窗口打开，http/https 链接交由系统默认浏览器处理
完成 Windows 11 平台适配（本版本重点），并在 Windows 下使用 Node SEA 技术作为程序启动器，优化安装与图标处理

Add Catalog feature with data source management and catalog fetching
Intercept new window opens, open http/https links via system default browser
Complete Windows 11 platform adaptation (key focus of this release), use Node SEA as Windows program launcher, optimize installation and icon handling

### fix | 问题修复 / Bug Fixes

禁用窗口拼写检查功能

Disable window spell check

### ci | CI / CI

新增 Windows 构建与发布工作流

Add Windows build and release workflow

### chore | 维护 / Maintenance

升级版本至 0.2.1 并添加 Node.js 引擎版本要求

Bump version to 0.2.1 and add Node.js engine version requirement

## [0.2.0] - 2026-07-23

### feat | 新功能 / Features

网页应用全中文名自动追加 URL 英文标识到显示名，支持在创建弹层中实时预览与编辑，确保系统快速启动工具可通过英文名搜索到

Auto-append URL domain keyword to display name for Chinese-only web apps with real-time preview and editing in creation dialog, ensuring system launcher tools can search by English name

### refactor | 重构 / Refactoring

将 useSavedBounds 变量声明移至 app ready 回调内，优化窗口状态持久化初始化时机

Move useSavedBounds variable declaration into app ready callback, optimize window state persistence initialization timing

### chore | 维护 / Maintenance

更新关于页面的作者信息为 canbox-io

Update author info in About page to canbox-io

### release | 发布 / Release

将版本号从 0.1.9 升级至 0.2.0

Bump version from 0.1.9 to 0.2.0

## [0.1.9] - 2026-07-22

### feat | 新功能 / Features

添加首屏加载动画并在 Vue 挂载后自动移除

Add splash screen loading animation, auto-removed after Vue mount

### fix | 问题修复 / Bug Fixes

修复启动时多个 Electron 应用共享 userData 目录导致的锁竞争，造成 5 秒 UI 加载延迟问题

修复 BrowserWindow 渲染进程共享 partition 导致的 leveldb LOCK 竞争问题

Fix 5-second UI loading delay caused by userData directory lock contention between multiple Electron apps

Fix leveldb LOCK contention caused by shared BrowserWindow partition in renderer processes

### refactor | 重构 / Refactoring

重构 Windows 启动脚本的 Electron 版本选择逻辑

Refactor Electron version selection logic in Windows startup script

### ci | CI / CI

优化 GitHub 发布流程，增加镜像源测速自动选择逻辑

Optimize GitHub release workflow with mirror speed detection and auto-selection

### release | 发布 / Release

将版本号从 0.1.8 升级至 0.1.9

Bump version from 0.1.8 to 0.1.9

## [0.1.8] - 2026-07-21

### feat | 新功能 / Features

更新器增加并发任务检测，安装更新前提示有待重启的挂起任务

Updater adds concurrent task detection and pending restart prompt before update install

### fix | 问题修复 / Bug Fixes

修复 Linux 安装脚本在 `set -e` 模式下 `grep`/`sed` 无匹配时退出码导致脚本中断的问题，添加 `|| true` 处理

Fix Linux installer script crashing due to grep/sed non-zero exit codes in `set -e` mode, add `|| true` handling

## [0.1.7] - 2026-07-18

### fix | 问题修复 / Bug Fixes

锁定 electron 版本为 42.5.1，避免 `^` 范围解析到最新版本时镜像同步延迟导致 CI 构建失败
锁定 web app 创建时的 electron range 为精确版本（去掉 `^`），与当前 builtin 一致，避免范围漂移到未在白名单中的版本

Lock electron version to 42.5.1 to prevent CI build failures caused by mirror sync delay when `^` range resolves to latest version
Lock web app electron range to exact version (drop `^`), aligned with current builtin to avoid range drift to versions not in whitelist

## [0.1.6] - 2026-07-18

### feat | 新功能 / Features

新增 Electron 版本管理功能，支持多版本下载与切换
优化 Electron 运行时下载交互与 launcher 生命周期管理，缺运行时的 APP 不生成 launcher
Electron 版本管理界面完成国际化（中英双语）
持久化窗口状态，重启后恢复窗口位置和大小

Add Electron version management with multi-version download and switching
Improve Electron runtime download UX and launcher lifecycle: skip launcher generation when runtime missing
Localize Electron versions management UI (Chinese/English)
Persist window state across sessions, restore position and size on restart

### fix | 问题修复 / Bug Fixes

修复下载完成后版本表格状态未即时更新的问题
修复应用 logo 读取回退及编辑后旧启动器残留问题

Fix version table status not updating immediately after download
Fix app logo fallback read and stale launcher residue after editing

## [0.1.5] - 2026-07-16

### feat | 新功能 / Features

新增创建网页应用功能，将任意网址封装为桌面应用，自动抓取 PWA manifest 预填名称与图标
网页应用支持 Chrome UA 伪装、菜单栏定制、导航快捷键（Alt+Left/Right）、缩放控制（Ctrl+=/-/0）与开发者工具（F12）
网页应用使用独立 userData 路径，不注入 canbox-core，与平台数据完全隔离
APP 列表显示网页/PWA 应用角标（WEB 灰色 / PWA 绿色），仅网页应用显示编辑按钮
支持编辑网页应用，可修改名称、网址、图标、窗口尺寸与菜单栏开关
网页应用启动命令同步 launcher，普通 APP 与网页应用分别走注入/非注入启动流程

Add web app creation feature, wrap any URL as a desktop app with auto PWA manifest scraping for name and icon
Web apps support Chrome UA spoofing, customizable menu bar, navigation shortcuts (Alt+Left/Right), zoom controls (Ctrl+=/-/0) and DevTools (F12)
Web apps use isolated userData path, no canbox-core injection, fully separated from platform data
Display WEB/PWA badges on app list (WEB gray / PWA green), edit button shown only for web apps
Support editing web apps, modify name, URL, icon, window size and menu bar toggle
Sync web app launch command in launcher, native and web apps use injection/non-injection launch paths respectively

### fix | 问题修复 / Bug Fixes

修复 zoom 放大快捷键需要 Ctrl+Shift++ 才能触发的问题，改为 Ctrl+= 直接触发
修复关于页面切换路由后更新下载进度丢失的问题，将更新状态迁移至 Pinia store 跨视图保持

Fix zoom-in shortcut requiring Ctrl+Shift++ to trigger, now works directly with Ctrl+=
Fix update download progress lost when switching routes in About view, migrate update state to Pinia store for cross-view persistence

## [0.1.4] - 2026-07-16

### feat | 新功能 / Features

添加仓库 URL 重复添加检查与提示，避免重复发起 HTTP 请求
APP 更新前检查并关闭正在运行的实例，确保更新顺利

Add duplicate repo URL check with prompt, avoid redundant HTTP requests
Check and close running app instance before update

### fix | 问题修复 / Bug Fixes

修复 installingDeveloper 状态未持久化的问题

Fix installingDeveloper state not persisted in store

## [0.1.3] - 2026-07-15

### feat | 新功能 / Features

新增 APP 更新检查功能，启动后自动检测已安装 APP 的新版本
APP 卡片显示更新徽章和更新按钮，支持一键更新
修正仓库更新判断逻辑，基于已安装版本对比而非仓库记录版本

Add APP update checking, auto-detect new versions of installed apps on startup
Show update badge and update button on app cards, support one-click update
Fix repo update detection logic, compare against installed version instead of repo record

### fix | 问题修复 / Bug Fixes

修复启动时 ipcMain.invoke 调用导致的异常

Fix startup crash caused by ipcMain.invoke call

### chore | 维护 / Maintenance

Release workflow 提取 CHANGELOG 内容作为 GitHub Release 说明

Extract CHANGELOG content as GitHub Release notes in CI workflow

## [0.1.2] - 2026-07-15

### feat | 新功能 / Features

新增修复快捷方式功能，支持强制重新生成 APP 启动器
增加数据目录迁移功能，支持自定义路径和恢复默认位置
优化 Windows 启动器分组与命名，开始菜单显示为 Canbox 文件夹下的纯应用名

Add repair shortcut feature to force regenerate APP launchers
Add data directory migration with custom path support and reset to default
Optimize Windows launcher grouping and naming, apps shown under Canbox folder with plain names

### refactor | 重构 / Refactoring

关于页面版本号改为构建时从 package.json 注入，无需手动同步 i18n 文件

Inject app version from package.json at build time, no need to sync i18n files manually

## [0.1.1] - 2026-07-15

### feat | 新功能 / Features

在「我的 APP」页面添加开发者工具横幅及一键安装功能
当 developer 应用已安装时自动隐藏开发者工具横幅

Add developer tools banner and one-click install in 'My Apps' page
Auto-hide developer tools banner when developer app is installed

### fix | 问题修复 / Bug Fixes

修复重启后语言设置回退为默认中文的问题

Fix language settings reverting to default Chinese after restart