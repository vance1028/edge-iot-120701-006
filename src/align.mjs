// 时钟对齐、回绕处理与 relay 去重。
// 每台设备的 clock 是独立本机秒（可回绕），场地表给出 offset 与 maxErrorSeconds；
// 备用链路可能转来同一设备采样（relay 标记），同一 设备/重启号/序号 只取先到的一份。

export const CLOCK_MOD = 65536

export function alignClock(clock, offset) {
  return (((clock - offset) % CLOCK_MOD) + CLOCK_MOD) % CLOCK_MOD
}

// 环形时钟上的最小有向距离 a-b
export function clockDelta(a, b) {
  let d = (((a - b) % CLOCK_MOD) + CLOCK_MOD) % CLOCK_MOD
  if (d > CLOCK_MOD / 2) d -= CLOCK_MOD
  return d
}

const DECODERS = {
  // 端号、时延槽、强度、脉宽码、周期
  old: ([end, delay, intensity, pulseCode, period]) => ({ end, delay, intensity, pulseCode, period }),
  // 端号、时延槽、波段 A 和 B 衰减、质量、周期
  new: ([end, delay, attA, attB, quality, period]) => ({ end, delay, attA, attB, quality, period }),
  // 请求连路、实际连路、端头、命令
  switch: ([requested, actual, end, command]) => ({ requested, actual, end, command }),
  // 货架号、实测温度下上界、触发号
  reference: ([shelf, tempLow, tempHigh, trigger]) => ({ shelf, tempLow, tempHigh, trigger }),
}

export function decodeValues(name, values) {
  const decode = DECODERS[name]
  if (!decode) throw new Error(`未登记的设备类: ${name}`)
  return decode(values)
}

export function alignDay(events, devices) {
  const byName = new Map(devices.map(device => [device.name, device]))
  const seen = new Map()
  const observations = []
  const duplicates = []
  const issues = []
  for (const [index, event] of events.entries()) {
    const device = byName.get(event.device)
    if (!device) {
      issues.push({ index, device: event.device ?? null, reason: 'unknown-device' })
      continue
    }
    if (!Array.isArray(event.values) || event.values.length !== device.width) {
      issues.push({ index, device: event.device, reason: 'bad-width' })
      continue
    }
    const time = alignClock(event.clock, device.offset)
    const skew = clockDelta(time, event.reference)
    const record = {
      key: `${event.device}/${event.boot}/${event.sequence}`,
      device: event.device,
      boot: event.boot,
      sequence: event.sequence,
      time,
      reference: event.reference,
      received: event.received,
      skew,
      clockOk: Math.abs(skew) <= device.maxErrorSeconds,
      relay: event.relay ?? null,
      fields: decodeValues(event.device, event.values),
    }
    if (seen.has(record.key)) {
      duplicates.push({ ...record, firstReceived: seen.get(record.key).received })
      continue
    }
    seen.set(record.key, record)
    if (!record.clockOk) issues.push({ index, device: record.device, reason: 'clock-skew', skew: record.skew })
    observations.push(record)
  }
  observations.sort((a, b) => a.time - b.time || a.received - b.received)
  return { observations, duplicates, issues }
}
