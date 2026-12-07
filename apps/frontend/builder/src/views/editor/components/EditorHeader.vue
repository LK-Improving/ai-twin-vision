<script setup lang="ts">
/**
 * 编辑器顶部工具栏。
 * 包含：返回、场景名（双击重命名）、状态徽标、撤销/重做、网格/标尺开关、
 * 缩放控制、预览、保存、发布、版本历史入口、协同在线成员占位。
 */
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import { storeToRefs } from 'pinia';
import { useEditorStore } from '@/stores/editor';
import { SCENE_STATUS_TEXT, SceneStatus } from '@dt/shared-types';
import BaseButton from '@/components/ui/BaseButton.vue';
import BaseTooltip from '@/components/ui/BaseTooltip.vue';
import BaseInput from '@/components/ui/BaseInput.vue';
import BaseDrawer from '@/components/ui/BaseDrawer.vue';
import PublishDialog from './PublishDialog.vue';
import VersionHistoryDrawer from './VersionHistoryDrawer.vue';

const router = useRouter();
const store = useEditorStore();
const {
  sceneDetail,
  dirty,
  saving,
  canvasScale,
  canUndo,
  canRedo,
  showGrid,
  showRuler,
  globeEnabled,
  interactionMode,
  hide2DOverlay,
  theme,
  collabStatus,
  collabCanEdit,
  collabMembers,
  collabError,
} = storeToRefs(store);

const showPublish = ref(false);
const showHistory = ref(false);
const editingName = ref(false);
const nameDraft = ref('');

/**
 * 适应屏幕：直接量测画布容器（.editor-center）的真实尺寸。
 * 面板宽度可拖拽伸缩，不能再用写死的 600 估算，否则「适应」会算偏。
 */
function fitScreen(): void {
  const center = document.querySelector('.editor-center') as HTMLElement | null;
  if (center) {
    const r = center.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      store.fitScreen(r.width, r.height);
      return;
    }
  }
  store.fitScreen(window.innerWidth - 600, window.innerHeight - 100);
}

/** 状态徽标文案与配色 */
const statusInfo = computed(() => {
  const raw = sceneDetail.value?.status;
  const text =
    raw != null ? (SCENE_STATUS_TEXT[raw as unknown as SceneStatus] ?? 'DRAFT') : 'DRAFT';
  const map: Record<string, { label: string; cls: string }> = {
    DRAFT: { label: '草稿', cls: 'badge-draft' },
    PUBLISHED: { label: '已发布', cls: 'badge-published' },
    ARCHIVED: { label: '已归档', cls: 'badge-archived' },
  };
  return map[text] ?? map.DRAFT;
});

function goBack(): void {
  router.back();
}

function onNameDblClick(): void {
  if (!collabCanEdit.value) return;
  nameDraft.value = sceneDetail.value?.name ?? '';
  editingName.value = true;
}

function commitName(): void {
  if (!sceneDetail.value || !collabCanEdit.value) {
    editingName.value = false;
    return;
  }
  const v = nameDraft.value.trim();
  if (v && v !== sceneDetail.value.name) {
    sceneDetail.value.name = v;
    store.dirty = true;
  }
  editingName.value = false;
}

function onPreview(): void {
  if (store.sceneId) router.push(`/preview/${store.sceneId}`);
}

/** 协同连接状态展示文案与样式 */
const collabBadge = computed(() => {
  if (collabStatus.value === 'connected') {
    return collabCanEdit.value
      ? {
          label: `协同中 (${collabMembers.value.length})`,
          cls: 'collab-on',
          title: 'Yjs 多人协同已连接',
        }
      : { label: '协同只读', cls: 'collab-ro', title: '当前账号仅有查看权限，无法修改场景内容' };
  }
  if (collabStatus.value === 'reconnecting' || collabStatus.value === 'connecting') {
    if (collabMembers.value.length <= 1) {
      return {
        label: '连接中',
        cls: 'collab-quiet',
        title: '当前只有你在编辑，协同重连不影响本地修改',
      };
    }
    return {
      label: '协同重连中',
      cls: 'collab-wait',
      title: '正在连接多人协同通道，离线修改将在重连后自动合并',
    };
  }
  if (collabStatus.value === 'error') {
    return {
      label: '协同不可用',
      cls: 'collab-err',
      title: collabError.value?.message ?? '协同通道错误',
    };
  }
  return null;
});
</script>

<template>
  <header class="editor-header">
    <div class="header-left">
      <BaseButton type="ghost" size="sm" icon="arrow-left" @click="goBack">返回</BaseButton>
      <div class="scene-name">
        <BaseInput
          v-if="editingName"
          v-model:model-value="nameDraft"
          size="sm"
          class="name-input"
          @blur="commitName"
          @keyup.enter="commitName"
        />
        <span v-else class="name-text" title="双击重命名" @dblclick="onNameDblClick">
          {{ sceneDetail?.name ?? '未命名场景' }}
        </span>
        <span class="badge" :class="statusInfo.cls">{{ statusInfo.label }}</span>
      </div>
    </div>

    <div class="header-center">
      <BaseTooltip content="撤销">
        <BaseButton
          type="ghost"
          size="sm"
          icon="undo"
          aria-label="撤销"
          :disabled="!canUndo"
          @click="store.undo()"
        />
      </BaseTooltip>
      <BaseTooltip content="重做">
        <BaseButton
          type="ghost"
          size="sm"
          icon="redo"
          aria-label="重做"
          :disabled="!canRedo"
          @click="store.redo()"
        />
      </BaseTooltip>
      <span class="divider" />
      <BaseTooltip content="网格">
        <BaseButton
          type="ghost"
          size="sm"
          icon="grid"
          aria-label="网格"
          :aria-pressed="showGrid"
          :class="{ 'is-on': showGrid }"
          @click="store.toggleGrid()"
        />
      </BaseTooltip>
      <BaseTooltip content="标尺">
        <BaseButton
          type="ghost"
          size="sm"
          icon="ruler"
          aria-label="标尺"
          :aria-pressed="showRuler"
          :class="{ 'is-on': showRuler }"
          @click="store.toggleRuler()"
        />
      </BaseTooltip>
      <BaseTooltip :content="globeEnabled ? '隐藏三维地球' : '显示三维地球'">
        <BaseButton
          type="ghost"
          size="sm"
          icon="globe"
          aria-label="三维地球"
          :aria-pressed="globeEnabled"
          :class="{ 'is-on': globeEnabled }"
          @click="store.setGlobeEnabled(!globeEnabled)"
        />
      </BaseTooltip>
      <span class="divider" />
      <div
        class="mode-switch"
        role="group"
        aria-label="交互模式切换"
        data-testid="editor-mode-switch"
      >
        <BaseTooltip content="2D 排版模式：选中、拖拽与对齐 2D 大屏组件">
          <button
            type="button"
            class="mode-btn"
            :class="{ active: interactionMode === '2d' }"
            :aria-pressed="interactionMode === '2d'"
            data-testid="editor-mode-2d"
            @click="store.setInteractionMode('2d')"
          >
            2D 排版
          </button>
        </BaseTooltip>
        <BaseTooltip content="3D 视角模式：半透明穿透 2D 面板，自由旋转缩放与拾取 3D 模型">
          <button
            type="button"
            class="mode-btn"
            :class="{ active: interactionMode === '3d' }"
            :aria-pressed="interactionMode === '3d'"
            data-testid="editor-mode-3d"
            @click="store.setInteractionMode('3d')"
          >
            3D 视角
          </button>
        </BaseTooltip>
      </div>
      <BaseTooltip :content="hide2DOverlay ? '显示 2D 面板' : '隐藏 2D 面板'">
        <BaseButton
          type="ghost"
          size="sm"
          :icon="hide2DOverlay ? 'eye-off' : 'eye'"
          :aria-label="hide2DOverlay ? '显示 2D 面板' : '隐藏 2D 面板'"
          :aria-pressed="hide2DOverlay"
          :class="{ 'is-on': hide2DOverlay }"
          data-testid="editor-toggle-2d-overlay"
          @click="store.toggleHide2DOverlay()"
        />
      </BaseTooltip>
      <BaseTooltip :content="theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'">
        <BaseButton
          type="ghost"
          size="sm"
          :icon="theme === 'dark' ? 'sun' : 'moon'"
          :aria-label="theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'"
          @click="store.toggleTheme()"
        />
      </BaseTooltip>
      <span class="divider" />
      <BaseTooltip content="缩小">
        <BaseButton
          type="ghost"
          size="sm"
          icon="minus"
          aria-label="缩小"
          @click="store.zoomOut()"
        />
      </BaseTooltip>
      <span class="zoom-text">{{ Math.round(canvasScale * 100) }}%</span>
      <BaseTooltip content="放大">
        <BaseButton type="ghost" size="sm" icon="plus" aria-label="放大" @click="store.zoomIn()" />
      </BaseTooltip>
      <BaseButton type="ghost" size="sm" icon="fit" @click="fitScreen">适应</BaseButton>
    </div>

    <div class="header-right">
      <div v-if="collabBadge || collabMembers.length > 0" class="collab">
        <span
          v-if="collabBadge"
          class="collab-status"
          :class="collabBadge.cls"
          :title="collabBadge.title"
        >
          {{ collabBadge.label }}
        </span>
        <span
          v-for="m in collabMembers"
          :key="m.clientId"
          class="avatar"
          :style="{ background: m.color }"
          :title="`${m.username}${m.canEdit ? '' : '（只读）'}${m.selectedNodeId ? ' · 正在编辑 ' + m.selectedNodeId : ''}`"
        >
          {{ (m.username || '?')[0] }}
        </span>
      </div>
      <BaseButton type="ghost" size="sm" icon="history" @click="showHistory = true">
        版本
      </BaseButton>
      <BaseButton type="default" size="sm" icon="eye" @click="onPreview">预览</BaseButton>
      <BaseButton
        type="primary"
        size="sm"
        icon="save"
        :loading="saving"
        :disabled="!collabCanEdit"
        :class="{ 'save-hot': dirty && collabCanEdit }"
        @click="store.save()"
      >
        保存
      </BaseButton>
      <BaseButton
        type="primary"
        size="sm"
        icon="rocket"
        :disabled="!collabCanEdit"
        @click="showPublish = true"
      >
        发布
      </BaseButton>
    </div>

    <PublishDialog v-model:visible="showPublish" />
    <BaseDrawer v-model:visible="showHistory" title="版本历史" width="420">
      <VersionHistoryDrawer />
    </BaseDrawer>
  </header>
</template>

<style scoped>
.editor-header {
  height: 56px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  background: #fff;
  border-bottom: 1px solid #e3e8ef;
  gap: 12px;
}
.header-left,
.header-center,
.header-right {
  display: flex;
  align-items: center;
  gap: 8px;
}
.scene-name {
  display: flex;
  align-items: center;
  gap: 8px;
}
.name-text {
  font-weight: 600;
  cursor: text;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.name-input {
  width: 200px;
}
.badge {
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 10px;
  line-height: 18px;
}
.badge-draft {
  background: #fff4e6;
  color: #d97706;
}
.badge-published {
  background: #e6fcf5;
  color: #0ca678;
}
.badge-archived {
  background: #f1f3f5;
  color: #868e96;
}
.divider {
  width: 1px;
  height: 20px;
  background: #e3e8ef;
  margin: 0 4px;
}
.zoom-text {
  min-width: 44px;
  text-align: center;
  font-size: 13px;
}
.is-on {
  color: #00b8d9 !important;
}
.mode-switch {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  padding: 2px;
  border-radius: 7px;
  background: #f1f5f9;
  border: 1px solid #e2e8f0;
  gap: 2px;
}
.mode-btn {
  height: 24px;
  padding: 0 9px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: #475569;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: pointer;
  transition:
    background 0.15s,
    color 0.15s;
}
.mode-btn:hover {
  color: #0f172a;
}
.mode-btn.active {
  background: #00b8d9;
  color: #fff;
  font-weight: 600;
}
.collab {
  display: flex;
  align-items: center;
  gap: 6px;
}
.collab-status {
  padding: 2px 8px;
  border-radius: 10px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 500;
  white-space: nowrap;
}
.collab-on {
  background: #e6fcf5;
  color: #0ca678;
}
.collab-ro {
  background: #fff4e6;
  color: #d97706;
}
.collab-wait {
  background: #e7f5ff;
  color: #1971c2;
}
.collab-err {
  background: #fff5f5;
  color: #e03131;
}
.collab-quiet {
  background: transparent;
  color: #94a3b8;
  font-weight: 400;
  padding: 0;
}
.avatar {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  color: #06222b;
  font-size: 12px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 2px solid #fff;
  margin-left: -6px;
}
.save-hot {
  animation: pulse 1.4s infinite;
}
@keyframes pulse {
  0% {
    box-shadow: 0 0 0 0 rgba(0, 184, 217, 0.4);
  }
  70% {
    box-shadow: 0 0 0 6px rgba(0, 184, 217, 0);
  }
  100% {
    box-shadow: 0 0 0 0 rgba(0, 184, 217, 0);
  }
}
</style>
