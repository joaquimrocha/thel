/**
 * The prompt line to scroll to from viewport top `top`, or undefined at the
 * end of the list. `lines` holds buffer lines in ascending order.
 */
export function promptTarget(
  lines: number[],
  top: number,
  dir: 1 | -1,
): number | undefined {
  return dir < 0 ? lines.filter((l) => l < top).pop() : lines.find((l) => l > top);
}
