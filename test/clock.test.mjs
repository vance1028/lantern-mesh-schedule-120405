import assert from 'node:assert/strict';
import test from 'node:test';
import { ClockModel, LogicalClock } from '../lib/clock.mjs';

test('时钟换算按锚点+容差+漂移给出保守区间，且随距离展宽', () => {
  const clock = new ClockModel({ driftPpm: { a1: 50, a2: 22 } });
  clock.addAnchor({ node: 'a1', boot: 4, localMs: 1089, siteMs: 8100, toleranceMs: 24, seq: 8 });
  // play sinceMs=0（旧灯本地时钟原点附近）-> 名义 site = 8100 + (0-1089) = 7011。
  const asSite = clock.localToSite('a1', 4, 0);
  assert.equal(asSite.available, true);
  assert.equal(asSite.center, 7011);
  // 误差界 24 + 漂移上界 ceil(50*1089/1e6)=1 -> 半径 25。
  assert.equal(asSite.low, 6986);
  assert.equal(asSite.high, 7036);

  // 距锚点约 48.9s：漂移项约 2.45ms（向上取整 3），区间相应展宽。
  const fire = clock.localToSite('a1', 4, 49999);
  assert.equal(fire.center, 57010);
  assert.ok(fire.high - fire.center >= 27, `半径应含容差24+漂移3，实际 ${fire.high - fire.center}`);
});

test('syncErrorMs 与锚点容差取覆盖性较大者；不同启动周期严格隔离', () => {
  const clock = new ClockModel({ driftPpm: { a2: 22 } });
  clock.setServiceError('a2', 75);
  clock.addAnchor({ node: 'a2', boot: 4, localMs: 510, siteMs: 28900, toleranceMs: 46, seq: 17 });
  const mapped = clock.localToSite('a2', 4, 2690);
  // 中心 28900+(2690-510)=31080；半径 75 + ceil(22*2180/1e6)=1 -> 76。
  assert.equal(mapped.center, 31080);
  assert.equal(mapped.low, 31004);
  assert.equal(mapped.high, 31156);

  // boot5 没有锚点 -> 不可换算，不能借用 boot4 的时基。
  assert.equal(clock.localToSite('a2', 5, 2390).available, false);

  const inverse = clock.siteToLocal('a2', 4, 56990);
  assert.equal(inverse.available, true);
  assert.equal(inverse.center, 510 + (56990 - 28900)); // 28600
  assert.ok(inverse.low <= 28524 && inverse.high >= 28676);
});

test('同一连续指示组的开播偏差：小抖动保证在 140ms 内，大偏差被检出', () => {
  const clock = new ClockModel({ driftPpm: { a1: 50, a2: 22 } });
  clock.setServiceError('a2', 75);
  clock.addAnchor({ node: 'a1', boot: 4, localMs: 1089, siteMs: 8100, toleranceMs: 24 });
  clock.addAnchor({ node: 'a2', boot: 5, localMs: 500, siteMs: 55100, toleranceMs: 40 });

  const tight = clock.checkGroup([
    { node: 'a1', boot: 4, sinceMs: 49999 }, // 名义 site 57010
    { node: 'a2', boot: 5, sinceMs: 2390 },   // 名义 site 56990
  ], { toleranceMs: 140 });
  assert.equal(tight.nominalGapMs, 20);
  assert.equal(tight.nominalWithin, true);
  assert.equal(tight.guaranteedWithin, true, `保守上界 ${tight.worstCaseGapMs}`);
  assert.ok(tight.worstCaseGapMs <= 140);

  const wide = clock.checkGroup([
    { node: 'a1', boot: 4, sinceMs: 49999 },  // 57010
    { node: 'a2', boot: 5, sinceMs: 3000 },    // 名义 site 57600，差 590ms
  ], { toleranceMs: 140 });
  assert.equal(wide.nominalWithin, false);
  assert.equal(wide.guaranteedWithin, false);
});

test('时间戳时基分类：与锚点现场轴重合的读数标为 site，本地轴标为 local', () => {
  const clock = new ClockModel({ driftPpm: { a2: 22 } });
  clock.addAnchor({ node: 'a2', boot: 4, localMs: 510, siteMs: 28900, toleranceMs: 46 });
  const siteLike = clock.classifyTimestamp('a2', 4, 28900);
  assert.equal(siteLike.basis, 'site');
  const localLike = clock.classifyTimestamp('a2', 4, 510);
  assert.ok(['local', 'ambiguous'].includes(localLike.basis));
});

test('逻辑时钟单调不前拨', () => {
  const clock = new LogicalClock(100);
  assert.equal(clock.set(100), 100);
  assert.equal(clock.advance(50), 150);
  assert.throws(() => clock.set(149), /不能回拨/);
  assert.throws(() => clock.set(-1), /非负整数/);
});
