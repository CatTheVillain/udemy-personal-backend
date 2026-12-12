/** Tests a printable ASCII value without changing its contents. */
export function isBoundedPrintableAscii(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    /^[\x20-\x7e]+$/.test(value)
  );
}
