import fs from "node:fs";
import { expect, it } from "vitest";
it("keeps the reviewed UI in the same manifest-guarded dist as its native API", () => {
  const app = fs.readFileSync(new URL("../app.ts", import.meta.url), "utf8");
  const guarded = app.indexOf('path.resolve(__dirname, "ui-dist")');
  const published = app.indexOf('path.resolve(__dirname, "../ui-dist")');
  expect(guarded).toBeGreaterThan(-1); expect(guarded).toBeLessThan(published);
});
