// 光开关拓扑时间线与里程换算。
// 换了光开关的位置以后，同一个反射时间可能落在不同实际段：
// 1 号连路从近端接口计里程，2 号连路从另一端计里程（lengthM - 时延槽）。
// 换算以改接时所用的参考段（场地表 splice）为准，并随读数一起留痕。

export function switchTimeline(observations, devices) {
  const device = devices.find(candidate => candidate.name === 'switch')
  if (!device) throw new Error('设备表缺少 switch')
  const [requested, actual, end] = device.idle
  const segments = [{
    time: -Infinity, requested, actual, end,
    mismatch: requested !== actual, source: 'idle',
  }]
  for (const obs of observations) {
    if (obs.device !== 'switch') continue
    const { requested: req, actual: act, end: e } = obs.fields
    segments.push({ time: obs.time, requested: req, actual: act, end: e, mismatch: req !== act, source: obs.key })
  }
  segments.sort((a, b) => a.time - b.time)
  return segments
}

// 某一时刻实际生效的连路（以实际连路为准，请求未落实的不算）
export function pathAt(segments, time) {
  let current = segments[0]
  for (const segment of segments) {
    if (segment.time <= time) current = segment
    else break
  }
  return current
}

export function mileage(delay, path, site) {
  return path.actual <= 1 ? delay : site.lengthM - delay
}
