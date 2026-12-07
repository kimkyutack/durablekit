/**
 * R-A: an independent, grammar-driven JSON recogniser that counts value occurrences.
 * Test code only (docs/SLICE_4_1_DESIGN.md §5.9.6).
 *
 * It follows the ECMA-404 productions directly with recursive descent:
 *   value   = object | array | string | number | "true" | "false" | "null"
 *   object  = "{" ws [ member *( "," member ) ] "}"   member = ws string ws ":" element
 *   array   = "[" ws [ element *( "," element ) ] "]"   element = ws value ws
 *
 * Independence from the production scanner is deliberate:
 * - key versus value is known from the production being parsed (`member` versus `value`),
 *   never by looking ahead for `:`;
 * - numbers and literals are matched by their grammar, not as runs of characters;
 * - every escape is validated, including the four hex digits after `\u`;
 * - the input is fully validated, so R-A also answers "is this valid JSON?", which is
 *   compared with `JSON.parse` (R-C) to check R-A itself.
 *
 * Every value occurrence counts 1, object keys count 0, and duplicate keys are counted
 * once per occurrence (design decision D-1).
 *
 * Recursion depth equals nesting depth; only use it on test inputs of bounded depth.
 */

export type ReferenceResult =
  | { readonly valid: true; readonly count: number }
  | { readonly valid: false; readonly position: number };

class Invalid extends Error {
  constructor(readonly position: number) {
    super(`invalid JSON at ${String(position)}`);
  }
}

const isWs = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isHex = (c: number) => isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);

class Recogniser {
  #pos = 0;
  count = 0;

  constructor(private readonly text: string) {}

  run(): void {
    this.#element();
    if (this.#pos !== this.text.length) this.#fail();
  }

  #fail(): never {
    throw new Invalid(this.#pos);
  }

  #peek(): number {
    return this.#pos < this.text.length ? this.text.charCodeAt(this.#pos) : -1;
  }

  #expect(c: number): void {
    if (this.#peek() !== c) this.#fail();
    this.#pos += 1;
  }

  #ws(): void {
    while (isWs(this.#peek())) this.#pos += 1;
  }

  #element(): void {
    this.#ws();
    this.#value();
    this.#ws();
  }

  #value(): void {
    const c = this.#peek();
    this.count += 1;
    if (c === 0x7b) this.#object();
    else if (c === 0x5b) this.#array();
    else if (c === 0x22) this.#string();
    else if (c === 0x2d || isDigit(c)) this.#number();
    else if (c === 0x74) this.#literal("true");
    else if (c === 0x66) this.#literal("false");
    else if (c === 0x6e) this.#literal("null");
    else this.#fail();
  }

  #object(): void {
    this.#expect(0x7b);
    this.#ws();
    if (this.#peek() === 0x7d) {
      this.#pos += 1;
      return;
    }
    for (;;) {
      // member = ws string ws ":" element — the name is not a value, so it is not counted.
      this.#ws();
      this.#string();
      this.#ws();
      this.#expect(0x3a);
      this.#element();
      const c = this.#peek();
      if (c === 0x2c) {
        this.#pos += 1;
        continue;
      }
      this.#expect(0x7d);
      return;
    }
  }

  #array(): void {
    this.#expect(0x5b);
    this.#ws();
    if (this.#peek() === 0x5d) {
      this.#pos += 1;
      return;
    }
    for (;;) {
      this.#element();
      const c = this.#peek();
      if (c === 0x2c) {
        this.#pos += 1;
        continue;
      }
      this.#expect(0x5d);
      return;
    }
  }

  #string(): void {
    this.#expect(0x22);
    for (;;) {
      const c = this.#peek();
      if (c === -1 || c < 0x20) this.#fail();
      this.#pos += 1;
      if (c === 0x22) return;
      if (c !== 0x5c) continue;
      const e = this.#peek();
      this.#pos += 1;
      switch (e) {
        case 0x22: // "
        case 0x5c: // \
        case 0x2f: // /
        case 0x62: // b
        case 0x66: // f
        case 0x6e: // n
        case 0x72: // r
        case 0x74: // t
          break;
        case 0x75: // u + four hex digits
          for (let i = 0; i < 4; i += 1) {
            if (!isHex(this.#peek())) this.#fail();
            this.#pos += 1;
          }
          break;
        default:
          this.#pos -= 1;
          this.#fail();
      }
    }
  }

  #number(): void {
    if (this.#peek() === 0x2d) this.#pos += 1;
    const first = this.#peek();
    if (first === 0x30) {
      this.#pos += 1;
    } else if (first >= 0x31 && first <= 0x39) {
      while (isDigit(this.#peek())) this.#pos += 1;
    } else {
      this.#fail();
    }
    if (this.#peek() === 0x2e) {
      this.#pos += 1;
      if (!isDigit(this.#peek())) this.#fail();
      while (isDigit(this.#peek())) this.#pos += 1;
    }
    const e = this.#peek();
    if (e === 0x65 || e === 0x45) {
      this.#pos += 1;
      const sign = this.#peek();
      if (sign === 0x2b || sign === 0x2d) this.#pos += 1;
      if (!isDigit(this.#peek())) this.#fail();
      while (isDigit(this.#peek())) this.#pos += 1;
    }
  }

  #literal(word: string): void {
    if (!this.text.startsWith(word, this.#pos)) this.#fail();
    this.#pos += word.length;
  }
}

/** Validates `text` as JSON and counts its value occurrences (R-A). */
export function referenceCount(text: string): ReferenceResult {
  const recogniser = new Recogniser(text);
  try {
    recogniser.run();
  } catch (error) {
    if (error instanceof Invalid) return { valid: false, position: error.position };
    throw error;
  }
  return { valid: true, count: recogniser.count };
}

/**
 * Counts the values in a `JSON.parse` result. Duplicate keys have already been merged
 * there, so this is the post-parse count, not the text count (§5.9.6).
 */
export function parsedCount(value: unknown): number {
  let count = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const v = stack.pop();
    count += 1;
    if (Array.isArray(v)) stack.push(...(v as unknown[]));
    else if (typeof v === "object" && v !== null) {
      stack.push(...Object.values(v as Record<string, unknown>));
    }
  }
  return count;
}
