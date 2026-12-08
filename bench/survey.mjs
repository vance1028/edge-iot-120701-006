// 班次合成与交付查询。
//   node bench/survey.mjs [report] [--site p] [--workday p] [--samples p]
//   node bench/survey.mjs coverage --shelf 3 [--at 80]
//   node bench/survey.mjs blind-windows --zone far [--from 10 --through 84]
//   node bench/survey.mjs promise --zone far [--at 65]
// 另一套光路与班次可用 --site/--workday/--samples 指向另一组资料重新办理。

import { readFile } from 'node:fs/promises'
import {
  buildContext,
  buildReport,
  queryShelfCoverage,
  queryBlindWindows,
  queryPromise,
} from '../src/report.mjs'

const COMMANDS = new Set(['report', 'coverage', 'blind-windows', 'promise'])
const argv = process.argv.slice(2)
const command = COMMANDS.has(argv[0]) ? argv[0] : 'report'
const rest = COMMANDS.has(argv[0]) ? argv.slice(1) : argv
const flags = {}
for (let i = 0; i < rest.length; i += 1) {
  if (!rest[i].startsWith('--')) continue
  flags[rest[i].slice(2)] = rest[i + 1]
  i += 1
}

const number = value => (value === undefined ? undefined : Number(value))

const [siteFile, workdayFile, samplesFile] = await Promise.all([
  readFile(flags.site ?? 'data/site.json', 'utf8').then(JSON.parse),
  readFile(flags.workday ?? 'data/workday.json', 'utf8').then(JSON.parse),
  readFile(flags.samples ?? 'data/samples.json', 'utf8').then(JSON.parse),
])

const ctx = buildContext({
  site: siteFile.site,
  devices: siteFile.devices,
  events: workdayFile.events,
  orders: workdayFile.orders,
  samples: samplesFile,
})

let out
if (command === 'coverage') {
  if (flags.shelf === undefined) throw new Error('coverage 需要 --shelf')
  out = queryShelfCoverage(ctx, Number(flags.shelf), number(flags.at))
} else if (command === 'promise') {
  if (flags.zone === undefined) throw new Error('promise 需要 --zone')
  out = queryPromise(ctx, flags.zone, number(flags.at))
} else if (command === 'blind-windows') {
  if (flags.zone === undefined) throw new Error('blind-windows 需要 --zone')
  out = queryBlindWindows(ctx, flags.zone, number(flags.from), number(flags.through))
} else {
  out = buildReport(ctx)
}

console.log(JSON.stringify(out, null, 2))
