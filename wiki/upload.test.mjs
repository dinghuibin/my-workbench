import test from "node:test";
import assert from "node:assert/strict";
import { assetKey } from "./index.js";

test("上传 key 内容寻址：同名槽位不会被悄悄覆盖", () => {
  const hash = "3f2a1b9c4d5e6f70";
  assert.equal(assetKey("wiki/models/Kyy/10.jpg", hash, ".jpg"), "wiki/models/Kyy/10-3f2a1b9c.jpg");
  // 已经带哈希的 key 不重复追加，同一张图重复上传仍然幂等。
  assert.equal(assetKey("wiki/models/Kyy/10-3f2a1b9c.jpg", hash, ".jpg"), "wiki/models/Kyy/10-3f2a1b9c.jpg");
  assert.equal(assetKey("wiki/models/Kyy/10", hash, ".jpg"), "wiki/models/Kyy/10-3f2a1b9c.jpg");
  // 内容不同的同名槽位落到不同对象，历史版本里的旧链接继续指向旧图。
  assert.notEqual(assetKey("wiki/models/Kyy/10.jpg", "aaaaaaaa", ".jpg"), assetKey("wiki/models/Kyy/10.jpg", "bbbbbbbb", ".jpg"));
});