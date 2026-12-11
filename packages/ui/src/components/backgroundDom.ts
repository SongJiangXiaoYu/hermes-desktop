/**
 * 背景图的 DOM 侧动作:读文件、量亮度与繁简度、缩放编码。
 *
 * 纯逻辑(自动模糊度/遮罩的规则)在 background.ts,这里只跟 canvas 打交道。
 */

/** 落盘前的最长边 —— 背景图本来就是模糊着看的,没必要留 4K 原图 */
const MAX_EDGE = 2560;
/** 量亮度时缩到多宽 —— 小一点快,均值不受影响 */
const PROBE_EDGE = 96;
/** PNG 编码超过这个大小就换成 webp / jpeg */
const PNG_LIMIT = 1_500_000;

export interface BackgroundMetrics {
  /** 平均亮度 0~1(0 = 全黑,1 = 全白) */
  luma: number;
  /** 繁简度 0~1(0 = 纯色,越接近 1 细节越多) */
  contrast: number;
  width: number;
  height: number;
}

export interface PreparedBackground {
  /** 缩放编码后的 data URL,交给 Core 落盘 */
  dataUrl: string;
  metrics: BackgroundMetrics;
}

/** 把用户选的文件读成一个 <img> */
function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('这张图读不出来'));
    };
    img.src = url;
  });
}

/**
 * 量亮度与繁简度。
 *
 * 繁简度用亮度标准差:纯色图标准差接近 0,细节多的照片明显更大。
 * 标准差 0.25 就算很花,按这个归一化到 0~1。
 */
export function measureImage(img: HTMLImageElement): BackgroundMetrics {
  const nw = img.naturalWidth || img.width;
  const nh = img.naturalHeight || img.height;
  const w = Math.max(1, Math.min(PROBE_EDGE, nw));
  const h = Math.max(1, Math.round((nh / Math.max(1, nw)) * w));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { luma: 0.5, contrast: 0.5, width: nw, height: nh };
  try {
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    let sum = 0;
    const lumas: number[] = [];
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] ?? 0;
      const g = data[i + 1] ?? 0;
      const b = data[i + 2] ?? 0;
      const l = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      lumas.push(l);
      sum += l;
    }
    const mean = sum / Math.max(1, lumas.length);
    let variance = 0;
    for (const l of lumas) variance += (l - mean) * (l - mean);
    const sd = Math.sqrt(variance / Math.max(1, lumas.length));
    return {
      luma: mean,
      contrast: Math.min(1, sd / 0.25),
      width: nw,
      height: nh
    };
  } catch {
    // 画布被污染(跨域图)之类的情况:给个中间值,别把整个功能卡死
    return { luma: 0.5, contrast: 0.5, width: nw, height: nh };
  }
}

/**
 * 缩放并编码。
 *
 * 优先 webp:又小又支持透明,背景图这两样都要。
 * Chromium 不支持 webp 编码时退回 png,PNG 太大再退 jpeg。
 */
export function encodeImage(img: HTMLImageElement): string {
  const nw = img.naturalWidth || img.width;
  const nh = img.naturalHeight || img.height;
  const scale = Math.min(1, MAX_EDGE / Math.max(nw, nh));
  const w = Math.max(1, Math.round(nw * scale));
  const h = Math.max(1, Math.round(nh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('拿不到画布,换个图试试');
  ctx.drawImage(img, 0, 0, w, h);
  const webp = canvas.toDataURL('image/webp', 0.92);
  if (webp.startsWith('data:image/webp')) return webp;
  const png = canvas.toDataURL('image/png');
  if (png.length <= PNG_LIMIT) return png;
  return canvas.toDataURL('image/jpeg', 0.9);
}

/** 读图 → 量 → 缩放编码,一步到位 */
export async function prepareBackground(file: File): Promise<PreparedBackground> {
  if (!file) throw new Error('没拿到文件');
  if (!/^image\//.test(file.type)) throw new Error('只能选图片文件');
  const img = await loadImage(file);
  const metrics = measureImage(img);
  const dataUrl = encodeImage(img);
  return { dataUrl, metrics };
}
