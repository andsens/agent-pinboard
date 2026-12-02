import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error a plain ES module without types
import { FILES, HEADER, copyPath, source } from "../scripts/sync-board.mjs";

describe("shared/board", () => {
  it.each(FILES as string[])("%s is the copy of web/src, so the view and the native board share one logic", (file) => {
    expect(readFileSync(copyPath(file), "utf8"), "run npm run sync in paseo/").toBe(HEADER + source(file));
  });
});
