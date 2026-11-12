import { test, expect } from 'bun:test'
import { usableOf, cfgFor, emergencyFor, calibrate, learnCalib, trustCalib, NO_CALIB, resultTokens, Pending } from '../hooks/budget'

test('a 1M window: the familiar lines', () => {
  const c = cfgFor(1_000_000)
  expect(usableOf(1_000_000)).toBe(976_000)
  expect(c).toEqual({ budget: 400_000, target: 300_000, headsUp: 350_000, ceiling: 600_000, tail: 100_000 })
  expect(emergencyFor(1_000_000, c)).toBe(780_800)
})

test('a 200k window: every line sits below the hard stop (176k on a 200k window)', () => {
  const c = cfgFor(200_000)
  expect(usableOf(200_000)).toBe(176_000)
  expect(c.budget).toBe(140_800)
  expect(c.ceiling).toBe(158_400)
  expect(emergencyFor(200_000, c)).toBe(167_200)
  expect(emergencyFor(200_000, c)).toBeLessThan(176_000)
})

test('for any window, the lines keep their order and stay inside what is usable', () => {
  for (let w = 32_000; w <= 2_000_000; w += 8_000) {
    const c = cfgFor(w), u = usableOf(w), em = emergencyFor(w, c)
    expect(u).toBeLessThanOrEqual(w)
    expect(c.target).toBeLessThan(c.headsUp)
    expect(c.headsUp).toBeLessThan(c.budget)
    expect(c.budget).toBeLessThan(c.ceiling)
    expect(c.ceiling).toBeLessThan(em)
    expect(em).toBeLessThan(u)
    expect(c.tail).toBeLessThan(c.budget)
  }
})

test('overrides (for tests) replace the budget and the emergency line', () => {
  expect(cfgFor(1_000_000, 50_000).budget).toBe(50_000)
  expect(emergencyFor(1_000_000, cfgFor(1_000_000), 90_000)).toBe(90_000)
})

test('calibration: fixed from a small turn, then the ratio from a large one', () => {
  let c = learnCalib(NO_CALIB, 23_000, 3_000)
  expect(c).toEqual({ k: 1, fixed: 20_000 })
  c = learnCalib(c, 220_000, 100_000)
  expect(c.fixed).toBe(20_000)
  expect(c.k).toBeCloseTo(2, 6)
  expect(calibrate(c, 50_000)).toBe(120_000)
})

test('calibration: a mid-sized turn teaches nothing; no reading changes nothing', () => {
  const c = { k: 1.2, fixed: 15_000 }
  expect(learnCalib(c, 30_000, 8_000)).toEqual(c)
  expect(learnCalib(c, 0, 50_000)).toEqual(c)
})

test('calibration: implausible ratios and fixed parts are ignored', () => {
  expect(learnCalib(NO_CALIB, 1_000_000, 20_000).k).toBe(1)        // k = 50
  expect(learnCalib(NO_CALIB, 2_000, 400_000).k).toBe(1)            // k = 0.005
  expect(learnCalib(NO_CALIB, 400_000, 1_000).fixed).toBe(0)        // fixed of 399k
  expect(learnCalib({ k: 1, fixed: 30_000 }, 1_000, 3_000).fixed).toBe(0) // estimate above real: fixed 0
})

test('calibration: a resumed session (fixed unknown) learns a high k, which errs safe', () => {
  const c = learnCalib(NO_CALIB, 330_000, 300_000)
  expect(c.k).toBeCloseTo(1.1, 6)
  expect(calibrate(c, 300_000)).toBeGreaterThanOrEqual(330_000)
})

test('a saved calibration is trusted only if it agrees with its own reading', () => {
  const good = { k: 2, fixed: 20_000, real: 220_000, estimated: 100_000 }
  expect(trustCalib(good)).toEqual({ k: 2, fixed: 20_000 })
  expect(trustCalib({ ...good, real: 500_000 })).toEqual(NO_CALIB)   // torn or edited
  expect(trustCalib(null)).toEqual(NO_CALIB)
  expect(trustCalib({ k: 'x' })).toEqual(NO_CALIB)
  expect(trustCalib({ k: 5, fixed: 0, real: 500_000, estimated: 100_000 })).toEqual({ k: 1, fixed: 0 }) // k out of range
})

test('a tool result counts what the model reads, never base64', () => {
  expect(resultTokens({ text: 'x'.repeat(3_500) })).toBe(1_000)
  const image = { result: { type: 'image', source: { type: 'base64', data: 'A'.repeat(1_000_000) } } }
  expect(resultTokens(image)).toBeLessThan(100)
  const pdf = { result: { file: { base64: 'B'.repeat(1_000_000), name: 'x.pdf' } } }
  expect(resultTokens(pdf)).toBeLessThan(100)
  expect(resultTokens(undefined)).toBe(1)                          // '""'
  const loop: any = {}; loop.result = loop
  expect(resultTokens(loop)).toBe(0)                                // unserializable: counts nothing
})

test('parallel results add up until usage moves', () => {
  const p = new Pending()
  expect(p.add(120_000, 7_000)).toBe(127_000)
  expect(p.add(120_000, 7_000)).toBe(134_000)                       // same reading: both count
  expect(p.add(150_000, 7_000)).toBe(157_000)                       // a new reading includes the earlier ones
  p.reset()
  expect(p.add(150_000, 1_000)).toBe(151_000)
})
