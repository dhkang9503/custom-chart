import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { unzipSync, strFromU8 } from 'fflate'

const HOUR = 3600000
const start = Date.UTC(2020, 2, 9)
const until = Math.floor(Date.now() / HOUR) * HOUR
const monthKey = (time) => new Date(time).toISOString().slice(0, 7)
const archive = 'https://data.binance.vision/data/futures/um/monthly/klines/BTCUSDT/1h/'
const rest = 'https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h'
await mkdir('.cache', { recursive: true })
await mkdir('public/data', { recursive: true })

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(14000) })
  if (!response.ok) throw Error('HTTP ' + response.status)
  return response
}

async function monthRows(month) {
  const filename = 'BTCUSDT-1h-' + month
  const path = '.cache/' + filename + '.zip'
  let zip
  try {
    zip = await readFile(path)
  } catch {
    zip = new Uint8Array(await (await download(archive + filename + '.zip')).arrayBuffer())
  }
  const csv = strFromU8(unzipSync(zip)[filename + '.csv'])
  const rows = csv
    .trim()
    .split(/\r?\n/)
    .filter((line) => /^\d/.test(line))
    .map((line) => line.split(','))
  if (rows.length < 24) throw Error('Empty archive')
  await writeFile(path, zip)
  return rows
}

const hours = new Map()
function add(rows) {
  for (const row of rows) {
    const values = row.slice(0, 6).map(Number)
    const [time, open, high, low, close, volume] = values
    if (time < start || time >= until || time % HOUR) continue
    if (
      values.length !== 6 ||
      !values.every(Number.isFinite) ||
      low <= 0 ||
      volume < 0 ||
      high < Math.max(open, close) ||
      low > Math.min(open, close)
    )
      throw Error('Invalid kline at ' + time)
    hours.set(time, values)
  }
}

// Network failures leave a gap that the client can fill with public klines on demand.
const months = []
for (let month = 2; monthKey(Date.UTC(2020, month)) < monthKey(until); month++) {
  months.push(monthKey(Date.UTC(2020, month)))
}
async function importMonths() {
  while (months.length) {
    const month = months.shift()
    try {
      add(await monthRows(month))
    } catch (error) {
      console.warn('Missing archive', month, error.message)
    }
  }
}
await Promise.all(Array.from({ length: 8 }, importMonths))
for (let time = start; time < until;) {
  if (hours.has(time)) {
    time += HOUR
    continue
  }
  let end = time + HOUR
  while (end < until && !hours.has(end) && end - time < 1500 * HOUR) end += HOUR
  try {
    const response = await download(rest + '&limit=1500&startTime=' + time + '&endTime=' + (end - 1))
    add(await response.json())
  } catch (error) {
    console.warn('REST backfill unavailable', error.message)
    break
  }
  time = end
}
const candles = Array.from(hours.values()).sort((a, b) => a[0] - b[0])
await writeFile('public/data/BTCUSDT-1h.json', JSON.stringify(candles))
console.log('BTCUSDT perpetual, closed hourly candles:', candles.length, 'of', (until - start) / HOUR)
