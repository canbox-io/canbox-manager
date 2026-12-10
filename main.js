/**
 * canbox-manager — App 主进程入口
 *
 * 标准 Electron APP，通过 canbox-core 注入启动：
 *   electron -r canbox-core/injection.js canbox-manager/ --app-id=canbox-manager
 *
 * 与普通 APP 无区别，不拥有特殊权限。
 * 注册 manager 专用 IPC handlers（APP 管理、仓库管理、设置）。
 *
 * 注意：canbox-core 的 injection.js 已完成环境初始化（userData、Users 路径、
 * store/db IPC 注册），本文件通过 global.__CANBOX_ENV__ 获取 env 信息。
 */

// 开发模式关闭 Electron 安全警告（CSP 提示等，打包后自动不显示）
if (process.env.NODE_ENV === 'development') {
    process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';
}

console.time('[startup] main.js 模块加载到 window-ready 总耗时');

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, protocol } = require('electron');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const fs = require('fs');
// 第三方依赖必须在顶部 require：importAppFromZip 中会设置 process.noAsar=true，
// 若在其后才 require（如 adm-zip/nanoid），会因 asar 补丁被禁用而无法从 app.asar 加载。
const AdmZip = require('adm-zip');
const asar = require('@electron/asar');
const { customAlphabet } = require('nanoid');

// 自动禁用 sandbox（某些 Linux 环境下 sandbox 无法工作）
app.commandLine.appendSwitch('no-sandbox');

// 注册 canbox-repo-logo 自定义协议为特权 scheme（必须在 app.whenReady 之前）。
// 用于渲染端 <img src="canbox-repo-logo://local/{repoId}.{ext}"> 直接读取外置的 logo 二进制文件，
// 避免 base64 data URI 内联进 repos.json 造成存储膨胀。
protocol.registerSchemesAsPrivileged([{
    scheme: 'canbox-repo-logo',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
}]);

// canbox-core 的 injection.js 通过 electron -r 参数预加载，
// 已完成环境初始化和 API 注册，通过 global 挂载 env 和 corePath。
const env = global.__CANBOX_ENV__;
const USERS_PATH = env.usersPath;
const CORE_PATH = global.__CANBOX_CORE_PATH__;

const repoProbe = require('./repo-probe');
const appLauncher = require('./app-launcher');
const updater = require('./updater');
const catalogManager = require('./catalog-manager');
catalogManager.setUserData(env.userData);
const { readCanboxMeta, writeCanboxMeta, createWebMeta } = require(path.join(CORE_PATH, 'lib', 'canbox-meta'));
const { resolveElectron } = require(path.join(CORE_PATH, 'lib', 'electron-selector'));

// 通过 canbox-core 注入的 logger（log4js），写入 {usersPath}/logs/canbox.log。
// 若 logger 未初始化（如开发环境直接 require），降级为 console。
function _getLogger() {
    try {
        const loggerModule = require(path.join(CORE_PATH, 'lib', 'logger'));
        return loggerModule.get() || console;
    } catch (_) {
        return console;
    }
}
const logger = {
    info: (...args) => _getLogger().info(...args),
    warn: (...args) => _getLogger().warn(...args),
    error: (...args) => _getLogger().error(...args)
};

let mainWindow = null;
// 退出可靠性：前端是否已注册关闭监听、壳侧是否已放行关闭
let rendererExitReady = false;
let forceClose = false;

// ====== Manager 专用 IPC Handlers ======

// -- APP 管理 --

// 生成随机 appId（8 位小写字母+数字）
function generateAppId() {
    return customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 8)();
}

// ====== APP 进程追踪（内存映射 appId → pid）======
// 启动 APP 时记录 pid，更新/删除前检测是否在运行
const pidByAppId = new Map();

/**
 * 检测指定 appId 的 APP 是否正在运行
 * @param {string} appId
 * @returns {boolean}
 */
function isAppRunning(appId) {
    const pid = pidByAppId.get(appId);
    if (!pid) return false;
    try {
        // pid 0 会被当作向自己发信号；Node 中 pid<=0 会抛异常
        // 发送信号 0 检测进程是否存在，不真正发信号
        process.kill(pid, 0);
        return true;
    } catch (e) {
        // ESRCH 表示进程已退出，清理映射
        pidByAppId.delete(appId);
        return false;
    }
}

/**
 * 关闭指定 appId 的 APP 进程
 * @param {string} appId
 * @returns {boolean} 是否成功发送关闭信号
 */
function killApp(appId) {
    const pid = pidByAppId.get(appId);
    if (!pid) return false;
    try {
        process.kill(pid, 'SIGTERM');
        pidByAppId.delete(appId);
        return true;
    } catch (e) {
        pidByAppId.delete(appId);
        return false;
    }
}

// 获取 manager 自己的 store（存 id → appId 映射等）
function getManagerStore() {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    return store.getStore('canbox-manager', 'apps', path.join(USERS_PATH, 'data'));
}

// Catalog 自定义源配置复用 manager store 持久化
catalogManager.bind(getManagerStore());

ipcMain.handle('manager.apps.list', async () => {
    const appsDir = path.join(USERS_PATH, 'apps');
    if (!fs.existsSync(appsDir)) return [];

    const entries = fs.readdirSync(appsDir, { withFileTypes: true });
    const apps = [];
    for (const entry of entries) {
        if (entry.isDirectory()) {
            const appDir = path.join(appsDir, entry.name);
            const pkgPath = path.join(appDir, 'package.json');
            if (fs.existsSync(pkgPath)) {
                try {
                    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
                    // 读 logo（base64 data URI）
                    let logo = '';
                    // pkg.logo 可能指向子目录（如 public/logo.png），但打包时可能被拍平到根，
                    // 因此除 pkg.logo 外也尝试 basename 作为回退
                    const logoCandidates = pkg.logo
                        ? [pkg.logo, path.basename(pkg.logo)]
                        : ['logo.png', 'logo.svg', 'icon.png'];
                    for (const candidate of logoCandidates) {
                        const logoPath = path.join(appDir, candidate);
                        if (fs.existsSync(logoPath)) {
                            try {
                                const ext = path.extname(candidate).slice(1).toLowerCase();
                                const mime = ext === 'svg' ? 'image/svg+xml' : 'image/png';
                                logo = `data:${mime};base64,${fs.readFileSync(logoPath).toString('base64')}`;
                            } catch (e) {}
                            break;
                        }
                    }
                    // canbox 平台配置从 .canbox-app 读取（与 package.json 分离）
                    const meta = readCanboxMeta(appDir);
                    const metaType = (meta && meta.type) || 'native';
                    const webApp = (meta && meta.webApp) || null;
                    // 网页应用外壳版本与可升级信息（native 应用 shellUpgrade 恒为 null）
                    const { shellVersion, shellUpgrade } = getShellUpgradeInfo(meta);
                    // 平台能力校验结果（网页应用恒为 ok）
                    const coreCompat = getCoreCompatibility(meta);
                    // 校验 electron 版本是否已安装（builtin + downloaded）
                    // 用于 UI 显示警告徽标，引导用户下载缺失版本
                    let electronStatus = { ok: true };
                    if (metaType === 'native' && meta && meta.electron && meta.electron.range) {
                        const canboxHome = path.dirname(CORE_PATH);
                        const probe = resolveElectron(appDir, canboxHome, env.userData);
                        if (probe.error) {
                            electronStatus = { ok: false, error: probe.error };
                        } else if (probe.needDownload) {
                            electronStatus = {
                                ok: false,
                                needDownload: true,
                                version: probe.version,
                                urls: probe.urls
                            };
                        }
                    }
                    apps.push({
                        appId: entry.name,
                        id: pkg.id || pkg.name || entry.name,
                        name: pkg.displayName || pkg.name || entry.name,
                        version: pkg.version || '0.0.0',
                        description: pkg.description || '',
                        author: pkg.author || '',
                        keywords: pkg.keywords || [],
                        platforms: pkg.platforms || [],
                        // 类型标注：web（网页/PWA APP）或 native（普通 APP，缺省）
                        type: metaType,
                        // 仅网页 APP 有 isPwa 字段：是否从 PWA manifest 创建
                        isPwa: !!(webApp && webApp.isPwa),
                        // 网页 APP 的完整配置（编辑时预填充用）
                        webAppConfig: (metaType === 'web' && webApp) ? webApp : null,
                        // 外壳版本；shellUpgrade 非空表示可升级，含 fromVersion/toVersion/notes
                        shellVersion,
                        shellUpgrade,
                        // 分类：取 .canbox-app 已归一化的 category，缺省归 other
                        category: (meta && meta.category) || 'other',
                        // electron 版本状态：ok=true 表示已就绪；ok=false 时附 needDownload/version
                        electronStatus,
                        // 平台能力兼容性：ok=false 时 issues 列出未满足的 minCoreVersion / requires
                        coreCompat,
                        logo,
                        path: appDir
                    });
                } catch (e) {
                    // 解析失败的跳过
                }
            }
        }
    }
    return apps;
});

ipcMain.handle('manager.apps.import', async (_e, zipPath) => {
    const result = await importAppFromZip(zipPath);
    // 生产模式下写 launcher（缺 electron 运行时则跳过，待 electron 下载完成后补生成）
    if (result.success) {
        const appInfo = readAppInfo(result.appId);
        if (appInfo && !shouldSkipLauncherForApp(result.appId)) appLauncher.generateLauncher(appInfo);
    }
    return result;
});

/**
 * 从 zip 导入 APP（提取为独立函数，供 apps.import 和 repos.install 共用）
 *
 * @param {string} zipPath zip 文件路径
 * @param {object} [options]
 * @param {string} [options.existingAppId] 覆盖式更新时指定已有 appId，
 *                                        复用原目录，不生成新 appId，不新增 idMap 映射
 */
async function importAppFromZip(zipPath, options) {
    const appsDir = path.join(USERS_PATH, 'apps');
    const os = require('os');

    if (!zipPath.toLowerCase().endsWith('.zip')) {
        return { success: false, error: 'Only .zip packages are supported' };
    }
    logger.info('[importApp] start, zipPath=%s existingAppId=%s',
        zipPath, (options && options.existingAppId) || '(new install)');

    let tempDir = null;
    const prevNoAsar = process.noAsar;
    process.noAsar = true;
    try {
        const zip = new AdmZip(zipPath);
        tempDir = path.join(os.tmpdir(), `canbox-import-${Date.now()}`);
        zip.extractAllTo(tempDir, true);

        // 修复 app.asar：Electron fs 补丁可能把 .asar 文件当目录处理，导致解压后变空目录
        const tempAsarPath = path.join(tempDir, 'app.asar');
        if (fs.existsSync(tempAsarPath) && fs.statSync(tempAsarPath).isDirectory()) {
            // asar 被当目录了，从 zip 中重新提取原始数据
            logger.warn('[importApp] app.asar extracted as directory, re-extracting raw data');
            const asarEntry = zip.getEntry('app.asar');
            if (asarEntry) {
                fs.rmSync(tempAsarPath, { recursive: true, force: true });
                const originalFs = require('original-fs');
                originalFs.writeFileSync(tempAsarPath, asarEntry.getData());
            }
        }

        // 标准 zip 结构：根目录直接含 package.json
        const pkgPath = path.join(tempDir, 'package.json');
        if (!fs.existsSync(pkgPath)) {
            logger.error('[importApp] invalid zip: no package.json at root, zipPath=%s', zipPath);
            return { success: false, error: 'Invalid APP zip: no package.json found at root' };
        }

        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        const appIdentifier = pkg.id || pkg.name;
        if (!appIdentifier) {
            logger.error('[importApp] package.json missing "id"/"name", zipPath=%s', zipPath);
            return { success: false, error: 'package.json must have "id" or "name" field' };
        }

        // 覆盖式更新：复用原 appId 和目录；新装：生成随机 appId
        // 未显式指定 existingAppId 时，按标识查 idMap：命中说明同一 APP 已安装，走覆盖式更新，复用原目录
        const installedAppId = (options && options.existingAppId) || checkInstalled(appIdentifier);
        const isUpdate = !!installedAppId;
        const appId = isUpdate ? installedAppId : generateAppId();
        const destPath = path.join(appsDir, appId);
        logger.info('[importApp] parsed pkg: id=%s version=%s isUpdate=%s appId=%s dest=%s',
            appIdentifier, pkg.version || '(none)', isUpdate, appId, destPath);

        // 复制 APP 到 apps/{appId}/（全程用 original-fs，避免 Electron asar 补丁干扰）
        const originalFs = require('original-fs');

        // 覆盖式更新：先关闭运行中的 APP，再清空旧目录（避免旧文件残留干扰新版本）
        if (isUpdate && originalFs.existsSync(destPath)) {
            // 先 kill 运行中的 APP，释放 exe/dll/asar 文件锁
            if (isAppRunning(appId)) {
                logger.info('[importApp] update: app is running, killing appId=%s before overwrite', appId);
                killApp(appId);
                // 等待进程退出、文件锁释放
                for (let i = 0; i < 5; i++) {
                    await new Promise(r => setTimeout(r, 500));
                    if (!isAppRunning(appId)) break;
                }
            }
            // 带重试的目录删除（Windows 下文件锁释放有延迟，Defender 扫描也可能短暂锁定）
            let removed = false;
            for (let i = 0; i < 3; i++) {
                try {
                    originalFs.rmSync(destPath, { recursive: true, force: true });
                    removed = !originalFs.existsSync(destPath);
                    if (removed) break;
                } catch (e) {
                    logger.warn('[importApp] rmSync attempt %d failed: %s', i + 1, e.message);
                }
                await new Promise(r => setTimeout(r, 800));
            }
            // rmSync 仍无法清空：重命名旧目录兜底，让安装继续
            if (!removed && originalFs.existsSync(destPath)) {
                const trashDir = destPath + '.__trash_' + Date.now();
                try {
                    originalFs.renameSync(destPath, trashDir);
                    logger.warn('[importApp] rmSync failed, renamed old dir to %s', trashDir);
                } catch (e) {
                    logger.error('[importApp] rename fallback also failed: %s', e.message);
                }
            }
        }

        originalFs.mkdirSync(destPath, { recursive: true });
        copyDirSync(tempDir, destPath);

        // 新装才记录 id → appId 映射；覆盖式更新时映射已存在，无需变更
        if (!isUpdate) {
            const mgrStore = getManagerStore();
            let idMap = mgrStore.get('idMap') || {};
            idMap[appIdentifier] = appId;
            mgrStore.set('idMap', idMap);
            logger.info('[importApp] idMap updated: %s -> %s', appIdentifier, appId);
        }

        logger.info('[importApp] done: appId=%s id=%s version=%s isUpdate=%s',
            appId, appIdentifier, pkg.version || '(none)', isUpdate);
        return { success: true, appId, id: appIdentifier, isUpdate };
    } catch (e) {
        logger.error('[importApp] failed: %s (zipPath=%s)', e.message, zipPath);
        return { success: false, error: e.message };
    } finally {
        process.noAsar = prevNoAsar;
        if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

/**
 * 读取已安装 APP 的信息（用于 launcher 生成）
 */
function readAppInfo(appId) {
    const appDir = path.join(USERS_PATH, 'apps', appId);
    const pkgPath = path.join(appDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return null;
    try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        let logo = '';
        const logoCandidates = pkg.logo ? [pkg.logo, path.basename(pkg.logo)] : ['logo.png', 'logo.svg', 'icon.png'];
        for (const candidate of logoCandidates) {
            const logoPath = path.join(appDir, candidate);
            if (fs.existsSync(logoPath)) {
                try {
                    const ext = path.extname(candidate).slice(1).toLowerCase();
                    const mime = ext === 'svg' ? 'image/svg+xml' : 'image/png';
                    logo = `data:${mime};base64,${fs.readFileSync(logoPath).toString('base64')}`;
                } catch (e) {}
                break;
            }
        }

        // 读取 .canbox-app 元数据获取 web URL（用于 launcher 关键词）
        let webAppUrl = '';
        try {
            const meta = readCanboxMeta(appDir);
            if (meta && meta.type === 'web' && meta.webApp && meta.webApp.url) {
                webAppUrl = meta.webApp.url;
            }
        } catch (e) {}

        return {
            appId,
            name: pkg.displayName || pkg.name || appId,
            wmClass: pkg.name || appId,
            description: pkg.description || '',
            logo,
            webAppUrl
        };
    } catch (e) {
        return null;
    }
}

/**
 * 判断 APP 是否因缺少 electron 运行时而应跳过 launcher 生成。
 * - web 类型 APP 不需要 electron，返回 false
 * - native 类型 APP 若声明了 electron.range 且本地无可用版本（needDownload 或 error），返回 true
 * - 其他情况（builtin 可用、已下载可用、未声明 range）返回 false
 */
function shouldSkipLauncherForApp(appId) {
    try {
        const appDir = path.join(USERS_PATH, 'apps', appId);
        if (!fs.existsSync(appDir)) return false;
        const meta = readCanboxMeta(appDir);
        const metaType = (meta && meta.type) || 'native';
        if (metaType === 'web') return false;
        if (!meta || !meta.electron || !meta.electron.range) return false;
        const canboxHome = path.dirname(CORE_PATH);
        const probe = resolveElectron(appDir, canboxHome, env.userData);
        // needDownload=true 或 error 都视为不可运行
        return !!(probe.needDownload || probe.error);
    } catch (e) {
        // 出错时不跳过，保守生成
        return false;
    }
}

/**
 * 遍历所有已安装 APP，为依赖指定 electron 版本且当前可运行但尚无 launcher 的 APP 补生成 launcher。
 * 用于 electron 下载完成后，恢复之前因缺 electron 而跳过的 launcher。
 */
function regenerateLaunchersForElectronVersion(version) {
    const appsDir = path.join(USERS_PATH, 'apps');
    if (!fs.existsSync(appsDir)) return;
    const canboxHome = path.dirname(CORE_PATH);
    const entries = fs.readdirSync(appsDir, { withFileTypes: true });
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const appId = entry.name;
        const appDir = path.join(appsDir, appId);
        try {
            const meta = readCanboxMeta(appDir);
            const metaType = (meta && meta.type) || 'native';
            if (metaType === 'web') continue;
            if (!meta || !meta.electron || !meta.electron.range) continue;
            const probe = resolveElectron(appDir, canboxHome, env.userData);
            // 只处理选中版本等于刚下载版本、且不再 needDownload/error 的 APP
            if (probe.needDownload || probe.error) continue;
            if (probe.version !== version) continue;
            const appInfo = readAppInfo(appId);
            if (!appInfo) continue;
            // 无论 launcher 是否已存在，都 force 生成一次（确保存在）
            appLauncher.generateLauncher(appInfo, { force: true });
            console.log('[manager] electron 下载完成，补生成 launcher:', appId);
        } catch (e) {
            console.warn('[manager] 补生成 launcher 异常:', appId, e.message);
        }
    }
}

/**
 * 遍历所有已安装 APP，为依赖指定 electron 版本的 APP 删除 launcher。
 * 用于 electron 版本被删除时，清理对应 APP 的快捷方式（使其不可从菜单启动）。
 * builtin 版本不处理（builtin 不可删除）。
 */
function removeLaunchersForElectronVersion(version) {
    const appsDir = path.join(USERS_PATH, 'apps');
    if (!fs.existsSync(appsDir)) return;
    const canboxHome = path.dirname(CORE_PATH);
    const entries = fs.readdirSync(appsDir, { withFileTypes: true });
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const appId = entry.name;
        const appDir = path.join(appsDir, appId);
        try {
            const meta = readCanboxMeta(appDir);
            const metaType = (meta && meta.type) || 'native';
            if (metaType === 'web') continue;
            if (!meta || !meta.electron || !meta.electron.range) continue;
            const probe = resolveElectron(appDir, canboxHome, env.userData);
            // 只处理原本选中该 version、删除后变为 needDownload/error 的 APP
            if (probe.version !== version) continue;
            const appInfo = readAppInfo(appId);
            if (!appInfo) continue;
            appLauncher.deleteLauncher(appInfo.name);
            console.log('[manager] electron 版本删除，清理 launcher:', appId);
        } catch (e) {
            console.warn('[manager] 清理 launcher 异常:', appId, e.message);
        }
    }
}

ipcMain.handle('manager.apps.remove', async (_e, appId) => {
    const appPath = path.join(USERS_PATH, 'apps', appId);
    console.log('[manager] remove app, appId=%s, path=%s', appId, appPath);

    if (!fs.existsSync(appPath)) {
        console.log('[manager] remove: path not found');
        return { success: false, error: 'APP not found' };
    }

    // 先读 APP 信息用于删除 launcher
    const appInfo = readAppInfo(appId);

    try {
        const originalFs = require('original-fs');
        originalFs.rmSync(appPath, { recursive: true, force: true });
        console.log('[manager] remove: done, exists=%s', fs.existsSync(appPath));

        // 删除 APP 数据目录 data/{appId}/（删除应用 = 连同数据一起清除）
        const dataPath = path.join(USERS_PATH, 'data', appId);
        if (fs.existsSync(dataPath)) {
            originalFs.rmSync(dataPath, { recursive: true, force: true });
            console.log('[manager] remove: data dir removed, path=%s', dataPath);
        }

        // 删除 launcher
        if (appInfo) appLauncher.deleteLauncher(appInfo.name);

        // 清理 idMap：反查 appIdentifier 并删除对应映射
        const mgrStore = getManagerStore();
        const idMap = mgrStore.get('idMap') || {};
        let removedIdentifier = null;
        for (const [identifier, mappedAppId] of Object.entries(idMap)) {
            if (mappedAppId === appId) {
                removedIdentifier = identifier;
                delete idMap[identifier];
                break;
            }
        }
        if (removedIdentifier) {
            mgrStore.set('idMap', idMap);
            console.log('[manager] remove: cleared idMap[%s]=%s', removedIdentifier, appId);
        }

        // 同步统一下载追踪表 catalog-repos.json：清除匹配记录的安装追踪字段
        // （APP 卸载后，对应 repoUrl 的记录应回到"未下载"状态）
        const allRecords = getAllCatalogRepoRecords();
        let recordsChanged = false;
        for (const repoUrl of Object.keys(allRecords)) {
            const record = allRecords[repoUrl];
            if (!record) continue;
            const recordIdentifier = record.appId || record.name;
            if (recordIdentifier === removedIdentifier || record.installedAppId === appId) {
                if (record.installedAppId || record.toUpdate) {
                    record.installedAppId = null;
                    record.installedVersion = null;
                    record.toUpdate = false;
                    recordsChanged = true;
                }
            }
        }
        if (recordsChanged) {
            getCatalogReposStore().set('records', allRecords);
            console.log('[manager] remove: synced catalog-repos install state');
        }

        return { success: true };
    } catch (e) {
        console.error('[manager] remove failed:', e);
        return { success: false, error: e.message };
    }
});

ipcMain.handle('manager.apps.launch', async (_e, appId) => {
    const appDir = path.join(USERS_PATH, 'apps', appId);

    if (!fs.existsSync(appDir)) {
        console.error('[manager] 启动 APP 失败: 目录不存在', appId);
        return { success: false, error: 'APP not found' };
    }

    try {
        // 优先启动 app.asar，兼容源码目录模式
        const asarPath = path.join(appDir, 'app.asar');
        const target = fs.existsSync(asarPath) ? asarPath : appDir;

        // 判断是否为网页应用（.canbox-app 中 type === 'web'）
        // 网页应用不注入 canbox-core，使用独立 userData，避免共享 profile 污染和初始化延迟
        const meta = readCanboxMeta(appDir);
        const isWebApp = !!(meta && meta.type === 'web');

        // 平台能力校验：不满足 minCoreVersion / requires 时明确拒绝启动，
        // 而不是让 APP 运行到一半因缺少 IPC 而异常（把隐性不兼容变成明确动作）
        if (!isWebApp) {
            const coreCompat = getCoreCompatibility(meta);
            if (!coreCompat.ok) {
                console.error('[manager] 启动 APP 失败: 平台能力不满足', appId, coreCompat.issues);
                return {
                    success: false,
                    errorCode: 'CORE_INCOMPATIBLE',
                    coreCompat,
                    error: `Requires canbox-core >= ${coreCompat.issues.map(i => i.required).filter(Boolean).join(', ')} (current ${coreCompat.coreVersion})`
                };
            }
        }

        let electronArgs;
        if (isWebApp) {
            // 网页应用：自包含 main.js，不需要 canbox-core 服务
            electronArgs = [target, '--no-sandbox'];
        } else {
            // 普通 APP：electron -r core/injection.js <target> --app-id=<id> --no-sandbox
            const coreInjection = path.join(CORE_PATH, 'injection.js');
            electronArgs = ['-r', coreInjection, target, `--app-id=${appId}`, '--no-sandbox'];
        }

        // 通过 selector 选择 APP 声明的 electron 版本
        // canboxHome = CORE_PATH 的上级目录（CANBOX_HOME/canbox-core → CANBOX_HOME）
        const canboxHome = path.dirname(CORE_PATH);
        const electronResult = resolveElectron(appDir, canboxHome, env.userData);
        if (electronResult.error) {
            return { success: false, error: electronResult.error };
        }
        if (electronResult.needDownload) {
            // 结构化返回，让前端弹出下载引导对话框
            return {
                success: false,
                needDownload: true,
                version: electronResult.version,
                urls: electronResult.urls
            };
        }
        const electronPath = electronResult.path;

        const child = spawn(electronPath, electronArgs, {
            detached: true,
            stdio: 'ignore',
            env: { ...process.env, NODE_ENV: 'production' }
        });
        child.unref();

        // 追踪 pid，用于更新/删除前检测进程是否在运行
        if (child.pid) {
            pidByAppId.set(appId, child.pid);
            child.on('exit', () => {
                pidByAppId.delete(appId);
            });
        }

        console.log('[manager] 启动 APP:', appId, 'pid=', child.pid, 'electron=', electronPath);
        return { success: true };
    } catch (e) {
        console.error('[manager] 启动 APP 异常:', appId, e.message);
        return { success: false, error: e.message };
    }
});

// 检测指定 appId 的 APP 是否正在运行
ipcMain.handle('manager.apps.isRunning', async (_e, appId) => {
    return { running: isAppRunning(appId) };
});

// 关闭正在运行的 APP 进程（用于更新前关闭）
ipcMain.handle('manager.apps.killRunning', async (_e, appId) => {
    const killed = killApp(appId);
    if (killed) {
        // 等待进程退出（SIGTERM 后进程不会立即消失，给 800ms 缓冲）
        await new Promise(resolve => setTimeout(resolve, 800));
    }
    return { success: killed, stillRunning: isAppRunning(appId) };
});

ipcMain.handle('manager.apps.clearData', async (_e, appId) => {
    const dataDir = path.join(USERS_PATH, 'data', appId);

    try {
        if (fs.existsSync(dataDir)) {
            const originalFs = require('original-fs');
            // 清理数据：删除目录内所有内容，但保留目录本身
            // （store/db 等子目录会被清空，APP 重启后自动重建）
            const entries = originalFs.readdirSync(dataDir);
            for (const entry of entries) {
                originalFs.rmSync(path.join(dataDir, entry), { recursive: true, force: true });
            }
            console.log('[manager] clearData: cleared contents of %s', dataDir);
        }
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// 修复 APP 快捷方式（强制重新生成 launcher）
ipcMain.handle('manager.apps.repairLauncher', async (_e, appId) => {
    const appInfo = readAppInfo(appId);
    if (!appInfo) {
        return { success: false, error: 'App not found or package.json invalid' };
    }
    const result = appLauncher.generateLauncher(appInfo, { force: true });
    if (result.skipped) {
        // 生产模式下才会真正生成，开发模式返回 skipped
        return { success: true, skipped: true };
    }
    return result;
});

// 汇总各 Catalog 源缓存中的 repoUrl → appVersion 映射。
// Catalog 是版本准绳：APP 在 Catalog 中时，更新判定只认 Catalog 的版本。
function collectCatalogVersions() {
    const map = new Map();
    for (const source of catalogManager.listSources()) {
        const cached = catalogManager.readCachedCatalog(source.id);
        for (const app of cached.apps || []) {
            if (app && app.repo && app.appVersion) {
                map.set(repoProbe.normalizeRepoUrl(app.repo), app.appVersion);
            }
        }
    }
    return map;
}

// 检查所有已安装 APP 的更新：遍历统一下载追踪表 catalog-repos.json。
// 从 Catalog 源安装的 APP 以其 appVersion 为准；默认组与 Catalog 中查不到的直接 probe。
async function checkAllAppUpdates() {
    const allRecords = getAllCatalogRepoRecords();
    const repoUrls = Object.keys(allRecords).filter(u => allRecords[u] && allRecords[u].installedAppId);
    const catalogVersions = collectCatalogVersions();
    logger.info('[checkUpdates] start, records=%d toCheck=%d catalogKnown=%d',
        Object.keys(allRecords).length, repoUrls.length, catalogVersions.size);
    const updates = [];
    for (const repoUrl of repoUrls) {
        const record = allRecords[repoUrl];
        const startedAt = Date.now();
        try {
            // 默认组（用户手动添加的仓库）版本准绳是 repos.json 的探测结果，走 probe；
            // 其余（内置/自定义 Catalog 源）以 Catalog 的 appVersion 为准。
            const catalogVersion = record.firstDownloadFrom === 'default'
                ? null
                : catalogVersions.get(repoProbe.normalizeRepoUrl(repoUrl));
            let latestVersion = catalogVersion || null;
            let probed = null;
            if (!latestVersion) {
                logger.info('[checkUpdates] probing repoUrl=%s installedAppId=%s currentVersion=%s',
                    repoUrl, record.installedAppId, record.installedVersion || '(unknown)');
                probed = await repoProbe.probeRepo(repoUrl);
                latestVersion = probed.version;
            }
            const installedVersion = getInstalledVersion(record.installedAppId);
            const toUpdate = !!installedVersion && !!latestVersion &&
                updater.compareVersions(latestVersion, installedVersion) > 0;
            record.version = latestVersion;
            record.installedVersion = installedVersion;
            record.toUpdate = toUpdate;
            if (probed) record.lastProbeAt = Date.now();
            saveCatalogRepoRecord(repoUrl, record);
            logger.info('[checkUpdates] checked repoUrl=%s source=%s repoVersion=%s installedVersion=%s toUpdate=%s elapsed=%dms',
                repoUrl, catalogVersion ? 'catalog' : 'probe', latestVersion,
                installedVersion || '(unknown)', toUpdate, Date.now() - startedAt);
            if (toUpdate) {
                updates.push({
                    repoUrl,
                    appId: record.installedAppId,
                    name: record.name,
                    currentVersion: installedVersion,
                    newVersion: latestVersion
                });
            }
        } catch (e) {
            // 单个仓库检查失败不影响其他
            logger.error('[checkUpdates] check failed for %s: %s (elapsed=%dms)',
                repoUrl, e.message, Date.now() - startedAt);
        }
    }
    logger.info('[checkUpdates] done, updates=%d/%d, list=%j',
        updates.length, repoUrls.length,
        updates.map(u => `${u.name}: ${u.currentVersion} -> ${u.newVersion}`));
    return { success: true, updates };
}

ipcMain.handle('manager.apps.checkUpdates', async () => {
    logger.info('[ipc] manager.apps.checkUpdates invoked');
    const result = await checkAllAppUpdates();
    logger.info('[ipc] manager.apps.checkUpdates result: updates=%d', (result && result.updates && result.updates.length) || 0);
    return result;
});

// -- 网页应用管理 --
// 将网址封装为最小化 Electron 网页壳 APP，存到 apps/{appId}/，走标准启动流程。
// 生成的 APP 伪装 Chrome UA，提供菜单栏（含上一步/下一步），支持后续编辑。
// 信息抓取：优先 PWA manifest；非 PWA 页面回退解析 HTML（og:title/application-name/<title> + icon link + theme-color），预填表单。

// Chrome UA 伪装（避免网站识别为非标准浏览器而限制功能）
const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

// 扩展名 → MIME 映射（服务器未返回 content-type 时按扩展名推断）
const ICON_MIME_BY_EXT = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    ico: 'image/x-icon'
};

/**
 * 下载图标并转为 base64 data URI（仅接受位图，拒绝 SVG）
 * @param {string} iconUrl 图标绝对 URL
 * @returns {Promise<string>} data URI，失败返回 ''
 */
async function downloadIconDataUri(iconUrl) {
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(iconUrl, {
            signal: controller.signal,
            headers: { 'User-Agent': CHROME_UA }
        });
        clearTimeout(timeout);

        if (!res.ok) return '';

        let mime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!mime.startsWith('image/')) {
            const ext = (new URL(iconUrl).pathname.split('.').pop() || '').toLowerCase();
            mime = ICON_MIME_BY_EXT[ext] || '';
        }
        // 拒绝 SVG 与无法识别的类型（部分桌面环境无法显示 SVG，且最终要写入 logo.png）
        if (!mime || mime.includes('svg')) return '';

        const buf = Buffer.from(await res.arrayBuffer());
        // 超过 2MB 视为异常资源，跳过
        if (!buf.length || buf.length > 2 * 1024 * 1024) return '';
        return `data:${mime};base64,${buf.toString('base64')}`;
    } catch (e) {
        return '';
    }
}

// 解码常见 HTML 实体（标题/名称中可能出现 &amp; &#39; 等）
function decodeHtmlEntities(str) {
    if (!str) return '';
    return str
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
}

/**
 * 从 HTML 提取页面名称（og:title → application-name → <title>）
 */
function extractHtmlTitle(html) {
    const metaOg = html.match(/<meta[^>]+property=["']og:title["'][^>]*>/i);
    if (metaOg) {
        const m = metaOg[0].match(/content=["']([^"']*)["']/i);
        if (m && m[1].trim()) return decodeHtmlEntities(m[1].trim());
    }
    const metaApp = html.match(/<meta[^>]+name=["']application-name["'][^>]*>/i);
    if (metaApp) {
        const m = metaApp[0].match(/content=["']([^"']*)["']/i);
        if (m && m[1].trim()) return decodeHtmlEntities(m[1].trim());
    }
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
        const text = titleMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        if (text) return decodeHtmlEntities(text);
    }
    return '';
}

/**
 * 从 HTML 提取主题色（<meta name="theme-color">）
 */
function extractHtmlThemeColor(html) {
    const meta = html.match(/<meta[^>]+name=["']theme-color["'][^>]*>/i);
    if (meta) {
        const m = meta[0].match(/content=["']([^"']*)["']/i);
        if (m && m[1].trim()) return m[1].trim();
    }
    return '';
}

/**
 * 从 HTML 收集图标候选 URL（rel 含 icon 的 <link> + 兜底 /favicon.ico）
 * PNG 优先、按尺寸降序，最终写入 logo.png 故只要位图
 */
function collectHtmlIconCandidates(html, baseUrl) {
    const urls = [];
    const linkRe = /<link\b[^>]*\brel=["'][^"']*icon[^"']*["'][^>]*>/gi;
    let m;
    while ((m = linkRe.exec(html)) !== null) {
        const tag = m[0];
        const hrefMatch = tag.match(/href=["']([^"']+)["']/i);
        if (!hrefMatch) continue;
        let size = 0;
        const sizesMatch = tag.match(/sizes=["']([^"']*)["']/i);
        if (sizesMatch) {
            const parsed = parseInt(sizesMatch[1], 10);
            if (!isNaN(parsed)) size = parsed;
        }
        let abs;
        try {
            abs = new URL(hrefMatch[1], baseUrl).href;
        } catch (e) {
            continue;
        }
        // PNG 加权，优先位图
        if (/\.png(\?|#|$)/i.test(hrefMatch[1]) || /type=["']image\/png["']/i.test(tag)) size += 10000;
        urls.push({ url: abs, size });
    }
    // 兜底站点根 favicon.ico
    try {
        urls.push({ url: new URL('/favicon.ico', baseUrl).href, size: -1 });
    } catch (e) {}
    return urls.sort((a, b) => b.size - a.size).map(c => c.url);
}

/**
 * 抓取目标 URL 的信息，用于预填创建表单
 * 优先 PWA manifest；非 PWA 页面回退解析 HTML
 * 失败时返回 { success: false }，前端静默回退到手填模式
 */
async function fetchWebAppManifest(url) {
    let html = '';
    let finalUrl = url;

    // 1. fetch HTML
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(url, {
            signal: controller.signal,
            redirect: 'follow',
            headers: { 'User-Agent': CHROME_UA }
        });
        clearTimeout(timeout);

        if (!res.ok) {
            return { success: false, error: `HTTP ${res.status}` };
        }

        html = await res.text();
        finalUrl = res.url; // 重定向后的最终 URL
    } catch (e) {
        return { success: false, error: e.message };
    }

    // 2. 尝试 PWA manifest
    try {
        const manifestMatch = html.match(/<link[^>]+rel=["']manifest["'][^>]*>/i);
        if (manifestMatch) {
            const hrefMatch = manifestMatch[0].match(/href=["']([^"']+)["']/i);
            if (hrefMatch) {
                // manifest URL 解析（相对路径 → 绝对路径）
                const manifestUrl = new URL(hrefMatch[1], finalUrl).href;

                const controller2 = new AbortController();
                const timeout2 = setTimeout(() => controller2.abort(), 5000);
                const manifestRes = await fetch(manifestUrl, {
                    signal: controller2.signal,
                    headers: { 'User-Agent': CHROME_UA }
                });
                clearTimeout(timeout2);

                if (manifestRes.ok) {
                    const manifest = await manifestRes.json();

                    // 选最大尺寸 PNG 图标下载（依次尝试前 3 个，失败继续）
                    let iconBase64 = '';
                    if (Array.isArray(manifest.icons) && manifest.icons.length > 0) {
                        // 过滤 PNG 图标（避免 SVG 在某些桌面环境不显示）
                        const pngIcons = manifest.icons.filter(i => (i.src || '').toLowerCase().endsWith('.png'));
                        const candidates = pngIcons.length > 0 ? pngIcons : manifest.icons;
                        // 按 sizes 排序选最大（"512x512" → 512）
                        const sorted = candidates.slice().sort((a, b) => {
                            const sa = parseInt((a.sizes || '0').split('x')[0], 10) || 0;
                            const sb = parseInt((b.sizes || '0').split('x')[0], 10) || 0;
                            return sb - sa;
                        });
                        for (const icon of sorted.slice(0, 3)) {
                            if (!icon.src) continue;
                            const iconUrl = new URL(icon.src, manifestUrl).href;
                            iconBase64 = await downloadIconDataUri(iconUrl);
                            if (iconBase64) break;
                        }
                    }

                    return {
                        success: true,
                        manifestUrl,
                        finalUrl,
                        name: manifest.name || manifest.short_name || '',
                        shortName: manifest.short_name || '',
                        themeColor: manifest.theme_color || '',
                        backgroundColor: manifest.background_color || '',
                        display: manifest.display || '',
                        icon: iconBase64,
                        isPwa: true
                    };
                }
            }
        }
    } catch (e) {
        // manifest 抓取失败 → 落入 HTML 回退
    }

    // 3. HTML 回退（非 PWA 页面）：从页面本身提取名称/图标/主题色
    const name = extractHtmlTitle(html);
    const themeColor = extractHtmlThemeColor(html);
    const iconUrls = collectHtmlIconCandidates(html, finalUrl);
    let iconBase64 = '';
    for (const iconUrl of iconUrls.slice(0, 4)) {
        iconBase64 = await downloadIconDataUri(iconUrl);
        if (iconBase64) break;
    }

    return {
        success: true,
        manifestUrl: '',
        finalUrl,
        name,
        shortName: '',
        themeColor,
        backgroundColor: '',
        display: '',
        icon: iconBase64,
        isPwa: false
    };
}

ipcMain.handle('manager.webapp.fetchManifest', async (_e, url) => {
    return fetchWebAppManifest(url);
});

/**
 * 网页应用外壳的多语言文案
 *
 * 外壳（菜单、标签栏、下载面板、设置窗口）生成后独立运行，拿不到 manager 的 i18n，
 * 因此在此维护一份精简文案，按系统语言（app.getLocale）选择 zh-CN / en-US。
 * 生成时整体嵌入外壳 main.js，preload 再通过同步 IPC 分发给各页面。
 */
const WEBAPP_SHELL_MESSAGES = {
    'zh-CN': {
        'menu.file': '文件',
        'menu.history': '历史',
        'menu.view': '视图',
        'menu.window': '窗口',
        'menu.settings': '设置',
        'menu.downloads': '下载',
        'menu.quit': '退出',
        'menu.reload': '刷新',
        'menu.back': '上一步',
        'menu.forward': '下一步',
        'menu.zoomReset': '重置缩放',
        'menu.zoomIn': '放大',
        'menu.zoomOut': '缩小',
        'menu.fullscreen': '全屏',
        'menu.devtools': '开发者工具',
        'menu.minimize': '最小化',
        'menu.settingsItem': '设置…',
        'shortcut.reload': '刷新当前标签页',
        'shortcut.back': '后退',
        'shortcut.forward': '前进',
        'shortcut.downloads': '打开或关闭下载面板',
        'shortcut.nextTab': '切换到下一个标签页',
        'shortcut.prevTab': '切换到上一个标签页',
        'shortcut.moveTabNext': '当前标签页右移',
        'shortcut.moveTabPrev': '当前标签页左移',
        'shortcut.closeTab': '关闭当前标签页',
        'shortcut.quit': '退出应用',
        'shortcut.zoomIn': '放大页面',
        'shortcut.zoomOut': '缩小页面',
        'shortcut.zoomReset': '重置页面缩放',
        'shortcut.fullscreen': '切换全屏',
        'shortcut.devtools': '打开或关闭开发者工具',
        'shortcut.settings': '打开设置窗口',
        'shortcut.wheelKeys': 'Ctrl + 滚轮',
        'shortcut.wheel': '缩放页面并同步到所有标签页',
        'settings.title': '设置',
        'settings.gearTooltip': '设置 (Ctrl+,)',
        'settings.zoomTitle': '缩放',
        'settings.pageZoomLabel': '网页缩放',
        'settings.zoomHint': '调整会应用到所有标签页，并在下次启动时保留。',
        'settings.windowZoomLabel': '设置窗口缩放',
        'settings.windowZoomHint': '仅影响当前设置窗口，不改变网页缩放。',
        'settings.reset': '恢复 100%',
        'settings.shortcutsTitle': '快捷键',
        'settings.aboutTitle': '关于',
        'settings.close': '关闭',
        'settings.group.page': '页面',
        'settings.group.tab': '标签页',
        'settings.group.window': '窗口',
        'settings.about.name': '应用名称',
        'settings.about.url': '网址',
        'settings.about.appId': '应用 ID',
        'settings.about.shellVersion': '外壳版本',
        'settings.about.appVersion': '应用版本',
        'settings.about.electron': 'Electron',
        'settings.about.chrome': 'Chromium',
        'tabbar.placeholder': '内容区',
        'downloads.title': '下载内容',
        'downloads.clearDone': '清除已结束',
        'downloads.close': '关闭',
        'downloads.empty': '暂无下载内容',
        'downloads.untitled': '未命名文件',
        'downloads.completed': '已完成',
        'downloads.cancelled': '已取消',
        'downloads.paused': '已暂停',
        'downloads.interrupted': '已中断',
        'downloads.resume': '继续',
        'downloads.pause': '暂停',
        'downloads.cancel': '取消',
        'downloads.openFolder': '打开文件夹',
        'downloads.openFile': '打开',
        'downloads.remove': '移除',
        'notify.downloadDone': '下载完成'
    },
    'en-US': {
        'menu.file': 'File',
        'menu.history': 'History',
        'menu.view': 'View',
        'menu.window': 'Window',
        'menu.settings': 'Settings',
        'menu.downloads': 'Downloads',
        'menu.quit': 'Quit',
        'menu.reload': 'Reload',
        'menu.back': 'Back',
        'menu.forward': 'Forward',
        'menu.zoomReset': 'Reset Zoom',
        'menu.zoomIn': 'Zoom In',
        'menu.zoomOut': 'Zoom Out',
        'menu.fullscreen': 'Full Screen',
        'menu.devtools': 'Developer Tools',
        'menu.minimize': 'Minimize',
        'menu.settingsItem': 'Settings…',
        'shortcut.reload': 'Reload the current tab',
        'shortcut.back': 'Go back',
        'shortcut.forward': 'Go forward',
        'shortcut.downloads': 'Open or close the downloads panel',
        'shortcut.nextTab': 'Switch to the next tab',
        'shortcut.prevTab': 'Switch to the previous tab',
        'shortcut.moveTabNext': 'Move the current tab right',
        'shortcut.moveTabPrev': 'Move the current tab left',
        'shortcut.closeTab': 'Close the current tab',
        'shortcut.quit': 'Quit the app',
        'shortcut.zoomIn': 'Zoom in',
        'shortcut.zoomOut': 'Zoom out',
        'shortcut.zoomReset': 'Reset page zoom',
        'shortcut.fullscreen': 'Toggle full screen',
        'shortcut.devtools': 'Open or close developer tools',
        'shortcut.settings': 'Open the settings window',
        'shortcut.wheelKeys': 'Ctrl + Wheel',
        'shortcut.wheel': 'Zoom the page and sync it to all tabs',
        'settings.title': 'Settings',
        'settings.gearTooltip': 'Settings (Ctrl+,)',
        'settings.zoomTitle': 'Zoom',
        'settings.pageZoomLabel': 'Page zoom',
        'settings.zoomHint': 'Applies to all tabs and is kept for the next launch.',
        'settings.windowZoomLabel': 'Settings window zoom',
        'settings.windowZoomHint': 'Affects this settings window only, not the web pages.',
        'settings.reset': 'Reset to 100%',
        'settings.shortcutsTitle': 'Shortcuts',
        'settings.aboutTitle': 'About',
        'settings.close': 'Close',
        'settings.group.page': 'Page',
        'settings.group.tab': 'Tabs',
        'settings.group.window': 'Window',
        'settings.about.name': 'App name',
        'settings.about.url': 'URL',
        'settings.about.appId': 'App ID',
        'settings.about.shellVersion': 'Shell version',
        'settings.about.appVersion': 'App version',
        'settings.about.electron': 'Electron',
        'settings.about.chrome': 'Chromium',
        'tabbar.placeholder': 'Content',
        'downloads.title': 'Downloads',
        'downloads.clearDone': 'Clear finished',
        'downloads.close': 'Close',
        'downloads.empty': 'No downloads',
        'downloads.untitled': 'Untitled file',
        'downloads.completed': 'Completed',
        'downloads.cancelled': 'Cancelled',
        'downloads.paused': 'Paused',
        'downloads.interrupted': 'Interrupted',
        'downloads.resume': 'Resume',
        'downloads.pause': 'Pause',
        'downloads.cancel': 'Cancel',
        'downloads.openFolder': 'Show in folder',
        'downloads.openFile': 'Open',
        'downloads.remove': 'Remove',
        'notify.downloadDone': 'Download complete'
    }
};

/**
 * 渲染生成的 main.js 模板
 * @param {Object} config { url, name, width, height, menuBar, bgColor }
 */
function renderWebAppMainJs(config) {
    const width = config.width || 1280;
    const height = config.height || 800;
    const bgColor = config.bgColor || '#ffffff';
    const url = config.url;
    const name = (config.name || '').replace(/'/g, "\\'");
    const appId = (config.appId || '').replace(/'/g, "\\'");
    const menuBar = config.menuBar !== false;
    const nameJson = JSON.stringify(config.name || '');
    const urlJson = JSON.stringify(config.url || '');

    // 菜单：所有快捷键统一由 before-input-event 拦截（见 handleShortcut），
    // 菜单项只负责展示 accelerator 和提供鼠标入口，因此 registerAccelerator 设为 false，
    // 避免菜单可见时出现“菜单一次 + 拦截一次”的重复触发。
    const menuSetup = menuBar ? `
    buildApplicationMenu();` : `
    Menu.setApplicationMenu(null);`;

    return `// 自动生成的 Canbox 网页应用 main.js（多标签页架构）
// 由 canbox-manager web-app-creator 生成
const { app, BrowserWindow, WebContentsView, Menu, screen, ipcMain, shell, Notification, session } = require('electron');
const fs = require('fs');
const path = require('path');

// 设置 AppUserModelID（必须在 app.whenReady() 之前）
app.setAppUserModelId('com.canbox.web.${appId}');

// Chrome UA 伪装
const CHROME_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';

// ====== 外壳信息与多语言 ======
const APP_ID = '${appId}';
const APP_NAME = ${nameJson};
const APP_URL = ${urlJson};
const SHELL_VERSION = ${WEBAPP_SHELL_VERSION};
// 无菜单时在右上角显示齿轮设置入口
const SHOW_SETTINGS_GEAR = ${!menuBar};

const SHELL_MESSAGES = ${JSON.stringify(WEBAPP_SHELL_MESSAGES)};
let SHELL_LOCALE = 'zh-CN';

// 跟随系统语言：中文环境用 zh-CN，其余用 en-US
function resolveShellLocale() {
    try {
        const loc = String(app.getLocale() || '').toLowerCase();
        return loc.indexOf('zh') === 0 ? 'zh-CN' : 'en-US';
    } catch (e) {
        return 'en-US';
    }
}

function shellT(key) {
    const dict = SHELL_MESSAGES[SHELL_LOCALE] || SHELL_MESSAGES['zh-CN'] || {};
    return dict[key] || key;
}

// ====== 快捷键定义（菜单展示、主进程拦截、设置页说明共用同一份数据） ======
const SHORTCUTS = [
    { id: 'reload', group: 'page', accelerator: 'Ctrl+R', keys: 'Ctrl+R', labelKey: 'shortcut.reload' },
    { id: 'back', group: 'page', accelerator: 'Alt+Left', keys: 'Alt+←', labelKey: 'shortcut.back' },
    { id: 'forward', group: 'page', accelerator: 'Alt+Right', keys: 'Alt+→', labelKey: 'shortcut.forward' },
    { id: 'downloads', group: 'page', accelerator: 'Ctrl+J', keys: 'Ctrl+J', labelKey: 'shortcut.downloads' },
    { id: 'zoomIn', group: 'page', accelerator: 'Ctrl+=', keys: 'Ctrl+=', labelKey: 'shortcut.zoomIn' },
    { id: 'zoomOut', group: 'page', accelerator: 'Ctrl+-', keys: 'Ctrl+-', labelKey: 'shortcut.zoomOut' },
    { id: 'zoomReset', group: 'page', accelerator: 'Ctrl+0', keys: 'Ctrl+0', labelKey: 'shortcut.zoomReset' },
    { id: 'devtools', group: 'page', accelerator: 'F12', keys: 'F12', labelKey: 'shortcut.devtools' },
    { id: 'wheelZoom', group: 'page', keysKey: 'shortcut.wheelKeys', labelKey: 'shortcut.wheel' },
    { id: 'nextTab', group: 'tab', accelerator: 'Ctrl+Tab', keys: 'Ctrl+Tab', labelKey: 'shortcut.nextTab' },
    { id: 'prevTab', group: 'tab', accelerator: 'Ctrl+Shift+Tab', keys: 'Ctrl+Shift+Tab', labelKey: 'shortcut.prevTab' },
    { id: 'moveTabNext', group: 'tab', accelerator: 'Ctrl+Shift+PageDown', keys: 'Ctrl+Shift+PageDown', labelKey: 'shortcut.moveTabNext' },
    { id: 'moveTabPrev', group: 'tab', accelerator: 'Ctrl+Shift+PageUp', keys: 'Ctrl+Shift+PageUp', labelKey: 'shortcut.moveTabPrev' },
    { id: 'closeTab', group: 'tab', accelerator: 'Ctrl+W', keys: 'Ctrl+W', labelKey: 'shortcut.closeTab' },
    { id: 'fullscreen', group: 'window', accelerator: 'F11', keys: 'F11', labelKey: 'shortcut.fullscreen' },
    { id: 'settings', group: 'window', accelerator: 'Ctrl+,', keys: 'Ctrl+,', labelKey: 'shortcut.settings' },
    { id: 'quit', group: 'window', accelerator: 'Ctrl+Q', keys: 'Ctrl+Q', labelKey: 'shortcut.quit' }
];

function shortcutById(id) {
    return SHORTCUTS.find(function (s) { return s.id === id; }) || null;
}

const TAB_BAR_HEIGHT = 52.5;
const tabs = [];
let tabIdSeq = 0;
let activeTabId = null;
let rendererReady = false;

// window.open 产生的“待定窗口”：加载出文档后才转为标签页；若是下载则保持隐藏
const pendingPopups = new Map();

// 下载管理
const downloads = new Map();
let downloadSeq = 0;
let panelView = null;
let panelOpen = false;
const PANEL_WIDTH = 380;
const PANEL_HEIGHT = 460;

// 设置窗口（独立非模态子窗口，单例）
let settingsWin = null;

// 可拖动的下载浮动按钮
const FAB_SIZE = 56;
let fabView = null;
let fabVisible = false;
let fabPos = null;
let fabDragStart = null;

// 右上角固定齿轮按钮（仅在无菜单时显示）
const GEAR_SIZE = 36;
let gearView = null;

// 窗口状态文件
const stateFile = path.join(app.getPath('userData'), 'window-state.json');

// 外壳设置文件（缩放比例等，独立于 window-state.json）
const shellSettingsFile = path.join(app.getPath('userData'), 'shell-settings.json');
let shellSettings = loadShellSettings();

// 页面缩放：所有标签页统一，持久化到 shell-settings.json
let _zoom = clampZoom(Number(shellSettings.zoomFactor) || 1);
let zoomSyncGuard = false;

// 设置窗口缩放：与页面缩放相互独立，单独持久化
let settingsZoom = clampZoom(Number(shellSettings.settingsZoom) || 1);

function loadShellSettings() {
    try { return JSON.parse(fs.readFileSync(shellSettingsFile, 'utf8')) || {}; } catch (e) { return {}; }
}

function saveShellSettings() {
    try { fs.writeFileSync(shellSettingsFile, JSON.stringify(shellSettings, null, 2)); } catch (e) {}
}

function loadWindowState() {
    try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch (e) { return null; }
}

function saveWindowState() {
    if (!win || win.isDestroyed()) return;
    const isMaximized = win.isMaximized();
    const isFullScreen = win.isFullScreen();
    const bounds = (isMaximized || isFullScreen) ? null : win.getBounds();
    try {
        fs.writeFileSync(stateFile, JSON.stringify({ bounds, isMaximized, isFullScreen }, null, 2));
    } catch (e) {}
}

function isBoundsVisible(bounds) {
    if (!bounds) return false;
    const display = screen.getDisplayMatching(bounds);
    const area = display.workArea;
    return bounds.x + bounds.width > area.x && bounds.x < area.x + area.width &&
           bounds.y + bounds.height > area.y && bounds.y < area.y + area.height;
}

const savedState = loadWindowState();
let win;

function sendTabs() {
    if (!win || !rendererReady) return;
    win.webContents.send('tabs:update', tabs.map((t, i) => ({
        id: t.id, title: t.title, url: t.url,
        active: t.id === activeTabId, pinned: t.pinned, index: i
    })));
}

function bringToFront(view) {
    win.contentView.removeChildView(view);
    win.contentView.addChildView(view);
}

function layoutViews() {
    if (!win) return;
    const [w, h] = win.getContentSize();
    const showTabBar = tabs.length > 1;
    const contentY = showTabBar ? TAB_BAR_HEIGHT : 0;
    const contentH = h - contentY;
    win.webContents.send('tabbar:visibility', showTabBar);
    for (const t of tabs) {
        if (t.id === activeTabId) {
            t.view.setBounds({ x: 0, y: contentY, width: w, height: contentH });
            bringToFront(t.view);
        } else {
            t.view.setBounds({ x: -99999, y: -99999, width: 100, height: 100 });
        }
    }
    // 齿轮固定在右上角：叠在页面与标签栏之上，但位于下载面板之下
    layoutGear();
    // 下载面板始终位于最上层（切换/新建标签页会把页面视图提到前面）
    if (panelOpen && panelView && !panelView.webContents.isDestroyed()) {
        win.contentView.removeChildView(panelView);
        win.contentView.addChildView(panelView);
        panelView.setBounds(panelBounds());
    }
    // 浮动按钮再叠在面板之上，保证随时可点击
    layoutFab();
}

// ====== 右上角设置齿轮（无菜单时的设置入口） ======

function ensureGearView() {
    if (gearView && !gearView.webContents.isDestroyed()) return gearView;
    gearView = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    });
    gearView.setBackgroundColor('#00000000');
    gearView.webContents.loadFile(path.join(__dirname, 'gear.html'));
    return gearView;
}

function layoutGear() {
    if (!SHOW_SETTINGS_GEAR || !win || win.isDestroyed()) return;
    ensureGearView();
    if (!gearView || gearView.webContents.isDestroyed()) return;
    const [w] = win.getContentSize();
    win.contentView.removeChildView(gearView);
    win.contentView.addChildView(gearView);
    gearView.setBounds({
        x: Math.max(8, w - GEAR_SIZE - 10),
        y: 10,
        width: GEAR_SIZE,
        height: GEAR_SIZE
    });
}

function activeIndex() { return tabs.findIndex(t => t.id === activeTabId); }

function createView() {
    const view = new WebContentsView({
        webPreferences: { nodeIntegration: false, contextIsolation: true }
    });
    view.webContents.setUserAgent(CHROME_UA);

    // 每个 WebContentsView 都监听快捷键（焦点在页面内时事件不经过主窗口）
    view.webContents.on('before-input-event', (e, input) => handleShortcut(e, input));

    // 拦截新窗口：可能是普通弹窗，也可能是直接触发下载的链接
    view.webContents.setWindowOpenHandler(({ url: newUrl }) => {
        openPopup(newUrl);
        return { action: 'deny' };
    });
    return view;
}

// 把已加载的 WebContentsView 登记为标签页
function attachTab(view, url, activate, pinned, fromWindowOpen) {
    const id = ++tabIdSeq;
    const tab = { id, title: url, url, view, pinned, fromWindowOpen: !!fromWindowOpen };
    view.webContents.on('page-title-updated', (_e, title) => {
        tab.title = title || tab.url;
        sendTabs();
    });
    view.webContents.on('did-navigate', (_e, navUrl) => {
        tab.url = navUrl;
        sendTabs();
    });

    // SPA 运行时 title 轮询
    // page-title-updated 只在导航期间触发，SPA 用 JS set document.title 不会触发。
    // 主进程每 500ms 查一次 webContents.getTitle()，有变化就同步。
    tab._titleTimer = setInterval(() => {
        try {
            if (!view.webContents.isDestroyed()) {
                const curTitle = view.webContents.getTitle();
                if (curTitle && curTitle !== tab.title) {
                    tab.title = curTitle;
                    sendTabs();
                }
            }
        } catch (e) {}
    }, 500);
    view.webContents.on('destroyed', () => {
        if (tab._titleTimer) { clearInterval(tab._titleTimer); tab._titleTimer = null; }
    });
    view.webContents.on('did-finish-load', () => {
        // 页面加载完成后立刻同步一次 title（覆盖 SPA 初始化后的正确标题）
        try {
            const t = view.webContents.getTitle();
            if (t && t !== tab.title) { tab.title = t; sendTabs(); }
        } catch (e) {}
        // setZoomFactor 在首次导航后可能被重置，加载完成后重新应用统一缩放
        if (!zoomSyncGuard) {
            try { view.webContents.setZoomFactor(_zoom); } catch (e) {}
        }
    });

    // 页面自身触发的缩放（Ctrl+滚轮）：按“所有标签页统一缩放”的语义同步并持久化
    view.webContents.on('zoom-changed', () => {
        if (zoomSyncGuard) return;
        setTimeout(() => {
            if (view.webContents.isDestroyed()) return;
            const z = clampZoom(view.webContents.getZoomFactor());
            if (Math.abs(z - _zoom) < 0.001) return;
            applyZoomToAll(z);
        }, 0);
    });
    win.contentView.addChildView(view);
    // 新标签页直接沿用已保存的缩放比例
    try { view.webContents.setZoomFactor(_zoom); } catch (e) {}
    tabs.push(tab);
    if (activate) activeTabId = id;
    layoutViews();
    sendTabs();
    return id;
}

function createTab(url, activate = true, pinned = false) {
    const view = createView();
    const id = attachTab(view, url, activate, pinned, false);
    view.webContents.loadURL(url);
    return id;
}

// window.open / target=_blank 打开的新窗口：
// 先作为“待定窗口”加载，等页面真正渲染出文档后才转为标签页；
// 若它其实是下载链接（不会渲染文档），则始终保持隐藏，不产生残留标签页。
function openPopup(url) {
    const target = url || 'about:blank';
    const view = createView();
    const wcId = view.webContents.id;
    const entry = { view, url: target, timer: null, settled: false };
    const adopt = () => {
        if (entry.settled) return;
        entry.settled = true;
        if (entry.timer) clearTimeout(entry.timer);
        pendingPopups.delete(wcId);
        if (view.webContents.isDestroyed()) return;
        attachTab(view, view.webContents.getURL() || target, true, false, true);
    };
    pendingPopups.set(wcId, entry);

    // 尽快转为标签页：导航一提交就显示，不等 did-finish-load，
    // 否则重资源页面（腾讯文档等）会出现明显的打开延迟。
    // 下载链接不会提交导航（被 will-download 拦截），因此不会残留空标签页。
    view.webContents.once('did-navigate', adopt);
    view.webContents.once('dom-ready', adopt);
    view.webContents.once('did-finish-load', adopt);
    view.webContents.once('did-fail-load', (_e, code, _desc, _url, isMainFrame) => {
        if (isMainFrame && code !== -3) adopt();
    });
    // 兜底：超过 600ms 仍未提交导航的弹窗，也显示出来
    entry.timer = setTimeout(adopt, 600);
    view.webContents.once('destroyed', () => {
        if (entry.timer) clearTimeout(entry.timer);
        pendingPopups.delete(wcId);
    });
    view.webContents.loadURL(target).catch(() => {});
}

// ====== 下载管理 ======

function listDownloads() {
    return Array.from(downloads.values()).map((d) => ({
        id: d.id,
        filename: d.filename,
        state: d.state,
        receivedBytes: d.receivedBytes,
        totalBytes: d.totalBytes,
        savePath: d.savePath,
        paused: d.paused,
        speed: d.speed
    })).reverse();
}

function broadcastDownloads() {
    const list = listDownloads();
    if (win && !win.isDestroyed() && rendererReady) win.webContents.send('downloads:update', list);
    if (panelOpen && panelView && !panelView.webContents.isDestroyed()) {
        panelView.webContents.send('downloads:update', list);
    }
    if (fabVisible && fabView && !fabView.webContents.isDestroyed()) {
        fabView.webContents.send('downloads:update', list);
    }
    syncFabVisibility();
}

function updateTaskbarProgress() {
    if (!win || win.isDestroyed()) return;
    const active = Array.from(downloads.values()).filter((d) => d.state === 'progressing' || d.state === 'interrupted');
    if (active.length === 0) { win.setProgressBar(-1); return; }
    let received = 0;
    let total = 0;
    for (const d of active) { received += d.receivedBytes; total += d.totalBytes; }
    win.setProgressBar(total > 0 ? Math.min(1, received / total) : 2);
}

function notifyDownloadDone(d) {
    if (!Notification.isSupported()) return;
    try {
        const n = new Notification({ title: shellT('notify.downloadDone'), body: d.filename });
        n.on('click', () => { if (d.savePath) shell.showItemInFolder(d.savePath); });
        n.show();
    } catch (e) {}
}

function setupDownloads(ses) {
    ses.on('will-download', (_event, item, wc) => {
        // window.open 触发的下载：隐藏窗口不转为标签页，下载结束后销毁
        const pending = wc ? pendingPopups.get(wc.id) : null;
        if (pending) {
            pending.settled = true;
            if (pending.timer) clearTimeout(pending.timer);
            pendingPopups.delete(wc.id);
            item.once('done', () => {
                try {
                    if (!pending.view.webContents.isDestroyed()) pending.view.webContents.destroy();
                } catch (e) {}
            });
        }

        const d = {
            id: String(++downloadSeq),
            item,
            filename: item.getFilename(),
            state: 'progressing',
            receivedBytes: item.getReceivedBytes(),
            totalBytes: item.getTotalBytes(),
            savePath: item.getSavePath() || '',
            paused: false,
            speed: 0,
            lastBytes: item.getReceivedBytes(),
            lastTime: Date.now()
        };
        downloads.set(d.id, d);
        broadcastDownloads();
        if (!panelOpen) showPanel();

        item.on('updated', (_e, state) => {
            const now = Date.now();
            const elapsed = (now - d.lastTime) / 1000;
            if (elapsed >= 0.5) {
                d.speed = Math.max(0, (item.getReceivedBytes() - d.lastBytes) / elapsed);
                d.lastBytes = item.getReceivedBytes();
                d.lastTime = now;
            }
            d.state = state;
            d.receivedBytes = item.getReceivedBytes();
            d.totalBytes = item.getTotalBytes();
            d.savePath = item.getSavePath() || d.savePath;
            d.paused = item.isPaused();
            broadcastDownloads();
            updateTaskbarProgress();
        });

        item.once('done', (_e, state) => {
            d.state = state;
            d.savePath = item.getSavePath() || d.savePath;
            d.receivedBytes = item.getReceivedBytes();
            if (item.getTotalBytes() > 0) d.totalBytes = item.getTotalBytes();
            d.speed = 0;
            broadcastDownloads();
            updateTaskbarProgress();
            if (state === 'completed') notifyDownloadDone(d);
        });
    });
}

// ====== 下载面板 ======

// 当前活跃标签页的实际缩放比例（包含 Ctrl+滚轮等页面自身触发的缩放）
function currentZoom() {
    const t = tabs.find(x => x.id === activeTabId);
    const z = (t && !t.view.webContents.isDestroyed()) ? t.view.webContents.getZoomFactor() : (_zoom || 1);
    return Math.max(0.5, Math.min(2.5, z || 1));
}

function applyPanelZoom() {
    if (!panelView || panelView.webContents.isDestroyed()) return;
    panelView.webContents.setZoomFactor(currentZoom());
}

// 面板尺寸随页面缩放比例同步放大/缩小
function panelBounds() {
    const z = currentZoom();
    const size = win.getContentSize();
    const top = tabs.length > 1 ? TAB_BAR_HEIGHT : 0;
    const width = Math.min(Math.round(PANEL_WIDTH * z), size[0] - 16);
    const height = Math.min(Math.round(PANEL_HEIGHT * z), size[1] - top - 16);

    // 有浮动按钮时，面板贴着按钮展开（优先在按钮上方，空间不足则放下方）
    if (fabVisible && fabPos) {
        let x = fabPos.x + FAB_SIZE - width;
        let y = fabPos.y - height - 8;
        if (y < top + 8) y = fabPos.y + FAB_SIZE + 8;
        x = Math.max(8, Math.min(size[0] - width - 8, x));
        y = Math.max(top + 8, Math.min(size[1] - height - 8, y));
        return { x: Math.round(x), y: Math.round(y), width, height };
    }
    return { x: size[0] - width - 8, y: top + 8, width, height };
}

function showPanel() {
    if (!win || win.isDestroyed()) return;
    if (!panelView || panelView.webContents.isDestroyed()) {
        panelView = new WebContentsView({
            webPreferences: {
                preload: path.join(__dirname, 'preload.js'),
                nodeIntegration: false,
                contextIsolation: true
            }
        });
        panelView.setBackgroundColor('#00000000');
        panelView.webContents.on('before-input-event', (e, input) => {
            if (input.type === 'keyDown' && input.key === 'Escape') { hidePanel(); e.preventDefault(); return; }
            handleShortcut(e, input);
        });
        // 页面加载完成后重新应用一次：setZoomFactor 在首次导航后可能被重置
        panelView.webContents.on('did-finish-load', () => {
            applyPanelZoom();
            if (win && !win.isDestroyed()) panelView.setBounds(panelBounds());
        });
        panelView.webContents.loadFile(path.join(__dirname, 'downloads.html'));
    }
    panelOpen = true;
    applyPanelZoom();
    win.contentView.removeChildView(panelView);
    win.contentView.addChildView(panelView);
    panelView.setBounds(panelBounds());
    if (!panelView.webContents.isDestroyed()) {
        panelView.webContents.send('downloads:update', listDownloads());
    }
    layoutFab();
}

function hidePanel() {
    panelOpen = false;
    if (panelView && win && !win.isDestroyed()) {
        try { win.contentView.removeChildView(panelView); } catch (e) {}
    }
}

function togglePanel() { if (panelOpen) hidePanel(); else showPanel(); }

// 页面缩放变化时，让面板跟随（内容缩放 + 外框尺寸同步）
function syncPanelZoom() {
    if (!panelOpen || !panelView || panelView.webContents.isDestroyed()) return;
    applyPanelZoom();
    panelView.setBounds(panelBounds());
}

// ====== 可拖动的下载浮动按钮 ======

function fabDefaultPos() {
    const size = win.getContentSize();
    return { x: size[0] - FAB_SIZE - 20, y: size[1] - FAB_SIZE - 20 };
}

function clampFab(pos) {
    const size = win.getContentSize();
    return {
        x: Math.max(4, Math.min(size[0] - FAB_SIZE - 4, Math.round(pos.x))),
        y: Math.max(4, Math.min(size[1] - FAB_SIZE - 4, Math.round(pos.y)))
    };
}

function ensureFabView() {
    if (fabView && !fabView.webContents.isDestroyed()) return fabView;
    fabView = new WebContentsView({
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    });
    fabView.setBackgroundColor('#00000000');
    // 浮动按钮被点击后可能获得焦点，同样接入统一快捷键
    fabView.webContents.on('before-input-event', (e, input) => handleShortcut(e, input));
    fabView.webContents.loadFile(path.join(__dirname, 'fab.html'));
    return fabView;
}

function layoutFab() {
    if (!fabVisible || !fabView || fabView.webContents.isDestroyed() || !win || win.isDestroyed()) return;
    if (!fabPos) fabPos = fabDefaultPos();
    fabPos = clampFab(fabPos);
    win.contentView.removeChildView(fabView);
    win.contentView.addChildView(fabView);
    fabView.setBounds({ x: fabPos.x, y: fabPos.y, width: FAB_SIZE, height: FAB_SIZE });
}

function showFab() {
    if (!win || win.isDestroyed()) return;
    ensureFabView();
    fabVisible = true;
    layoutFab();
}

function hideFab() {
    fabVisible = false;
    if (fabView && win && !win.isDestroyed()) {
        try { win.contentView.removeChildView(fabView); } catch (e) {}
    }
}

// 有下载记录（进行中或已完成）时才显示浮动按钮；没有下载时同时收起面板
function syncFabVisibility() {
    if (downloads.size > 0) {
        showFab();
    } else {
        hideFab();
        if (panelOpen) hidePanel();
    }
}

ipcMain.on('fab:drag-start', () => {
    if (!fabVisible) return;
    fabDragStart = fabPos ? { x: fabPos.x, y: fabPos.y } : null;
});

ipcMain.on('fab:drag-move', (_e, dx, dy) => {
    if (!fabDragStart || !fabView || fabView.webContents.isDestroyed()) return;
    fabPos = clampFab({ x: fabDragStart.x + Number(dx || 0), y: fabDragStart.y + Number(dy || 0) });
    fabView.setBounds({ x: fabPos.x, y: fabPos.y, width: FAB_SIZE, height: FAB_SIZE });
    // 面板跟着按钮走
    if (panelOpen && panelView && !panelView.webContents.isDestroyed()) {
        panelView.setBounds(panelBounds());
    }
});

ipcMain.on('fab:drag-end', () => { fabDragStart = null; });

ipcMain.handle('downloads:get', () => listDownloads());
ipcMain.handle('downloads:toggle-panel', () => { togglePanel(); return panelOpen; });
ipcMain.handle('downloads:hide-panel', () => { hidePanel(); });
ipcMain.handle('downloads:action', (_e, id, action) => {
    const d = downloads.get(String(id));
    if (!d) return false;
    const item = d.item;
    try {
        if (action === 'cancel') item.cancel();
        else if (action === 'pause') { if (item.getState() === 'progressing') item.pause(); }
        else if (action === 'resume') { if (item.canResume()) item.resume(); }
        else if (action === 'open-folder') { if (d.savePath) shell.showItemInFolder(d.savePath); }
        else if (action === 'open-file') { if (d.savePath) shell.openPath(d.savePath); }
        else if (action === 'remove') {
            if (d.state === 'progressing' || d.state === 'interrupted') item.cancel();
            downloads.delete(d.id);
            broadcastDownloads();
        } else {
            return false;
        }
    } catch (e) { return false; }
    return true;
});
ipcMain.handle('downloads:clear-done', () => {
    for (const d of Array.from(downloads.values())) {
        if (d.state === 'progressing' || d.state === 'interrupted') continue;
        downloads.delete(d.id);
    }
    broadcastDownloads();
});

function switchTab(id) {
    if (!tabs.find(t => t.id === id)) return;
    activeTabId = id;
    layoutViews();
    sendTabs();
}

function closeTab(id) {
    const t = tabs.find(x => x.id === id);
    if (!t || t.pinned) return false;
    const idx = tabs.indexOf(t);
    tabs.splice(idx, 1);
    win.contentView.removeChildView(t.view);
    t.view.webContents.destroy();
    if (activeTabId === id) {
        activeTabId = tabs.length > 0 ? tabs[Math.min(idx, tabs.length - 1)].id : null;
    }
    layoutViews();
    sendTabs();
    return true;
}

function switchAdjacent(delta) {
    const idx = activeIndex();
    if (idx < 0) return;
    const next = (idx + delta + tabs.length) % tabs.length;
    switchTab(tabs[next].id);
}

function moveActiveTab(delta) {
    const idx = activeIndex();
    if (idx < 0) return;
    const t = tabs[idx];
    if (t.pinned) return;
    const target = idx + delta;
    if (target <= 0 || target >= tabs.length) return;
    tabs[idx] = tabs[target];
    tabs[target] = t;
    sendTabs();
    layoutViews();
}

// ====== 缩放（所有标签页统一，持久化到 shell-settings.json） ======

function clampZoom(value) {
    const n = Number(value);
    const base = isNaN(n) ? 1 : n;
    return Math.max(0.5, Math.min(2.5, Math.round(base * 10) / 10));
}

function applyZoomToAll(factor) {
    _zoom = clampZoom(factor);
    zoomSyncGuard = true;
    for (const t of tabs) {
        try {
            if (!t.view.webContents.isDestroyed()) t.view.webContents.setZoomFactor(_zoom);
        } catch (e) {}
    }
    zoomSyncGuard = false;
    syncPanelZoom();
    shellSettings.zoomFactor = _zoom;
    saveShellSettings();
    broadcastZoom();
}

function adjustZoom(delta) {
    applyZoomToAll(_zoom + delta);
}

function broadcastZoom() {
    if (settingsWin && !settingsWin.isDestroyed() && !settingsWin.webContents.isDestroyed()) {
        settingsWin.webContents.send('settings:zoomChanged', _zoom);
    }
}

// ====== 设置窗口自身的缩放（与网页缩放独立） ======

function applySettingsZoom() {
    if (!settingsWin || settingsWin.isDestroyed() || settingsWin.webContents.isDestroyed()) return;
    try { settingsWin.webContents.setZoomFactor(settingsZoom); } catch (e) {}
}

function setSettingsZoom(factor) {
    settingsZoom = clampZoom(factor);
    applySettingsZoom();
    shellSettings.settingsZoom = settingsZoom;
    saveShellSettings();
    if (settingsWin && !settingsWin.isDestroyed() && !settingsWin.webContents.isDestroyed()) {
        settingsWin.webContents.send('settings:windowZoomChanged', settingsZoom);
    }
}

function adjustSettingsZoom(delta) {
    setSettingsZoom(settingsZoom + delta);
}

function activeTab() {
    return tabs.find((t) => t.id === activeTabId) || null;
}

// ====== 设置窗口（独立非模态子窗口，单例） ======

// 设置窗口的位置与尺寸，单独持久化到 shell-settings.json
let settingsBoundsTimer = null;

function saveSettingsBounds() {
    if (!settingsWin || settingsWin.isDestroyed()) return;
    try {
        shellSettings.settingsBounds = settingsWin.getNormalBounds();
        saveShellSettings();
    } catch (e) {}
}

function scheduleSaveSettingsBounds() {
    if (settingsBoundsTimer) clearTimeout(settingsBoundsTimer);
    settingsBoundsTimer = setTimeout(saveSettingsBounds, 300);
}

function openSettings() {
    if (settingsWin && !settingsWin.isDestroyed()) {
        if (settingsWin.isMinimized()) settingsWin.restore();
        settingsWin.show();
        settingsWin.focus();
        return;
    }
    const savedBounds = shellSettings.settingsBounds;
    const useSavedBounds = !!(savedBounds && isBoundsVisible(savedBounds));
    const options = {
        width: 640,
        height: 700,
        minWidth: 520,
        minHeight: 460,
        // 设置窗口不允许最大化
        maximizable: false,
        parent: (win && !win.isDestroyed()) ? win : undefined,
        modal: false,
        show: false,
        title: shellT('settings.title'),
        backgroundColor: '#ffffff',
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    };
    if (useSavedBounds) {
        Object.assign(options, {
            x: savedBounds.x,
            y: savedBounds.y,
            width: savedBounds.width,
            height: savedBounds.height
        });
    }
    settingsWin = new BrowserWindow(options);
    settingsWin.setMenuBarVisibility(false);
    // Windows/macOS 上该选项有效；Linux 上无效果，由下面的 maximize 事件兜底
    settingsWin.setMaximizable(false);
    // 记住位置与尺寸（拖动/缩放后防抖保存，关闭时立即保存）
    settingsWin.on('resize', scheduleSaveSettingsBounds);
    settingsWin.on('move', scheduleSaveSettingsBounds);
    settingsWin.on('close', saveSettingsBounds);
    // 兜底：个别窗口管理器仍可能触发最大化，立即还原
    settingsWin.on('maximize', () => {
        if (settingsWin && !settingsWin.isDestroyed()) settingsWin.unmaximize();
    });
    // 设置窗口自身的缩放：加载完成后应用（setZoomFactor 可能被首次导航重置）
    settingsWin.webContents.on('did-finish-load', () => {
        applySettingsZoom();
        if (settingsWin && !settingsWin.isDestroyed() && !settingsWin.webContents.isDestroyed()) {
            settingsWin.webContents.send('settings:windowZoomChanged', settingsZoom);
        }
    });
    // Ctrl+滚轮等页面自身触发的缩放：同步到设置窗口的独立缩放
    settingsWin.webContents.on('zoom-changed', () => {
        setTimeout(() => {
            if (!settingsWin || settingsWin.isDestroyed() || settingsWin.webContents.isDestroyed()) return;
            const z = clampZoom(settingsWin.webContents.getZoomFactor());
            if (Math.abs(z - settingsZoom) < 0.001) return;
            setSettingsZoom(z);
        }, 0);
    });
    // 设置窗口内的快捷键：Ctrl+=-0 调整窗口自身缩放；Esc / Ctrl+, / Ctrl+W 关闭
    settingsWin.webContents.on('before-input-event', (e, input) => {
        if (input.type !== 'keyDown') return;
        const ctrl = input.control;
        const noAlt = !input.alt;
        if (ctrl && noAlt && input.code === 'Equal') { e.preventDefault(); adjustSettingsZoom(0.1); return; }
        if (ctrl && noAlt && input.code === 'Minus') { e.preventDefault(); adjustSettingsZoom(-0.1); return; }
        if (ctrl && noAlt && (input.code === 'Digit0' || input.code === 'Numpad0')) { e.preventDefault(); setSettingsZoom(1); return; }
        const closeKey = input.code === 'Escape'
            || (ctrl && !input.shift && !input.alt && (input.code === 'Comma' || input.code === 'KeyW'));
        if (closeKey) {
            e.preventDefault();
            if (!settingsWin.isDestroyed()) settingsWin.close();
        }
    });
    settingsWin.on('closed', () => {
        if (settingsBoundsTimer) { clearTimeout(settingsBoundsTimer); settingsBoundsTimer = null; }
        settingsWin = null;
    });
    settingsWin.once('ready-to-show', () => {
        if (!settingsWin.isDestroyed()) settingsWin.show();
    });
    settingsWin.loadFile(path.join(__dirname, 'settings.html'));
    applySettingsZoom();
}

// ====== 快捷键动作 ======

function runShortcut(id) {
    const t = activeTab();
    switch (id) {
        case 'reload':
            if (t) t.view.webContents.reload();
            break;
        case 'back':
            if (t && t.view.webContents.navigationHistory.canGoBack()) t.view.webContents.navigationHistory.goBack();
            break;
        case 'forward':
            if (t && t.view.webContents.navigationHistory.canGoForward()) t.view.webContents.navigationHistory.goForward();
            break;
        case 'downloads': togglePanel(); break;
        case 'nextTab': switchAdjacent(1); break;
        case 'prevTab': switchAdjacent(-1); break;
        case 'moveTabNext': moveActiveTab(1); break;
        case 'moveTabPrev': moveActiveTab(-1); break;
        case 'closeTab': closeTab(activeTabId); break;
        case 'quit': if (win && !win.isDestroyed()) win.close(); break;
        case 'zoomIn': adjustZoom(0.1); break;
        case 'zoomOut': adjustZoom(-0.1); break;
        case 'zoomReset': applyZoomToAll(1); break;
        case 'fullscreen': if (win && !win.isDestroyed()) win.setFullScreen(!win.isFullScreen()); break;
        case 'devtools': if (t) t.view.webContents.toggleDevTools(); break;
        case 'settings': openSettings(); break;
        default: break;
    }
}

// 统一快捷键处理：无论是否显示菜单，所有快捷键都从这里触发
function handleShortcut(e, input) {
    if (input.type !== 'keyDown') return;
    const ctrl = input.control;
    const shift = input.shift;
    const alt = input.alt;
    const code = input.code;

    let id = null;
    if (ctrl && !shift && !alt && code === 'KeyR') id = 'reload';
    else if (ctrl && !shift && !alt && code === 'KeyW') id = 'closeTab';
    else if (ctrl && !shift && !alt && code === 'KeyQ') id = 'quit';
    else if (ctrl && !shift && !alt && code === 'KeyJ') id = 'downloads';
    else if (ctrl && !shift && !alt && code === 'Comma') id = 'settings';
    else if (alt && !ctrl && !shift && code === 'ArrowLeft') id = 'back';
    else if (alt && !ctrl && !shift && code === 'ArrowRight') id = 'forward';
    else if (ctrl && !shift && code === 'Tab') id = 'nextTab';
    else if (ctrl && !shift && code === 'PageDown') id = 'nextTab';
    else if (ctrl && shift && code === 'Tab') id = 'prevTab';
    else if (ctrl && !shift && code === 'PageUp') id = 'prevTab';
    else if (ctrl && shift && code === 'PageDown') id = 'moveTabNext';
    else if (ctrl && shift && code === 'PageUp') id = 'moveTabPrev';
    else if (ctrl && !alt && code === 'Equal') id = 'zoomIn';
    else if (ctrl && !alt && code === 'Minus') id = 'zoomOut';
    else if (ctrl && !alt && (code === 'Digit0' || code === 'Numpad0')) id = 'zoomReset';
    else if (!ctrl && !alt && code === 'F11') id = 'fullscreen';
    else if (code === 'F12') id = 'devtools';

    if (!id) return;
    e.preventDefault();
    runShortcut(id);
}

// ====== 菜单（只做展示与鼠标入口，快捷键统一由 handleShortcut 处理） ======

function buildApplicationMenu() {
    const item = (id, labelKey) => {
        const def = shortcutById(id);
        return {
            label: shellT(labelKey || def.labelKey),
            accelerator: def.accelerator,
            registerAccelerator: false,
            click: () => runShortcut(id)
        };
    };
    const template = [
        {
            label: shellT('menu.file'),
            submenu: [
                item('downloads', 'menu.downloads'),
                { type: 'separator' },
                item('quit', 'menu.quit'),
                item('reload', 'menu.reload')
            ]
        },
        {
            label: shellT('menu.history'),
            submenu: [ item('back', 'menu.back'), item('forward', 'menu.forward') ]
        },
        {
            label: shellT('menu.view'),
            submenu: [
                item('zoomReset', 'menu.zoomReset'),
                item('zoomIn', 'menu.zoomIn'),
                item('zoomOut', 'menu.zoomOut'),
                { type: 'separator' },
                item('fullscreen', 'menu.fullscreen'),
                { type: 'separator' },
                item('devtools', 'menu.devtools')
            ]
        },
        {
            label: shellT('menu.window'),
            submenu: [
                { label: shellT('menu.minimize'), click: () => { if (win && !win.isDestroyed()) win.minimize(); } }
            ]
        },
        {
            label: shellT('menu.settings'),
            submenu: [
                {
                    label: shellT('menu.settingsItem'),
                    accelerator: 'Ctrl+,',
                    registerAccelerator: false,
                    click: () => openSettings()
                }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ====== 外壳 IPC：多语言 / 设置窗口 ======

ipcMain.on('shell:i18n', (e) => {
    e.returnValue = {
        locale: SHELL_LOCALE,
        messages: SHELL_MESSAGES[SHELL_LOCALE] || SHELL_MESSAGES['zh-CN'] || {}
    };
});

ipcMain.handle('settings:get-info', () => ({
    name: APP_NAME,
    url: APP_URL,
    appId: APP_ID,
    appVersion: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    shellVersion: SHELL_VERSION
}));

ipcMain.handle('settings:get-shortcuts', () => SHORTCUTS.map((s) => ({
    group: s.group,
    keys: s.keysKey ? shellT(s.keysKey) : s.keys,
    label: shellT(s.labelKey)
})));

ipcMain.handle('settings:get-zoom', () => _zoom);
ipcMain.handle('settings:set-zoom', (_e, factor) => { applyZoomToAll(factor); return _zoom; });
ipcMain.handle('settings:reset-zoom', () => { applyZoomToAll(1); return _zoom; });

// 设置窗口自身缩放（与网页缩放独立）
ipcMain.handle('settings:get-window-zoom', () => settingsZoom);
ipcMain.handle('settings:set-window-zoom', (_e, factor) => { setSettingsZoom(factor); return settingsZoom; });
ipcMain.handle('settings:reset-window-zoom', () => { setSettingsZoom(1); return settingsZoom; });

ipcMain.handle('settings:close', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.close();
});
ipcMain.handle('settings:open', () => { openSettings(); });

ipcMain.handle('tab:get', () => tabs.map((t, i) => ({
    id: t.id, title: t.title, url: t.url,
    active: t.id === activeTabId, pinned: t.pinned, index: i
})));
ipcMain.handle('tab:switch', (_e, id) => switchTab(id));
ipcMain.handle('tab:close', (_e, id) => closeTab(id));

app.whenReady().then(() => {
    // 语言需在创建任何窗口（含标签栏 preload 的同步 IPC）之前确定
    SHELL_LOCALE = resolveShellLocale();
    const useSavedBounds = savedState && savedState.bounds && isBoundsVisible(savedState.bounds);
    const windowOptions = {
        backgroundColor: '${bgColor}',
        title: '${name}',
        autoHideMenuBar: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    };
    if (useSavedBounds) {
        Object.assign(windowOptions, {
            x: savedState.bounds.x, y: savedState.bounds.y,
            width: savedState.bounds.width, height: savedState.bounds.height
        });
    } else {
        windowOptions.width = ${width};
        windowOptions.height = ${height};
    }
    win = new BrowserWindow(windowOptions);
    if (savedState && savedState.isMaximized) win.maximize();
    if (savedState && savedState.isFullScreen) win.setFullScreen(true);

    // 下载统一走 will-download：默认仍由 Electron 弹保存对话框选择路径
    setupDownloads(session.defaultSession);

    win.webContents.on('before-input-event', (e, input) => handleShortcut(e, input));
    win.loadFile(path.join(__dirname, 'tabbar.html'));
    win.on('resize', layoutViews);

    win.webContents.once('did-finish-load', () => {
        rendererReady = true;
        // 第一个 tab 是主页，pinned 不可关闭
        createTab('${url}', true, true);
    });
${menuSetup}
    // 窗口状态保存
    let saveTimer = null;
    const scheduleSave = () => {
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(saveWindowState, 300);
    };
    win.on('resize', scheduleSave);
    win.on('move', scheduleSave);
    win.on('maximize', scheduleSave);
    win.on('unmaximize', scheduleSave);
    win.on('enter-full-screen', scheduleSave);
    win.on('leave-full-screen', scheduleSave);
    win.on('close', saveWindowState);
});

app.on('window-all-closed', () => app.quit());
`;
}

/**
 * 渲染生成的 tabbar.html（editbox 风格标签栏）
 * @param {Object} [options]
 * @param {boolean} [options.reserveRight] 右侧是否给设置齿轮留出空间
 */
function renderWebAppTabbarHtml(options) {
    const reserveRight = !!(options && options.reserveRight);
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%; overflow: hidden;
    font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: #f0f2f5; color: #606266; user-select: none;
  }
  .tab-bar {
    display: flex; align-items: flex-end;
    height: 52.5px; padding: ${reserveRight ? '0 54px 0 8px' : '0 8px'}; gap: 2px;
    background: #e4e7ed;
    overflow: hidden;
    position: relative;
  }
  .tab-bar.hidden { display: none; }
  .tab {
    display: flex; align-items: center; gap: 8px;
    min-width: 110px; max-width: 220px; height: 42px;
    padding: 0 16px; margin-bottom: -1px;
    background: #f0f2f5;
    border: 1px solid #e4e7ed;
    border-bottom: none;
    border-radius: 4px 4px 0 0;
    cursor: pointer;
    font-size: 21px; font-weight: 600; color: #909399;
    position: relative;
    transition: background 0.12s, color 0.12s;
  }
  .tab:hover { color: #303133; }
  .tab.active {
    background: #ffffff;
    color: #303133;
    border-color: #dcdfe6;
    height: 43.5px;
  }
  .tab.active::before {
    content: '';
    position: absolute;
    top: 0; left: 0; right: 0;
    height: 3px;
    background: #409eff;
    border-radius: 4px 4px 0 0;
  }
  .tab-title {
    flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .tab-close {
    width: 14px; height: 14px; flex-shrink: 0;
    border: none; background: transparent;
    color: #909399; font-size: 12px; line-height: 1;
    cursor: pointer; border-radius: 2px;
    display: flex; align-items: center; justify-content: center;
    opacity: 0; pointer-events: none;
    transform: scale(0.85);
    transition: opacity 0.12s, transform 0.12s, background 0.12s;
  }
  .tab:hover .tab-close, .tab.active .tab-close {
    opacity: 1; pointer-events: auto; transform: scale(1);
  }
  .tab-close:hover { background: #e4e7ed; color: #303133; }
  .tab.pinned .tab-close { display: none; }
  .pinned-dot {
    width: 6px; height: 6px; flex-shrink: 0;
    background: #409eff; border-radius: 50%;
  }
  .content-placeholder {
    flex: 1; display: flex; align-items: center; justify-content: center;
    color: #c0c4cc; font-size: 13px;
  }
</style>
</head>
<body>
  <div class="tab-bar hidden" id="tabBar"></div>
  <div class="content-placeholder" id="placeholder">内容区</div>
<script>
  let tabList = [];
  const tabBar = document.getElementById('tabBar');
  const placeholder = document.getElementById('placeholder');

  if (window.i18n) {
    placeholder.textContent = window.i18n.t('tabbar.placeholder');
  }

  function renderTabs() {
    tabBar.querySelectorAll('.tab').forEach(el => el.remove());
    tabList.forEach(t => {
      const el = document.createElement('div');
      el.className = 'tab' + (t.active ? ' active' : '') + (t.pinned ? ' pinned' : '');
      const dot = t.pinned ? '<span class="pinned-dot"></span>' : '';
      const closeBtn = t.pinned ? '' : '<button class="tab-close">×</button>';
      el.innerHTML = dot + '<span class="tab-title"></span>' + closeBtn;
      el.querySelector('.tab-title').textContent = t.title || t.url;
      el.title = t.title || t.url;
      el.addEventListener('click', (e) => {
        if (e.target.classList.contains('tab-close')) return;
        window.tabs.switch(t.id);
      });
      const close = el.querySelector('.tab-close');
      if (close) {
        close.addEventListener('click', (e) => { e.stopPropagation(); window.tabs.close(t.id); });
      }
      tabBar.appendChild(el);
    });
    tabBar.classList.toggle('hidden', tabList.length <= 1);
    placeholder.style.display = tabList.length ? 'none' : 'flex';
  }

  if (window.tabs) {
    window.tabs.onUpdate((list) => { tabList = list; renderTabs(); });
    window.tabs.get().then((list) => { tabList = list; renderTabs(); }).catch(() => {});
  }
</script>
</body>
</html>
`;
}

/**
 * 渲染生成的 preload.js（tab 栏窗口的 preload）
 */
function renderWebAppPreload() {
    return `const { contextBridge, ipcRenderer } = require('electron');

// 多语言文案在主进程统一维护，preload 同步取一次后分发给页面
let i18nData = { locale: 'zh-CN', messages: {} };
try {
    i18nData = ipcRenderer.sendSync('shell:i18n') || i18nData;
} catch (e) {}

contextBridge.exposeInMainWorld('i18n', {
    locale: i18nData.locale || 'zh-CN',
    messages: i18nData.messages || {},
    t: (key) => (i18nData.messages && i18nData.messages[key]) || key
});

contextBridge.exposeInMainWorld('tabs', {
    get: () => ipcRenderer.invoke('tab:get'),
    switch: (id) => ipcRenderer.invoke('tab:switch', id),
    close: (id) => ipcRenderer.invoke('tab:close', id),
    onUpdate: (cb) => ipcRenderer.on('tabs:update', (_e, tabs) => cb(tabs))
});

contextBridge.exposeInMainWorld('downloads', {
    get: () => ipcRenderer.invoke('downloads:get'),
    toggle: () => ipcRenderer.invoke('downloads:toggle-panel'),
    hide: () => ipcRenderer.invoke('downloads:hide-panel'),
    action: (id, action) => ipcRenderer.invoke('downloads:action', id, action),
    clearDone: () => ipcRenderer.invoke('downloads:clear-done'),
    onUpdate: (cb) => ipcRenderer.on('downloads:update', (_e, list) => cb(list))
});

contextBridge.exposeInMainWorld('settings', {
    getInfo: () => ipcRenderer.invoke('settings:get-info'),
    getShortcuts: () => ipcRenderer.invoke('settings:get-shortcuts'),
    getZoom: () => ipcRenderer.invoke('settings:get-zoom'),
    setZoom: (factor) => ipcRenderer.invoke('settings:set-zoom', factor),
    resetZoom: () => ipcRenderer.invoke('settings:reset-zoom'),
    getWindowZoom: () => ipcRenderer.invoke('settings:get-window-zoom'),
    setWindowZoom: (factor) => ipcRenderer.invoke('settings:set-window-zoom', factor),
    resetWindowZoom: () => ipcRenderer.invoke('settings:reset-window-zoom'),
    open: () => ipcRenderer.invoke('settings:open'),
    close: () => ipcRenderer.invoke('settings:close'),
    onZoomChanged: (cb) => ipcRenderer.on('settings:zoomChanged', (_e, factor) => cb(factor)),
    onWindowZoomChanged: (cb) => ipcRenderer.on('settings:windowZoomChanged', (_e, factor) => cb(factor))
});

contextBridge.exposeInMainWorld('fab', {
    dragStart: () => ipcRenderer.send('fab:drag-start'),
    dragMove: (dx, dy) => ipcRenderer.send('fab:drag-move', dx, dy),
    dragEnd: () => ipcRenderer.send('fab:drag-end')
});
`;
}

/**
 * 渲染下载浮动按钮 HTML（可拖动的小圆形按钮，独立 WebContentsView）
 */
function renderWebAppFabHtml() {
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%;
    background: transparent; overflow: hidden; user-select: none;
    font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .fab {
    position: relative; width: 46px; height: 46px; margin: 5px;
    border-radius: 50%; background: #ffffff; color: #409eff;
    display: flex; align-items: center; justify-content: center;
    box-shadow: 0 4px 14px rgba(0, 0, 0, .22);
    cursor: pointer; transition: transform .12s;
  }
  .fab:hover { transform: scale(1.06); }
  .fab.dragging { cursor: grabbing; transform: scale(1.06); transition: none; }
  .ring {
    position: absolute; inset: -3px; border-radius: 50%;
    background: conic-gradient(#409eff calc(var(--p, 0) * 1%), #e4e7ed 0);
    display: none;
  }
  .ring::after {
    content: ''; position: absolute; inset: 3px;
    border-radius: 50%; background: #ffffff;
  }
  .fab.running .ring { display: block; }
  .fab svg, .badge { position: relative; z-index: 1; }
  .badge {
    position: absolute; top: -4px; right: -4px;
    min-width: 16px; height: 16px; padding: 0 4px;
    border-radius: 8px; background: #409eff; color: #ffffff;
    font-size: 10px; font-weight: 600; line-height: 16px; text-align: center;
  }
  .badge.hidden { display: none; }
</style>
</head>
<body>
  <div class="fab" id="fabEl" title="下载内容">
    <div class="ring" id="ring"></div>
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none"
         stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
      <path d="M8 2v7.5"/><path d="M4.8 6.6 8 9.8l3.2-3.2"/><path d="M2.5 13.5h11"/>
    </svg>
    <span class="badge hidden" id="badge"></span>
  </div>
<script>
  var fabEl = document.getElementById('fabEl');
  var badge = document.getElementById('badge');
  var ring = document.getElementById('ring');
  var startX = 0, startY = 0, dragging = false, moved = false;

  if (window.i18n) {
    fabEl.title = window.i18n.t('downloads.title');
  }

  function update(list) {
    list = list || [];
    var active = list.filter(function (d) {
      return d.state === 'progressing' || d.state === 'interrupted';
    });
    badge.textContent = active.length > 0 ? String(active.length) : '';
    badge.classList.toggle('hidden', active.length === 0);
    fabEl.classList.toggle('running', active.length > 0);
    var received = 0, total = 0;
    active.forEach(function (d) {
      received += d.receivedBytes || 0;
      total += d.totalBytes || 0;
    });
    var pct = total > 0 ? Math.min(100, received * 100 / total) : 0;
    ring.style.setProperty('--p', String(pct));
  }

  fabEl.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return;
    dragging = true;
    moved = false;
    startX = e.screenX;
    startY = e.screenY;
    fabEl.classList.add('dragging');
    try { fabEl.setPointerCapture(e.pointerId); } catch (err) {}
    if (window.fab) window.fab.dragStart();
    e.preventDefault();
  });

  fabEl.addEventListener('pointermove', function (e) {
    if (!dragging) return;
    var dx = e.screenX - startX;
    var dy = e.screenY - startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
    if (window.fab) window.fab.dragMove(dx, dy);
  });

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    fabEl.classList.remove('dragging');
    if (window.fab) window.fab.dragEnd();
    if (!moved && window.downloads) window.downloads.toggle();
  }
  fabEl.addEventListener('pointerup', endDrag);
  fabEl.addEventListener('pointercancel', endDrag);
  window.addEventListener('blur', endDrag);

  if (window.downloads) {
    window.downloads.onUpdate(update);
    window.downloads.get().then(update).catch(function () {});
  }
</script>
</body>
</html>
`;
}

/**
 * 渲染下载面板 HTML（独立 WebContentsView，浮在当前标签页之上）
 */
function renderWebAppDownloadsHtml() {
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%; background: transparent; overflow: hidden;
    font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    color: #303133; user-select: none;
  }
  .panel {
    height: 100%; display: flex; flex-direction: column;
    background: #ffffff; border: 1px solid #dcdfe6; border-radius: 8px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, .18); overflow: hidden;
  }
  .panel-head {
    flex-shrink: 0; display: flex; align-items: center; justify-content: space-between;
    height: 42px; padding: 0 12px; border-bottom: 1px solid #ebeef5;
  }
  .panel-title { font-size: 13px; font-weight: 600; }
  .head-actions { display: flex; align-items: center; gap: 4px; }
  .link {
    border: none; background: transparent; color: #409eff;
    font-size: 12px; padding: 4px 6px; border-radius: 4px; cursor: pointer;
  }
  .link:hover { background: #ecf5ff; }
  .icon-btn {
    border: none; background: transparent; color: #909399;
    width: 24px; height: 24px; font-size: 16px; line-height: 1;
    border-radius: 4px; cursor: pointer;
  }
  .icon-btn:hover { background: #f0f2f5; color: #303133; }
  .panel-body { flex: 1; overflow-y: auto; }
  .item { padding: 10px 12px; border-bottom: 1px solid #f5f7fa; }
  .item:last-child { border-bottom: none; }
  .name {
    font-size: 12.5px; white-space: nowrap;
    overflow: hidden; text-overflow: ellipsis;
  }
  .bar {
    height: 4px; margin: 8px 0 6px;
    border-radius: 2px; background: #ebeef5; overflow: hidden;
  }
  .bar i {
    display: block; height: 100%; width: 0;
    background: #409eff; border-radius: 2px;
    transition: width .2s linear;
  }
  .bar i.done { background: #67c23a; }
  .bar i.fail { background: #c0c4cc; }
  .meta { font-size: 11px; color: #909399; }
  .ops { display: flex; justify-content: flex-end; gap: 6px; margin-top: 8px; }
  .op {
    border: 1px solid #dcdfe6; background: #fff; color: #606266;
    font-size: 11.5px; padding: 3px 8px; border-radius: 4px; cursor: pointer;
  }
  .op:hover { color: #409eff; border-color: #c6e2ff; background: #ecf5ff; }
  .op.primary { color: #409eff; border-color: #c6e2ff; background: #ecf5ff; }
  .empty { display: flex; flex: 1; align-items: center; justify-content: center; color: #c0c4cc; font-size: 12px; }
</style>
</head>
<body>
  <div class="panel">
    <div class="panel-head">
      <span class="panel-title" id="panelTitle">下载内容</span>
      <div class="head-actions">
        <button class="link" id="clearBtn">清除已结束</button>
        <button class="icon-btn" id="closeBtn" title="关闭">×</button>
      </div>
    </div>
    <div class="panel-body" id="list"></div>
    <div class="empty" id="empty">暂无下载内容</div>
  </div>
<script>
  var items = [];
  var listEl = document.getElementById('list');
  var emptyEl = document.getElementById('empty');
  var t = function (key) { return window.i18n ? window.i18n.t(key) : key; };

  document.getElementById('panelTitle').textContent = t('downloads.title');
  document.getElementById('clearBtn').textContent = t('downloads.clearDone');
  document.getElementById('closeBtn').title = t('downloads.close');
  emptyEl.textContent = t('downloads.empty');

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n <= 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0;
    var v = n;
    while (v >= 1024 && i < units.length - 1) { v = v / 1024; i++; }
    return (i === 0 ? v.toFixed(0) : v.toFixed(1)) + ' ' + units[i];
  }

  function isActive(d) { return d.state === 'progressing' || d.state === 'interrupted'; }

  function statusText(d) {
    if (d.state === 'completed') return t('downloads.completed') + ' · ' + fmtBytes(d.totalBytes || d.receivedBytes);
    if (d.state === 'cancelled') return t('downloads.cancelled');
    if (d.state === 'interrupted') return d.paused ? t('downloads.paused') : t('downloads.interrupted');
    if (d.paused) return t('downloads.paused');
    if (d.totalBytes > 0) {
      var pct = Math.min(100, Math.floor(d.receivedBytes * 100 / d.totalBytes));
      return pct + '% · ' + fmtBytes(d.speed) + '/s · ' + fmtBytes(d.receivedBytes) + '/' + fmtBytes(d.totalBytes);
    }
    return fmtBytes(d.receivedBytes) + ' · ' + fmtBytes(d.speed) + '/s';
  }

  function makeButton(label, action, id, primary) {
    var b = document.createElement('button');
    b.className = 'op' + (primary ? ' primary' : '');
    b.textContent = label;
    b.addEventListener('click', function () {
      if (window.downloads) window.downloads.action(id, action);
    });
    return b;
  }

  function render() {
    listEl.innerHTML = '';
    emptyEl.style.display = items.length ? 'none' : 'flex';
    listEl.style.display = items.length ? 'block' : 'none';

    items.forEach(function (d) {
      var row = document.createElement('div');
      row.className = 'item';

      var name = document.createElement('div');
      name.className = 'name';
      name.textContent = d.filename || t('downloads.untitled');
      name.title = d.filename || '';

      var bar = document.createElement('div');
      bar.className = 'bar';
      var fill = document.createElement('i');
      var pct = d.totalBytes > 0 ? Math.min(100, d.receivedBytes * 100 / d.totalBytes) : 0;
      if (d.state === 'completed') pct = 100;
      fill.style.width = pct + '%';
      if (!isActive(d)) fill.className = d.state === 'completed' ? 'done' : 'fail';
      bar.appendChild(fill);

      var meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = statusText(d);

      var ops = document.createElement('div');
      ops.className = 'ops';
      if (isActive(d)) {
        if (d.paused || d.state === 'interrupted') ops.appendChild(makeButton(t('downloads.resume'), 'resume', d.id));
        else ops.appendChild(makeButton(t('downloads.pause'), 'pause', d.id));
        ops.appendChild(makeButton(t('downloads.cancel'), 'cancel', d.id));
      } else {
        if (d.savePath) {
          ops.appendChild(makeButton(t('downloads.openFolder'), 'open-folder', d.id, true));
          if (d.state === 'completed') ops.appendChild(makeButton(t('downloads.openFile'), 'open-file', d.id));
        }
        ops.appendChild(makeButton(t('downloads.remove'), 'remove', d.id));
      }

      row.appendChild(name);
      row.appendChild(bar);
      row.appendChild(meta);
      row.appendChild(ops);
      listEl.appendChild(row);
    });
  }

  if (window.downloads) {
    window.downloads.onUpdate(function (list) { items = list || []; render(); });
    window.downloads.get().then(function (list) { items = list || []; render(); }).catch(function () {});
  }
  document.getElementById('closeBtn').addEventListener('click', function () {
    if (window.downloads) window.downloads.hide();
  });
  document.getElementById('clearBtn').addEventListener('click', function () {
    if (window.downloads) window.downloads.clearDone();
  });
</script>
</body>
</html>
`;
}

/**
 * 渲染设置窗口 HTML（独立非模态子窗口）
 * 三段：页面缩放 / 快捷键 / 关于
 */
function renderWebAppSettingsHtml() {
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    height: 100%;
    font-family: -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: #f5f7fa; color: #303133; user-select: none;
  }
  body { display: flex; flex-direction: column; }
  .header { padding: 18px 22px 4px; font-size: 18px; font-weight: 600; }
  .body { flex: 1; overflow-y: auto; padding: 0 22px 18px; }
  .section {
    background: #ffffff; border: 1px solid #ebeef5; border-radius: 8px;
    margin-top: 14px; overflow: hidden;
  }
  .section-title {
    padding: 12px 16px; font-size: 15.5px; font-weight: 600;
    border-bottom: 1px solid #f5f7fa;
  }
  .section-body { padding: 16px; }
  .zoom-block + .zoom-block {
    margin-top: 16px; padding-top: 14px; border-top: 1px dashed #ebeef5;
  }
  .zoom-label { font-size: 14px; color: #606266; margin-bottom: 8px; }
  .zoom-row { display: flex; align-items: center; gap: 14px; }
  input[type=range] { flex: 1; accent-color: #409eff; }
  .zoom-value {
    min-width: 62px; text-align: right; font-size: 15.5px;
    font-variant-numeric: tabular-nums;
  }
  .btn {
    border: 1px solid #dcdfe6; background: #ffffff; color: #606266;
    font-size: 14.4px; padding: 5px 12px; border-radius: 4px; cursor: pointer;
  }
  .btn:hover { color: #409eff; border-color: #c6e2ff; background: #ecf5ff; }
  .hint { margin-top: 8px; font-size: 14.4px; color: #909399; line-height: 1.5; }
  /* 快捷键按窗口宽度自适应列数：窄 1 列、默认 2 列、更宽 3~4 列 */
  #shortcutList {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
    gap: 0 18px;
  }
  .group-title {
    grid-column: 1 / -1; font-size: 14.4px; color: #909399;
    margin: 12px 0 2px;
  }
  .group-title:first-child { margin-top: 0; }
  .shortcut-item {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 7px 0; border-bottom: 1px dashed #f0f2f5; font-size: 15px;
  }
  .shortcut-item:last-child { border-bottom: none; }
  .keys {
    flex-shrink: 0; font-family: ui-monospace, Consolas, "Courier New", monospace;
    font-size: 13.5px; color: #606266; background: #f5f7fa;
    border: 1px solid #ebeef5; border-radius: 4px; padding: 1px 7px; white-space: nowrap;
  }
  .about-row {
    display: flex; gap: 12px; padding: 7px 0;
    border-bottom: 1px dashed #f0f2f5; font-size: 15px;
  }
  .about-row:last-child { border-bottom: none; }
  .about-label { width: 125px; flex-shrink: 0; color: #909399; }
  .about-value { flex: 1; word-break: break-all; }
  .footer {
    flex-shrink: 0; padding: 12px 22px; display: flex; justify-content: flex-end;
    border-top: 1px solid #ebeef5; background: #ffffff;
  }
</style>
</head>
<body>
  <div class="header" id="title"></div>
  <div class="body">
    <div class="section">
      <div class="section-title" id="zoomTitle"></div>
      <div class="section-body">
        <div class="zoom-block">
          <div class="zoom-label" id="pageZoomLabel"></div>
          <div class="zoom-row">
            <input type="range" id="zoomRange" min="50" max="250" step="10">
            <span class="zoom-value" id="zoomValue">100%</span>
            <button class="btn" id="zoomReset"></button>
          </div>
          <div class="hint" id="zoomHint"></div>
        </div>
        <div class="zoom-block">
          <div class="zoom-label" id="windowZoomLabel"></div>
          <div class="zoom-row">
            <input type="range" id="windowZoomRange" min="50" max="250" step="10">
            <span class="zoom-value" id="windowZoomValue">100%</span>
            <button class="btn" id="windowZoomReset"></button>
          </div>
          <div class="hint" id="windowZoomHint"></div>
        </div>
      </div>
    </div>
    <div class="section">
      <div class="section-title" id="shortcutsTitle"></div>
      <div class="section-body" id="shortcutList"></div>
    </div>
    <div class="section">
      <div class="section-title" id="aboutTitle"></div>
      <div class="section-body" id="aboutList"></div>
    </div>
  </div>
  <div class="footer">
    <button class="btn" id="closeBtn"></button>
  </div>
<script>
  var t = function (key) { return window.i18n ? window.i18n.t(key) : key; };
  var zoomRange = document.getElementById('zoomRange');
  var zoomValue = document.getElementById('zoomValue');
  var windowZoomRange = document.getElementById('windowZoomRange');
  var windowZoomValue = document.getElementById('windowZoomValue');

  function setZoomUI(factor) {
    var pct = Math.round((Number(factor) || 1) * 100);
    zoomRange.value = String(pct);
    zoomValue.textContent = pct + '%';
  }

  function setWindowZoomUI(factor) {
    var pct = Math.round((Number(factor) || 1) * 100);
    windowZoomRange.value = String(pct);
    windowZoomValue.textContent = pct + '%';
  }

  function renderShortcuts(list) {
    var groups = [
      { id: 'page', title: t('settings.group.page') },
      { id: 'tab', title: t('settings.group.tab') },
      { id: 'window', title: t('settings.group.window') }
    ];
    var box = document.getElementById('shortcutList');
    box.innerHTML = '';
    groups.forEach(function (g) {
      var items = (list || []).filter(function (s) { return s.group === g.id; });
      if (!items.length) return;
      var groupTitle = document.createElement('div');
      groupTitle.className = 'group-title';
      groupTitle.textContent = g.title;
      box.appendChild(groupTitle);
      items.forEach(function (s) {
        var row = document.createElement('div');
        row.className = 'shortcut-item';
        var desc = document.createElement('span');
        desc.textContent = s.label;
        var keys = document.createElement('span');
        keys.className = 'keys';
        keys.textContent = s.keys;
        row.appendChild(desc);
        row.appendChild(keys);
        box.appendChild(row);
      });
    });
  }

  function renderAbout(info) {
    var rows = [
      ['settings.about.name', info.name],
      ['settings.about.url', info.url],
      ['settings.about.appId', info.appId],
      ['settings.about.shellVersion', 'v' + info.shellVersion],
      ['settings.about.appVersion', info.appVersion],
      ['settings.about.electron', info.electron],
      ['settings.about.chrome', info.chrome]
    ];
    var box = document.getElementById('aboutList');
    box.innerHTML = '';
    rows.forEach(function (r) {
      var row = document.createElement('div');
      row.className = 'about-row';
      var label = document.createElement('span');
      label.className = 'about-label';
      label.textContent = t(r[0]);
      var value = document.createElement('span');
      value.className = 'about-value';
      value.textContent = (r[1] === undefined || r[1] === null || r[1] === '') ? '-' : String(r[1]);
      row.appendChild(label);
      row.appendChild(value);
      box.appendChild(row);
    });
  }

  document.getElementById('title').textContent = t('settings.title');
  document.getElementById('zoomTitle').textContent = t('settings.zoomTitle');
  document.getElementById('pageZoomLabel').textContent = t('settings.pageZoomLabel');
  document.getElementById('zoomHint').textContent = t('settings.zoomHint');
  document.getElementById('windowZoomLabel').textContent = t('settings.windowZoomLabel');
  document.getElementById('windowZoomHint').textContent = t('settings.windowZoomHint');
  document.getElementById('shortcutsTitle').textContent = t('settings.shortcutsTitle');
  document.getElementById('aboutTitle').textContent = t('settings.aboutTitle');
  document.getElementById('zoomReset').textContent = t('settings.reset');
  document.getElementById('windowZoomReset').textContent = t('settings.reset');
  document.getElementById('closeBtn').textContent = t('settings.close');

  if (window.settings) {
    window.settings.getZoom().then(setZoomUI).catch(function () {});
    window.settings.onZoomChanged(setZoomUI);
    window.settings.getWindowZoom().then(setWindowZoomUI).catch(function () {});
    window.settings.onWindowZoomChanged(setWindowZoomUI);
    window.settings.getShortcuts().then(renderShortcuts).catch(function () {});
    window.settings.getInfo().then(renderAbout).catch(function () {});
  }

  zoomRange.addEventListener('input', function () {
    var pct = Number(zoomRange.value) || 100;
    zoomValue.textContent = pct + '%';
    if (window.settings) window.settings.setZoom(pct / 100);
  });
  document.getElementById('zoomReset').addEventListener('click', function () {
    if (window.settings) window.settings.resetZoom();
  });
  windowZoomRange.addEventListener('input', function () {
    var pct = Number(windowZoomRange.value) || 100;
    windowZoomValue.textContent = pct + '%';
    if (window.settings) window.settings.setWindowZoom(pct / 100);
  });
  document.getElementById('windowZoomReset').addEventListener('click', function () {
    if (window.settings) window.settings.resetWindowZoom();
  });
  document.getElementById('closeBtn').addEventListener('click', function () {
    if (window.settings) window.settings.close();
  });
</script>
</body>
</html>
`;
}

/**
 * 渲染右上角设置齿轮（无菜单时的设置入口，独立透明 WebContentsView）
 */
function renderWebAppGearHtml() {
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; }
  .gear {
    width: 36px; height: 36px; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    color: #606266; background: rgba(255, 255, 255, 0.72);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
    cursor: pointer; opacity: 0.62;
    transition: opacity 0.12s, transform 0.12s, background 0.12s, color 0.12s;
  }
  .gear:hover { opacity: 1; transform: scale(1.06); background: #ffffff; color: #409eff; }
  .gear:active { transform: scale(0.96); }
  .gear svg { width: 19px; height: 19px; }
</style>
</head>
<body>
  <div class="gear" id="gear">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
         stroke-linecap="round" stroke-linejoin="round">
      <circle cx="12" cy="12" r="3"></circle>
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
    </svg>
  </div>
<script>
  var gearEl = document.getElementById('gear');
  var t = function (key) { return window.i18n ? window.i18n.t(key) : key; };
  gearEl.title = t('settings.gearTooltip');
  gearEl.addEventListener('click', function () {
    if (window.settings) window.settings.open();
  });
</script>
</body>
</html>
`;
}

/**
 * 网页应用外壳版本
 *
 * 网页应用的外壳（main.js / tabbar / preload / downloads / fab / settings）在创建或编辑时
 * 由本模块渲染并打包进 app.asar，之后不会随 manager 升级自动更新。
 * 因此在 .canbox-app 中记录 shellVersion，用于识别旧外壳并引导用户升级。
 *
 * 升版规则：外壳新增或变更用户可感知能力时，WEBAPP_SHELL_VERSION +1，
 * 并在 WEBAPP_SHELL_RELEASES 追加该版本的 notes（i18n key，位于 webApp.shellNotes.*）。
 * 注意：.canbox-app 的 version 字段是文件格式版本，与外壳版本无关，不要混用。
 */
const WEBAPP_SHELL_VERSION = 6;
const WEBAPP_SHELL_RELEASES = [
    {
        version: 2,
        notes: ['downloadPanel', 'downloadFab', 'zoomSync']
    },
    {
        version: 3,
        notes: ['spaTabTitle', 'tabTooltip']
    },
    {
        version: 4,
        notes: ['popupTabFastOpen']
    },
    {
        version: 5,
        notes: ['settingsWindow', 'shortcutsWithoutMenu', 'shellI18n']
    },
    {
        version: 6,
        notes: ['settingsGear', 'settingsWindowState']
    }
];

/**
 * 计算网页应用的外壳升级信息
 * @param {Object|null} meta .canbox-app 元数据
 * @returns {{shellVersion: number|null, shellUpgrade: Object|null}}
 *          shellVersion 对非网页应用为 null；shellUpgrade 为 null 表示已是最新或不是网页应用
 */
function getShellUpgradeInfo(meta) {
    // 非网页应用没有外壳概念，返回 null 避免渲染层误显示版本号
    if (!meta || meta.type !== 'web') {
        return { shellVersion: null, shellUpgrade: null };
    }
    // 旧版本没有 shellVersion 字段，按第一版外壳处理
    const shellVersion = Number(meta.shellVersion) || 1;
    if (shellVersion >= WEBAPP_SHELL_VERSION) {
        return { shellVersion, shellUpgrade: null };
    }
    // 聚合当前版本之后所有版本的特性，让跨级升级也能看到完整收益
    const notes = [];
    for (const release of WEBAPP_SHELL_RELEASES) {
        if (release.version > shellVersion) notes.push(...release.notes);
    }
    return {
        shellVersion,
        shellUpgrade: {
            fromVersion: shellVersion,
            toVersion: WEBAPP_SHELL_VERSION,
            notes
        }
    };
}

/**
 * 读取 canbox-core 的版本与能力清单（package.json 的 canbox.features）
 * 结果缓存，避免列表渲染时反复读盘。
 * @returns {{version: string, features: Object<string, string>}}
 */
let _coreRuntimeInfoCache = null;
function getCoreRuntimeInfo() {
    if (_coreRuntimeInfoCache) return _coreRuntimeInfoCache;
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(CORE_PATH, 'package.json'), 'utf-8'));
        _coreRuntimeInfoCache = {
            version: pkg.version || '',
            features: (pkg.canbox && pkg.canbox.features) || {}
        };
    } catch (e) {
        _coreRuntimeInfoCache = { version: '', features: {} };
    }
    return _coreRuntimeInfoCache;
}

/**
 * 校验 APP 对平台能力的要求（.canbox-app 的 minCoreVersion / requires）
 *
 * 语义：
 *   - minCoreVersion: 字符串 semver，要求 canbox-core ≥ 该版本
 *   - requires: { feature: "semver" }，字符串值为最低 core 版本；
 *               值为 true/缺省时回退到 core 的 canbox.features 声明，未知能力视为不满足
 *
 * 网页应用自包含、不注入 core，恒为兼容。
 *
 * @param {Object|null} meta .canbox-app 元数据
 * @returns {{ok: boolean, coreVersion: string, issues: {feature: string, required: string, current: string}[]}}
 */
function getCoreCompatibility(meta) {
    const core = getCoreRuntimeInfo();
    const issues = [];
    if (!meta || meta.type === 'web') {
        return { ok: true, coreVersion: core.version, issues };
    }

    const isSatisfied = (required) => {
        if (!required) return false;
        if (!core.version) return false;
        return updater.compareVersions(required, core.version) <= 0;
    };

    if (meta.minCoreVersion && !isSatisfied(meta.minCoreVersion)) {
        issues.push({ feature: 'minCoreVersion', required: meta.minCoreVersion, current: core.version });
    }

    for (const [feature, declared] of Object.entries(meta.requires || {})) {
        const required = typeof declared === 'string' ? declared : core.features[feature];
        if (!isSatisfied(required)) {
            issues.push({
                feature,
                required: required || '',
                current: core.version
            });
        }
    }

    return { ok: issues.length === 0, coreVersion: core.version, issues };
}

/**
 * 渲染 package.json 内容（不含 canbox 平台配置，平台配置写入 .canbox-app）
 */
function renderWebAppPackageJson(config) {
    const pkg = {
        name: 'webapp-' + config.appId,
        main: 'main.js',
        version: '1.0.0',
        displayName: config.name || 'Web App',
        description: 'Web App: ' + config.url
    };
    return JSON.stringify(pkg, null, 4);
}

/**
 * 渲染网页应用源码到临时 staging 目录（app.asar 的打包输入）
 * @param {string} appId APP 标识
 * @param {Object} config 网页应用配置
 * @returns {{ stagingDir: string, pkgContent: string }}
 */
function buildWebAppSources(appId, config) {
    const stagingDir = path.join(os.tmpdir(), `canbox-webapp-${appId}-${Date.now()}`);
    fs.mkdirSync(stagingDir, { recursive: true });

    // package.json：APP 作为独立 Electron 应用的标准元数据
    // 必须位于 app.asar 内，Electron 据此解析入口（main 字段）
    const pkgContent = renderWebAppPackageJson({
        appId,
        url: config.url,
        name: config.name,
        isPwa: config.isPwa,
        manifestUrl: config.manifestUrl,
        themeColor: config.themeColor,
        bgColor: config.bgColor,
        menuBar: config.menuBar,
        width: config.width,
        height: config.height
    });
    fs.writeFileSync(path.join(stagingDir, 'package.json'), pkgContent, 'utf-8');

    // main.js
    const mainJsContent = renderWebAppMainJs({
        appId,
        url: config.url,
        name: config.name,
        width: config.width,
        height: config.height,
        menuBar: config.menuBar,
        bgColor: config.bgColor
    });
    fs.writeFileSync(path.join(stagingDir, 'main.js'), mainJsContent, 'utf-8');

    // tabbar.html（标签栏 UI）：无菜单时右侧给设置齿轮留出空间
    fs.writeFileSync(path.join(stagingDir, 'tabbar.html'), renderWebAppTabbarHtml({
        reserveRight: config.menuBar === false
    }), 'utf-8');

    // preload.js（标签栏窗口的 preload）
    fs.writeFileSync(path.join(stagingDir, 'preload.js'), renderWebAppPreload(), 'utf-8');

    // downloads.html（下载面板）
    fs.writeFileSync(path.join(stagingDir, 'downloads.html'), renderWebAppDownloadsHtml(), 'utf-8');

    // fab.html（可拖动的下载浮动按钮）
    fs.writeFileSync(path.join(stagingDir, 'fab.html'), renderWebAppFabHtml(), 'utf-8');

    // settings.html（设置窗口）
    fs.writeFileSync(path.join(stagingDir, 'settings.html'), renderWebAppSettingsHtml(), 'utf-8');

    // gear.html（无菜单时右上角的设置入口）
    fs.writeFileSync(path.join(stagingDir, 'gear.html'), renderWebAppGearHtml(), 'utf-8');

    return { stagingDir, pkgContent };
}

/**
 * 清理 staging 目录
 * @param {string|null} stagingDir
 */
function cleanupStaging(stagingDir) {
    if (!stagingDir) return;
    try {
        const originalFs = require('original-fs');
        if (originalFs.existsSync(stagingDir)) {
            originalFs.rmSync(stagingDir, { recursive: true, force: true });
        }
    } catch (e) {}
}

/**
 * 将网页应用源码目录打包为 app.asar，使磁盘存储结构与普通 APP 一致
 *
 * createPackage 读写的是真实路径，需临时关闭 Electron asar 补丁，
 * 避免 fs 补丁把路径中的 .asar 当成目录处理
 * @param {string} srcDir 源码目录
 * @param {string} outAsarPath 产出的 app.asar 路径
 */
async function packAppAsar(srcDir, outAsarPath) {
    const prevNoAsar = process.noAsar;
    process.noAsar = true;
    try {
        const originalFs = require('original-fs');
        if (originalFs.existsSync(outAsarPath)) {
            originalFs.rmSync(outAsarPath, { force: true });
        }
        await asar.createPackage(srcDir, outAsarPath);
    } finally {
        process.noAsar = prevNoAsar;
    }
}

/**
 * 写入 app.asar 之外的 APP 元数据与图标（package.json / .canbox-app / logo.png）
 * 这三项由原生 fs 直接读取，不能放进 asar
 * @param {string} destPath APP 目录
 * @param {string} pkgContent package.json 内容
 * @param {Object} webAppConfig 网页应用配置
 * @param {string} electronRange electron 版本范围
 * @param {string} [logoBase64] logo 的 base64 data URI
 */
function writeWebAppOuterFiles(destPath, pkgContent, webAppConfig, electronRange, logoBase64) {
    fs.writeFileSync(path.join(destPath, 'package.json'), pkgContent, 'utf-8');
    writeCanboxMeta(destPath, createWebMeta(electronRange, webAppConfig, WEBAPP_SHELL_VERSION));

    if (logoBase64 && logoBase64.startsWith('data:image/')) {
        const base64Data = logoBase64.split(',')[1];
        if (base64Data) {
            fs.writeFileSync(path.join(destPath, 'logo.png'), Buffer.from(base64Data, 'base64'));
        }
    }
}

/**
 * 创建网页应用
 * @param {Object} config { url, name, logo(base64 data URI), width, height, menuBar, isPwa, manifestUrl, themeColor, bgColor }
 */
async function createWebApp(config) {
    if (!config || !config.url) {
        return { success: false, error: 'URL is required' };
    }

    const appId = generateAppId();
    const destPath = path.join(USERS_PATH, 'apps', appId);
    let stagingDir = null;

    try {
        // 源码渲染到临时 staging 目录，再打包为 app.asar
        const built = buildWebAppSources(appId, config);
        stagingDir = built.stagingDir;

        // .canbox-app（canbox 平台配置，与 package.json 分离）
        // web app 使用当前 manager 的 electron 精确版本（builtin），去掉 ^ 避免范围漂移到未在白名单中的版本
        const electronRange = process.versions.electron;
        const webAppConfig = {
            url: config.url,
            isPwa: !!config.isPwa,
            manifestUrl: config.manifestUrl || '',
            themeColor: config.themeColor || '',
            backgroundColor: config.bgColor || '',
            menuBar: config.menuBar !== false,
            width: config.width || 1280,
            height: config.height || 800
        };

        fs.mkdirSync(destPath, { recursive: true });
        await packAppAsar(stagingDir, path.join(destPath, 'app.asar'));
        writeWebAppOuterFiles(destPath, built.pkgContent, webAppConfig, electronRange, config.logo);

        // 生成 launcher（与普通 APP 导入一致）
        const appInfo = readAppInfo(appId);
        if (appInfo) appLauncher.generateLauncher(appInfo);

        console.log('[manager] 创建网页应用:', appId, config.url);
        return { success: true, appId };
    } catch (e) {
        // 失败时清理已创建的目录
        try {
            if (fs.existsSync(destPath)) {
                const originalFs = require('original-fs');
                originalFs.rmSync(destPath, { recursive: true, force: true });
            }
        } catch (cleanupErr) {}
        return { success: false, error: e.message };
    } finally {
        cleanupStaging(stagingDir);
    }
}

ipcMain.handle('manager.webapp.create', async (_e, config) => {
    return createWebApp(config);
});

/**
 * 编辑网页应用（保留 appId 和数据，重新生成 main.js + package.json + logo）
 * @param {string} appId 已有网页 APP 的 appId
 * @param {Object} config 新的配置
 */
async function editWebApp(appId, config) {
    const destPath = path.join(USERS_PATH, 'apps', appId);
    if (!fs.existsSync(destPath)) {
        return { success: false, error: 'APP not found' };
    }

    // 校验：仅网页 APP 可编辑（从 .canbox-app 读取 type）
    const pkgPath = path.join(destPath, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        return { success: false, error: 'package.json not found' };
    }
    const oldMeta = readCanboxMeta(destPath);
    if (!oldMeta || oldMeta.type !== 'web') {
        return { success: false, error: 'Only web app can be edited' };
    }
    const oldPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    let stagingDir = null;

    try {
        // 源码渲染到临时 staging 目录，再重新打包为 app.asar（覆盖旧归档）
        const built = buildWebAppSources(appId, config);
        stagingDir = built.stagingDir;

        // .canbox-app（保留原 electron range）
        const webAppConfig = {
            url: config.url,
            isPwa: !!config.isPwa,
            manifestUrl: config.manifestUrl || '',
            themeColor: config.themeColor || '',
            backgroundColor: config.bgColor || '',
            menuBar: config.menuBar !== false,
            width: config.width || 1280,
            height: config.height || 800
        };
        await packAppAsar(stagingDir, path.join(destPath, 'app.asar'));
        writeWebAppOuterFiles(destPath, built.pkgContent, webAppConfig, oldMeta.electron.range, config.logo);

        // 清理旧实现遗留的散落源码文件（旧版本直接写在 apps/{appId}/ 根目录，现已收进 app.asar）
        const originalFs = require('original-fs');
        for (const name of ['main.js', 'tabbar.html', 'preload.js', 'downloads.html', 'fab.html', 'settings.html', 'gear.html']) {
            const loosePath = path.join(destPath, name);
            if (originalFs.existsSync(loosePath)) {
                originalFs.rmSync(loosePath, { force: true });
            }
        }

        // 重新生成 launcher（force=true 强制覆盖）
        // 先删除旧 launcher：name 可能变更，旧文件名与新的不同，不删会残留
        const oldName = oldPkg.displayName || oldPkg.name || appId;
        appLauncher.deleteLauncher(oldName);
        const appInfo = readAppInfo(appId);
        if (appInfo) appLauncher.generateLauncher(appInfo, { force: true });

        console.log('[manager] 编辑网页应用:', appId, config.url);
        return { success: true, appId };
    } catch (e) {
        return { success: false, error: e.message };
    } finally {
        cleanupStaging(stagingDir);
    }
}

ipcMain.handle('manager.webapp.edit', async (_e, appId, config) => {
    return editWebApp(appId, config);
});

/**
 * 升级网页应用外壳（保留配置与数据，仅重新生成外壳）
 *
 * 与"编辑"的区别：不需要用户填写任何配置，全部取自现有 .canbox-app / package.json；
 * 应用数据在独立 userData 目录，重打包 app.asar 不会影响数据，logo.png 也原样保留。
 * @param {string} appId
 * @returns {Promise<{success:boolean, appId?:string, shellVersion?:number, alreadyLatest?:boolean, error?:string}>}
 */
async function upgradeWebAppShell(appId) {
    const destPath = path.join(USERS_PATH, 'apps', appId);
    const meta = readCanboxMeta(destPath);
    if (!meta || meta.type !== 'web') {
        return { success: false, error: 'Only web app shell can be upgraded' };
    }
    const { shellUpgrade } = getShellUpgradeInfo(meta);
    if (!shellUpgrade) {
        return { success: true, appId, shellVersion: Number(meta.shellVersion) || 1, alreadyLatest: true };
    }
    const pkgPath = path.join(destPath, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        return { success: false, error: 'package.json not found' };
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
    const cfg = meta.webApp || {};

    // 复用编辑路径重生成外壳；不传 logo，避免覆盖已有 logo.png
    const result = await editWebApp(appId, {
        url: cfg.url,
        name: pkg.displayName || pkg.name || appId,
        width: cfg.width,
        height: cfg.height,
        menuBar: cfg.menuBar !== false,
        isPwa: !!cfg.isPwa,
        manifestUrl: cfg.manifestUrl || '',
        themeColor: cfg.themeColor || '',
        bgColor: cfg.backgroundColor || ''
    });
    if (!result.success) return result;

    console.log('[manager] 升级网页应用外壳:', appId, shellUpgrade.fromVersion, '->', shellUpgrade.toVersion);
    return { ...result, shellVersion: shellUpgrade.toVersion };
}

ipcMain.handle('manager.webapp.upgradeShell', async (_e, appId) => {
    return upgradeWebAppShell(appId);
});

/**
 * 批量升级所有可升级的网页应用外壳
 *
 * 逐个应用顺序执行（每个都要重打包 asar），单个失败不影响其余应用。
 * @returns {Promise<{success:boolean, upgraded:string[], failed:{appId:string,error:string}[], error?:string}>}
 */
async function upgradeAllWebAppShells() {
    const appsDir = path.join(USERS_PATH, 'apps');
    let appIds = [];
    try {
        appIds = fs.readdirSync(appsDir, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => d.name);
    } catch (e) {
        return { success: false, upgraded: [], failed: [], error: e.message };
    }

    const upgraded = [];
    const failed = [];
    for (const appId of appIds) {
        const meta = readCanboxMeta(path.join(appsDir, appId));
        if (!meta || meta.type !== 'web') continue;
        if (!getShellUpgradeInfo(meta).shellUpgrade) continue;
        const result = await upgradeWebAppShell(appId);
        if (result.success) upgraded.push(appId);
        else failed.push({ appId, error: result.error || 'unknown error' });
    }
    logger.info('[manager] 批量升级网页应用外壳: upgraded=%d failed=%d', upgraded.length, failed.length);
    return { success: true, upgraded, failed };
}

ipcMain.handle('manager.webapp.upgradeAllShells', async () => {
    return upgradeAllWebAppShells();
});

// 当前网页应用外壳模板版本（渲染端用于展示"最新外壳版本"）
ipcMain.handle('manager.webapp.shellVersion', async () => WEBAPP_SHELL_VERSION);

// -- 更新说明（What's New）--
// 由 canbox-core 的 whats-new 服务统一实现（记录 lastSeenVersion + 解析 CHANGELOG），
// manager 只传入自己的 CHANGELOG 路径，避免各 APP 重复实现一套解析逻辑。
// 唯一事实源仍是打包进 manager 的 CHANGELOG.md（Keep a Changelog 格式）。

const APP_UPDATES_RELEASE_NOTES_CACHE = new Map();
const whatsNewService = require(path.join(CORE_PATH, 'lib', 'whats-new'));

ipcMain.handle('manager.whatsNew.get', async () => {
    try {
        return whatsNewService.check({
            version: app.getVersion(),
            changelogPath: path.join(__dirname, 'CHANGELOG.md')
        });
    } catch (e) {
        logger.error('[whatsNew] get failed: %s', e.message);
        return { success: false, error: e.message };
    }
});

ipcMain.handle('manager.whatsNew.ack', async (_e, version) => {
    try {
        return whatsNewService.ack(version);
    } catch (e) {
        logger.error('[whatsNew] ack failed: %s', e.message);
        return { success: false, error: e.message };
    }
});

// 拉取 APP 指定版本的 release 说明（内容更新说明），带内存缓存避免重复请求
ipcMain.handle('manager.apps.getReleaseNotes', async (_e, repoUrl, version) => {
    const key = `${repoUrl}@${version}`;
    if (APP_UPDATES_RELEASE_NOTES_CACHE.has(key)) {
        return { success: true, notes: APP_UPDATES_RELEASE_NOTES_CACHE.get(key) };
    }
    try {
        const notes = await repoProbe.getReleaseNotes(repoUrl, version);
        APP_UPDATES_RELEASE_NOTES_CACHE.set(key, notes);
        return { success: true, notes };
    } catch (e) {
        logger.error('[apps] getReleaseNotes failed for %s: %s', key, e.message);
        return { success: false, notes: '', error: e.message };
    }
});

// -- 仓库管理 --
// 仓库元数据存储在 manager 自己的 store 中（data/canbox-manager/store/repos.json）
// 数据结构：{ repos: { [repoId]: { ...repoInfo } } }

function getReposStore() {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    return store.getStore('canbox-manager', 'repos', path.join(USERS_PATH, 'data'));
}

function getAllRepos() {
    const repos = getReposStore().get('repos') || {};
    // 旧版本误把 description 写入 displayName；读取时纠正为 APP 展示名，等下次 sync 覆盖
    Object.values(repos).forEach(repo => {
        if (repo && repo.displayName && repo.displayName === repo.description) {
            repo.displayName = repo.name;
        }
    });
    return repos;
}

function saveAllRepos(repos) {
    getReposStore().set('repos', repos);
}

// ====== repos 表外置资产（logo / readme）======
// repos.json 只存仓库元数据；logo（二进制）与 readme（文本）外置到 store/ 下的
// repos-logos/ 与 repos-readmes/ 子目录，与 repos 表平级，仅供 repos 表使用。
// repo 对象只保留 logoExt（'png'|'svg'|...|null）与 readmeExt（'md'|null）。
const REPOS_LOGOS_DIR = path.join(USERS_PATH, 'data', 'canbox-manager', 'store', 'repos-logos');
const REPOS_READMES_DIR = path.join(USERS_PATH, 'data', 'canbox-manager', 'store', 'repos-readmes');

function ensureAssetDir(dir) {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
}

function getLogoPath(repoId, ext) {
    return path.join(REPOS_LOGOS_DIR, `${repoId}.${ext || 'png'}`);
}

function getReadmePath(repoId) {
    return path.join(REPOS_READMES_DIR, `${repoId}.md`);
}

// 写入 logo 二进制；先清理同 repoId 的其它扩展名旧文件（logo 扩展名可能变更）
function writeRepoLogo(repoId, buf, ext) {
    ensureAssetDir(REPOS_LOGOS_DIR);
    deleteRepoAsset(REPOS_LOGOS_DIR, repoId);
    fs.writeFileSync(getLogoPath(repoId, ext || 'png'), buf);
}

function writeRepoReadme(repoId, text) {
    ensureAssetDir(REPOS_READMES_DIR);
    fs.writeFileSync(getReadmePath(repoId), text || '', 'utf-8');
}

// 删除目录下属于指定 repoId 的所有文件（logo 扩展名可能变化，故按前缀遍历）
function deleteRepoAsset(dir, repoId) {
    if (!fs.existsSync(dir)) return;
    let entries = [];
    try { entries = fs.readdirSync(dir); } catch (_) { return; }
    const prefix = repoId + '.';
    for (const name of entries) {
        if (!name.startsWith(prefix)) continue;
        try { fs.rmSync(path.join(dir, name), { force: true }); } catch (_) {}
    }
}

function deleteRepoLogo(repoId) {
    deleteRepoAsset(REPOS_LOGOS_DIR, repoId);
}

function deleteRepoReadme(repoId) {
    try { fs.rmSync(getReadmePath(repoId), { force: true }); } catch (_) {}
}

// -- 统一下载追踪表（catalog-repos.json）--
// 三组数据来源（默认组 / 内置仓库源 / 自定义仓库源）的下载动作副产物，
// 以 repoUrl 为公共主键，记录 probe 结果与安装追踪。与 repos.json 平级独立。

function getCatalogReposStore() {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    return store.getStore('canbox-manager', 'catalog-repos', path.join(USERS_PATH, 'data'));
}

function getAllCatalogRepoRecords() {
    return getCatalogReposStore().get('records') || {};
}

function getCatalogRepoRecord(repoUrl) {
    return getAllCatalogRepoRecords()[repoUrl] || null;
}

function saveCatalogRepoRecord(repoUrl, record) {
    const all = getAllCatalogRepoRecords();
    all[repoUrl] = record;
    getCatalogReposStore().set('records', all);
}

/**
 * 检查仓库 APP 是否已安装，返回 installedAppId
 * @param {string} appIdentifier APP 标识（pkg.id || pkg.name，与 idMap 的 key 一致）
 */
function checkInstalled(appIdentifier) {
    const mgrStore = getManagerStore();
    const idMap = mgrStore.get('idMap') || {};
    if (idMap[appIdentifier]) return idMap[appIdentifier];
    return null;
}

/**
 * 读取已安装 APP 的版本号
 * @param {string} installedAppId 安装后的 appId（目录名）
 * @returns {string|null} 版本号，读取失败返回 null
 */
function getInstalledVersion(installedAppId) {
    if (!installedAppId) return null;
    const pkgPath = path.join(USERS_PATH, 'apps', installedAppId, 'package.json');
    if (!fs.existsSync(pkgPath)) {
        logger.warn('[install] getInstalledVersion: package.json not found for appId=%s (%s)', installedAppId, pkgPath);
        return null;
    }
    try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        return pkg.version || null;
    } catch (e) {
        logger.warn('[install] getInstalledVersion: failed to parse package.json for appId=%s: %s', installedAppId, e.message);
        return null;
    }
}

/**
 * 统一下载入口：以 repoUrl 为公共主键，处理三组（默认组/内置仓库源/自定义仓库源）下载。
 * 流程：查追踪表 → 缺 appId/name 则 probe → 判断安装状态 → 下载 → 安装 → 写追踪表 → 生成 launcher
 * 进度事件 manager.repos.installProgress 以 repoUrl 为 key，三组统一。
 *
 * @param {string} repoUrl 仓库 URL（主键，三组公共）
 * @param {object} [options]
 * @param {string} [options.firstDownloadFrom] 'default' | sourceId（首次下载记录来源，仅记录一次）
 * @param {string} [options.latestVersion] 调用方展示的版本（catalog/repo），即安装目标版本；
 *        未提供时才使用 probe 得到的版本
 * @returns {Promise<{success:boolean, appId?:string, isUpdate?:boolean, upToDate?:boolean, error?:string}>}
 */
async function installByRepoUrl(repoUrl, options = {}) {
    if (!repoUrl) return { success: false, error: 'repoUrl 不能为空' };
    const progressKey = repoUrl;
    const startedAt = Date.now();
    appInstallTasks.set(progressKey, { startedAt });
    logger.info('[install] start, repoUrl=%s firstDownloadFrom=%s', repoUrl, options.firstDownloadFrom || '(none)');
    try {
        // 1. 查追踪表
        let record = getCatalogRepoRecord(repoUrl);
        const isFirstDownload = !record;
        logger.info('[install] step1 tracking record: %s', record
            ? `hit appId=${record.appId} version=${record.version} installedAppId=${record.installedAppId || '(none)'} installedVersion=${record.installedVersion || '(none)'}`
            : 'miss');

        // 2. 缺 appId/name，或调用方未提供版本 → probe 补全元数据。
        // Catalog 是版本准绳：调用方声明的 latestVersion 即安装目标版本，
        // probe 不覆盖目标版本。
        const targetVersion = options.latestVersion || null;
        const needProbe = !record || !record.appId || !record.name || !targetVersion;
        if (needProbe) {
            logger.info('[install] step2 probe repo (reason=%s)', !record ? 'no record'
                : (!record.appId ? 'no appId'
                    : (!record.name ? 'no name' : 'no target version')));
            const probed = await repoProbe.probeRepo(repoUrl);
            record = record || { repoUrl };
            record.appId = probed.id;
            record.name = probed.name;
            record.version = targetVersion || probed.version;
            record.lastProbeAt = Date.now();
            // 首次下载记录来源（仅记录一次，后续不覆盖）
            if (isFirstDownload && options.firstDownloadFrom) {
                record.firstDownloadFrom = options.firstDownloadFrom;
            }
            saveCatalogRepoRecord(repoUrl, record);
            logger.info('[install] step2 probe done: id=%s name=%s targetVersion=%s source=%s',
                probed.id, probed.name, record.version, targetVersion ? 'caller' : 'probe');
        } else if (targetVersion && record.version !== targetVersion) {
            // 追踪表缓存与展示版本不一致时，以调用方（Catalog）版本为准，不额外 probe
            logger.info('[install] step2 use caller version: cached=%s target=%s', record.version, targetVersion);
            record.version = targetVersion;
            saveCatalogRepoRecord(repoUrl, record);
        } else {
            logger.info('[install] step2 skip probe (record fresh)');
        }

        // 3. 判断安装状态（复用全局 idMap）
        const existingAppId = record.installedAppId || checkInstalled(record.appId);
        const installedVersion = getInstalledVersion(existingAppId);
        const isUpdate = !!existingAppId && (!installedVersion ||
            updater.compareVersions(record.version, installedVersion) > 0);
        logger.info('[install] step3 state: appId=%s existingAppId=%s installedVersion=%s repoVersion=%s isUpdate=%s installed=%s',
            record.appId, existingAppId || '(none)', installedVersion || '(none)', record.version, isUpdate, !!existingAppId);

        // 本机版本不低于安装目标版本时直接返回，避免重复下载同一版本
        if (existingAppId && installedVersion &&
            updater.compareVersions(record.version, installedVersion) <= 0) {
            record.installedVersion = installedVersion;
            record.toUpdate = false;
            saveCatalogRepoRecord(repoUrl, record);
            logger.info('[install] already up to date, skip download: appId=%s installed=%s target=%s',
                existingAppId, installedVersion, record.version);
            return { success: true, appId: existingAppId, isUpdate: false, upToDate: true };
        }

        // 4. 下载（复用现有逻辑，与原 installRepo 完全相同）
        const releaseLookup = await repoProbe.getReleaseDownloadUrl(
            repoUrl, record.appId || record.name, record.name, record.version
        );
        const downloadUrl = releaseLookup && releaseLookup.downloadUrl;
        if (!downloadUrl) {
            // 区分「API 被限流（稍后重试即可）」与「仓库确实没有该版本资产」，避免误导用户
            const rateLimited = !!releaseLookup && releaseLookup.failure === 'rateLimited';
            logger.error('[install] step4 release asset not found, repoUrl=%s name=%s version=%s reason=%s',
                repoUrl, record.name, record.version, rateLimited ? 'rate-limited' : 'not-found');
            return {
                success: false,
                error: rateLimited
                    ? `${record.name} v${record.version} 的下载地址查询被 GitHub 限流，请稍后重试`
                    : `未找到 ${record.name} v${record.version} 的 release 下载资产，请确认仓库已发布对应版本，或等待数据源同步到新版本`,
                errorCode: rateLimited ? 'repos.releaseRateLimited' : 'repos.releaseAssetNotFound',
                errorParams: { name: record.name, version: record.version }
            };
        }
        const os = require('os');
        const zipPath = path.join(os.tmpdir(), `canbox-install-${Date.now()}.zip`);
        logger.info('[install] step4 downloading: url=%s dest=%s', downloadUrl, zipPath);
        let lastProgress = 0;
        await repoProbe.downloadFile(downloadUrl, zipPath, (progress) => {
            // 节流发送进度（以 repoUrl 为 key，三组统一）
            if (progress - lastProgress >= 10) {
                lastProgress = progress;
                logger.info('[install] download progress=%d%% repoUrl=%s', progress, repoUrl);
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.webContents.send('manager.repos.installProgress', {
                        repoUrl, progress
                    });
                }
            }
        });
        logger.info('[install] step4 download done, elapsed=%dms', Date.now() - startedAt);

        // 5. 安装（复用 importAppFromZip，更新场景复用原 appId 目录）
        const importOptions = existingAppId ? { existingAppId } : {};
        logger.info('[install] step5 import zip: existingAppId=%s', existingAppId || '(new install)');
        const importResult = await importAppFromZip(zipPath, importOptions);
        try { fs.unlinkSync(zipPath); } catch (e) {}

        if (!importResult.success) {
            logger.error('[install] step5 import failed: %s', importResult.error);
            return { success: false, error: importResult.error };
        }
        logger.info('[install] step5 import done: appId=%s', importResult.appId);

        // 6. 更新追踪表
        record.installedAppId = importResult.appId;
        record.installedVersion = getInstalledVersion(importResult.appId);
        record.toUpdate = false;
        record.lastDownloadAt = Date.now();
        saveCatalogRepoRecord(repoUrl, record);
        logger.info('[install] step6 tracking updated: installedAppId=%s installedVersion=%s',
            record.installedAppId, record.installedVersion || '(unknown)');

        // 7. 生成 launcher
        const appInfo = readAppInfo(importResult.appId);
        if (appInfo && !shouldSkipLauncherForApp(importResult.appId)) {
            appLauncher.generateLauncher(appInfo);
            logger.info('[install] step7 launcher generated for appId=%s', importResult.appId);
        }

        logger.info('[install] success, repoUrl=%s appId=%s isUpdate=%s elapsed=%dms',
            repoUrl, importResult.appId, isUpdate, Date.now() - startedAt);
        return { success: true, appId: importResult.appId, isUpdate };
    } catch (e) {
        logger.error('[install] failed, repoUrl=%s error=%s elapsed=%dms', repoUrl, e.message, Date.now() - startedAt);
        return { success: false, error: e.message };
    } finally {
        appInstallTasks.delete(progressKey);
    }
}

/**
 * 按 repoUrl 查追踪表获取安装状态（用于渲染层"已下载/可更新"徽标）
 * @param {string} repoUrl 仓库 URL
 * @param {string} [latestVersion] 仓库最新版本（传入则重新计算 toUpdate，避免追踪表过期）
 */
function getInstallState(repoUrl, latestVersion) {
    const record = getCatalogRepoRecord(repoUrl);
    if (!record || !record.installedAppId) return { installed: false };
    const installedVersion = record.installedVersion || getInstalledVersion(record.installedAppId);
    // Catalog 版本为准绳：只有源版本高于本机版本才算可更新；
    // 本机版本高于源版本（数据源尚未同步到新版本）不算更新。
    const toUpdate = latestVersion
        ? !!installedVersion && updater.compareVersions(latestVersion, installedVersion) > 0
        : !!record.toUpdate;
    return {
        installed: true,
        toUpdate,
        installedVersion,
        installedAppId: record.installedAppId
    };
}

ipcMain.handle('manager.repos.list', async () => {
    try {
        // repos 表只存"用户主动添加的仓库元数据"，安装状态一律由渲染层查 catalog-repos.json 追踪表
        return Object.values(getAllRepos());
    } catch (e) {
        return [];
    }
});

ipcMain.handle('manager.repos.add', async (_e, url) => {
    try {
        // 去重检查：已存在的 URL 直接拒绝，避免发起无意义的 HTTP 请求
        const existing = getAllRepos();
        const normalizedUrl = (url || '').trim().replace(/\.git$/, '').replace(/\/$/, '');
        const existed = Object.values(existing).find(r =>
            (r.url || '').trim().replace(/\.git$/, '').replace(/\/$/, '') === normalizedUrl
        );
        if (existed) {
            return { success: false, error: 'duplicate_url', repo: existed };
        }

        // 探测仓库元数据（含 logo 二进制 + README 文本）
        const probed = await repoProbe.probeRepo(url, { withAssets: true });

        const repoId = `repo_${Date.now()}`;

        // logo / readme 外置为文件，repos.json 只保留扩展名（避免 base64 内联膨胀）
        if (probed.logoBuf && probed.logoExt) {
            writeRepoLogo(repoId, probed.logoBuf, probed.logoExt);
        }
        if (probed.readme) {
            writeRepoReadme(repoId, probed.readme);
        }

        const repo = {
            id: repoId,
            url,
            appId: probed.id,
            name: probed.name,
            displayName: probed.displayName || probed.name,
            version: probed.version,
            description: probed.description,
            author: probed.author,
            logoExt: probed.logoExt || null,
            keywords: probed.keywords,
            platforms: probed.platforms,
            category: probed.category || 'other',
            branch: probed.branch,
            readmeExt: probed.readme ? 'md' : null,
            lastError: null,
            createdAt: Date.now(),
            updatedAt: Date.now()
        };

        const repos = getAllRepos();
        repos[repoId] = repo;
        saveAllRepos(repos);

        return { success: true, repo };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('manager.repos.remove', async (_e, repoId) => {
    try {
        const repos = getAllRepos();
        delete repos[repoId];
        saveAllRepos(repos);
        // 清理外置资产文件（logo / readme）
        deleteRepoLogo(repoId);
        deleteRepoReadme(repoId);
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('manager.repos.sync', async (_e, repoId) => {
    try {
        const repos = getAllRepos();
        const repo = repos[repoId];
        if (!repo) {
            return { success: false, error: '仓库不存在' };
        }

        const probed = await repoProbe.probeRepo(repo.url, { withAssets: true });

        // repos 表只存仓库元数据；安装追踪由 catalog-repos.json 追踪表接管。
        // 同步时若追踪表已有该 repoUrl 的记录，顺带刷新其 version/lastProbeAt（用于已下载徽标对比）
        const existingRecord = getCatalogRepoRecord(repo.url);
        if (existingRecord) {
            existingRecord.version = probed.version;
            existingRecord.lastProbeAt = Date.now();
            saveCatalogRepoRecord(repo.url, existingRecord);
        }

        // logo / readme 外置资产：有则覆盖写，无则清理旧文件（上游可能删了 logo/readme）
        if (probed.logoBuf && probed.logoExt) {
            writeRepoLogo(repoId, probed.logoBuf, probed.logoExt);
        } else {
            deleteRepoLogo(repoId);
        }
        if (probed.readme) {
            writeRepoReadme(repoId, probed.readme);
        } else {
            deleteRepoReadme(repoId);
        }

        const updated = {
            ...repo,
            appId: probed.id,
            name: probed.name,
            displayName: probed.displayName || probed.name,
            version: probed.version,
            description: probed.description,
            author: probed.author,
            logoExt: probed.logoExt || null,
            keywords: probed.keywords,
            platforms: probed.platforms,
            category: probed.category || 'other',
            branch: probed.branch,
            readmeExt: probed.readme ? 'md' : null,
            lastError: null,
            updatedAt: Date.now()
        };
        // 清除迁移期可能残留的旧内联字段
        delete updated.logo;
        delete updated.readme;
        repos[repoId] = updated;
        saveAllRepos(repos);

        return { success: true, repo: repos[repoId] };
    } catch (e) {
        // 记录错误但不删除仓库
        const repos = getAllRepos();
        if (repos[repoId]) {
            repos[repoId].lastError = e.message;
            repos[repoId].updatedAt = Date.now();
            saveAllRepos(repos);
        }
        return { success: false, error: e.message };
    }
});

ipcMain.handle('manager.repos.getReadme', async (_e, repoId) => {
    try {
        const repos = getAllRepos();
        const repo = repos[repoId];
        if (!repo) return { success: false, error: '仓库不存在' };
        // README 渲染所需的平台归一化字段（owner/repo/branch/rawBase/webBase）统一由主进程给出，
        // 渲染层不自行解析平台
        const branch = repo.branch || 'main';
        const ctx = repoProbe.getRepoContext(repo.url, branch) || {};
        const base = { ...ctx, version: repo.version };
        // 兼容迁移期：若仍有内联 readme（旧版可能是 { text, statusCode, networkError } 对象），直接返回
        if (typeof repo.readme === 'string' && repo.readme.length > 0) {
            return { success: true, readme: repo.readme, ...base };
        }
        if (repo.readme && typeof repo.readme.text === 'string' && repo.readme.text.length > 0) {
            return { success: true, readme: repo.readme.text, ...base };
        }
        if (repo.readmeExt) {
            const readmePath = getReadmePath(repoId);
            if (fs.existsSync(readmePath)) {
                const readme = fs.readFileSync(readmePath, 'utf-8');
                return { success: true, readme, ...base };
            }
        }
        return { success: true, readme: '', ...base };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// -- 设置（通过 canbox-core store，黑盒式，appId=canbox-manager 自动路由） --
// manager 设置存到 data/canbox-manager/store/settings.json

ipcMain.handle('manager.settings.get', async (_e, key) => {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    const settingsStore = store.getStore('canbox-manager', 'settings', path.join(USERS_PATH, 'data'));
    return settingsStore.get(key);
});

ipcMain.handle('manager.settings.set', async (_e, key, value) => {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    const settingsStore = store.getStore('canbox-manager', 'settings', path.join(USERS_PATH, 'data'));
    settingsStore.set(key, value);
    return { success: true };
});

ipcMain.handle('manager.settings.getAll', async () => {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    const settingsStore = store.getStore('canbox-manager', 'settings', path.join(USERS_PATH, 'data'));
    // electron-store 的 store 没有直接 getAll，用 size + 遍历
    return settingsStore.store || {};
});

// -- APP 目录（Catalog）--

ipcMain.handle('manager.catalog.listSources', async () => {
    return catalogManager.listSources();
});

ipcMain.handle('manager.catalog.addSource', async (_e, { name, url }) => {
    return catalogManager.addCustomSource(name, url);
});

ipcMain.handle('manager.catalog.removeSource', async (_e, sourceId) => {
    return catalogManager.removeSource(sourceId);
});

ipcMain.handle('manager.catalog.fetch', async (_e, sourceId, options) => {
    try {
        return await catalogManager.fetchCatalog(sourceId, options || {});
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('manager.catalog.getCache', async (_e, sourceId) => {
    const cached = catalogManager.readCachedCatalog(sourceId);
    const meta = cached.meta || catalogManager.readCacheMeta(sourceId);
    return {
        success: true,
        cached: cached.cached,
        apps: cached.apps,
        partialFailed: cached.partialFailed,
        meta
    };
});

ipcMain.handle('manager.catalog.getReadme', async (_e, repoUrl) => {
    try {
        return await catalogManager.getReadme(repoUrl);
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('manager.catalog.getRepoMarkdown', async (_e, repoUrl, filePath, branch) => {
    try {
        return await catalogManager.getRepoMarkdown(repoUrl, filePath, branch);
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// -- 统一下载入口（默认组 / 内置仓库源 / 自定义仓库源 共用）--

ipcMain.handle('manager.catalog.install', async (_e, repoUrl, options) => {
    logger.info('[ipc] manager.catalog.install invoked: repoUrl=%s options=%j', repoUrl, options || {});
    const result = await installByRepoUrl(repoUrl, options || {});
    logger.info('[ipc] manager.catalog.install result: success=%s appId=%s isUpdate=%s error=%s',
        result && result.success, (result && result.appId) || '(none)', (result && result.isUpdate) || false,
        (result && result.error) || '(none)');
    return result;
});

// 单条查询：渲染层按 repoUrl 查安装状态（徽标用）
ipcMain.handle('manager.catalog.getInstallState', async (_e, repoUrl, latestVersion) => {
    return getInstallState(repoUrl, latestVersion);
});

// 批量查询：渲染层一次性获取多卡片的安装状态，避免 N 次 IPC 往返
// 入参：[{ repoUrl, latestVersion? }, ...]，出参：[{ repoUrl, installed, toUpdate, installedVersion? }, ...]
ipcMain.handle('manager.catalog.getInstallStates', async (_e, queries) => {
    if (!Array.isArray(queries)) return [];
    return queries.map(q => {
        const state = getInstallState(q.repoUrl, q.latestVersion);
        return { repoUrl: q.repoUrl, ...state };
    });
});

// -- 数据目录管理（读取/迁移 Users 目录，由 canbox-core env.js 读取 config.json 生效）--

// config.json 直接读写（不依赖 electron-store，避免引入额外依赖）
const CONFIG_FILE = path.join(env.userData, 'config.json');

function readConfig() {
    try {
        if (fs.existsSync(CONFIG_FILE)) {
            return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
        }
    } catch (e) {
        console.error('[manager.data] readConfig failed: {}', e.message);
    }
    return {};
}

function writeConfig(config) {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 4), 'utf-8');
}

// 递归统计目录文件数（用于迁移前后校验）
function countFiles(dir) {
    if (!fs.existsSync(dir)) return 0;
    let count = 0;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            count += countFiles(fullPath);
        } else if (entry.isFile()) {
            count++;
        }
    }
    return count;
}

// 获取当前数据目录信息
ipcMain.handle('manager.data.getPath', async () => {
    const config = readConfig();
    const customDataRoot = config.customDataRoot || null;
    return {
        userData: env.userData,
        usersPath: env.usersPath,
        customDataRoot: customDataRoot,
        isDefault: !customDataRoot
    };
});

// 迁移数据目录（targetPath 为 null 表示重置为默认 userData/Users）
// 流程：校验 → 复制 Users/ → 验证 → 更新 config.json → 删除旧数据
// 任一步骤失败 → 回滚（删新、留旧、不动 config.json）
ipcMain.handle('manager.data.migrate', async (_e, targetPath) => {
    const currentUsersPath = env.usersPath;
    const newUsersBase = targetPath || env.userData;
    const newUsersPath = path.join(newUsersBase, 'Users');

    // 校验：目标与当前相同
    if (path.resolve(currentUsersPath) === path.resolve(newUsersPath)) {
        return { success: false, error: 'Target directory is the same as current' };
    }

    // 校验：目标目录若已存在且非空
    if (fs.existsSync(newUsersPath)) {
        const files = fs.readdirSync(newUsersPath);
        if (files.length > 0) {
            return { success: false, error: 'Target directory exists and is not empty' };
        }
    }

    // 确保目标父目录存在
    fs.mkdirSync(newUsersBase, { recursive: true });

    // 复制前文件数（用于验证）
    const sourceCount = countFiles(currentUsersPath);

    // 复制 Users/ 到新位置
    try {
        fs.cpSync(currentUsersPath, newUsersPath, { recursive: true });
    } catch (e) {
        // 复制失败：清理已复制的部分，保持 config.json 不变
        try { fs.rmSync(newUsersPath, { recursive: true, force: true }); } catch (_) {}
        return { success: false, error: `Copy failed: ${e.message}` };
    }

    // 验证：文件数对比
    const targetCount = countFiles(newUsersPath);
    if (sourceCount !== targetCount) {
        // 验证失败：清理新位置，保留旧数据
        try { fs.rmSync(newUsersPath, { recursive: true, force: true }); } catch (_) {}
        return {
            success: false,
            error: `Verification failed: source ${sourceCount} files, target ${targetCount} files`
        };
    }

    // 验证通过：更新 config.json
    const config = readConfig();
    if (targetPath) {
        config.customDataRoot = targetPath;
    } else {
        delete config.customDataRoot;
    }
    try {
        writeConfig(config);
    } catch (e) {
        // 写 config.json 失败：回滚（删新位置）
        try { fs.rmSync(newUsersPath, { recursive: true, force: true }); } catch (_) {}
        return { success: false, error: `Failed to update config: ${e.message}` };
    }

    // config.json 已更新：删除旧位置 Users/ 目录
    // 失败不影响功能（下次启动已指向新位置），仅记录日志
    try {
        fs.rmSync(currentUsersPath, { recursive: true, force: true });
    } catch (e) {
        console.error('[manager.data] Failed to cleanup old directory: {}', e.message);
    }

    return { success: true, newUsersPath };
});

// -- 文件任务 --
const fileTasks = new Map();

ipcMain.handle('manager.fileTask.create', async (_e, task) => {
    const taskId = `task_${Date.now()}`;
    fileTasks.set(taskId, { id: taskId, ...task, progress: 0, status: 'pending' });
    return { success: true, taskId };
});

ipcMain.handle('manager.fileTask.cancel', async (_e, taskId) => {
    const task = fileTasks.get(taskId);
    if (task) {
        task.status = 'cancelled';
        fileTasks.set(taskId, task);
    }
    return { success: true };
});

ipcMain.handle('manager.fileTask.list', async () => {
    const tasks = [];
    for (const [id, task] of fileTasks) {
        tasks.push({ id, ...task });
    }
    return tasks;
});

// -- 缩放 --
ipcMain.handle('manager.zoom.get', async () => {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    const settingsStore = store.getStore('canbox-manager', 'settings', path.join(USERS_PATH, 'data'));
    return { success: true, factor: settingsStore.get('zoomFactor') || 1.0 };
});

ipcMain.handle('manager.zoom.set', async (_e, factor) => {
    const clamped = Math.max(0.5, Math.min(2.0, Math.round(factor * 10) / 10));
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    const settingsStore = store.getStore('canbox-manager', 'settings', path.join(USERS_PATH, 'data'));
    settingsStore.set('zoomFactor', clamped);

    BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) {
            win.webContents.setZoomFactor(clamped);
            win.webContents.send('manager:zoomChanged', clamped);
        }
    });
    return { success: true, factor: clamped };
});

ipcMain.handle('manager.zoom.reset', async () => {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    const settingsStore = store.getStore('canbox-manager', 'settings', path.join(USERS_PATH, 'data'));
    settingsStore.set('zoomFactor', 1.0);

    BrowserWindow.getAllWindows().forEach(win => {
        if (!win.isDestroyed()) {
            win.webContents.setZoomFactor(1.0);
            win.webContents.send('manager:zoomChanged', 1.0);
        }
    });
    return { success: true, factor: 1.0 };
});

// ====== Electron 版本管理 ======
// 扫描 builtin（程序目录）和 downloaded（用户数据目录）的 electron 版本，
// 支持在线下载白名单中的版本到 userData/runtime/

const { ALLOWED_ELECTRON, scanBuiltinVersions, readDownloadedRegistry, getRegistryPath, getPlatformKey, getDownloadUrls, probeDownloadMirrors } =
    require(path.join(CORE_PATH, 'lib', 'electron-selector'));

// builtin electron 所在目录（CORE_PATH 的上级 = CANBOX_HOME）
const CANBOX_HOME = path.dirname(CORE_PATH);
// 用户下载 electron 的存放目录
const RUNTIME_DIR = path.join(env.userData, 'runtime');

// 下载进度回调表（taskId → onProgress），供 cancel 用
const electronDownloadTasks = new Map();

// APP 仓库安装任务状态表（repoId → { appId, startedAt }），供并发冲突检测用
const appInstallTasks = new Map();

/**
 * 递归解压 zip 到目标目录
 */
function extractZipToDir(zipPath, destDir) {
    const zip = new AdmZip(zipPath);
    zip.extractAllTo(destDir, true);
}

/**
 * 下载文件到本地（支持进度回调、取消）
 * @param {string} url 下载 URL
 * @param {string} destPath 目标文件路径
 * @param {(progress:number)=>void} onProgress 进度回调（0-100）
 * @param {AbortController} controller 取消控制器
 */
async function downloadFileWithProgress(url, destPath, onProgress, controller) {
    const axios = require('axios');
    let res;
    try {
        res = await axios({
            method: 'get',
            url,
            responseType: 'stream',
            timeout: 60000,
            signal: controller.signal,
            headers: { 'User-Agent': 'Canbox-Manager/' + (require('./package.json').version || '0.0.0') }
        });
    } catch (e) {
        // 区分错误类型，给出明确提示
        if (controller.signal.aborted) {
            throw new Error('下载已取消');
        }
        if (e.code === 'ECONNABORTED' || /timeout/i.test(e.message || '')) {
            throw new Error(`连接超时：无法在 60 秒内建立到 ${url} 的连接，请检查网络后重试`);
        }
        if (e.code === 'ENOTFOUND' || e.code === 'EAI_AGAIN') {
            throw new Error(`域名解析失败：无法解析下载地址，请检查网络连接`);
        }
        if (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET') {
            throw new Error(`连接被拒绝或重置：${e.code}，请稍后重试`);
        }
        if (e.response) {
            throw new Error(`服务器返回错误：HTTP ${e.response.status} ${e.response.statusText || ''}`);
        }
        throw new Error(`下载失败：${e.message || e.code || '未知错误'}`);
    }
    const total = parseInt(res.headers['content-length'] || '0', 10);
    let received = 0;
    const stream = require('stream');
    const writer = fs.createWriteStream(destPath);
    res.data.on('data', (chunk) => {
        received += chunk.length;
        if (onProgress && total > 0) {
            onProgress(Math.floor((received / total) * 100));
        }
    });
    try {
        await new Promise((resolve, reject) => {
            stream.pipeline(res.data, writer, (err) => err ? reject(err) : resolve());
        });
    } catch (e) {
        if (controller.signal.aborted) {
            throw new Error('下载已取消');
        }
        throw new Error(`下载写入失败：${e.message || e.code || '未知错误'}`);
    }
}

// 列出白名单中所有允许的 electron 版本（含是否已安装状态）
ipcMain.handle('manager.electron.listAllowed', async () => {
    const builtin = scanBuiltinVersions(CANBOX_HOME);
    const downloaded = readDownloadedRegistry(env.userData);
    console.log('[main] listAllowed 注册表内容:', JSON.stringify(downloaded));
    const installedVersions = new Set(builtin.map(v => v.version));
    Object.values(downloaded.installedVersions || {}).forEach(v => {
        if (v.electron) installedVersions.add(v.electron);
    });
    const platformKey = getPlatformKey();
    const list = Object.keys(ALLOWED_ELECTRON).map(ver => ({
        version: ver,
        installed: installedVersions.has(ver),
        source: builtin.find(v => v.version === ver) ? 'builtin' :
                (downloaded.installedVersions && Object.values(downloaded.installedVersions).find(v => v.electron === ver) ? 'downloaded' : null),
        supported: !!(getDownloadUrls(ver, platformKey) && getDownloadUrls(ver, platformKey).length > 0)
    }));
    console.log('[main] listAllowed 返回:', JSON.stringify(list.map(v => `${v.version}=${v.source}`)));
    list.sort((a, b) => {
        const va = a.version.split('.').map(Number);
        const vb = b.version.split('.').map(Number);
        for (let i = 0; i < 3; i++) {
            if (va[i] !== vb[i]) return vb[i] - va[i];
        }
        return 0;
    });
    return { success: true, versions: list };
});

// 列出已下载的 electron 版本（仅 downloaded，不含 builtin）
ipcMain.handle('manager.electron.listDownloaded', async () => {
    const registry = readDownloadedRegistry(env.userData);
    const list = Object.entries(registry.installedVersions || {}).map(([id, info]) => ({
        id,
        version: info.electron,
        path: info.path,
        installedAt: info.installedAt
    }));
    return { success: true, versions: list };
});

// 下载并安装指定 electron 版本（支持多镜像源测速选择）
ipcMain.handle('manager.electron.download', async (_e, version) => {
    const entry = ALLOWED_ELECTRON[version];
    if (!entry) return { success: false, error: `版本 ${version} 不在白名单中` };
    const platformKey = getPlatformKey();

    // 获取所有候选下载 URL（各镜像源）
    const urls = getDownloadUrls(version, platformKey);
    if (!urls || urls.length === 0) return { success: false, error: `版本 ${version} 不支持当前平台 ${platformKey}` };

    // 目标目录：userData/runtime/electron-{version}/
    const targetDir = path.join(RUNTIME_DIR, `electron-${version}`);
    if (fs.existsSync(targetDir)) {
        return { success: false, error: `版本 ${version} 已安装` };
    }

    const os = require('os');
    const tmpZip = path.join(os.tmpdir(), `canbox-electron-${version}-${Date.now()}.zip`);
    const controller = new AbortController();
    const taskId = `ed_${Date.now()}`;
    electronDownloadTasks.set(taskId, controller);

    try {
        // 1. 测速选择最优镜像源
        console.log('[main] download: probing mirrors for electron v%s', version);
        const mirrors = await probeDownloadMirrors(version, platformKey, 3000);
        const candidates = mirrors.length > 0
            ? mirrors.map(m => ({ name: m.name, url: m.url }))
            : urls;
        console.log('[main] download: selected candidates:', candidates.map(c => c.name));

        // 2. 逐个尝试下载，直到成功
        let lastErr;
        for (const candidate of candidates) {
            try {
                console.log('[main] download: trying %s: %s', candidate.name, candidate.url);
                await downloadFileWithProgress(candidate.url, tmpZip, (progress) => {
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.webContents.send('manager.electron.downloadProgress', { version, progress });
                    }
                }, controller);
                console.log('[main] download: success via %s', candidate.name);
                break;
            } catch (e) {
                lastErr = e;
                try { if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip); } catch (_) {}
                console.log('[main] download: %s failed: %s', candidate.name, e.message);
            }
        }

        if (lastErr && !fs.existsSync(tmpZip)) {
            throw lastErr;
        }
        electronDownloadTasks.delete(taskId);

        // zip 下载完成，进入解压安装阶段：通知前端 progress=100，
        // 前端据此切换为"解压安装中…"提示（installing 状态）
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('manager.electron.downloadProgress', { version, progress: 100 });
        }

        // 2. 解压到目标目录
        const prevNoAsar = process.noAsar;
        process.noAsar = true;
        try {
            fs.mkdirSync(targetDir, { recursive: true });
            extractZipToDir(tmpZip, targetDir);
        } catch (e) {
            throw new Error(`解压失败：${e.message || e.code || '未知错误'}（下载文件可能已损坏，请重试）`);
        } finally {
            process.noAsar = prevNoAsar;
        }

        // 3. 给 electron 二进制加执行权限（非 Windows）
        if (process.platform !== 'win32') {
            const electronBin = path.join(targetDir, 'electron');
            if (fs.existsSync(electronBin)) {
                fs.chmodSync(electronBin, 0o755);
            }
        }

        // 3b. Windows: 自签新下载的 electron.exe (绕过 WDCI 慢启动)
        // manager 下载的 electron 在 {userData}/runtime/ 下, 不在 CANBOX_HOME 里,
        // NSIS 安装时的 post-sign.ps1 扫不到这里, 必须在下载后立即补签。
        if (process.platform === 'win32') {
            try {
                const signScript = path.join(CANBOX_HOME, 'scripts', 'post-sign.ps1');
                if (fs.existsSync(signScript)) {
                    const markerFile = path.join(CANBOX_HOME, '.canbox-signed');
                    if (fs.existsSync(markerFile)) fs.unlinkSync(markerFile);

                    const ps = require('child_process');
                    ps.spawn('powershell.exe', [
                        '-NoProfile',
                        '-ExecutionPolicy', 'Bypass',
                        '-File', signScript,
                        '-InstallDir', CANBOX_HOME,
                        '-ExtraPaths', targetDir
                    ], {
                        windowsHide: true,
                        stdio: 'ignore'
                    }).on('error', (err) => {
                        console.warn('[manager] auto-sign failed (non-fatal):', err.message);
                    });
                    console.log('[manager] spawned auto-sign for', targetDir);
                }
            } catch (e) {
                console.warn('[manager] auto-sign setup failed (non-fatal):', e.message);
            }
        }

        // 4. 写入注册表
        const registryPath = getRegistryPath(env.userData);
        console.log('[main] download 写注册表前, 路径:', registryPath);
        fs.mkdirSync(path.dirname(registryPath), { recursive: true });
        const registry = readDownloadedRegistry(env.userData);
        registry.installedVersions = registry.installedVersions || {};
        registry.installedVersions[`electron-${version}`] = {
            path: `electron-${version}`,
            electron: version,
            source: 'downloaded',
            installedAt: Date.now()
        };
        fs.writeFileSync(registryPath, JSON.stringify(registry, null, 4), 'utf-8');
        console.log('[main] download 写注册表后, 注册表内容:', JSON.stringify(registry));

        // 下载完成后：为依赖此 electron 版本且尚未生成 launcher 的 APP 补生成 launcher
        try {
            regenerateLaunchersForElectronVersion(version);
        } catch (e) {
            console.warn('[manager] 补生成 launcher 失败:', e.message);
        }

        console.log('[main] download 完成, 返回 success, version:', version);
        return { success: true, version, path: targetDir };
    } catch (e) {
        // 失败时清理半成品目录
        try { if (fs.existsSync(targetDir)) fs.rmSync(targetDir, { recursive: true, force: true }); } catch (_) {}
        return { success: false, error: e.message };
    } finally {
        try { if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip); } catch (_) {}
        electronDownloadTasks.delete(taskId);
    }
});

// 取消下载
ipcMain.handle('manager.electron.cancelDownload', async (_e, version) => {
    for (const [taskId, controller] of electronDownloadTasks.entries()) {
        controller.abort();
        electronDownloadTasks.delete(taskId);
    }
    return { success: true };
});

// 删除已下载的 electron 版本（不允许删除 builtin）
ipcMain.handle('manager.electron.delete', async (_e, version) => {
    const registry = readDownloadedRegistry(env.userData);
    const entries = Object.entries(registry.installedVersions || {});
    const entry = entries.find(([id, info]) => info.electron === version);
    if (!entry) {
        return { success: false, error: `版本 ${version} 未安装或为 builtin，无法删除` };
    }
    const [id, info] = entry;
    const targetDir = path.join(RUNTIME_DIR, info.path);
    try {
        // 删除 electron 目录前：先清理依赖此版本的 APP launcher（此时 resolveElectron 仍能选中该版本）
        try {
            removeLaunchersForElectronVersion(version);
        } catch (e) {
            console.warn('[manager] 删除 electron 前清理 launcher 失败:', e.message);
        }
        if (fs.existsSync(targetDir)) {
            fs.rmSync(targetDir, { recursive: true, force: true });
        }
        delete registry.installedVersions[id];
        fs.writeFileSync(getRegistryPath(env.userData), JSON.stringify(registry, null, 4), 'utf-8');
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// ====== 自动更新 ======

ipcMain.handle('manager.update.check', async () => {
    try {
        return await updater.checkUpdate();
    } catch (e) {
        return { hasUpdate: false, error: e.message };
    }
});

ipcMain.handle('manager.update.download', async (_e, downloadUrl) => {
    try {
        const installerPath = await updater.downloadInstaller(downloadUrl, (progress) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('manager.update.downloadProgress', { progress });
            }
        });
        return { success: true, installerPath };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

ipcMain.handle('manager.update.install', async (_e, installerPath) => {
    // 防御性检查：即使前端已确认，这里也兜底，避免并发任务被强制中断
    if (electronDownloadTasks.size > 0 || appInstallTasks.size > 0) {
        return {
            success: false,
            error: 'TASKS_RUNNING',
            code: 'TASKS_RUNNING',
            runningTasks: {
                electron: electronDownloadTasks.size,
                app: appInstallTasks.size
            }
        };
    }
    try {
        updater.runInstallerAndQuit(installerPath);
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
});

// 查询当前进行中的任务（供升级流程做并发冲突检测）
ipcMain.handle('manager.tasks.listRunning', async () => {
    const tasks = [];
    for (const [taskId] of electronDownloadTasks.entries()) {
        tasks.push({ type: 'electron_download', taskId });
    }
    for (const [repoId, info] of appInstallTasks.entries()) {
        tasks.push({ type: 'app_install', repoId, startedAt: info.startedAt });
    }
    return { success: true, tasks };
});

ipcMain.handle('manager.dialog.showOpenDialog', async (_e, options) => {
    return dialog.showOpenDialog(BrowserWindow.getFocusedWindow(), options);
});

ipcMain.handle('manager.shell.openUrl', async (_e, url) => {
    return shell.openExternal(url);
});

// ====== 窗口创建 ======

// 获取窗口状态 store（按 appId 物理隔离，黑盒式）
function getWinStateStore() {
    const store = require(path.join(CORE_PATH, 'lib', 'store'));
    return store.getStore('canbox-manager', 'winState', path.join(USERS_PATH, 'data'));
}

// 保存窗口状态（含位置、大小、最大化、全屏）
// 节流 300ms，避免 resize/move 高频写盘
let winStateSaveTimer = null;
function saveWindowState() {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (winStateSaveTimer) clearTimeout(winStateSaveTimer);
    winStateSaveTimer = setTimeout(() => {
        try {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const store = getWinStateStore();
            // 最大化或全屏时只存状态，不存 bounds（否则会把巨大化的尺寸当默认值）
            const isMaximized = mainWindow.isMaximized();
            const isFullScreen = mainWindow.isFullScreen();
            const bounds = (isMaximized || isFullScreen) ? null : mainWindow.getBounds();
            store.set('state', {
                bounds,
                isMaximized,
                isFullScreen
            });
        } catch (e) {
            // 忽略保存失败
        }
    }, 300);
}

// 读取并校验上次窗口状态（多显示器边界校验，窗口在屏幕外则丢弃 x/y）
function loadWindowState() {
    const { screen } = require('electron');
    const store = getWinStateStore();
    const state = store.get('state');
    if (!state) return null;

    if (state.isMaximized || state.isFullScreen || !state.bounds) {
        return { isMaximized: !!state.isMaximized, isFullScreen: !!state.isFullScreen };
    }

    // 校验 bounds 是否在某个显示器可视范围内
    const bounds = state.bounds;
    const display = screen.getDisplayMatching(bounds);
    const visibleArea = display.workArea;
    const isVisible =
        bounds.x + bounds.width > visibleArea.x &&
        bounds.x < visibleArea.x + visibleArea.width &&
        bounds.y + bounds.height > visibleArea.y &&
        bounds.y < visibleArea.y + visibleArea.height;

    if (!isVisible) {
        // 窗口在屏幕外（如副屏已拔除），丢弃位置只保留尺寸
        return { width: bounds.width, height: bounds.height };
    }

    return {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        isMaximized: false,
        isFullScreen: false
    };
}

function createWindow() {
    console.time('[startup] BrowserWindow 创建');

    // 恢复上次窗口状态
    const saved = loadWindowState();
    const defaultWidth = 960;
    const defaultHeight = 680;

    mainWindow = new BrowserWindow({
        width: (saved && saved.width) || defaultWidth,
        height: (saved && saved.height) || defaultHeight,
        x: (saved && saved.x !== undefined) ? saved.x : undefined,
        y: (saved && saved.y !== undefined) ? saved.y : undefined,
        minWidth: 800,
        minHeight: 600,
        title: 'Canbox Manager',
        show: false,
        icon: path.join(__dirname, 'logo.png'),
        backgroundColor: '#f7f8fa',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            spellcheck: false
        }
    });

    console.timeEnd('[startup] BrowserWindow 创建');

    // 退出可靠性：每次建窗重置前端就绪标志，并跟踪前端不可用场景
    rendererExitReady = false;
    forceClose = false;
    mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) rendererExitReady = false;
    });
    mainWindow.webContents.on('did-fail-load', (_event, _code, _desc, _url, isMainFrame) => {
        if (isMainFrame) rendererExitReady = false;
    });
    mainWindow.webContents.on('render-process-gone', () => {
        rendererExitReady = false;
    });

    const isDev = process.env.NODE_ENV === 'development';
    console.log(`[startup] 模式: ${isDev ? '开发 (loadURL)' : '生产 (loadFile)'}`);

    if (isDev) {
        mainWindow.loadURL('http://localhost:5101');
        mainWindow.webContents.openDevTools({ mode: 'detach' });
    } else {
        mainWindow.loadFile(path.join(__dirname, 'build', 'index.html'));
    }

    // 恢复最大化 / 全屏状态（需在窗口 show 之后才生效）
    if (saved && saved.isMaximized) {
        mainWindow.maximize();
    } else if (saved && saved.isFullScreen) {
        mainWindow.setFullScreen(true);
    }

    // 监听窗口状态变化，节流持久化（resize/move/close 都会触发）
    mainWindow.on('resize', saveWindowState);
    mainWindow.on('move', saveWindowState);
    mainWindow.on('maximize', saveWindowState);
    mainWindow.on('unmaximize', saveWindowState);
    mainWindow.on('enter-full-screen', saveWindowState);
    mainWindow.on('leave-full-screen', saveWindowState);
    mainWindow.on('close', (event) => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        saveWindowState();
        if (forceClose) return;
        if (!rendererExitReady || mainWindow.webContents.isCrashed()) {
            forceClose = true;
            return;
        }
        event.preventDefault();
        mainWindow.webContents.send('manager.requestClose');
    });

    // 应用保存的缩放比例（dom-ready 后设置，避免闪烁）
    mainWindow.webContents.on('dom-ready', () => {
        try {
            const store = require(path.join(CORE_PATH, 'lib', 'store'));
            const settingsStore = store.getStore('canbox-manager', 'settings', path.join(USERS_PATH, 'data'));
            const zoomFactor = settingsStore.get('zoomFactor') || 1.0;
            if (zoomFactor !== 1.0) {
                mainWindow.webContents.setZoomFactor(zoomFactor);
                console.log(`[startup] Applied zoom factor: ${zoomFactor}`);
            }
        } catch (e) {
            // 忽略
        }
    });
}

// 退出可靠性：前端注册关闭监听后声明就绪
ipcMain.on('manager.closeHandlerReady', (event) => {
    if (mainWindow && event.sender === mainWindow.webContents) rendererExitReady = true;
});

// 前端确认关闭后调用：置位放行标志，再走统一 close 流程
ipcMain.handle('manager.performClose', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
        return { ok: false };
    }
    forceClose = true;
    mainWindow.close();
    return { ok: true };
});

/**
 * Vue 挂载完成后通过 IPC 通知主进程显示窗口
 */
ipcMain.handle('manager.appReady', () => {
    if (mainWindow && !mainWindow.isVisible()) {
        console.timeEnd('[startup] ready-to-show (Vue 挂载后首次渲染)');
        console.timeEnd('[startup] main.js 模块加载到 window-ready 总耗时');
        mainWindow.show();
    }
});

console.time('[startup] 等待 app.whenReady');

// 正常启动 manager 窗口
app.whenReady().then(() => {
    console.timeEnd('[startup] 等待 app.whenReady');
    Menu.setApplicationMenu(null);

    // 注册 canbox-repo-logo 协议处理器：渲染端 <img src="canbox-repo-logo://local/{repoId}.{ext}">
    // 直接从 store/repos-logos/ 读取二进制，不经 base64，不进 repos.json。
    protocol.handle('canbox-repo-logo', (request) => {
        let url;
        try { url = new URL(request.url); } catch (_) {
            return new Response('Bad URL', { status: 400 });
        }
        const fileName = (url.pathname || '').replace(/^\/+/, '');
        const dotIdx = fileName.lastIndexOf('.');
        if (dotIdx <= 0) return new Response('Not Found', { status: 404 });
        const repoId = fileName.slice(0, dotIdx);
        const ext = fileName.slice(dotIdx + 1).toLowerCase();
        // 安全校验：repoId 字符集白名单（防路径穿越），且必须存在于 repos 表、logoExt 一致
        if (!/^[a-zA-Z0-9_-]+$/.test(repoId)) return new Response('Not Found', { status: 404 });
        const repo = getAllRepos()[repoId];
        if (!repo || !repo.logoExt || repo.logoExt.toLowerCase() !== ext) {
            return new Response('Not Found', { status: 404 });
        }
        const filePath = getLogoPath(repoId, repo.logoExt);
        if (!fs.existsSync(filePath)) return new Response('Not Found', { status: 404 });
        try {
            const buf = fs.readFileSync(filePath);
            const mime = ext === 'svg' ? 'image/svg+xml' : (ext === 'png' ? 'image/png' : 'image/jpeg');
            return new Response(buf, {
                status: 200,
                headers: { 'Content-Type': mime, 'Cache-Control': 'no-cache' }
            });
        } catch (e) {
            return new Response('Read error', { status: 500 });
        }
    });

    // 生产模式下生成 manager 自身 launcher（已存在则跳过）
    appLauncher.generateManagerLauncher();
    createWindow();
    // 启动 10s 后后台检查更新（不阻塞启动）
    setTimeout(() => {
        updater.checkUpdate().then(result => {
            if (result.hasUpdate && mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('manager.update.available', result);
            }
        }).catch(() => {});
    }, 10000);

    // 启动 30s 后后台检查 APP 更新（不阻塞启动）
    setTimeout(() => {
        logger.info('[startup] background APP update check triggered');
        checkAllAppUpdates().then(result => {
            const count = (result && result.updates && result.updates.length) || 0;
            logger.info('[startup] background APP update check done, updates=%d', count);
            if (result.success && result.updates.length > 0 && mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('manager.apps.updatesAvailable', result.updates);
            }
        }).catch((e) => {
            logger.error('[startup] background APP update check failed: %s', e && e.message);
        });
    }, 30000);

    // 启动 30s 后后台预热内置 Catalog 源，并按 nextRefresh 定期刷新（不阻塞启动、失败静默）
    // tick 只读本地 meta；真正的网络检查由 nextRefresh 控制（10 分钟级，条件请求）
    const CATALOG_REFRESH_CHECK_INTERVAL = 5 * 60 * 1000;

    function refreshDueCatalogs() {
        try {
            for (const source of catalogManager.listSources()) {
                const meta = catalogManager.readCacheMeta(source.id);
                // 无缓存元信息，或已到 nextRefresh 时间点，才触发刷新；
                // 拉取失败时不会写入新 meta，nextRefresh 仍为过去时间，下一轮会自动重试
                // 兼容旧版本写入的 24 小时周期：跨度明显偏大时立即刷新一次，把 meta 改写为新周期
                const span = meta && meta.lastRefresh && meta.nextRefresh
                    ? Date.parse(meta.nextRefresh) - Date.parse(meta.lastRefresh)
                    : Infinity;
                const legacyLongInterval = span > 60 * 60 * 1000;
                const due = legacyLongInterval || !meta || !meta.nextRefresh || Date.now() >= Date.parse(meta.nextRefresh);
                if (!due) continue;
                catalogManager.fetchCatalog(source.id, { force: false })
                    .then(result => {
                        if (!result || !result.success) return;
                        // catalog 未变化（304）时不打扰渲染层
                        if (!result.catalogUnchanged && mainWindow && !mainWindow.isDestroyed()) {
                            mainWindow.webContents.send('manager.catalog.updated', { sourceId: source.id });
                        }
                        // 目录有新内容时，立即复查已安装应用是否有更新
                        if (!result.catalogUnchanged) {
                            checkAllAppUpdates().then(r => {
                                const count = (r && r.updates && r.updates.length) || 0;
                                if (count > 0 && mainWindow && !mainWindow.isDestroyed()) {
                                    mainWindow.webContents.send('manager.apps.updatesAvailable', r.updates);
                                }
                            }).catch(() => {});
                        }
                    })
                    .catch(() => {});
            }
        } catch (e) {
            // 静默忽略
        }
    }

    setTimeout(refreshDueCatalogs, 30000);
    setInterval(refreshDueCatalogs, CATALOG_REFRESH_CHECK_INTERVAL);
});

app.on('window-all-closed', () => {
    app.quit();
});

app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
    }
});

// ====== 辅助函数 ======

function copyDirSync(src, dest) {
    const originalFs = require('original-fs');
    if (!originalFs.existsSync(dest)) {
        originalFs.mkdirSync(dest, { recursive: true });
    }
    const entries = originalFs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
        const srcPath = path.join(src, entry.name);
        const destPath = path.join(dest, entry.name);
        if (entry.isDirectory()) {
            copyDirSync(srcPath, destPath);
        } else {
            // 用 original-fs 复制，避免 Electron asar 补丁干扰 .asar 文件
            originalFs.copyFileSync(srcPath, destPath);
        }
    }
}