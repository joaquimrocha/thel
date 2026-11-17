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

/**
 * The buffer lines [start, end) of the last command's output, or undefined
 * when there is none. `prompts` and `outputs` are the lines of the shell's
 * OSC 133 A (prompt) and C (output start) marks, ascending; `cursor` is the
 * cursor's buffer line. A command still running reaches to the cursor. A
 * shell that sends no C marks gets the lines after the prompt's first one.
 */
export function lastOutputRange(
  prompts: number[],
  outputs: number[],
  cursor: number,
): { start: number; end: number } | undefined {
  const lastPrompt = prompts[prompts.length - 1] ?? -1;
  const lastOutput = outputs[outputs.length - 1] ?? -1;
  if (lastOutput > lastPrompt) return { start: lastOutput, end: cursor + 1 };
  if (prompts.length < 2) return undefined;
  const prev = prompts[prompts.length - 2];
  // Without C marks, a multi-line prompt's later lines count as output.
  const start = lastOutput > prev ? lastOutput : prev + 1;
  return start < lastPrompt ? { start, end: lastPrompt } : undefined;
}
