import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: {},
  BrowserWindow: class {},
  session: {},
  protocol: {},
}));

import { inlineFrameAssets } from "./cardPdf";

const folder = mkdtempSync(join(tmpdir(), "card-pdf-assets-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const FONT = Buffer.from("wOF2-font-bytes");
const PICTURE = Buffer.from("png-bytes");
writeFileSync(join(folder, "face.woff2"), FONT);

const PICTURE_NAME = `task-1-${"a".repeat(32)}.png`;
const hosts = {
  mounts: {} as never,
  fonts: { "face.woff2": join(folder, "face.woff2") },
  pictures: () => ({ fetch: async () => new Uint8Array(PICTURE) }),
};

const dataUrl = (type: string, bytes: Buffer) => `data:${type};base64,${bytes.toString("base64")}`;

describe("inlineFrameAssets", () => {
  it("replaces a font and a picture address by its bytes, wherever the text names it", async () => {
    const [css, html] = await inlineFrameAssets(
      [
        "@font-face { src: url(app-frame://fonts/face.woff2) }",
        `<img src="app-frame://images/${PICTURE_NAME}"><img src="app-frame://images/${PICTURE_NAME}">`,
      ],
      hosts,
    );
    expect(css).toBe(`@font-face { src: url(${dataUrl("font/woff2", FONT)}) }`);
    expect(html).toBe(
      `<img src="${dataUrl("image/png", PICTURE)}"><img src="${dataUrl("image/png", PICTURE)}">`,
    );
  });

  it("leaves an address it cannot answer, and every address that is not a card's font or picture", async () => {
    const text =
      "app-frame://fonts/missing.woff2 https://beacon.invalid/p.png app-frame://mount/abc app-frame://lib/x.js";
    const [kept] = await inlineFrameAssets([text], hosts);
    expect(kept).toBe(text);
  });
});
