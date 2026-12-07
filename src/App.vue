<script setup>
import { useRouter, useRoute } from 'vue-router';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useSettingsStore } from '@/stores/settings';
import { useElectronStore } from '@/stores/electron';
import { navItems } from '@/utils/nav-items';
import WhatsNewDialog from '@/components/WhatsNewDialog.vue';

const router = useRouter();
const route = useRoute();
const settingsStore = useSettingsStore();
const electronStore = useElectronStore();
const sidebarExpanded = ref(false);

const activeNav = computed(() => route.path);
const sidebarWidth = computed(() => sidebarExpanded.value ? '172px' : '64px');

// 全局下载状态徽标（任意页面下载中都在侧边栏显示进度）
const isDownloading = computed(() => !!electronStore.downloadingVersion);
const downloadPercent = computed(() => electronStore.downloadProgress);

function navigate(item) {
    router.push(item.path);
}

// alt+1 ~ alt+5 快速切换页面（主键盘与数字小键盘均支持）
function handleShortcutKey(event) {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const matched = event.code.match(/^(?:Digit|Numpad)([1-5])$/);
    if (!matched) return;
    const item = navItems[Number(matched[1]) - 1];
    if (item) {
        event.preventDefault();
        if (route.path !== item.path) router.push(item.path);
    }
}

onMounted(() => {
    // 退出可靠性：先注册关闭请求处理，再声明前端已就绪
    window.api?.manager?.onRequestClose?.(() => window.api.manager.performClose());
    window.api?.manager?.closeHandlerReady?.();
    // 全局订阅下载进度事件（应用生命周期内只订阅一次）
    electronStore.subscribe();
    window.api?.manager?.appReady?.();
    window.addEventListener('keydown', handleShortcutKey);
});

onUnmounted(() => {
    window.removeEventListener('keydown', handleShortcutKey);
});
</script>

<template>
    <el-container class="app-container">
        <el-aside :width="sidebarWidth" class="app-sidebar" :class="{ expanded: sidebarExpanded }">
            <div class="sidebar-logo" @click="sidebarExpanded = !sidebarExpanded">
                <span class="sidebar-emoji sidebar-emoji--lg">📦</span>
            </div>
            <nav class="sidebar-nav">
                <div
                    v-for="item in navItems"
                    :key="item.path"
                    class="nav-item"
                    :class="{ active: activeNav === item.path }"
                    :title="`${$t(item.label)} (${item.shortcut})`"
                    @click="navigate(item)"
                >
                    <span class="sidebar-emoji">{{ item.emoji }}</span>
                    <span v-show="sidebarExpanded" class="nav-label">{{ $t(item.label) }}</span>
                    <!-- 下载进度徽标（仅在 electron-versions 入口显示） -->
                    <span
                        v-if="isDownloading && item.path === '/electron-versions'"
                        class="nav-download-badge"
                        :title="`下载中 ${downloadPercent}%`"
                    >
                        <el-progress
                            type="circle"
                            :percentage="downloadPercent"
                            :width="18"
                            :stroke-width="3"
                            :show-text="false"
                        />
                    </span>
                </div>
            </nav>
            <div class="sidebar-footer">
                <div
                    class="sidebar-toggle"
                    :title="sidebarExpanded ? '收起菜单' : '展开菜单'"
                    @click="sidebarExpanded = !sidebarExpanded"
                >
                    <span class="sidebar-emoji sidebar-emoji--sm">{{ sidebarExpanded ? '◀' : '▶' }}</span>
                </div>
            </div>
        </el-aside>

        <el-main class="app-main">
            <router-view />
        </el-main>

        <!-- 升级后首次启动提示本次更新内容（lastSeenVersion 由主进程记录） -->
        <WhatsNewDialog />
    </el-container>
</template>

<style scoped>
.app-container {
    height: 100vh;
    overflow: hidden;
}

.app-sidebar {
    display: flex;
    flex-direction: column;
    align-items: center;
    background-color: var(--el-bg-color);
    border-right: 1px solid var(--el-border-color-light);
    padding-top: 12px;
    padding-bottom: 12px;
    transition: width 0.2s ease;
    -webkit-app-region: drag;
    overflow: hidden;
}

.app-sidebar.expanded {
    align-items: stretch;
}

.sidebar-logo {
    display: flex;
    justify-content: center;
    align-items: center;
    margin-bottom: 24px;
    color: var(--el-color-primary);
    cursor: pointer;
    -webkit-app-region: no-drag;
}

.sidebar-nav {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
}

.app-sidebar.expanded .sidebar-nav {
    align-items: stretch;
    padding: 0 8px;
}

.nav-item {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 48px;
    height: 48px;
    border-radius: 12px;
    color: var(--el-text-color-secondary);
    cursor: pointer;
    transition: all 0.2s ease;
    -webkit-app-region: no-drag;
}

.app-sidebar.expanded .nav-item {
    width: 100%;
    justify-content: flex-start;
    padding-left: 10px;
    gap: 10px;
}

/* 展开时 emoji 占固定宽度，保证文字对齐 */
.app-sidebar.expanded .sidebar-emoji {
    width: 22px;
    text-align: center;
    flex-shrink: 0;
}

.nav-item:hover {
    background-color: var(--el-fill-color-light);
    color: var(--el-text-color-primary);
}

/* 下载进度徽标 */
.nav-download-badge {
    position: absolute;
    top: 4px;
    right: 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
}
.nav-item {
    position: relative;
}

.nav-item.active {
    background-color: var(--el-color-primary-light-9);
    color: var(--el-color-primary);
}

.nav-label {
    font-size: 15px;
    white-space: nowrap;
}

.sidebar-footer {
    display: flex;
    justify-content: center;
    align-items: center;
    -webkit-app-region: no-drag;
}

.sidebar-toggle {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border-radius: 8px;
    cursor: pointer;
    color: var(--el-text-color-placeholder);
    transition: all 0.2s ease;
}

.sidebar-toggle:hover {
    background-color: var(--el-fill-color-light);
    color: var(--el-text-color-primary);
}

.app-main {
    padding: 0;
    overflow-y: auto;
    background-color: var(--el-bg-color-page);
}
</style>
