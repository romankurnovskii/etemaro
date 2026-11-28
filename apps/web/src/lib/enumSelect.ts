/**
 * Enum <select> mapping.
 *
 * The first option of a `<select>` is displayed even when React state holds no
 * value, so a controlled enum field needs an explicit empty option — otherwise
 * the form looks filled while the argument is omitted (see #563).
 *
 * Option values are indices, not `String(v)`: that keeps enum members that share
 * a label (`1` vs `"1"`, `false` vs `"false"`) distinct and returns the original
 * type instead of a string.
 */

/** Value of the "nothing selected" option. */
export const UNSET_ENUM = ''

/** Index (as a string) of the option matching `value`, or `UNSET_ENUM`. */
export function enumOptionValue(options: readonly unknown[], value: unknown): string {
  if (value === undefined) return UNSET_ENUM
  const index = options.findIndex((option) => Object.is(option, value))
  return index < 0 ? UNSET_ENUM : String(index)
}

/** Original enum member for a selected option index; `undefined` when unset. */
export function enumValueFromOption(options: readonly unknown[], raw: string): unknown {
  if (raw === UNSET_ENUM) return undefined
  const index = Number(raw)
  if (!Number.isInteger(index) || index < 0 || index >= options.length) return undefined
  return options[index]
}
