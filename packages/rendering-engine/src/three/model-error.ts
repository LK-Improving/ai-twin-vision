function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  if (error && typeof error === 'object' && (error as { type?: string }).type === 'error') {
    return '请求失败';
  }
  return '';
}

/**
 * 把加载器原始错误收成界面可读的中文。
 * Draco / KTX2 失败时消息分别以固定前缀开头，方便资产侧识别。
 */
export function explainModelError(error: unknown, format = '模型'): string {
  const text = errorText(error).trim();
  if (/draco/i.test(text)) {
    return `Draco 几何解码失败：${text}。请确认 /draco/ 解码器已部署并可访问。`;
  }
  if (/ktx2|basis/i.test(text)) {
    return `KTX2/Basis 贴图转码失败：${text}。请确认 /basis/ 转码器已部署并可访问。`;
  }
  if (text) return `${format}加载失败：${text}`;
  return `${format}加载失败`;
}
