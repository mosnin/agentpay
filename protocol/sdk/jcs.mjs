// RFC 8785 JSON Canonicalization Scheme (JCS), integer-only subset.
// UNAUDITED. TESTNET / LOCAL ANVIL ONLY.
//
// Accepted values: null, booleans, strings (well-formed UTF-16), safe integers,
// bigint (serialized as a decimal STRING by convention: amounts in PassPay terms
// are strings), arrays and plain objects. Everything else throws: floats, NaN,
// Infinity, undefined, functions, symbols, Dates, typed arrays, class instances,
// lone surrogates and duplicate keys (when canonicalizing JSON text).
// Object keys are sorted by UTF-16 code units, which is the default ordering of
// Array.prototype.sort on strings.

/** Thrown for any value outside the canonicalizable subset. */
export class JcsError extends Error {
  constructor(message) {
    super(message);
    this.name = "JcsError";
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function serializeString(s, where) {
  if (LONE_SURROGATE.test(s)) throw new JcsError(`lone surrogate in string at ${where}`);
  // JSON.stringify implements the ECMAScript string serialization that RFC 8785
  // section 3.2.2.2 mandates (short escapes, \u00xx lowercase for other controls).
  return JSON.stringify(s);
}

function isPlainObject(v) {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function ser(v, where) {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "string":
      return serializeString(v, where);
    case "bigint":
      return JSON.stringify(v.toString(10));
    case "number":
      if (!Number.isFinite(v)) throw new JcsError(`non-finite number at ${where}`);
      if (!Number.isInteger(v)) throw new JcsError(`float ${v} at ${where}: only integers are allowed`);
      if (!Number.isSafeInteger(v)) throw new JcsError(`unsafe integer ${v} at ${where}: use a decimal string`);
      return Object.is(v, -0) ? "0" : String(v);
    case "undefined":
      throw new JcsError(`undefined at ${where}`);
    case "object":
      break;
    default:
      throw new JcsError(`unsupported type ${typeof v} at ${where}`);
  }
  if (Array.isArray(v)) {
    const parts = [];
    for (let i = 0; i < v.length; i++) {
      if (!(i in v)) throw new JcsError(`sparse array hole at ${where}[${i}]`);
      parts.push(ser(v[i], `${where}[${i}]`));
    }
    return `[${parts.join(",")}]`;
  }
  if (!isPlainObject(v)) throw new JcsError(`non-plain object at ${where}`);
  if (Object.getOwnPropertySymbols(v).length) throw new JcsError(`symbol key at ${where}`);
  const keys = Object.keys(v).sort();
  const parts = [];
  for (const k of keys) parts.push(`${serializeString(k, `${where} key`)}:${ser(v[k], `${where}.${k}`)}`);
  return `{${parts.join(",")}}`;
}

/**
 * Canonical JSON text of `value` per RFC 8785 (integer-only subset).
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalize(value) {
  return ser(value, "$");
}

/**
 * Parse JSON text, rejecting duplicate object keys (JSON.parse silently keeps the
 * last one) and non-integer numbers.
 * @param {string} text
 * @returns {unknown}
 */
export function parseStrict(text) {
  let i = 0;
  const s = String(text);
  const fail = (m) => {
    throw new JcsError(`${m} at offset ${i}`);
  };
  const ws = () => {
    while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\n" || s[i] === "\r")) i++;
  };
  const str = () => {
    const start = i;
    i++; // opening quote
    for (;;) {
      if (i >= s.length) fail("unterminated string");
      const c = s[i];
      if (c === '"') break;
      if (c === "\\") i += 2;
      else {
        if (c < " ") fail("control character in string");
        i++;
      }
    }
    i++;
    return JSON.parse(s.slice(start, i));
  };
  const val = (path) => {
    ws();
    const c = s[i];
    if (c === "{") {
      i++;
      const out = {};
      const seen = new Set();
      ws();
      if (s[i] === "}") {
        i++;
        return out;
      }
      for (;;) {
        ws();
        if (s[i] !== '"') fail("expected string key");
        const k = str();
        if (seen.has(k)) throw new JcsError(`duplicate key "${k}" at ${path}`);
        seen.add(k);
        ws();
        if (s[i] !== ":") fail("expected ':'");
        i++;
        Object.defineProperty(out, k, { value: val(`${path}.${k}`), enumerable: true, writable: true, configurable: true });
        ws();
        if (s[i] === ",") {
          i++;
          continue;
        }
        if (s[i] === "}") {
          i++;
          return out;
        }
        fail("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++;
      const out = [];
      ws();
      if (s[i] === "]") {
        i++;
        return out;
      }
      for (;;) {
        out.push(val(`${path}[${out.length}]`));
        ws();
        if (s[i] === ",") {
          i++;
          continue;
        }
        if (s[i] === "]") {
          i++;
          return out;
        }
        fail("expected ',' or ']'");
      }
    }
    if (c === '"') return str();
    if (s.startsWith("true", i)) return (i += 4), true;
    if (s.startsWith("false", i)) return (i += 5), false;
    if (s.startsWith("null", i)) return (i += 4), null;
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(s.slice(i));
    if (!m) fail("unexpected token");
    i += m[0].length;
    const n = Number(m[0]);
    if (m[2] || m[3]) {
      if (!Number.isInteger(n)) throw new JcsError(`float ${m[0]} at ${path}: only integers are allowed`);
    }
    return n;
  };
  const out = val("$");
  ws();
  if (i !== s.length) fail("trailing data");
  return out;
}

/**
 * Canonicalize JSON text (duplicate keys and floats throw).
 * @param {string} text
 */
export function canonicalizeText(text) {
  return canonicalize(parseStrict(text));
}

/** UTF-8 bytes of the canonical form. @param {unknown} value */
export function canonicalBytes(value) {
  return new TextEncoder().encode(canonicalize(value));
}
