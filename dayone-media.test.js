import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { locateMedia, readMedia, mediaDirs } from './dayone-media.js';

// 只测「按 md5 找文件 + 头校验」，不动真实的 Day One 缓存：用 MY_WORKBENCH_DAYONE_MEDIA 指到临时目录。
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(64, 0x4a)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0)]);
const ORIGINAL = '21c42bff075a9fa111d6f50f1951daf0';
const THUMB = 'f5669ed56ab4340cdde0e1da58dd48dc';
const OPAQUE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const root = mkdtempSync(path.join(tmpdir(), 'mwb-media-'));
mkdirSync(path.join(root, 'DayOnePhotos', 'Thumbnails'), { recursive: true });
mkdirSync(path.join(root, 'DayOnePDFAttachments'), { recursive: true });
writeFileSync(path.join(root, 'DayOnePhotos', ORIGINAL + '.jpeg'), JPEG);
writeFileSync(path.join(root, 'DayOnePhotos', 'Thumbnails', THUMB + '.png'), PNG);
writeFileSync(path.join(root, 'DayOnePhotos', 'Thumbnails', OPAQUE + '.jpeg'), Buffer.alloc(64, 0x01));
writeFileSync(path.join(root, 'DayOnePDFAttachments', OPAQUE + '.pdf'), Buffer.from('%PDF-1.7 fake'));
process.env.MY_WORKBENCH_DAYONE_MEDIA = root;

test('目录按环境变量切换（测试不碰真实缓存）', () => {
  const dirs = mediaDirs();
  assert.equal(dirs.photos, path.join(root, 'DayOnePhotos'));
  assert.equal(dirs.thumbnails, path.join(root, 'DayOnePhotos', 'Thumbnails'));
});

test('原图优先，其次缩略图', () => {
  assert.equal(locateMedia({ md5: ORIGINAL, thumb: THUMB }).variant, 'original');
  assert.equal(locateMedia({ md5: '0'.repeat(32), thumb: THUMB }).variant, 'thumbnail');
  assert.equal(locateMedia({ md5: '0'.repeat(32) }), null);
});

test('readMedia 带出 contentType 与字节', () => {
  const hit = readMedia({ md5: ORIGINAL });
  assert.equal(hit.contentType, 'image/jpeg');
  assert.equal(hit.variant, 'original');
  assert.deepEqual(hit.bytes.subarray(0, 2), Buffer.from([0xff, 0xd8]));
  const thumb = readMedia({ thumb: THUMB });
  assert.equal(thumb.contentType, 'image/png');
});

test('非法的 md5 直接忽略（防路径穿越）', () => {
  assert.equal(locateMedia({ md5: '../../etc/passwd' }), null);
  assert.equal(locateMedia({ md5: ORIGINAL.toUpperCase() }), null);
});

test('密文/坏文件明确报 media-opaque，不当图片返回', () => {
  assert.throws(() => readMedia({ thumb: OPAQUE }), (error) => error.code === 'media-opaque');
  // PDF 走扩展名白名单，头也对得上
  assert.equal(readMedia({ md5: OPAQUE }).contentType, 'application/pdf');
});
