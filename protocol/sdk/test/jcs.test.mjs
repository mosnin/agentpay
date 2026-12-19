// jcs.mjs: RFC 8785 vectors (integer-only subset). UNAUDITED. TESTNET ONLY.
import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalize, canonicalizeText, parseStrict, JcsError } from "../jcs.mjs";
import { termsHash } from "../terms.mjs";
import { validTerms } from "./helpers.mjs";

test("RFC 8785 3.2.3 key ordering by UTF-16 code units, including non-ASCII and surrogate pairs", () => {
  const input = {
    "\u20ac": "Euro Sign",
    "\r": "Carriage Return",
    "\ufb33": "Hebrew Letter Dalet With Dagesh",
    "1": "One",
    "\ud83d\ude00": "Emoji: Grinning Face",
    "\u0080": "Control",
    "\u00f6": "Latin Small Letter O With Diaeresis",
  };
  const expected =
    '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis",' +
    '"\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}';
  assert.equal(canonicalize(input), expected);
  // UTF-16 order puts the surrogate pair (0xD83D) before U+FB33, unlike code point order.
  const keys = Object.keys(JSON.parse(canonicalize(input)));
  assert.ok(keys.indexOf("\ud83d\ude00") < keys.indexOf("\ufb33"));
});

test("RFC 8785 3.2.2.2 string escaping", () => {
  const s = "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"/";
  assert.equal(canonicalize(s), '"\u20ac$\\u000f\\nA\'B\\"\\\\\\\\\\"/"');
  assert.equal(canonicalize("\b\f\n\r\t\u0001\u001f"), '"\\b\\f\\n\\r\\t\\u0001\\u001f"');
  assert.equal(canonicalize("\u2028\u2029"), '"\u2028\u2029"');
});

test("nested arrays and objects, literals and integers", () => {
  const v = { z: [3, { b: [true, false, null], a: "x" }, []], a: { d: {}, c: -0, b: 9007199254740991, a: -12 } };
  assert.equal(
    canonicalize(v),
    '{"a":{"a":-12,"b":9007199254740991,"c":0,"d":{}},"z":[3,{"a":"x","b":[true,false,null]},[]]}',
  );
  assert.equal(canonicalize(123n * 10n ** 30n), '"123000000000000000000000000000000"');
  assert.equal(canonicalizeText(' { "b" : [ 1 , 2 ] , "a" : "\\u0041" } '), '{"a":"A","b":[1,2]}');
});

test("floats, NaN, Infinity, undefined, unsafe integers and odd objects throw", () => {
  for (const bad of [1.5, NaN, Infinity, -Infinity, 2 ** 60, undefined, { a: undefined }, [undefined], () => 1, Symbol("s"), new Date(0), new Uint8Array(1), "\ud800"])
    assert.throws(() => canonicalize(bad), JcsError, `should reject ${String(bad?.toString?.() ?? bad)}`);
  assert.throws(() => canonicalizeText("1.5"), JcsError);
  assert.throws(() => canonicalizeText('{"a":1e-3}'), JcsError);
  assert.equal(canonicalizeText("1e2"), "100");
});

test("duplicate keys throw", () => {
  assert.throws(() => parseStrict('{"a":1,"a":2}'), /duplicate key "a"/);
  assert.throws(() => canonicalizeText('{"x":{"b":1,"c":2,"b":3}}'), /duplicate key "b"/);
  assert.doesNotThrow(() => canonicalizeText('{"a":{"a":1},"b":{"a":2}}'));
});

test("permuted key order gives an identical canonical form and termsHash", () => {
  const t = validTerms();
  const permuted = Object.fromEntries(Object.entries(t).reverse().map(([k, v]) =>
    [k, v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v]));
  assert.notEqual(JSON.stringify(t), JSON.stringify(permuted));
  assert.equal(canonicalize(t), canonicalize(permuted));
  assert.equal(termsHash(t), termsHash(permuted));
});
