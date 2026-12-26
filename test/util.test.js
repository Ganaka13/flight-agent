import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  addMinutes,
  diffDays,
  eachDate,
  fmtWait,
  localNow,
  minutesBetween,
  parseNaive,
  toDateStr,
  weekdayCn,
} from '../src/util.js';

test('日期加减跨月跨年', () => {
  assert.equal(addDays('2027-01-31', 1), '2027-02-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2027-03-01', -1), '2027-02-28');
  assert.equal(diffDays('2027-02-10', '2027-01-10'), 31);
});

test('eachDate 闭区间', () => {
  assert.deepEqual(eachDate('2027-01-30', '2027-02-02'), [
    '2027-01-30',
    '2027-01-31',
    '2027-02-01',
    '2027-02-02',
  ]);
});

test('朴素当地时间加减不跨时区', () => {
  assert.equal(addMinutes('2027-01-15T23:30', 45), '2027-01-16T00:15');
  assert.equal(minutesBetween('2027-01-16T02:10', '2027-01-15T23:30'), 160);
});

test('parseNaive / toDateStr 容错', () => {
  assert.equal(parseNaive('2027-01-15 08:05')?.getTime(), parseNaive('2027-01-15T08:05')?.getTime());
  assert.equal(parseNaive('bad'), null);
  assert.equal(toDateStr('2027-01-15T08:05'), '2027-01-15');
  assert.equal(toDateStr(null), null);
});

test('格式化等待时间', () => {
  assert.equal(fmtWait(45), '45分');
  assert.equal(fmtWait(150), '2小时30分');
  assert.equal(fmtWait(120), '2小时');
});

test('localNow 返回合法结构', () => {
  const n = localNow('Europe/Berlin');
  assert.match(n.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(n.time, /^\d{2}:\d{2}$/);
  assert.ok(n.minutes >= 0 && n.minutes <= 1439);
});

test('中文星期', () => {
  assert.equal(weekdayCn('2027-01-01'), '周五');
});
