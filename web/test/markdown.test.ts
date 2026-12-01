// The markdown subset of pin detail (src/markdown.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { parse, parseInline } from "../src/markdown.ts";

const txt = (v: string) => ({ t: "text", v });

test("paragraphs join their lines", () => {
  assert.deepEqual(parse("one\ntwo\n\nthree"), [
    { t: "p", c: [txt("one two")] },
    { t: "p", c: [txt("three")] },
  ]);
});

test("headings, fences, quotes, lists", () => {
  assert.deepEqual(parse("## Title\n```sh\nenv | grep X\n```\n> said\n- a\n- b\n\n1. one\n2. two"), [
    { t: "h", level: 2, c: [txt("Title")] },
    { t: "code", v: "env | grep X" },
    { t: "quote", c: [{ t: "p", c: [txt("said")] }] },
    { t: "list", ordered: false, items: [[txt("a")], [txt("b")]] },
    { t: "list", ordered: true, items: [[txt("one")], [txt("two")]] },
  ]);
});

test("inline code, bold, italic, links", () => {
  assert.deepEqual(parseInline("ran `env` **now** *x* [docs](https://e.x/a)"), [
    txt("ran "),
    { t: "code", v: "env" },
    txt(" "),
    { t: "b", c: [txt("now")] },
    txt(" "),
    { t: "i", c: [txt("x")] },
    txt(" "),
    { t: "a", href: "https://e.x/a", c: [txt("docs")] },
  ]);
});

test("unsafe links and snake_case stay text", () => {
  assert.deepEqual(parseInline("[x](javascript:alert(1))"), [txt("[x](javascript:alert(1))")]);
  assert.deepEqual(parseInline("GH_TOKEN_VALUE"), [txt("GH_TOKEN_VALUE")]);
  assert.deepEqual(parseInline("<b>hi</b>"), [txt("<b>hi</b>")]);
});
