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
import BaseInput from '@/components/ui/BaseInput.vue';
import BaseModal from '@/components/ui/BaseModal.vue';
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
  nameDraft.value = sceneDetail.value?.name ?? '';
  editingName.value = true;
}

function commitName(): void {
  if (!sceneDetail.value) return;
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
      : { label: '协同只读', cls: 'collab-ro', title: '当前账号仅有查看权限，无法编辑节点属性' };
  }
  if (collabStatus.value === 'reconnecting' || collabStatus.value === 'connecting') {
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
      <BaseButton type="ghost" size="sm" icon="undo" :disabled="!canUndo" @click="store.undo()" />
      <BaseButton type="ghost" size="sm" icon="redo" :disabled="!canRedo" @click="store.redo()" />
      <span class="divider" />
      <BaseButton
        type="ghost"
        size="sm"
        icon="grid"
        :class="{ 'is-on': showGrid }"
        @click="store.toggleGrid()"
      />
      <BaseButton
        type="ghost"
        size="sm"
        icon="ruler"
        :class="{ 'is-on': showRuler }"
        @click="store.toggleRuler()"
      />
      <BaseButton
        type="ghost"
        size="sm"
        icon="globe"
        :class="{ 'is-on': globeEnabled }"
        :title="globeEnabled ? '隐藏三维地球（切换为空白画布）' : '显示三维地球'"
        @click="store.setGlobeEnabled(!globeEnabled)"
      />
      <BaseButton
        type="ghost"
        size="sm"
        :icon="theme === 'dark' ? 'sun' : 'moon'"
        :title="theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'"
        @click="store.toggleTheme()"
      />
      <span class="divider" />
      <BaseButton type="ghost" size="sm" icon="minus" @click="store.zoomOut()" />
      <span class="zoom-text">{{ Math.round(canvasScale * 100) }}%</span>
      <BaseButton type="ghost" size="sm" icon="plus" @click="store.zoomIn()" />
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
        :class="{ 'save-hot': dirty }"
        @click="store.save()"
      >
        保存
      </BaseButton>
      <BaseButton type="primary" size="sm" icon="rocket" @click="showPublish = true">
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
