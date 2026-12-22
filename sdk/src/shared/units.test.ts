import { describe, expect, it } from 'vitest'
import { fromBaseUnits, toBaseUnits } from './units.js'

describe('toBaseUnits', () => {
  it('converts whole and fractional amounts', () => {
    expect(toBaseUnits('0.01', 7)).toBe('100000')
    expect(toBaseUnits('1', 7)).toBe('10000000')
    expect(toBaseUnits('42', 0)).toBe('42')
    expect(toBaseUnits('-1.5', 7)).toBe('-15000000')
  })

  it('throws on precision loss when decimals is 0 and fractional digits are present', () => {
    expect(() => toBaseUnits('1.5', 0)).toThrow(/Precision loss/)
    expect(() => toBaseUnits('0.1', 0)).toThrow(/Precision loss/)
  })

  it('rejects repeated leading minus signs', () => {
    expect(() => toBaseUnits('--1', 7)).toThrow(/Invalid amount/)
  })
})

describe('fromBaseUnits', () => {
  it('converts base units back to human-readable strings', () => {
    expect(fromBaseUnits('100000', 7)).toBe('0.0100000')
    expect(fromBaseUnits('42', 0)).toBe('42')
    expect(fromBaseUnits('-100000', 7)).toBe('-0.0100000')
  })
})
