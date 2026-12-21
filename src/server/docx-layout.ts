import JSZip from "jszip";

export type CellAlign = "left" | "center" | "right" | "both";

export type LayoutCell = {
  text: string;
  colspan?: number;
  rowspan?: number;
  /** Paragraph horizontal alignment from Word (w:jc). */
  align?: CellAlign;
  /** Preferred width in twips (dxa) from w:tcW or tblGrid. */
  widthDxa?: number;
  /**
   * Primary self-tag name when the cell holds one (or the first) `{{name}}`.
   * FE contract: `fieldName` **or** `tags[]` when the cell contains fill tags.
   */
  fieldName?: string;
  /**
   * Self-closed `{{name}}` tags found in this cell (not `#` / `/` loop markers).
   * Same names also appear as normal fields from parseTemplate / template/fields.
   */
  tags?: string[];
};

export type LayoutTextBlock = {
  type: "text";
  text: string;
  paragraph?: ParagraphFormat;
  /** Present when this block comes from a header/footer part. */
  part?: "header" | "footer";
};
export type LayoutTableBlock = {
  type: "table";
  /** Header rows from Word (with colspan/rowspan). */
  headerRows: LayoutCell[][];
  /** Loop list name if this table row is a {{#name}}…{{/}} template. */
  listName?: string;
  /** Data-row cells with {{#}} / {{/}} stripped; tags remain for fields. */
  templateCells: LayoutCell[];
  /**
   * Sample/body rows that still sit below the loop template in Word.
   * New wrap-row tagging strips these; kept here so tagger preview can show leftovers.
   */
  trailingRows?: LayoutCell[][];
  /** Static table (no loop) — all rows including body. */
  staticRows?: LayoutCell[][];
  /** Column widths from w:tblGrid (dxa). */
  colWidths?: number[];
  /** Word floating table (tblpPr) — visual order may differ from XML order. */
  floating?: boolean;
  /** Present when this block comes from a header/footer part. */
  part?: "header" | "footer";
};
/** Inline image whose Word alt/descr carries a {{field}} tag. */
export type LayoutImageBlock = {
  type: "image";
  /** Variable name from alt/descr (e.g. logo from {{logo}}). */
  fieldName: string;
  /** Nearby label from the preceding short paragraph when available. */
  label?: string;
  alt?: string;
  part?: "header" | "footer";
};
export type LayoutBlock = LayoutTextBlock | LayoutTableBlock | LayoutImageBlock;

export type DocumentLayout = {
  blocks: LayoutBlock[];
};

type RawCell = {
  text: string;
  colspan: number;
  vMerge: "restart" | "continue" | null;
  startCol: number;
  align?: CellAlign;
  widthDxa?: number;
};

function mapJc(val: string | undefined): CellAlign | undefined {
  if (!val) return undefined;
  switch (val) {
    case "center":
      return "center";
    case "right":
    case "end":
      return "right";
    case "both":
    case "distribute":
      return "both";
    case "left":
    case "start":
      return "left";
    default:
      return undefined;
  }
}

type TabStop = { pos: number; align: "left" | "right" | "center" };
export type ParagraphFormat = {
  align?: CellAlign;
  left?: number;
  right?: number;
  firstLine?: number;
  before?: number;
  after?: number;
  tabs?: TabStop[];
  defaultTab?: number;
  textWidth?: number;
};

// Word records positioning in twips. Keep these values out of the plain text
// used for field detection and tagger selections.
function attr(tag: string, name: string) {
  if (!tag) return undefined;
  return new RegExp(`\\bw:${name}\\s*=\\s*["']([^"']*)["']`).exec(tag)?.[1];
}

function twips(tag: string, name: string) {
  const raw = attr(tag, name);
  return raw && /^-?\d+$/.test(raw) && Math.abs(Number(raw)) <= 31680
    ? Number(raw)
    : undefined;
}

function paragraphProperties(xml: string) {
  const pr = /<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/.exec(xml)?.[1] || "";
  // A nested w:pPrChange contains the previous revision, not the active format.
  return pr.split(/<w:pPrChange\b/, 1)[0];
}

function applyProperties(base: ParagraphFormat, pr: string): ParagraphFormat {
  const result = { ...base };
  const align = mapJc(attr(/<w:jc\b[^>]*>/.exec(pr)?.[0] || "", "val"));
  if (align) result.align = align;
  const ind = /<w:ind\b[^>]*>/.exec(pr)?.[0] || "";
  const left = twips(ind, "start") ?? twips(ind, "left");
  const right = twips(ind, "end") ?? twips(ind, "right");
  const hanging = twips(ind, "hanging");
  const first = hanging != null ? -hanging : twips(ind, "firstLine");
  if (left != null) result.left = left;
  if (right != null) result.right = right;
  if (first != null) result.firstLine = first;
  const spacing = /<w:spacing\b[^>]*>/.exec(pr)?.[0] || "";
  for (const key of ["before", "after"] as const) {
    const value = twips(spacing, key);
    if (value != null) result[key] = value;
  }
  if (pr.includes("<w:tabs")) {
    const stops = new Map(base.tabs?.map((t) => [t.pos, t]));
    for (const [tag] of pr.matchAll(/<w:tab\b[^>]*>/g)) {
      const pos = twips(tag, "pos");
      if (pos == null || pos < 0) continue;
      const type = attr(tag, "val");
      if (type === "clear") stops.delete(pos);
      else if (type !== "bar") {
        const align = mapJc(type);
        stops.set(pos, { pos, align: align === "right" || align === "center" ? align : "left" });
      }
    }
    result.tabs = [...stops.values()].sort((a, b) => a.pos - b.pos);
  }
  return result;
}

function paragraphReader(styles: string, settings: string, document: string) {
  const defaults = /<w:pPrDefault\b[^>]*>([\s\S]*?)<\/w:pPrDefault>/.exec(styles)?.[1] || "";
  const base = applyProperties({}, paragraphProperties(defaults));
  const tab = twips(/<w:defaultTabStop\b[^>]*>/.exec(settings)?.[0] || "", "val");
  base.defaultTab = tab && tab > 0 ? tab : 720;
  const page = /<w:pgSz\b[^>]*>/.exec(document)?.[0] || "";
  const margins = /<w:pgMar\b[^>]*>/.exec(document)?.[0] || "";
  const width = twips(page, "w");
  const l = twips(margins, "left");
  const r = twips(margins, "right");
  if (width && l != null && r != null && width > l + r) base.textWidth = width - l - r;

  const byId = new Map<string, { parent?: string; pr: string }>();
  let defaultId = "";
  for (const [, tag, body] of styles.matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const id = attr(tag, "styleId");
    if (!id || attr(tag, "type") !== "paragraph") continue;
    if (/^(1|true|on)$/.test(attr(tag, "default") || "")) defaultId = id;
    const parent = attr(/<w:basedOn\b[^>]*>/.exec(body)?.[0] || "", "val");
    byId.set(id, { parent, pr: paragraphProperties(body) });
  }
  const cache = new Map<string, ParagraphFormat>();
  const resolve = (id: string, depth = 0): ParagraphFormat => {
    const style = byId.get(id);
    if (!style || depth >= 32) return base;
    const cached = cache.get(id);
    if (cached) return cached;
    const result = applyProperties(style.parent ? resolve(style.parent, depth + 1) : base, style.pr);
    cache.set(id, result);
    return result;
  };
  return (xml: string) => {
    const pr = paragraphProperties(xml);
    const id = attr(/<w:pStyle\b[^>]*>/.exec(pr)?.[0] || "", "val");
    const inherited = resolve(id && byId.has(id) ? id : defaultId);
    return pr ? applyProperties(inherited, pr) : inherited;
  };
}

/** First paragraph alignment, including paragraph styles. */
function parseCellAlign(tcXml: string, readParagraph: ReturnType<typeof paragraphReader>): CellAlign | undefined {
  const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let m: RegExpExecArray | null;
  while ((m = pRe.exec(tcXml))) {
    const p = m[1];
    const jc = readParagraph(p).align;
    if (jc) return jc;
    if (/<w:t[\s>]/.test(p)) break;
  }
  return undefined;
}

function parseTcWidth(tcXml: string): number | undefined {
  const pr = /<w:tcPr\b[^>]*>([\s\S]*?)<\/w:tcPr>/.exec(tcXml)?.[1] || "";
  const w =
    /<w:tcW\b[^>]*\bw:w="(\d+)"[^>]*\bw:type="dxa"/.exec(pr)?.[1] ||
    /<w:tcW\b[^>]*\bw:type="dxa"[^>]*\bw:w="(\d+)"/.exec(pr)?.[1];
  if (!w) return undefined;
  const n = Number(w);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseTblGridWidths(tblInner: string): number[] | undefined {
  const grid = /<w:tblGrid\b[^>]*>([\s\S]*?)<\/w:tblGrid>/.exec(tblInner)?.[1];
  if (!grid) return undefined;
  const widths: number[] = [];
  const re = /<w:gridCol\b[^>]*\bw:w="(\d+)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(grid))) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) widths.push(n);
  }
  return widths.length ? widths : undefined;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

/** Cell/paragraph plain: <w:t> text with <w:tab/> as \\t (Word tab spacing). */
function cellPlainText(tcXml: string): string {
  let out = "";
  const re = /<w:tab\b(?![^>]*\bw:(?:pos|val)\s*=)[^>]*>|<w:(?:br|cr)\b[^>]*>|<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tcXml))) {
    if (m[0].startsWith("<w:tab")) out += "\t";
    else if (m[0].startsWith("<w:br") || m[0].startsWith("<w:cr")) out += "\n";
    else out += decodeXmlEntities(m[1] || "");
  }
  return out;
}

function parseTcProps(tcXml: string): { colspan: number; vMerge: RawCell["vMerge"] } {
  const pr = /<w:tcPr\b[^>]*>([\s\S]*?)<\/w:tcPr>/.exec(tcXml)?.[1] || "";
  let colspan = 1;
  const gs = /<w:gridSpan\b[^>]*\bw:val="(\d+)"/.exec(pr);
  if (gs) colspan = Math.max(1, Number(gs[1]) || 1);

  let vMerge: RawCell["vMerge"] = null;
  const vMergeTag = /<w:vMerge\b([^>]*)\/?>/.exec(pr);
  if (vMergeTag) {
    const val = /\bw:val="([^"]*)"/.exec(vMergeTag[1] || "")?.[1];
    // Word: val="restart" starts a merge; bare <w:vMerge/> continues it
    vMerge = val === "restart" ? "restart" : "continue";
  }
  return { colspan, vMerge };
}

/**
 * Find top-level matched open/close tags by local name (depth-aware).
 * Avoids non-greedy regex breaking on nested tables / nested cells.
 */
function findTopLevelSpans(
  xml: string,
  localName: string,
): { start: number; end: number; inner: string }[] {
  const openRe = new RegExp(`<w:${localName}\\b[^>/]*(?:/>|>)`, "g");
  const closeToken = `</w:${localName}>`;
  const out: { start: number; end: number; inner: string }[] = [];
  let m: RegExpExecArray | null;
  while ((m = openRe.exec(xml))) {
    const open = m[0];
    const start = m.index;
    if (open.endsWith("/>")) {
      out.push({ start, end: start + open.length, inner: "" });
      continue;
    }
    let depth = 1;
    let pos = start + open.length;
    while (pos < xml.length && depth > 0) {
      const nextOpen = xml.indexOf(`<w:${localName}`, pos);
      const nextClose = xml.indexOf(closeToken, pos);
      if (nextClose < 0) break;
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const slice = xml.slice(nextOpen, nextOpen + open.length + 8);
        const self = /^<w:[\w]+[^>]*\/>/.test(slice);
        const realOpen = new RegExp(`^<w:${localName}\\b`).test(slice);
        if (realOpen) {
          depth += self ? 0 : 1;
          pos = nextOpen + 1;
          continue;
        }
        pos = nextOpen + 1;
        continue;
      }
      depth -= 1;
      if (depth === 0) {
        const end = nextClose + closeToken.length;
        out.push({
          start,
          end,
          inner: xml.slice(start + open.length, nextClose),
        });
        openRe.lastIndex = end;
        break;
      }
      pos = nextClose + closeToken.length;
    }
  }
  return out;
}

function parseTableRawRows(tblInner: string, readParagraph: ReturnType<typeof paragraphReader>): RawCell[][] {
  const rows: RawCell[][] = [];
  for (const tr of findTopLevelSpans(tblInner, "tr")) {
    const cells: RawCell[] = [];
    let startCol = 0;
    for (const tc of findTopLevelSpans(tr.inner, "tc")) {
      const { colspan, vMerge } = parseTcProps(tc.inner);
      const align = parseCellAlign(tc.inner, readParagraph);
      const widthDxa = parseTcWidth(tc.inner);
      cells.push({
        text: cellPlainText(tc.inner),
        colspan,
        vMerge,
        startCol,
        ...(align ? { align } : {}),
        ...(widthDxa ? { widthDxa } : {}),
      });
      startCol += colspan;
    }
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function cellCovering(row: RawCell[], col: number): RawCell | null {
  for (const cell of row) {
    if (col >= cell.startCol && col < cell.startCol + cell.colspan) return cell;
  }
  return null;
}

/**
 * Convert raw Word cells into HTML-ready cells (skip vMerge continue, set rowspan).
 * If a vertical-merge restart cell is empty but a continue cell carries text/tags,
 * fold that text into the restart so merged-cell variables stay fillable in preview.
 */
function resolveMerges(rows: RawCell[][]): LayoutCell[][] {
  return rows.map((row, ri) => {
    const out: LayoutCell[] = [];
    for (const cell of row) {
      if (cell.vMerge === "continue") continue;
      let rowspan = 1;
      let text = cell.text;
      if (cell.vMerge === "restart") {
        for (let j = ri + 1; j < rows.length; j++) {
          const below = cellCovering(rows[j], cell.startCol);
          if (below && below.vMerge === "continue") {
            rowspan += 1;
            if (!text.trim() && below.text.trim()) text = below.text;
            else if (below.text.trim() && !text.includes(below.text)) {
              // Keep tags that only appear in continuation cells.
              if (/\{\{[^}]+\}\}/.test(below.text) && !/\{\{[^}]+\}\}/.test(text)) {
                text = text ? `${text}\n${below.text}` : below.text;
              }
            }
          } else break;
        }
      }
      const layout: LayoutCell = { text };
      if (cell.colspan > 1) layout.colspan = cell.colspan;
      if (rowspan > 1) layout.rowspan = rowspan;
      if (cell.align) layout.align = cell.align;
      if (cell.widthDxa) layout.widthDxa = cell.widthDxa;
      out.push(withCellTags(layout));
    }
    return out;
  });
}

function paragraphPlainText(pXml: string): string {
  return cellPlainText(pXml);
}

function stripLoopWrappers(cell: string): string {
  return cell
    .replace(/\{\{#([^}]*)\}\}/g, "")
    .replace(/\{\{\/([^}]*)\}\}/g, "")
    .replace(/\u00a0/g, " ")
    .trim();
}

/** Self tags in cell text — excludes loop open/close. */
export function extractSelfTagsFromCellText(text: string): string[] {
  const out: string[] = [];
  const re = /\{\{\s*([^{}]+?)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text || "")))) {
    const raw = String(m[1] || "").trim();
    if (!raw || raw.startsWith("#") || raw.startsWith("/")) continue;
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

function withCellTags(layout: LayoutCell): LayoutCell {
  const tags = extractSelfTagsFromCellText(layout.text);
  if (tags.length) {
    layout.tags = tags;
    layout.fieldName = tags[0];
  }
  return layout;
}

function rawToTemplateCell(cell: RawCell): LayoutCell {
  const layout: LayoutCell = { text: stripLoopWrappers(cell.text) };
  if (cell.align) layout.align = cell.align;
  if (cell.widthDxa) layout.widthDxa = cell.widthDxa;
  if (cell.colspan > 1) layout.colspan = cell.colspan;
  return withCellTags(layout);
}

function tableToBlock(
  rawRows: RawCell[][],
  floating = false,
  colWidths?: number[],
): LayoutTableBlock {
  const resolved = resolveMerges(rawRows);
  const cols = colWidths?.length ? { colWidths } : {};
  for (let i = 0; i < rawRows.length; i++) {
    const joined = rawRows[i].map((c) => c.text).join("");
    const open = /\{\{#([^}]*)\}\}/.exec(joined);
    if (open) {
      const trailing = resolved.slice(i + 1);
      return {
        type: "table",
        headerRows: resolved.slice(0, i),
        listName: open[1].trim(),
        templateCells: rawRows[i].map(rawToTemplateCell),
        ...(trailing.length ? { trailingRows: trailing } : {}),
        floating: floating || undefined,
        ...cols,
      };
    }
  }
  return {
    type: "table",
    headerRows: [],
    templateCells: [],
    staticRows: resolved,
    floating: floating || undefined,
    ...cols,
  };
}

/**
 * Floating Word tables often sit before their caption in XML but appear below it on screen.
 * Pull an immediate following intro paragraph (e.g. “…ดังต่อไปนี้”) to before the table.
 */
function reorderFloatingTableCaptions(blocks: LayoutBlock[]): LayoutBlock[] {
  const out: LayoutBlock[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === "table" && b.floating && i + 1 < blocks.length && blocks[i + 1].type === "text") {
      const next = blocks[i + 1] as LayoutTextBlock;
      const paras = next.text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
      const first = paras[0] || "";
      const looksLikeCaption =
        /ดังต่อไปนี้\s*$/.test(first) ||
        /ดังนี้\s*$/.test(first) ||
        (!!b.listName && first.includes(b.listName));
      if (looksLikeCaption && first) {
        out.push({ ...next, text: first });
        out.push(b);
        if (paras.length > 1) out.push({ ...next, text: paras.slice(1).join("\n") });
        i++;
        continue;
      }
    }
    out.push(b);
  }
  return out;
}

/** Read {{field}} tags from Word drawing alt text (wp:docPr descr / title). */
function imageFieldsFromParagraph(pXml: string): { fieldName: string; alt: string }[] {
  const out: { fieldName: string; alt: string }[] = [];
  const re = /<wp:docPr\b([^>]*)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(pXml))) {
    const attrs = m[1] || "";
    const descr =
      /\bdescr="([^"]*)"/.exec(attrs)?.[1] ||
      /\btitle="([^"]*)"/.exec(attrs)?.[1] ||
      "";
    const decoded = decodeXmlEntities(descr);
    const tag = /\{\{\s*([^{}]+)\s*\}\}/.exec(decoded);
    if (!tag) continue;
    const fieldName = tag[1].trim();
    if (!fieldName || fieldName.startsWith("#") || fieldName.startsWith("/")) continue;
    out.push({ fieldName, alt: decoded });
  }
  return out;
}

/** Last short label line in the pending text buffer (e.g. "โลโก้:"). */
function peekNearbyImageLabel(textBuf: string[]): string | undefined {
  const joined = textBuf.join("");
  const lines = joined
    .split(/\n+/)
    .map((l) => l.replace(/\u00a0/g, " ").trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 3); i--) {
    const line = lines[i];
    if (/\{\{/.test(line)) continue;
    const cleaned = line.replace(/[:：]\s*$/, "").trim();
    if (!cleaned || cleaned.length > 40) continue;
    if (cleaned.includes("\t")) continue;
    return cleaned;
  }
  return undefined;
}

/** Walk a Word story part (body / hdr / ftr) into layout blocks. */
function walkStoryXml(
  storyXml: string,
  readParagraph: ReturnType<typeof paragraphReader>,
  part?: "header" | "footer",
): LayoutBlock[] {
  const blocks: LayoutBlock[] = [];
  let textBuf: LayoutTextBlock[] = [];
  const flushText = () => {
    // Keep loops spanning several paragraphs in a single tokenization pass.
    let depth = 0;
    let start = 0;
    for (let i = 0; i < textBuf.length; i++) {
      for (const [, marker] of textBuf[i].text.matchAll(/\{\{\s*([#/])[^}]*\}\}/g)) {
        depth = marker === "#" ? depth + 1 : Math.max(0, depth - 1);
      }
      if (depth && i < textBuf.length - 1) continue;
      const block = textBuf[start];
      if (i > start) block.text = textBuf.slice(start, i + 1).map((b) => b.text).join("\n");
      blocks.push(block);
      start = i + 1;
    }
    textBuf = [];
  };

  // Prefer explicit body/hdr/ftr wrappers when present.
  const wrapped =
    /<w:body\b[^>]*>([\s\S]*)<\/w:body>/i.exec(storyXml)?.[1] ||
    /<w:hdr\b[^>]*>([\s\S]*)<\/w:hdr>/i.exec(storyXml)?.[1] ||
    /<w:ftr\b[^>]*>([\s\S]*)<\/w:ftr>/i.exec(storyXml)?.[1] ||
    storyXml;

  const nextTableOpen = (from: number): number => {
    const re = /<w:tbl(?:\s|>)/g;
    re.lastIndex = from;
    const m = re.exec(wrapped);
    return m ? m.index : -1;
  };

  let pos = 0;
  while (pos < wrapped.length) {
    const tblAt = nextTableOpen(pos);
    const pAt = wrapped.indexOf("<w:p", pos);
    if (tblAt < 0 && pAt < 0) break;

    if (tblAt >= 0 && (pAt < 0 || tblAt <= pAt)) {
      // Depth-aware table end (nested tables exist in complex docs).
      const openMatch = /^<w:tbl\b[^>]*>/.exec(wrapped.slice(tblAt));
      if (!openMatch) {
        pos = tblAt + 6;
        continue;
      }
      let depth = 1;
      let scan = tblAt + openMatch[0].length;
      let end = -1;
      while (scan < wrapped.length && depth > 0) {
        const nextOpen = nextTableOpen(scan);
        const nextClose = wrapped.indexOf("</w:tbl>", scan);
        if (nextClose < 0) break;
        if (nextOpen >= 0 && nextOpen < nextClose) {
          depth += 1;
          scan = nextOpen + 6;
          continue;
        }
        depth -= 1;
        if (depth === 0) {
          end = nextClose;
          break;
        }
        scan = nextClose + "</w:tbl>".length;
      }
      if (end < 0) break;
      const tblXml = wrapped.slice(tblAt, end + "</w:tbl>".length);
      const inner = tblXml.replace(/^<w:tbl\b[^>]*>/, "").replace(/<\/w:tbl>$/, "");
      flushText();
      const floating = /<w:tblpPr\b/.test(tblXml);
      const rows = parseTableRawRows(inner, readParagraph);
      const colWidths = parseTblGridWidths(inner);
      if (rows.length) {
        const block = tableToBlock(rows, floating, colWidths);
        if (part) block.part = part;
        blocks.push(block);
      }
      pos = end + "</w:tbl>".length;
      continue;
    }

    if (pAt >= 0) {
      const open = /^<w:p\b[^>]*>/.exec(wrapped.slice(pAt))?.[0];
      if (!open) {
        pos = pAt + 4;
        continue;
      }
      const end = open.endsWith("/>") ? pAt + open.length : wrapped.indexOf("</w:p>", pAt);
      if (end < 0) break;
      pos = open.endsWith("/>") ? end : end + "</w:p>".length;
      const pXml = wrapped.slice(pAt, pos);
      const imageFields = imageFieldsFromParagraph(pXml);
      const t = paragraphPlainText(pXml);
      const para: LayoutTextBlock = { type: "text", text: t, paragraph: readParagraph(pXml) };
      if (part) para.part = part;
      if (imageFields.length) {
        const nearby = peekNearbyImageLabel(textBuf.map((b) => b.text + "\n"));
        if (t) textBuf.push(para);
        flushText();
        for (const img of imageFields) {
          const block: LayoutImageBlock = {
            type: "image",
            fieldName: img.fieldName,
            alt: img.alt,
            ...(nearby ? { label: nearby } : {}),
          };
          if (part) block.part = part;
          blocks.push(block);
        }
      } else {
        textBuf.push(para);
      }
      continue;
    }
    break;
  }
  flushText();
  return blocks;
}

/**
 * Walk document body + headers + footers in order so variables in those
 * parts appear in the fill preview the same way body variables do.
 */
export async function extractDocumentLayout(buffer: Buffer): Promise<DocumentLayout> {
  const zip = await JSZip.loadAsync(buffer);
  const blocks: LayoutBlock[] = [];
  const [styles, settings, document] = await Promise.all(
    ["styles", "settings", "document"].map((name) => zip.file("word/" + name + ".xml")?.async("string")),
  );
  const readParagraph = paragraphReader(styles || "", settings || "", document || "");

  const headerNames = Object.keys(zip.files)
    .filter((n) => /^word\/header\d+\.xml$/i.test(n))
    .sort();
  for (const name of headerNames) {
    const file = zip.file(name);
    if (!file) continue;
    const xml = await file.async("string");
    blocks.push(...walkStoryXml(xml, readParagraph, "header"));
  }

  if (document) blocks.push(...reorderFloatingTableCaptions(walkStoryXml(document, readParagraph)));

  const footerNames = Object.keys(zip.files)
    .filter((n) => /^word\/footer\d+\.xml$/i.test(n))
    .sort();
  for (const name of footerNames) {
    const file = zip.file(name);
    if (!file) continue;
    const xml = await file.async("string");
    blocks.push(...walkStoryXml(xml, readParagraph, "footer"));
  }

  return { blocks };
}

/** Concatenated plain text from body + headers + footers (for content panel). */
export async function extractAllPlainText(buffer: Buffer): Promise<string> {
  const { blocks } = await extractDocumentLayout(buffer);
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.type === "text") {
      parts.push(b.text);
      continue;
    }
    if (b.type === "image") {
      if (b.label) parts.push(`${b.label}:`);
      if (b.fieldName) parts.push(`{{${b.fieldName}}}`);
      continue;
    }
    /** @type {LayoutCell[][]} */
    const rows: LayoutCell[][] = [
      ...(b.headerRows || []),
      ...(b.templateCells?.length ? [b.templateCells] : []),
      ...(b.trailingRows || []),
      ...(b.staticRows || []),
    ];
    for (const row of rows) {
      parts.push(
        row
          .map((c) => (typeof c === "string" ? c : c?.text || ""))
          .join("\t"),
      );
    }
  }
  return parts
    .join("\n")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
