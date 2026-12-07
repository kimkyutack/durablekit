/**
 * R-B: a seeded generator of JSON texts whose value count is known from the model.
 * Test code only (docs/SLICE_4_1_DESIGN.md §5.9.6). No property-testing dependency.
 *
 * Objects are modelled as lists of (key, value) pairs, so duplicate keys exist in the
 * model and are written to the text; the expected count is the model's node count, never
 * a count read back from the text. The serialiser inserts random JSON whitespace and
 * escapes characters at random, so the same model has many spellings.
 */

export type JsonModel =
  | { readonly kind: "scalar"; readonly text: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "array"; readonly items: readonly JsonModel[] }
  | { readonly kind: "object"; readonly members: readonly (readonly [string, JsonModel])[] };

/** Deterministic PRNG (mulberry32). */
export class Rng {
  #state: number;

  constructor(seed: number) {
    this.#state = seed >>> 0;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  }

  /** Integer in [0, n). */
  int(n: number): number {
    return Math.floor(this.next() * n);
  }

  pick<T>(items: readonly T[]): T {
    const item = items[this.int(items.length)];
    if (item === undefined) throw new Error("pick from an empty list");
    return item;
  }

  chance(p: number): boolean {
    return this.next() < p;
  }
}

const NUMBERS = ["0", "-0", "7", "12", "-305", "1.5", "0.0001", "-3e+2", "4E-1", "6e0", "1e308"];
const LITERALS = ["true", "false", "null"];

/**
 * Characters that stress string handling: structural characters, quote, backslash, the
 * escape letters, a surrogate pair, lone surrogates, U+2028, controls and non-ASCII.
 */
const STRING_CHARS = [
  "a",
  "b",
  "u",
  "n",
  "0",
  " ",
  ":",
  ",",
  "{",
  "}",
  "[",
  "]",
  '"',
  "\\",
  "/",
  "é",
  "\u2028",
  "\n",
  "\t",
  "\u0000",
  "\u001f",
  "\ud83d\ude00",
  "\ud800",
  "\udc00",
];

/** A small key set, so duplicate keys are frequent; includes keys with `:` and quotes. */
const KEYS = ["a", "b", "a:b", "", '"', "\\", "payload", "v"];

export interface GenerateOptions {
  readonly maxDepth: number;
  readonly maxWidth: number;
}

function randomString(rng: Rng, maxLength: number): string {
  let s = "";
  const length = rng.int(maxLength + 1);
  for (let i = 0; i < length; i += 1) s += rng.pick(STRING_CHARS);
  return s;
}

/** Builds a random model. */
export function generateModel(rng: Rng, options: GenerateOptions, depth = 0): JsonModel {
  const leaf = depth >= options.maxDepth || rng.chance(0.45);
  if (leaf) {
    const r = rng.int(3);
    if (r === 0) return { kind: "scalar", text: rng.pick(NUMBERS) };
    if (r === 1) return { kind: "scalar", text: rng.pick(LITERALS) };
    return { kind: "string", value: randomString(rng, 6) };
  }
  const width = rng.int(options.maxWidth + 1);
  if (rng.chance(0.5)) {
    const items: JsonModel[] = [];
    for (let i = 0; i < width; i += 1) items.push(generateModel(rng, options, depth + 1));
    return { kind: "array", items };
  }
  const members: [string, JsonModel][] = [];
  for (let i = 0; i < width; i += 1) {
    const key = rng.chance(0.2) ? randomString(rng, 3) : rng.pick(KEYS);
    members.push([key, generateModel(rng, options, depth + 1)]);
  }
  return { kind: "object", members };
}

/** Number of value occurrences in the model (keys excluded, duplicates included). */
export function modelCount(model: JsonModel): number {
  switch (model.kind) {
    case "scalar":
    case "string":
      return 1;
    case "array":
      return 1 + model.items.reduce((sum, item) => sum + modelCount(item), 0);
    case "object":
      return 1 + model.members.reduce((sum, [, value]) => sum + modelCount(value), 0);
  }
}

const WS = [" ", "\t", "\n", "\r"];

function ws(rng: Rng): string {
  if (!rng.chance(0.3)) return "";
  let s = "";
  const n = 1 + rng.int(2);
  for (let i = 0; i < n; i += 1) s += rng.pick(WS);
  return s;
}

const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "/": "\\/",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

function unicodeEscape(code: number, rng: Rng): string {
  const hex = code.toString(16).padStart(4, "0");
  return "\\u" + (rng.chance(0.5) ? hex : hex.toUpperCase());
}

/** Writes a string literal, escaping each code unit at random where JSON allows it. */
function writeString(value: string, rng: Rng): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charAt(i);
    const code = value.charCodeAt(i);
    const mustEscape = ch === '"' || ch === "\\" || code < 0x20;
    const short = SHORT_ESCAPES[ch];
    if (mustEscape || rng.chance(0.15)) {
      out += short !== undefined && rng.chance(0.5) ? short : unicodeEscape(code, rng);
    } else {
      out += ch;
    }
  }
  return out + '"';
}

/** Serialises the model with random whitespace and escapes. */
export function serialise(model: JsonModel, rng: Rng): string {
  switch (model.kind) {
    case "scalar":
      return model.text;
    case "string":
      return writeString(model.value, rng);
    case "array": {
      if (model.items.length === 0) return "[" + ws(rng) + "]";
      const parts = model.items.map((item) => ws(rng) + serialise(item, rng) + ws(rng));
      return "[" + parts.join(",") + "]";
    }
    case "object": {
      if (model.members.length === 0) return "{" + ws(rng) + "}";
      const parts = model.members.map(
        ([key, value]) =>
          ws(rng) +
          writeString(key, rng) +
          ws(rng) +
          ":" +
          ws(rng) +
          serialise(value, rng) +
          ws(rng),
      );
      return "{" + parts.join(",") + "}";
    }
  }
}

/** A generated JSON text with its model-derived value count. */
export function generateText(
  rng: Rng,
  options: GenerateOptions,
): { readonly text: string; readonly count: number } {
  const model = generateModel(rng, options);
  return { text: ws(rng) + serialise(model, rng) + ws(rng), count: modelCount(model) };
}

const MUTATION_CHARS = ['"', "\\", ":", ",", "{", "}", "[", "]", "0", "-", "e", "u", " ", "x"];

/** Applies one random edit (delete, insert or replace a code unit); usually invalid JSON. */
export function mutate(text: string, rng: Rng): string {
  const at = rng.int(text.length + 1);
  const r = rng.int(3);
  if (r === 0 && text.length > 0) return text.slice(0, at) + text.slice(at + 1);
  const ch = rng.pick(MUTATION_CHARS);
  if (r === 1) return text.slice(0, at) + ch + text.slice(at);
  return text.slice(0, at) + ch + text.slice(at + 1);
}
