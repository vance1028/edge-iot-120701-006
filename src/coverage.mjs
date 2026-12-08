// 覆盖判定：脉宽能力、采样格归并、确证有效性、盲窗、可信范围与新接段核验。
//
// 约定（交付合同口径）：
// - 脉宽量程按楼层图里程核定，不按仪表端物理时延；同一询问机每回只能使用一个脉宽。
// - 长脉冲量程覆盖远端并保持约定的深货位观察频度，但近端两片货架合并在同一采样宽度。
// - 短脉冲可区分新接段与旁边升温，但量程够不到远端，远端只能靠次数有限的独立标签核查。
// - 新仪双波段读数不按旧仪脉宽码分类，按最宽脉宽的足迹归并采样格，质量为 0 时无效。
// - 长、短脉冲的确证不计入同一实际采样窗（采样窗按 设备/脉宽 分别归集）。

import { mileage, pathAt } from './topology.mjs'

export const DUAL_PULSE = 'dual'
export const TAG_PULSE = 'tag'

// 脉宽码按场地表 pulses 的声明顺序从 1 编号
export function pulseTable(site) {
  return new Map(Object.entries(site.pulses).map(([name, spec], index) => [index + 1, { name, ...spec }]))
}

export function dualPulseName(site) {
  let best = null
  for (const pulse of pulseTable(site).values()) {
    if (!best || pulse.resolutionM >= best.resolutionM) best = pulse
  }
  return best.name
}

// 按采样宽度归并相邻区位：合得进一个采样宽度的两片货架只报一个合并格
export function resolveCells(zones, resolutionM) {
  const sorted = Object.entries(zones)
    .map(([name, [start, end]]) => ({ name, start, end }))
    .sort((a, b) => a.start - b.start)
  const cells = []
  for (const zone of sorted) {
    const last = cells[cells.length - 1]
    if (last && zone.end - last.start <= resolutionM) {
      last.zones.push(zone.name)
      last.end = zone.end
    } else {
      cells.push({ zones: [zone.name], start: zone.start, end: zone.end })
    }
  }
  return cells
}

// 货架号按场地表 zones 的声明顺序对应区位（1 起）
export function shelfZone(site, shelf) {
  const names = Object.keys(site.zones)
  return names[shelf - 1] ?? null
}

export function zoneOfMileage(site, m) {
  for (const [name, [start, end]] of Object.entries(site.zones)) {
    if (m >= start && m <= end) return name
  }
  return null
}

export function cellOfMileage(cells, m) {
  return cells.find(cell => m >= cell.start && m <= cell.end) ?? null
}

// 把对齐后的观测转成带有效性判定的确证（switch 观测只影响拓扑，不构成温度确证）
export function gatherConfirmations(observations, segments, site) {
  const pulses = pulseTable(site)
  const dual = [...pulses.values()].find(p => p.name === dualPulseName(site))
  const out = []
  for (const obs of observations) {
    const path = pathAt(segments, obs.time)
    const topology = { link: path.actual, end: path.end }
    if (obs.device === 'old' || obs.device === 'new') {
      const isOld = obs.device === 'old'
      const pulse = isOld ? pulses.get(obs.fields.pulseCode) : dual
      const at = mileage(obs.fields.delay, path, site)
      let valid = Boolean(pulse) && at >= 0 && at <= pulse.rangeM
      let reason = null
      if (!pulse) reason = 'unknown-pulse-code'
      else if (!(at >= 0 && at <= pulse.rangeM)) reason = 'out-of-range'
      if (!isOld && obs.fields.quality < 1) {
        valid = false
        reason = 'poor-reflection'
      }
      out.push({
        time: obs.time,
        device: obs.device,
        kind: 'interrogator',
        pulse: isOld ? (pulse?.name ?? `code-${obs.fields.pulseCode}`) : DUAL_PULSE,
        pulseCode: isOld ? obs.fields.pulseCode : null,
        delay: obs.fields.delay,
        mileage: at,
        resolutionM: pulse?.resolutionM ?? null,
        topology,
        valid,
        reason,
        intensity: isOld ? obs.fields.intensity : null,
        quality: isOld ? null : obs.fields.quality,
        attA: isOld ? null : obs.fields.attA,
        attB: isOld ? null : obs.fields.attB,
        period: obs.fields.period,
        source: obs.key,
      })
    } else if (obs.device === 'reference') {
      const zone = shelfZone(site, obs.fields.shelf)
      out.push({
        time: obs.time,
        device: obs.device,
        kind: 'tag',
        pulse: TAG_PULSE,
        pulseCode: null,
        delay: null,
        mileage: null,
        resolutionM: null,
        topology,
        valid: zone !== null,
        reason: zone ? null : 'unknown-shelf',
        shelf: obs.fields.shelf,
        zone,
        tempLow: obs.fields.tempLow,
        tempHigh: obs.fields.tempHigh,
        source: obs.key,
      })
    }
  }
  return out
}

// 给每条确证标注它落在哪个区位、哪个采样格（按各自脉宽的足迹）
export function locateConfirmations(confirmations, site) {
  const cellsByPulse = new Map()
  for (const pulse of pulseTable(site).values()) {
    cellsByPulse.set(pulse.name, resolveCells(site.zones, pulse.resolutionM))
  }
  const dualCells = cellsByPulse.get(dualPulseName(site))
  for (const c of confirmations) {
    if (c.kind === 'tag') {
      c.cell = c.zone
      continue
    }
    c.zone = c.mileage === null ? null : zoneOfMileage(site, c.mileage)
    const cells = c.pulse === DUAL_PULSE ? dualCells : cellsByPulse.get(c.pulse)
    const cell = cells && c.mileage !== null ? cellOfMileage(cells, c.mileage) : null
    c.cell = cell ? cell.zones.join('+') : null
  }
  return confirmations
}

// 每次确证把已确认监测延长 maxGap 秒
export function coverageIntervals(times, maxGap) {
  const sorted = [...times].sort((a, b) => a - b)
  const intervals = []
  for (const t of sorted) {
    const last = intervals[intervals.length - 1]
    if (last && t <= last[1]) last[1] = Math.max(last[1], t + maxGap)
    else intervals.push([t, t + maxGap])
  }
  return intervals
}

// 盲窗只按当时的确证时刻计算；后来恢复的位置不回填历史断点
export function blindWindows(times, maxGap, [from, to]) {
  const blinds = []
  let covered = -Infinity
  for (const t of [...times].sort((a, b) => a - b)) {
    if (t > to) break
    if (t > covered && t > from) blinds.push([Math.max(covered, from), t])
    covered = Math.max(covered, t + maxGap)
  }
  if (covered < to) blinds.push([Math.max(covered, from), to])
  return blinds.filter(([a, b]) => b > a)
}

// 实际温度可信范围以独立标校为准（坏接头会压低远处温度幅度，表观值不可靠）
export function credibleRange(confirmations, zone) {
  const tags = confirmations
    .filter(c => c.kind === 'tag' && c.valid && c.zone === zone)
    .sort((a, b) => a.time - b.time)
  const latest = tags[tags.length - 1]
  if (!latest) return null
  return { low: latest.tempLow, high: latest.tempHigh, asOf: latest.time, basis: 'reference', shelf: latest.shelf }
}

// 坏接头检测：同一连路上旧仪强度较此前峰值下跌一成以上即标记；
// 新仪双波段衰减同步上升作为旁证。
export function depressionWarning(confirmations) {
  const byLink = new Map()
  const olds = confirmations
    .filter(c => c.device === 'old' && c.valid)
    .sort((a, b) => a.time - b.time)
  for (const c of olds) {
    const link = c.topology.link
    const state = byLink.get(link) ?? { peak: -Infinity, warning: null }
    if (!state.warning && state.peak > 0 && c.intensity <= state.peak * 0.9) {
      state.warning = {
        since: c.time,
        link,
        from: state.peak,
        to: c.intensity,
        dropPct: Math.round((1 - c.intensity / state.peak) * 1000) / 10,
      }
    }
    state.peak = Math.max(state.peak, c.intensity)
    byLink.set(link, state)
  }
  const warnings = [...byLink.values()].map(state => state.warning).filter(Boolean)
  const news = confirmations
    .filter(c => c.device === 'new' && c.valid)
    .sort((a, b) => a.time - b.time)
  let attenuation = null
  if (news.length >= 2) {
    const first = news[0]
    const last = news[news.length - 1]
    if (last.attA - first.attA >= 5) {
      attenuation = { band: 'A', from: first.attA, to: last.attA, since: first.time, until: last.time }
    }
  }
  return {
    detected: warnings.length > 0,
    warnings,
    attenuation,
    note: warnings.length ? '坏接头压低远处温度幅度，表观幅度偏低，可信范围以独立标校为准' : null,
  }
}

export function adjacentZones(site, segment) {
  const sorted = Object.entries(site.zones)
    .map(([name, range]) => ({ name, range }))
    .sort((a, b) => a.range[0] - b.range[0])
  const below = [...sorted].reverse().find(z => z.range[1] < segment[0])
  const above = sorted.find(z => z.range[0] > segment[1])
  return [below?.name ?? null, above?.name ?? null].filter(Boolean)
}

// 新接段只在独立标校和相邻区位可核实后交付
export function spliceStatus(confirmations, site, order = {}) {
  const segment = site.splice
  const since = order.at ?? -Infinity
  const width = segment[1] - segment[0]
  const after = confirmations.filter(c => c.valid && c.time >= since)
  const resolving = after.filter(c =>
    c.mileage !== null && c.mileage >= segment[0] && c.mileage <= segment[1] &&
    c.resolutionM !== null && c.resolutionM <= width)
  const calibrated = after.filter(c => {
    if (c.kind !== 'tag' || !c.zone) return false
    const range = site.zones[c.zone]
    return range[0] <= segment[1] && range[1] >= segment[0]
  })
  const adjacent = adjacentZones(site, segment).map(name => ({
    zone: name,
    confirmed: after.some(c => c.zone === name),
    times: after.filter(c => c.zone === name).map(c => c.time),
  }))
  const requirements = [
    {
      id: 'resolving-observation',
      met: resolving.length > 0,
      detail: `段内须有分辨率不超过 ${width}m 的读数（短脉冲才能区分新接段和旁边升温）`,
      evidence: resolving.map(c => c.source),
    },
    {
      id: 'independent-calibration',
      met: calibrated.length > 0,
      detail: '新接段须被独立标校覆盖',
      evidence: calibrated.map(c => c.source),
    },
    {
      id: 'adjacent-zones',
      met: adjacent.length > 0 && adjacent.every(a => a.confirmed),
      detail: '相邻区位须可核实',
      zones: adjacent,
    },
  ]
  const missing = requirements.filter(r => !r.met).map(r => r.id)
  return {
    segment: [...segment],
    since: since === -Infinity ? null : since,
    status: missing.length === 0 ? 'deliverable' : 'undelivered',
    missing,
    requirements,
    nextStep: missing.length === 0 ? null : '需从另一套光路与班次重新办一次真实改接',
  }
}
