/**
 * Deep-freezes a value produced by `JSON.parse` (plain objects, arrays and scalars only),
 * so `sync.view` cannot mutate its inputs (docs/SLICE_3_2_DESIGN.md §2.5).
 *
 * Iterative (no recursion), so deeply nested state cannot overflow the stack. Inputs come
 * from `JSON.parse`, so there are no getters, exotic prototypes or cycles; the `seen` set is
 * only defence in depth.
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  const seen = new Set<object>();
  const stack: object[] = [value];
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    if (seen.has(current)) continue;
    seen.add(current);
    Object.freeze(current);
    for (const child of Object.values(current) as unknown[]) {
      if (typeof child === "object" && child !== null && !seen.has(child)) stack.push(child);
    }
  }
  return value;
}
