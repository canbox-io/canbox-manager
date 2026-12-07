/**
 * canbox-manager — Preload 脚本
 *
 * 通过 contextBridge 暴露 canbox-core API 给渲染进程。
 * 同时注册 manager 专用 IPC 通道。
 *
 * canbox-core API 签名（黑盒式，APP 不传 appId，由 core 自动路由）：
 *   store: get(name, key) / set(name, key, value) / delete(name, key) / clear(name)
 *   db: put(doc) / get(docId) / allDocs(options) / bulkDocs(docs) / remove(doc) / find(query) / createIndex(index)
 *   misc: hello / getUserData / getCoreVersion / getCorePath / getPlatformInfo
 *
 * 说明：dialog / window / shortcut / sudo / shell 等能力 canbox-core 不再提供，
 * manager 作为普通 APP 在自身 main.js 注册所需 IPC（见 manager.* 通道）。
 */

const { contextBridge, ipcRenderer } = require('electron');

const api = {
    // === canbox-core 公共服务（仅数据隔离与环境信息）===
    store: {
        get: (name, key) => ipcRenderer.invoke('canbox.store.get', name, key),
        set: (name, key, value) => ipcRenderer.invoke('canbox.store.set', name, key, value),
        delete: (name, key) => ipcRenderer.invoke('canbox.store.delete', name, key),
        clear: (name) => ipcRenderer.invoke('canbox.store.clear', name)
    },
    db: {
        put: (doc) => ipcRenderer.invoke('canbox.db.put', doc),
        get: (docId) => ipcRenderer.invoke('canbox.db.get', docId),
        allDocs: (options) => ipcRenderer.invoke('canbox.db.allDocs', options),
        bulkDocs: (docs) => ipcRenderer.invoke('canbox.db.bulkDocs', docs),
        remove: (doc) => ipcRenderer.invoke('canbox.db.remove', doc),
        find: (query) => ipcRenderer.invoke('canbox.db.find', query),
        createIndex: (index) => ipcRenderer.invoke('canbox.db.createIndex', index)
    },
    misc: {
        hello: () => ipcRenderer.invoke('canbox.misc.hello'),
        getUserData: () => ipcRenderer.invoke('canbox.misc.getUserData'),
        getCoreVersion: () => ipcRenderer.invoke('canbox.misc.getCoreVersion'),
        getCorePath: () => ipcRenderer.invoke('canbox.misc.getCorePath'),
        getPlatformInfo: () => ipcRenderer.invoke('canbox.misc.getPlatformInfo')
    },

    // === Manager 专用 API ===
    manager: {
        // APP 管理
        appsList: () => ipcRenderer.invoke('manager.apps.list'),
        appsImport: (appPath) => ipcRenderer.invoke('manager.apps.import', appPath),
        appsRemove: (appId) => ipcRenderer.invoke('manager.apps.remove', appId),
        appsLaunch: (appId) => ipcRenderer.invoke('manager.apps.launch', appId),
        appsIsRunning: (appId) => ipcRenderer.invoke('manager.apps.isRunning', appId),
        appsKillRunning: (appId) => ipcRenderer.invoke('manager.apps.killRunning', appId),
        appsClearData: (appId) => ipcRenderer.invoke('manager.apps.clearData', appId),
        appsRepairLauncher: (appId) => ipcRenderer.invoke('manager.apps.repairLauncher', appId),
        appsCheckUpdates: () => ipcRenderer.invoke('manager.apps.checkUpdates'),
        appsGetReleaseNotes: (repoUrl, version) => ipcRenderer.invoke('manager.apps.getReleaseNotes', repoUrl, version),
        onAppsUpdatesAvailable: (callback) => {
            const handler = (_e, updates) => callback(updates);
            ipcRenderer.on('manager.apps.updatesAvailable', handler);
            return () => ipcRenderer.removeListener('manager.apps.updatesAvailable', handler);
        },

        // 网页应用管理
        webappFetchManifest: (url) => ipcRenderer.invoke('manager.webapp.fetchManifest', url),
        webappCreate: (config) => ipcRenderer.invoke('manager.webapp.create', config),
        webappEdit: (appId, config) => ipcRenderer.invoke('manager.webapp.edit', appId, config),
        webappUpgradeShell: (appId) => ipcRenderer.invoke('manager.webapp.upgradeShell', appId),
        webappUpgradeAllShells: () => ipcRenderer.invoke('manager.webapp.upgradeAllShells'),
        webappShellVersion: () => ipcRenderer.invoke('manager.webapp.shellVersion'),

        // 更新说明（What's New）
        whatsNewGet: () => ipcRenderer.invoke('manager.whatsNew.get'),
        whatsNewAck: (version) => ipcRenderer.invoke('manager.whatsNew.ack', version),

        // 仓库管理
        reposList: () => ipcRenderer.invoke('manager.repos.list'),
        reposAdd: (url) => ipcRenderer.invoke('manager.repos.add', url),
        reposRemove: (repoId) => ipcRenderer.invoke('manager.repos.remove', repoId),
        reposSync: (repoId) => ipcRenderer.invoke('manager.repos.sync', repoId),
        reposGetReadme: (repoId) => ipcRenderer.invoke('manager.repos.getReadme', repoId),
        onInstallProgress: (callback) => {
            const handler = (_e, data) => callback(data);
            ipcRenderer.on('manager.repos.installProgress', handler);
            return () => ipcRenderer.removeListener('manager.repos.installProgress', handler);
        },

        // 设置
        settingsGet: (key) => ipcRenderer.invoke('manager.settings.get', key),
        settingsSet: (key, value) => ipcRenderer.invoke('manager.settings.set', key, value),
        settingsGetAll: () => ipcRenderer.invoke('manager.settings.getAll'),

        // APP 目录（Catalog）
        catalogListSources: () => ipcRenderer.invoke('manager.catalog.listSources'),
        catalogAddSource: (name, url) => ipcRenderer.invoke('manager.catalog.addSource', { name, url }),
        catalogRemoveSource: (sourceId) => ipcRenderer.invoke('manager.catalog.removeSource', sourceId),
        catalogFetch: (sourceId, options) => ipcRenderer.invoke('manager.catalog.fetch', sourceId, options),
        catalogGetCache: (sourceId) => ipcRenderer.invoke('manager.catalog.getCache', sourceId),
        catalogGetReadme: (repoUrl) => ipcRenderer.invoke('manager.catalog.getReadme', repoUrl),
        catalogGetRepoMarkdown: (repoUrl, filePath, branch) => ipcRenderer.invoke('manager.catalog.getRepoMarkdown', repoUrl, filePath, branch),
        onCatalogUpdated: (callback) => {
            const handler = (_e, data) => callback(data);
            ipcRenderer.on('manager.catalog.updated', handler);
            return () => ipcRenderer.removeListener('manager.catalog.updated', handler);
        },
        // 统一下载入口（默认组 / 内置仓库源 / 自定义仓库源 共用），以 repoUrl 为主键
        catalogInstall: (repoUrl, options) => ipcRenderer.invoke('manager.catalog.install', repoUrl, options),
        catalogGetInstallState: (repoUrl, latestVersion) => ipcRenderer.invoke('manager.catalog.getInstallState', repoUrl, latestVersion),
        catalogGetInstallStates: (queries) => ipcRenderer.invoke('manager.catalog.getInstallStates', queries),

        // 文件任务（下载/安装 APP）
        fileTaskCreate: (task) => ipcRenderer.invoke('manager.fileTask.create', task),
        fileTaskCancel: (taskId) => ipcRenderer.invoke('manager.fileTask.cancel', taskId),
        fileTaskList: () => ipcRenderer.invoke('manager.fileTask.list'),

        // 数据目录管理
        dataGetPath: () => ipcRenderer.invoke('manager.data.getPath'),
        dataMigrate: (targetPath) => ipcRenderer.invoke('manager.data.migrate', targetPath),

        // 缩放
        zoomGet: () => ipcRenderer.invoke('manager.zoom.get'),
        zoomSet: (factor) => ipcRenderer.invoke('manager.zoom.set', factor),
        zoomReset: () => ipcRenderer.invoke('manager.zoom.reset'),
        onZoomChanged: (callback) => {
            ipcRenderer.on('manager:zoomChanged', (_e, factor) => callback(factor));
        },

        // 自动更新
        updateCheck: () => ipcRenderer.invoke('manager.update.check'),
        updateDownload: (downloadUrl) => ipcRenderer.invoke('manager.update.download', downloadUrl),
        updateInstall: (installerPath) => ipcRenderer.invoke('manager.update.install', installerPath),
        tasksListRunning: () => ipcRenderer.invoke('manager.tasks.listRunning'),
        onUpdateAvailable: (callback) => {
            const handler = (_e, data) => callback(data);
            ipcRenderer.on('manager.update.available', handler);
            return () => ipcRenderer.removeListener('manager.update.available', handler);
        },
        onUpdateDownloadProgress: (callback) => {
            const handler = (_e, data) => callback(data);
            ipcRenderer.on('manager.update.downloadProgress', handler);
            return () => ipcRenderer.removeListener('manager.update.downloadProgress', handler);
        },

        // Electron 版本管理
        electronListAllowed: () => ipcRenderer.invoke('manager.electron.listAllowed'),
        electronListDownloaded: () => ipcRenderer.invoke('manager.electron.listDownloaded'),
        electronDownload: (version) => ipcRenderer.invoke('manager.electron.download', version),
        electronCancelDownload: (version) => ipcRenderer.invoke('manager.electron.cancelDownload', version),
        electronDelete: (version) => ipcRenderer.invoke('manager.electron.delete', version),
        onElectronDownloadProgress: (callback) => {
            const handler = (_e, data) => callback(data);
            ipcRenderer.on('manager.electron.downloadProgress', handler);
            return () => ipcRenderer.removeListener('manager.electron.downloadProgress', handler);
        },

        // 原生能力（APP 自有，非 canbox-core 提供）
        showOpenDialog: (options) => ipcRenderer.invoke('manager.dialog.showOpenDialog', options),
        openUrl: (url) => ipcRenderer.invoke('manager.shell.openUrl', url),

        // 事件监听
        appReady: () => ipcRenderer.invoke('manager.appReady'),
        // 退出可靠性：注册关闭请求、声明就绪、确认关闭
        closeHandlerReady: () => ipcRenderer.send('manager.closeHandlerReady'),
        performClose: () => ipcRenderer.invoke('manager.performClose'),
        onRequestClose: (callback) => ipcRenderer.on('manager.requestClose', () => callback())
    }
};

contextBridge.exposeInMainWorld('api', api);
