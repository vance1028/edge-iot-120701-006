// 班次合成与交付：把对齐后的观测、拓扑、确证汇总成报告，
// 办理业务来件（巡视、新接段、细看、调脉冲前承诺），并回答管理员的三个问题：
// 同一货架的当前覆盖、过去的盲窗、下一次调脉冲前可承诺的监测级别。

import { alignDay } from './align.mjs'
import { switchTimeline, pathAt } from './topology.mjs'
import {
  pulseTable,
  dualPulseName,
  resolveCells,
  shelfZone,
  gatherConfirmations,
  locateConfirmations,
  coverageIntervals,
  blindWindows,
  credibleRange,
  depressionWarning,
  spliceStatus,
} from './coverage.mjs'

export function buildContext({ site, devices, events, orders = [], samples = null }) {
  const { observations, duplicates, issues } = alignDay(events, devices)
  const segments = switchTimeline(observations, devices)
  const confirmations = gatherConfirmations(observations, segments, site)
  locateConfirmations(confirmations, site)
  const sampleInfo = samples ? attachSamples(confirmations, samples) : null
  confirmations.sort((a, b) => a.time - b.time)
  return { site, devices, orders, observations, duplicates, issues, segments, confirmations, sampleInfo }
}

// 独立保留的小块原码按周期编号挂回各次扫频；缺块与质量为 0 的扫频互相印证
function attachSamples(confirmations, samples) {
  const blocks = new Map(samples.blocks.map(block => [block.block, block.values]))
  const retained = []
  const missing = []
  for (const c of confirmations) {
    if (c.period === undefined || c.period === null) continue
    const values = blocks.get(c.period)
    if (values) {
      const mean = values.reduce((a, b) => a + b, 0) / values.length
      c.rawBlock = { retained: true, count: values.length, mean: Math.round(mean * 10) / 10 }
      retained.push(c.period)
    } else {
      c.rawBlock = { retained: false }
      missing.push(c.period)
    }
  }
  retained.sort((a, b) => a - b)
  missing.sort((a, b) => a - b)
  return { channel: samples.channel, units: samples.units, retained, missing }
}

export function stamp(c) {
  return { time: c.time, device: c.device, pulse: c.pulse, mileage: c.mileage, topology: c.topology, source: c.source }
}

function maxGapFor(site, zone) {
  return zone === site.alternate.zone ? site.farMaxGapSeconds : null
}

export function zoneTimes(ctx, zone) {
  return ctx.confirmations.filter(c => c.valid && c.zone === zone).map(c => c.time)
}

// 过去的盲窗：默认取该区位巡视来件的窗口，否则取首末确证之间
export function queryBlindWindows(ctx, zone, from, through) {
  const maxGap = maxGapFor(ctx.site, zone)
  const times = zoneTimes(ctx, zone)
  if (maxGap === null) return { zone, blindWindows: [], note: '该区位无约定观察频度' }
  const watch = ctx.orders.find(o => o.zone === zone && o.through !== undefined)
  const start = from ?? watch?.at ?? times[0] ?? 0
  const end = through ?? watch?.through ?? times[times.length - 1] ?? start
  return { zone, maxGap, window: [start, end], blindWindows: blindWindows(times, maxGap, [start, end]) }
}

// 下一次要调脉冲前可承诺的监测级别：
// full = 询问机直接覆盖且在量程内；tagged = 只能靠独立标签核查；blind = 无可承诺
export function queryPromise(ctx, zone, at) {
  const { site } = ctx
  const time = at ?? Math.max(...ctx.confirmations.map(c => c.time))
  const path = pathAt(ctx.segments, time)
  const range = site.zones[zone]
  const pulses = new Map([...pulseTable(site).values()].map(p => [p.name, p]))
  const before = ctx.confirmations.filter(c => c.time <= time)
  const lastOld = [...before].reverse().find(c => c.device === 'old')
  const lastNew = [...before].reverse().find(c => c.device === 'new')
  const instruments = []
  if (lastOld && (pulses.get(lastOld.pulse)?.rangeM ?? 0) >= range[1]) {
    instruments.push({ device: 'old', pulse: lastOld.pulse })
  }
  if (lastNew && lastNew.quality >= 1 && pulses.get(dualPulseName(site)).rangeM >= range[1]) {
    instruments.push({ device: 'new', pulse: 'dual' })
  }
  const maxGap = maxGapFor(site, zone)
  const tagOk = zone === site.alternate.zone && (maxGap === null || site.alternate.sampleSeconds <= maxGap)
  const level = instruments.length ? 'full' : tagOk ? 'tagged' : 'blind'
  const times = zoneTimes(ctx, zone).filter(t => t <= time)
  const confirmedThrough = times.length && maxGap !== null ? times[times.length - 1] + maxGap : null
  const note = level === 'full'
    ? '调脉冲前可承诺询问机直接覆盖'
    : level === 'tagged'
      ? `调脉冲前只能承诺独立标签核查（每 ${site.alternate.sampleSeconds}s 一次，每次 ${site.alternate.validReads} 个有效读数）`
      : '调脉冲前无可承诺的监测级别'
  return {
    zone,
    at: time,
    level,
    instruments,
    path: { link: path.actual, end: path.end },
    confirmedThrough,
    alternate: tagOk ? { sampleSeconds: site.alternate.sampleSeconds, validReads: site.alternate.validReads } : null,
    note,
  }
}

// 同一货架的当前覆盖
export function queryShelfCoverage(ctx, shelf, at) {
  const { site } = ctx
  const zone = shelfZone(site, shelf)
  const time = at ?? Math.max(...ctx.confirmations.map(c => c.time))
  if (!zone) return { shelf, at: time, level: 'blind', error: 'unknown-shelf' }
  const maxGap = maxGapFor(site, zone)
  const blinds = queryBlindWindows(ctx, zone).blindWindows
  const direct = ctx.confirmations.filter(c => c.valid && c.zone === zone && c.time <= time)
  if (direct.length) {
    const last = direct[direct.length - 1]
    const through = maxGap !== null ? last.time + maxGap : null
    const expired = through !== null && time > through
    return {
      shelf,
      zone,
      at: time,
      level: expired ? 'blind' : last.kind === 'tag' ? 'tagged' : 'full',
      confirmedThrough: through,
      lastConfirmation: stamp(last),
      blindWindows: blinds,
    }
  }
  const cellHits = ctx.confirmations.filter(c =>
    c.valid && c.cell && c.cell.split('+').includes(zone) && c.time <= time)
  if (cellHits.length) {
    const last = cellHits[cellHits.length - 1]
    return {
      shelf,
      zone,
      at: time,
      level: 'merged',
      cell: last.cell,
      lastConfirmation: stamp(last),
      note: '与相邻货架合并在同一采样宽度，未能单独确证',
      blindWindows: blinds,
    }
  }
  return { shelf, zone, at: time, level: 'blind', blindWindows: blinds }
}

function zoneSummary(ctx, zone) {
  const { site } = ctx
  const direct = ctx.confirmations.filter(c => c.valid && c.zone === zone)
  const cells = {}
  for (const c of ctx.confirmations.filter(c => c.valid && c.cell && c.cell.split('+').includes(zone))) {
    (cells[c.cell] ??= []).push(c.time)
  }
  const summary = { range: site.zones[zone], confirmations: direct.map(stamp), cells }
  const maxGap = maxGapFor(site, zone)
  if (maxGap !== null) {
    const times = direct.map(c => c.time)
    summary.maxGap = maxGap
    summary.coverageIntervals = coverageIntervals(times, maxGap)
    summary.blindWindows = queryBlindWindows(ctx, zone).blindWindows
    summary.credibleRange = credibleRange(ctx.confirmations, zone)
  }
  return summary
}

// 巡视来件：已交付范围保留原拓扑与参照；恢复的位置不回填历史盲窗
function watchOrder(ctx, order) {
  const maxGap = maxGapFor(ctx.site, order.zone)
  const times = zoneTimes(ctx, order.zone)
  if (maxGap === null) {
    return { id: order.id, kind: 'watch', zone: order.zone, status: 'uncontracted', note: '该区位无约定观察频度' }
  }
  const intervals = coverageIntervals(times, maxGap)
  const blinds = blindWindows(times, maxGap, [order.at, order.through])
  const valid = ctx.confirmations.filter(c => c.valid && c.zone === order.zone)
  const delivered = intervals
    .map(([a, b]) => [Math.max(a, order.at), Math.min(b, order.through)])
    .filter(([a, b]) => a < b)
    .map(([a, b]) => ({
      range: [a, b],
      confirmations: valid.filter(c => c.time <= b && c.time + maxGap >= a).map(stamp),
    }))
  return {
    id: order.id,
    kind: 'watch',
    zone: order.zone,
    window: [order.at, order.through],
    maxGap,
    status: blinds.length ? 'partial' : 'met',
    blindWindows: blinds,
    delivered,
    note: '已交付范围保留原拓扑与参照；恢复的位置不回填历史盲窗',
  }
}

function spliceOrder(ctx, order) {
  const status = spliceStatus(ctx.confirmations, ctx.site, order)
  return { id: order.id, kind: 'splice', latest: order.latest ?? null, ...status }
}

// 细看近端两片货架：长脉冲下两片合并在同一采样宽度，须短脉冲才能分开；
// 细看期间远端只靠独立标签核查，可行窗口取标签确证的有效期
function reviewOrder(ctx, order) {
  const { site } = ctx
  const pulses = [...pulseTable(site).values()]
  const longRes = Math.max(...pulses.map(p => p.resolutionM))
  const shortRes = Math.min(...pulses.map(p => p.resolutionM))
  const picked = Object.fromEntries(order.zones.map(z => [z, site.zones[z]]))
  const mergedCells = resolveCells(picked, longRes)
  const mergedNames = mergedCells.map(cell => cell.zones.join('+'))
  const separate = {}
  for (const z of order.zones) {
    separate[z] = ctx.confirmations
      .filter(c => c.valid && c.zone === z && c.cell === z)
      .map(c => c.time)
  }
  const cellHits = ctx.confirmations
    .filter(c => c.valid && c.cell && mergedNames.includes(c.cell))
    .map(c => c.time)
  const alt = site.alternate
  const maxGap = maxGapFor(site, alt.zone)
  const tagTimes = ctx.confirmations
    .filter(c => c.valid && c.kind === 'tag' && c.zone === alt.zone)
    .map(c => c.time)
  const feasible = coverageIntervals(tagTimes, maxGap)
    .map(([a, b]) => [Math.max(a, order.at), Math.min(b, order.latest ?? b)])
    .filter(([a, b]) => a <= b)
  return {
    id: order.id,
    kind: 'review',
    zones: order.zones,
    latest: order.latest ?? null,
    status: Object.values(separate).every(t => t.length === 0) ? 'merged-only' : 'resolved',
    mergedCell: mergedCells.length < order.zones.length ? mergedNames : null,
    cellConfirmations: cellHits,
    separateConfirmations: separate,
    resolution: { merged: longRes, separate: shortRes },
    feasibleLookWindows: feasible,
    requires: { pulse: 'short', path: 'link-1', farFallback: 'alternate-tags' },
    note: '细看须用短脉冲；期间远端只靠独立标签核查；长短脉冲确证不计入同一实际采样窗',
  }
}

function promiseOrder(ctx, order) {
  return { id: order.id, kind: 'promise', ...queryPromise(ctx, order.zone, order.at) }
}

export function processOrder(ctx, order) {
  if (order.segment) return spliceOrder(ctx, order)
  if (order.zones) return reviewOrder(ctx, order)
  if (order.zone && order.through !== undefined) return watchOrder(ctx, order)
  if (order.zone) return promiseOrder(ctx, order)
  return { id: order.id ?? null, kind: 'unknown', status: 'unknown-order' }
}

// 采样窗按 设备/脉宽 分别归集：长、短脉冲的确证不会算进同一实际采样窗
export function samplingWindows(confirmations) {
  const windows = new Map()
  for (const c of confirmations.filter(c => c.valid)) {
    const key = `${c.device}/${c.pulse}`
    if (!windows.has(key)) windows.set(key, { device: c.device, pulse: c.pulse, confirmations: [] })
    windows.get(key).confirmations.push({ time: c.time, zone: c.zone, cell: c.cell, source: c.source })
  }
  return [...windows.values()]
}

export function buildReport(ctx) {
  const { site, orders } = ctx
  const zones = Object.fromEntries(Object.keys(site.zones).map(z => [z, zoneSummary(ctx, z)]))
  const pulses = [...pulseTable(site).values()]
  return {
    shift: {
      events: ctx.observations.length + ctx.duplicates.length,
      observations: ctx.observations.length,
      duplicates: ctx.duplicates.map(d => ({
        key: d.key, relay: d.relay, received: d.received, firstReceived: d.firstReceived,
      })),
      issues: ctx.issues,
      span: [ctx.observations[0]?.time ?? null, ctx.observations[ctx.observations.length - 1]?.time ?? null],
    },
    topology: {
      referenceSegment: [...site.splice],
      segments: ctx.segments.map(s => ({ ...s, time: s.time === -Infinity ? null : s.time })),
    },
    pulses: Object.fromEntries(pulses.map(p => [p.name, { resolutionM: p.resolutionM, rangeM: p.rangeM }])),
    cells: Object.fromEntries(pulses.map(p => [p.name, resolveCells(site.zones, p.resolutionM)])),
    confirmations: ctx.confirmations,
    invalid: ctx.confirmations
      .filter(c => !c.valid)
      .map(c => ({ time: c.time, device: c.device, reason: c.reason, source: c.source })),
    zones,
    splice: spliceStatus(ctx.confirmations, site, orders.find(o => o.segment) ?? {}),
    depression: depressionWarning(ctx.confirmations),
    samplingWindows: samplingWindows(ctx.confirmations),
    samples: ctx.sampleInfo,
    orders: orders.map(o => processOrder(ctx, o)),
  }
}
