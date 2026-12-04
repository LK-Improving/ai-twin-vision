import {
  createModelPreviewSession,
  type ModelPreviewSession,
  type ModelPreviewSourceResult,
} from '@dt/rendering-engine';

/** 页面上同时只保留一个模型预览会话，避免再占一个 WebGL 上下文。 */
let current: ModelPreviewSession | null = null;

export function previewSessionBusy(): boolean {
  return current !== null;
}

export function claimModelPreview(): ModelPreviewSession {
  current?.dispose();
  current = createModelPreviewSession();
  return current;
}

export function releaseModelPreview(session: ModelPreviewSession | null): void {
  if (!session) return;
  session.dispose();
  if (current === session) current = null;
}

/** 上传前离屏解析。调用方负责在预览窗关闭后使用，结束时一定会释放会话。 */
export async function inspectLocalFile(
  file: File,
): Promise<{ meta: ModelPreviewSourceResult; png: Blob }> {
  const session = claimModelPreview();
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 200;
  try {
    session.mount(canvas);
    const meta = await session.setLocal(await file.arrayBuffer(), file.name);
    const png = await session.capturePng(320, 200);
    return { meta, png };
  } finally {
    releaseModelPreview(session);
  }
}
