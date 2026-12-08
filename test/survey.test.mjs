import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

import { alignDay, alignClock } from '../src/align.mjs'
import { switchTimeline, pathAt, mileage } from '../src/topology.mjs'
import {
  resolveCells,
  pulseTable,
  coverageIntervals,
  blindWindows,
  credibleRange,
  depressionWarning,
  spliceStatus,
} from '../src/coverage.mjs'
import {
  buildContext,
  buildReport,
  queryShelfCoverage,
  queryPromise,
  samplingWindows,
} from '../src/report.mjs'

const siteFile = JSON.parse(await readFile('data/site.json', 'utf8'))
const { events, orders } = JSON.parse(await readFile('data/workday.json', 'utf8'))
const samples = JSON.parse(await readFile('data/samples.json', 'utf8'))
const { site, devices } = siteFile

const ctx = buildContext({ site, devices, events, orders, samples })
const report = buildReport(ctx)

test('设备时钟按场地表偏移对齐，回绕后仍落回班次时间', () => {
  assert.equal(alignClock(65532, 65524), 8)
  assert.equal(alignClock(15, 65524), 27)
  const { observations, duplicates, issues } = alignDay(events, devices)
  assert.equal(observations.length, 10)
  assert.deepEqual(issues, [])
  const times = new Map(observations.map(o => [o.key, o.time]))
  assert.equal(times.get('old/1/1'), 8)
  assert.equal(times.get('old/1/3'), 62)
  assert.equal(times.get('new/1/3'), 74)
  assert.equal(duplicates.length, 1)
  assert.equal(duplicates[0].key, 'switch/1/1')
  assert.equal(duplicates[0].relay, 'backhaul')
  assert.equal(duplicates[0].received, 80)
  assert.equal(duplicates[0].firstReceived, 22)
})

test('光开关时间线以实际连路为准，请求未落实不算改接', () => {
  const { observations } = alignDay(events, devices)
  const segments = switchTimeline(observations, devices)
  assert.equal(segments.length, 3)
  assert.equal(segments[1].mismatch, true)
  assert.equal(segments[1].actual, 1)
  assert.equal(segments[2].mismatch, false)
  assert.equal(pathAt(segments, 41).actual, 1)
  assert.equal(pathAt(segments, 42).actual, 2)
  // relay 转来的重复开关采样不会在 80 秒再制造一次改接
  assert.equal(pathAt(segments, 80).actual, 2)
})

test('里程按改接时参考段换算：同一反射时间落在不同实际段', () => {
  assert.equal(mileage(17, { actual: 1 }, site), 17)
  assert.equal(mileage(17, { actual: 2 }, site), site.lengthM - 17)
  assert.equal(mileage(73, { actual: 1 }, site), 73)
})

test('长脉冲合并近端两片货架，短脉冲可以分开', () => {
  const longCells = resolveCells(site.zones, site.pulses.long.resolutionM)
  const shortCells = resolveCells(site.zones, site.pulses.short.resolutionM)
  assert.deepEqual(longCells.map(c => c.zones.join('+')), ['near-a+near-b', 'far'])
  assert.deepEqual(shortCells.map(c => c.zones.join('+')), ['near-a', 'near-b', 'far'])
  const pulses = pulseTable(site)
  assert.equal(pulses.get(1).name, 'short')
  assert.equal(pulses.get(2).name, 'long')
})

test('确证有效性：远端确证为 8/15/49/74，质量差与超量程各判退一条', () => {
  const far = ctx.confirmations.filter(c => c.valid && c.zone === 'far').map(c => c.time)
  assert.deepEqual(far, [8, 15, 49, 74])
  const invalid = ctx.confirmations.filter(c => !c.valid)
  assert.equal(invalid.length, 2)
  const bySource = new Map(invalid.map(c => [c.source, c.reason]))
  assert.equal(bySource.get('new/1/2'), 'poor-reflection')
  assert.equal(bySource.get('old/1/3'), 'out-of-range')
  // 换了光开关位置后，时延 17 落在远端 73m，短脉冲量程够不到
  const moved = ctx.confirmations.find(c => c.source === 'old/1/3')
  assert.equal(moved.mileage, 73)
  assert.equal(moved.pulse, 'short')
})

test('盲窗按当时确证计算，恢复后不回填历史断点', () => {
  const times = [8, 15, 49, 74]
  assert.deepEqual(coverageIntervals(times, site.farMaxGapSeconds), [[8, 41], [49, 100]])
  assert.deepEqual(blindWindows(times, site.farMaxGapSeconds, [10, 84]), [[41, 49]])
  // 49 秒恢复监测后，(41,49) 这段盲窗仍然保留
  const reportBlinds = report.zones.far.blindWindows
  assert.deepEqual(reportBlinds, [[41, 49]])
})

test('实际温度可信范围以独立标校为准，坏接头压低幅度被标记', () => {
  const range = credibleRange(ctx.confirmations, 'far')
  assert.deepEqual(range, { low: 33, high: 41, asOf: 49, basis: 'reference', shelf: 3 })
  const depression = depressionWarning(ctx.confirmations)
  assert.equal(depression.detected, true)
  assert.equal(depression.warnings[0].since, 27)
  assert.equal(depression.warnings[0].from, 68)
  assert.equal(depression.warnings[0].to, 55)
  assert.ok(depression.warnings[0].dropPct >= 10)
  assert.deepEqual(depression.attenuation, { band: 'A', from: 28, to: 38, since: 34, until: 74 })
})

test('新接段未获独立标校与段内分辨读数，不交付', () => {
  const status = spliceStatus(ctx.confirmations, site, orders.find(o => o.segment))
  assert.equal(status.status, 'undelivered')
  assert.deepEqual(status.missing.sort(), ['independent-calibration', 'resolving-observation'])
  const adjacent = status.requirements.find(r => r.id === 'adjacent-zones')
  assert.equal(adjacent.met, true)
  assert.ok(status.nextStep.includes('另一套光路与班次'))
})

test('业务来件：巡视带盲窗交付、新接段未交付、细看仅合并格、承诺为标签级', () => {
  const byId = new Map(report.orders.map(o => [o.id, o]))
  const watch = byId.get('far-watch')
  assert.equal(watch.status, 'partial')
  assert.deepEqual(watch.blindWindows, [[41, 49]])
  assert.deepEqual(watch.delivered.map(d => d.range), [[10, 41], [49, 84]])
  // 已交付范围保留原拓扑与参照
  assert.deepEqual(watch.delivered[0].confirmations.map(c => c.topology.link), [1, 1])
  assert.deepEqual(watch.delivered[1].confirmations.map(c => c.topology.link), [2, 2])
  assert.equal(byId.get('dry-splice').status, 'undelivered')
  const review = byId.get('near-review')
  assert.equal(review.status, 'merged-only')
  assert.deepEqual(review.feasibleLookWindows, [[32, 41], [49, 75]])
  assert.deepEqual(review.separateConfirmations, { 'near-a': [], 'near-b': [] })
  const promise = byId.get('next-coverage')
  assert.equal(promise.level, 'tagged')
  assert.equal(promise.confirmedThrough, 75)
})

test('长短脉冲的确证不进同一实际采样窗', () => {
  const windows = samplingWindows(ctx.confirmations)
  for (const w of windows) {
    const pulses = new Set(w.confirmations.map(c => c.pulse ?? w.pulse))
    assert.equal(pulses.size, 1)
  }
  const keys = windows.map(w => `${w.device}/${w.pulse}`).sort()
  assert.deepEqual(keys, ['new/dual', 'old/long', 'reference/tag'])
  // 短脉冲那一趟（62 秒）没有任何有效确证，不构成采样窗
  assert.ok(!keys.includes('old/short'))
})

test('独立小块原码按周期编号挂回，缺块与质量为 0 的扫频印证', () => {
  assert.deepEqual(report.samples.retained, [19, 20, 21, 41, 44])
  assert.deepEqual(report.samples.missing, [42])
  const byPeriod = new Map(ctx.confirmations.filter(c => c.period != null).map(c => [c.period, c]))
  assert.equal(byPeriod.get(42).rawBlock.retained, false)
  assert.equal(byPeriod.get(42).reason, 'poor-reflection')
  assert.ok(byPeriod.get(20).rawBlock.mean < byPeriod.get(19).rawBlock.mean)
})

test('管理员查询：同一货架当前覆盖、过去盲窗、调脉冲前承诺级别', () => {
  const shelf3 = queryShelfCoverage(ctx, 3, 80)
  assert.equal(shelf3.zone, 'far')
  assert.equal(shelf3.level, 'full')
  assert.equal(shelf3.confirmedThrough, 100)
  assert.deepEqual(shelf3.blindWindows, [[41, 49]])
  const shelf3Tagged = queryShelfCoverage(ctx, 3, 50)
  assert.equal(shelf3Tagged.level, 'tagged')
  assert.equal(shelf3Tagged.confirmedThrough, 75)
  const shelf1 = queryShelfCoverage(ctx, 1, 40)
  assert.equal(shelf1.level, 'merged')
  assert.equal(shelf1.cell, 'near-a+near-b')
  assert.equal(queryPromise(ctx, 'far', 65).level, 'tagged')
  const later = queryPromise(ctx, 'far', 80)
  assert.equal(later.level, 'full')
  assert.deepEqual(later.instruments.map(i => i.device), ['new'])
})

async function runSurvey(args) {
  const child = spawn(process.execPath, ['bench/survey.mjs', ...args], { stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.on('data', chunk => { out += chunk })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0)
  return JSON.parse(out)
}

test('survey 命令行可出全班报告并回答管理查询', { timeout: 8000 }, async () => {
  const full = await runSurvey([])
  assert.equal(full.orders.length, 4)
  assert.equal(full.shift.observations, 10)
  const coverage = await runSurvey(['coverage', '--shelf', '3', '--at', '80'])
  assert.equal(coverage.level, 'full')
  const promise = await runSurvey(['promise', '--zone', 'far', '--at', '65'])
  assert.equal(promise.level, 'tagged')
  const blinds = await runSurvey(['blind-windows', '--zone', 'far'])
  assert.deepEqual(blinds.blindWindows, [[41, 49]])
})
