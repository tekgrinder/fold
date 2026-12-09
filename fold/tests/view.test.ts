import { test, expect } from 'claude-code/testing'
import { liveView, hash } from '../hooks/register'

const u = (text: string) => ({ role: 'user' as const, text, toolUses: [] })
const a = (text: string) => ({ role: 'assistant' as const, text, toolUses: [] })
const TAG = 'abc123'
const mk = (from: number, to: number, tag = TAG) => u(`[⟨#${from}⟩–⟨#${to}⟩ folded: ≈900 tokens archived] my memory ⟦fold:${tag}⟧`)

test('a headless resume + compaction view (old rows, then the compacted ones) is cut to the compacted ones', () => {
  const old = [u('brap'), a('hi'), u('two'), a('2'), u('three'), a('3')]
  const compacted = [u('brap'), a('hi'), mk(1, 1), a('memory reply'), u('three'), a('3'), u('four'), a('4')]
  expect(liveView([...old, ...compacted], TAG)).toEqual(compacted)
})

test('an ordinary conversation is untouched, even one that repeats its first exchange', () => {
  const plain = [u('brap'), a('hi'), u('two'), a('2'), u('brap'), a('hi'), u('three'), a('3')]
  expect(liveView(plain, TAG)).toEqual(plain)
  const folded = [u('brap'), a('hi'), mk(1, 3), a('m'), u('four'), a('4')]
  expect(liveView(folded, TAG)).toEqual(folded)
})

test('after several folds, the last compacted run wins', () => {
  const v1 = [u('brap'), a('hi'), u('two'), a('2')]
  const v2 = [u('brap'), a('hi'), mk(1, 1), a('m'), u('three'), a('3')]
  const v3 = [u('brap'), a('hi'), mk(1, 1), a('m'), mk(3, 3), a('m3'), u('four'), a('4')]
  expect(liveView([...v1, ...v2, ...v3], TAG)).toEqual(v3)
})

test("a repeated opening before a folded span in an ordinary folded session is not a cut", () => {
  const v = [u('kickoff'), a(''), mk(1, 2), a('m'), u('three'), a('3'), u('kickoff'), a(''), mk(5, 6), a('m2'), u('seven'), a('7')]
  // (⟨#5⟩–⟨#6⟩ follows ⟨#4⟩ = the second 'kickoff' in sequence; cutting there would break it)
  expect(liveView(v, TAG)).toEqual(v)
})

test("another session's markers never cause a cut", () => {
  const old = [u('brap'), a('hi'), u('two'), a('2')]
  const compacted = [u('brap'), a('hi'), mk(1, 1, 'zzz999'), a('m'), u('three'), a('3')]
  expect(liveView([...old, ...compacted], TAG)).toEqual([...old, ...compacted])
})

test('kept turns between the first exchange and the first fold still cut right', () => {
  const old = [u('brap'), a('hi'), u('pinned'), a('p'), u('two'), a('2'), u('three'), a('3')]
  const compacted = [u('brap'), a('hi'), u('pinned'), a('p'), mk(2, 2), a('m'), u('three'), a('3'), u('four'), a('4')]
  expect(liveView([...old, ...compacted], TAG)).toEqual(compacted)
})

test('a doubled view whose compacted run opens with a folded ⟨#0⟩ is cut there', () => {
  const old = [u('build me an extension'), a('built'), u('two'), a('2'), u('three'), a('3')]
  const compacted = [mk(0, 1), a('my memory of the build'), u('three'), a('3'), u('four'), a('4')]
  expect(liveView([...old, ...compacted], TAG, hash('build me an extension'))).toEqual(compacted)
  // without knowing ⟨#0⟩'s opening (no memory of it), a later ⟨#0⟩ marker is not trusted
  expect(liveView([...old, ...compacted], TAG)).toEqual([...old, ...compacted])
})
test('a view that opens with a folded ⟨#0⟩ is untouched', () => {
  const v = [mk(0, 1), a('m'), u('two'), a('2'), mk(3, 4), a('m2'), u('five'), a('5')]
  expect(liveView(v, TAG)).toEqual(v)
})
test("another session's folded ⟨#0⟩ marker never causes a cut", () => {
  const v = [u('hello'), a('hi'), u('two'), a('2'), mk(0, 1, 'zzz999'), a('m'), u('three'), a('3')]
  expect(liveView(v, TAG)).toEqual(v)
})

test('a pasted ⟨#0⟩ marker in an ordinary view is never a cut', () => {
  const v = [u('hello'), a('hi'), u('two'), a('2'), mk(0, 1), a('m'), u('three'), a('3')]
  expect(liveView(v, TAG)).toEqual(v)
  expect(liveView(v, TAG, hash('something else'))).toEqual(v)
})
