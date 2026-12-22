// 响应式：工作台用容器查询（.mwb 自己的宽度，已扣掉 DSH 左侧会话栏），不是 window 的 @media。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8');

test('工作台以自身宽度做容器断点，旧 window 媒体查询已清掉', () => {
  assert.match(src, /\.mwb \{[^\n]*container-type:inline-size; container-name:mwb;/);
  assert.ok(!src.includes('@media (max-width'), '窗口宽度的旧媒体查询不应再存在');
  for (const q of ['(min-width:1760px)', '(max-width:1340px)', '(max-width:1160px)', '(max-width:1000px)', '(max-width:760px)']) {
    assert.ok(src.includes('@container mwb ' + q), '缺少断点 ' + q);
  }
});

test('断点从宽到窄排列；内容撑满可用宽度，不再限宽居中', () => {
  const at = (q) => src.indexOf('@container mwb ' + q);
  assert.ok(at('(min-width:1760px)') < at('(max-width:1340px)'));
  assert.ok(at('(max-width:1340px)') < at('(max-width:1160px)'));
  assert.ok(at('(max-width:1160px)') < at('(max-width:1000px)'));
  assert.ok(at('(max-width:1000px)') < at('(max-width:760px)'));
  assert.ok(!src.includes('--mwb-content-max'), '不再用 1520px 内容上限');
  const pad = 'padding-inline:var(--mwb-pad-x)';
  assert.equal(src.split(pad).length - 1, 3, '页头 / body / AI 条三处共用同一 padding');
  for (const cap of ['max-width:860px', 'max-width:820px', 'max-width:780px']) {
    assert.ok(!src.includes(cap), '页面级内容不应再被 ' + cap + ' 限宽');
  }
});


test('单栏回落的关键覆盖保持双类选择器（避免被基础规则压住）', () => {
  assert.ok(src.includes('.mwb__body--notes .mwb__grid--notes { flex:none; min-height:0; grid-template-columns:minmax(0,1fr); align-items:start; }'));
  assert.ok(src.includes('.mwb__body--daily .mwb__grid--daily { flex:none; grid-template-columns:minmax(0,1fr); align-items:start; }'));
  assert.ok(src.includes('.mwb__body--stake .mwb__grid--stake { flex:none; grid-template-columns:minmax(0,1fr); }'));
});

test('阅读类时间安排：单行 grid，书名列才允许折行', () => {
  assert.ok(src.includes('.mwb__agenda li[data-reading="1"] p { display:grid; grid-template-columns:auto auto minmax(0,1fr) auto;'));
  assert.ok(src.includes("h('span',{className:'mwb__readtitle'}"));
  assert.ok(src.includes("h('span',{className:'mwb__readdur'}"));
  assert.ok(src.includes('.mwb__agenda li[data-reading="1"] .mwb__readtitle { min-width:0; overflow-wrap:anywhere; }'));
});
