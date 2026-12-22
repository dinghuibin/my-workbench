import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 只读 Day One Mac 的媒体缓存：App 把图片按 md5 存在组容器里（原图 + Thumbnails），
// 这是唯一能拿到图的路——官方 CLI 没有下载单条附件的命令。
// 注意：这些目录受 macOS TCC 保护，宿主进程必须有「完全磁盘访问权限」，否则 EPERM。
const DEFAULT_ROOT = path.join(os.homedir(), 'Library/Group Containers/5U8NS4GX82.dayoneapp2/Data/Documents');
// 测试用：指向一个假目录，别去碰真实数据。
const root = () => process.env.MY_WORKBENCH_DAYONE_MEDIA || DEFAULT_ROOT;
const MD5 = /^[0-9a-f]{32}$/;
const EXTENSIONS = ['jpeg', 'jpg', 'png', 'heic', 'gif', 'webp', 'mp4', 'mov', 'm4v', 'm4a', 'mp3', 'pdf'];
const CONTENT_TYPES = {
  jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', heic: 'image/heic', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', m4a: 'audio/mp4', mp3: 'audio/mpeg', pdf: 'application/pdf',
};

export const mediaRoot = root;

export const mediaDirs = () => {
  const base = root();
  return {
    photos: path.join(base, 'DayOnePhotos'),
    thumbnails: path.join(base, 'DayOnePhotos', 'Thumbnails'),
    videos: path.join(base, 'DayOneVideos'),
    audios: path.join(base, 'DayOneAudios'),
    pdfs: path.join(base, 'DayOnePDFAttachments'),
  };
};

const statFile = (file) => {
  try { const info = fs.statSync(file); return info.isFile() && info.size > 0 ? info : null; } catch { return null; }
};

const findIn = (dir, md5) => {
  for (const ext of EXTENSIONS) {
    const file = path.join(dir, md5 + '.' + ext);
    const info = statFile(file);
    if (info) return { file, ext, size: info.size };
  }
  return null;
};

// 文件头校验：万一哪天这些缓存变成密文，别把二进制直接当图片发出去。
const looksLike = (buffer, ext) => {
  if (buffer.length < 12) return false;
  const hex = buffer.subarray(0, 12).toString('hex');
  if (ext === 'jpeg' || ext === 'jpg') return hex.startsWith('ffd8ff');
  if (ext === 'png') return hex.startsWith('89504e470d0a1a0a');
  if (ext === 'gif') return hex.startsWith('47494638');
  if (ext === 'webp') return hex.startsWith('52494646') && hex.slice(16, 24) === '57454250';
  if (ext === 'heic') return hex.slice(8, 16) === '66747970';
  if (ext === 'pdf') return hex.startsWith('25504446');
  // 视频/音频容器格式太多，不做猜测，交给浏览器。
  return true;
};

export function locateMedia({ md5, thumb } = {}) {
  const dirs = mediaDirs();
  const original = MD5.test(String(md5 ?? '')) ? String(md5) : '';
  const small = MD5.test(String(thumb ?? '')) ? String(thumb) : '';
  // 顺序：原图 → 缩略图 → 视频/音频/PDF（那些只存原件）。
  const candidates = [];
  if (original) {
    candidates.push({ ...(findIn(dirs.photos, original) || {}), variant: 'original' });
    candidates.push({ ...(findIn(dirs.videos, original) || {}), variant: 'original' });
    candidates.push({ ...(findIn(dirs.audios, original) || {}), variant: 'original' });
    candidates.push({ ...(findIn(dirs.pdfs, original) || {}), variant: 'original' });
  }
  if (small) candidates.push({ ...(findIn(dirs.thumbnails, small) || {}), variant: 'thumbnail' });
  return candidates.find((item) => item.file) || null;
}

export function readMedia({ md5, thumb } = {}) {
  const hit = locateMedia({ md5, thumb });
  if (!hit) return null;
  const bytes = fs.readFileSync(hit.file);
  const contentType = CONTENT_TYPES[hit.ext] || 'application/octet-stream';
  if (!looksLike(bytes, hit.ext)) {
    // 缓存是密文或是坏文件：明确报出来，让前端退回占位，而不是给一张破图。
    const error = new Error('媒体文件不是可解码的图片（可能是加密缓存）');
    error.code = 'media-opaque';
    throw error;
  }
  return { bytes, contentType, variant: hit.variant, ext: hit.ext, file: hit.file };
}
