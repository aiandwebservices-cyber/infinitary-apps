import { inflateSync } from "node:zlib";

/**
 * Reads a PDF the way the card-PDF journey needs it: how many pages it has,
 * the words each page shows, how many pictures it carries and the color its
 * first page is filled with. It reads only what Chromium's printer writes
 * (`webContents.printToPDF`: PDF 1.4 objects, Flate streams, one Identity-H
 * font per face with a ToUnicode map), so a journey needs no PDF tool on the
 * machine that runs it. A file it cannot read throws, naming what was missing.
 */

type PdfObject = { dict: string; stream: Buffer | null };

export type PdfFacts = {
  pages: string[];
  /** Pictures the document carries (`/Subtype /Image`). */
  images: number;
  /** The first fill color of page 1 as 0-255 channels, which paints its paper. */
  firstFill: [number, number, number] | null;
  /** The document's title, as its Info dictionary names it. */
  title: string;
};

function objectsOf(pdf: Buffer): Map<number, PdfObject> {
  const text = pdf.toString("latin1");
  const objects = new Map<number, PdfObject>();
  const start = /(\d+) 0 obj\b/g;
  for (let match = start.exec(text); match; match = start.exec(text)) {
    const from = match.index + match[0].length;
    // A stream's bytes may hold any text, so its own /Length says where it ends; the dictionary before it holds none.
    const marker = /stream\r?\n/.exec(text.slice(from, from + 4096));
    const endObj = text.indexOf("endobj", from);
    if (marker && (endObj < 0 || from + marker.index < endObj)) {
      const dict = text.slice(from, from + marker.index);
      const begin = from + marker.index + marker[0].length;
      const length = /\/Length (\d+)(?! \d+ R)/.exec(dict)?.[1];
      const last = length ? begin + Number(length) : text.lastIndexOf("endstream", endObj);
      const raw = pdf.subarray(begin, last);
      const stream = /\/FlateDecode/.test(dict) ? inflateSync(raw) : Buffer.from(raw);
      objects.set(Number(match[1]), { dict, stream });
      start.lastIndex = last;
    } else {
      if (endObj < 0) break;
      objects.set(Number(match[1]), { dict: text.slice(from, endObj), stream: null });
      start.lastIndex = endObj;
    }
  }
  return objects;
}

/** A ToUnicode map: glyph id to the text it stands for. */
function toUnicode(cmap: string): Map<number, string> {
  const map = new Map<number, string>();
  const text = (hex: string) => {
    let out = "";
    for (let i = 0; i + 3 < hex.length + 1; i += 4)
      out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return out;
  };
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of (block[1] ?? "").matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g))
      map.set(parseInt(pair[1] ?? "0", 16), text(pair[2] ?? ""));
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const lines = (block[1] ?? "").matchAll(
      /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]+>|\[[^\]]*\])/g,
    );
    for (const line of lines) {
      const low = parseInt(line[1] ?? "0", 16);
      const high = parseInt(line[2] ?? "0", 16);
      const target = line[3] ?? "";
      if (target.startsWith("[")) {
        const each = [...target.matchAll(/<([0-9a-fA-F]+)>/g)];
        for (const [i, entry] of each.entries()) map.set(low + i, text(entry[1] ?? ""));
      } else {
        const first = (target.match(/<([0-9a-fA-F]+)>/)?.[1] ?? "").padStart(4, "0");
        const base = parseInt(first, 16);
        for (let gid = low; gid <= high; gid += 1)
          map.set(gid, String.fromCharCode(base + gid - low));
      }
    }
  }
  return map;
}

type Face = { codes: Map<number, string>; digits: number };

function wordsOf(content: string, fonts: Map<string, Face>): string {
  let font: Face | undefined;
  const out: string[] = [];
  const decode = (hex: string) => {
    let run = "";
    const digits = font?.digits ?? 4;
    for (let i = 0; i + digits <= hex.length; i += digits)
      run += font?.codes.get(parseInt(hex.slice(i, i + digits), 16)) ?? "";
    return run;
  };
  const token = /\/(F\d+)\s+[\d.]+\s+Tf|\[((?:[^\]]|\n)*?)\]\s*TJ|<([0-9a-fA-F]*)>\s*Tj|\bET\b/g;
  for (let match = token.exec(content); match; match = token.exec(content)) {
    if (match[1]) font = fonts.get(match[1]);
    else if (match[2] !== undefined) {
      const run = [...match[2].matchAll(/<([0-9a-fA-F]*)>/g)].map((part) => decode(part[1] ?? ""));
      out.push(run.join(""));
    } else if (match[3] !== undefined) out.push(decode(match[3]));
    else out.push("\n");
  }
  return out.join("");
}

export function readPdf(pdf: Buffer): PdfFacts {
  if (!pdf.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new Error("not a PDF");
  const objects = objectsOf(pdf);
  const fonts = new Map<string, Face>();
  for (const [id, object] of objects) {
    const link = /\/ToUnicode (\d+) 0 R/.exec(object.dict);
    const cmap = link ? objects.get(Number(link[1]))?.stream : null;
    // A Type3 face is drawn with one-byte codes, a composite (Type0) face with two.
    if (/\/Type \/Font\b/.test(object.dict) && cmap)
      fonts.set(`F${id}`, {
        codes: toUnicode(cmap.toString("latin1")),
        digits: /\/Subtype \/Type3\b/.test(object.dict) ? 2 : 4,
      });
  }
  // The page tree lists pages in order through their parent's Kids.
  const pageIds: number[] = [];
  const walk = (id: number) => {
    const object = objects.get(id);
    if (!object) return;
    if (/\/Type \/Pages\b/.test(object.dict)) {
      const kids = /\/Kids\s*\[([^\]]*)\]/.exec(object.dict)?.[1] ?? "";
      for (const kid of kids.matchAll(/(\d+) 0 R/g)) walk(Number(kid[1]));
    } else if (/\/Type \/Page\b/.test(object.dict)) pageIds.push(id);
  };
  const root = [...objects.values()].find((object) => /\/Type \/Catalog\b/.test(object.dict));
  const pagesId = Number(/\/Pages (\d+) 0 R/.exec(root?.dict ?? "")?.[1] ?? 0);
  walk(pagesId);
  if (pageIds.length === 0) throw new Error("no pages found in the PDF");
  const contents = pageIds.map((id) => {
    const dict = objects.get(id)?.dict ?? "";
    const list = /\/Contents\s*(\[[^\]]*\]|\d+ 0 R)/.exec(dict)?.[1] ?? "";
    return [...list.matchAll(/(\d+) 0 R/g)]
      .map((ref) => objects.get(Number(ref[1]))?.stream?.toString("latin1") ?? "")
      .join("\n");
  });
  const fill = /([\d.]+) ([\d.]+) ([\d.]+) rg\b/.exec(contents[0] ?? "");
  const title = /\/Title \(([^)]*)\)/.exec(objects.get(1)?.dict ?? "")?.[1] ?? "";
  return {
    pages: contents.map((content) => wordsOf(content, fonts)),
    images: [...objects.values()].filter((object) => /\/Subtype \/Image\b/.test(object.dict))
      .length,
    firstFill: fill
      ? ([Number(fill[1]) * 255, Number(fill[2]) * 255, Number(fill[3]) * 255].map(Math.round) as [
          number,
          number,
          number,
        ])
      : null,
    title,
  };
}

/** Words with every space and line break removed, so a sentinel is found however a line wraps. */
export const squash = (text: string) => text.replace(/\s+/g, "");
