import { describe, expect, it } from 'vitest'
import { enumOptionValue, enumValueFromOption, UNSET_ENUM } from './enumSelect'

describe('enum select mapping', () => {
  it('renders no selection when the argument is absent', () => {
    expect(enumOptionValue(['pending', 'liquidated'], undefined)).toBe(UNSET_ENUM)
  })

  it('selects the option for the current value', () => {
    expect(enumOptionValue(['pending', 'liquidated'], 'liquidated')).toBe('1')
  })

  it('falls back to unset for a value outside the enum', () => {
    expect(enumOptionValue(['pending'], 'abandoned')).toBe(UNSET_ENUM)
  })

  it('returns undefined for the unset option', () => {
    expect(enumValueFromOption(['pending'], UNSET_ENUM)).toBeUndefined()
  })

  it('keeps boolean members boolean', () => {
    const options = [true, false]
    const selected = enumValueFromOption(options, enumOptionValue(options, false))
    expect(selected).toBe(false)
    expect(typeof selected).toBe('boolean')
  })

  it('keeps numeric members numeric', () => {
    const options = [1, 2]
    const selected = enumValueFromOption(options, enumOptionValue(options, 2))
    expect(selected).toBe(2)
    expect(typeof selected).toBe('number')
  })

  it('distinguishes members that share a string label', () => {
    const options: unknown[] = [1, '1']
    expect(enumOptionValue(options, 1)).toBe('0')
    expect(enumOptionValue(options, '1')).toBe('1')
    expect(enumValueFromOption(options, '0')).toBe(1)
    expect(enumValueFromOption(options, '1')).toBe('1')
  })

  it('round-trips every member', () => {
    const options: unknown[] = ['pending', 'liquidated', 'abandoned', 0, false]
    for (const member of options) {
      expect(enumValueFromOption(options, enumOptionValue(options, member))).toBe(member)
    }
  })

  it('ignores an out-of-range or malformed option value', () => {
    expect(enumValueFromOption(['a'], '7')).toBeUndefined()
    expect(enumValueFromOption(['a'], 'nope')).toBeUndefined()
  })
})
