/** Word distances are twips. Scale horizontal stops to the preview's text area
 * when section margins are known. Older templates without a page size use 96 dpi. */
function distance(value, width) {
  return width > 0 ? (value / width) * 100 + "%" : value / 15 + "px";
}

export function paragraphStyle(p) {
  const width = Number(p.textWidth) || 0;
  const left = Number(p.left) || 0;
  const right = Number(p.right) || 0;
  const first = Number(p.firstLine) || 0;
  const style = [];
  if (["left", "center", "right", "both"].includes(p.align)) {
    style.push("text-align:" + (p.align === "both" ? "justify" : p.align));
  }
  if (left) style.push("margin-left:" + distance(left, width));
  if (right) style.push("margin-right:" + distance(right, width));
  // CSS text-indent percentages are relative to the already indented line.
  if (first) style.push("--word-first:" + distance(first, width ? width - left - right : 0));
  if (p.before > 0) style.push("margin-top:" + Number(p.before) / 15 + "px");
  if (p.after > 0) style.push("margin-bottom:" + Number(p.after) / 15 + "px");
  if (p.defaultTab > 0) style.push("tab-size:" + Number(p.defaultTab) / 15 + "px");
  return style.join(";");
}

/** Given the widths of the existing inline controls/text, advance to the next
 * available stop. Leave room for the value instead of pushing it off screen. */
export function tabGaps(p, lineWidth, widths, firstLine) {
  const left = Number(p.left) || 0;
  const right = Number(p.right) || 0;
  const area = Number(p.textWidth) - left - right;
  const scale = area > 0 ? lineWidth / area : 1 / 15;
  const step = (Number(p.defaultTab) || 720) * scale;
  const stops = Array.isArray(p.tabs) ? p.tabs : [];
  const edge = left * scale + lineWidth;
  let cursor = (left + (firstLine ? Number(p.firstLine) || 0 : 0)) * scale + widths[0];
  let next = 0;
  return widths.slice(1).map((width) => {
    while (next < stops.length && stops[next].pos * scale <= cursor + 0.1) next++;
    const stop = stops[next++];
    const anchor = stop ? stop.pos * scale : (Math.floor((cursor + 0.1) / step) + 1) * step;
    const offset = stop?.align === "center" ? width / 2 : stop?.align === "right" ? width : 0;
    const gap = Math.max(0, Math.min(anchor - offset, edge - width) - cursor);
    cursor += gap + width;
    return gap;
  });
}
