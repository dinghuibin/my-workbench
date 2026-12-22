import test from 'node:test';
import assert from 'node:assert/strict';
import { rewriteSelectedDailyLine } from './ai.js';

test('adds linked date when selected line has no date', () => {
  assert.equal(rewriteSelectedDailyLine('- [ ] 事项', { date: '2026-12-01' }), '- [ ] 事项 [[2026-12-01]]');
});
test('replaces today or future linked date', () => {
  assert.equal(rewriteSelectedDailyLine('- [ ] 事项 [[2026-12-01]]', { date: '2026-12-02' }, '2026-11-30'), '- [ ] 事项 [[2026-12-02]]');
  assert.equal(rewriteSelectedDailyLine('- [ ] 事项 [[2026-11-30]]', { date: '2026-12-02' }, '2026-11-30'), '- [ ] 事项 [[2026-12-02]]');
});
test('strikes past linked date before adding new date', () => {
  assert.equal(rewriteSelectedDailyLine('- [ ] 事项 [[2026-11-29]]', { date: '2026-12-02' }, '2026-11-30'), '- [ ] 事项 ~~[[2026-11-29]]~~ [[2026-12-02]]');
});
