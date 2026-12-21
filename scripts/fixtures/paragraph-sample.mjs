import JSZip from "jszip";

// Synthetic one-page document. Body text area = 9360 twips, standard tabs = 720.
export async function paragraphSample(name = "TARGET") {
  const zip = new JSZip();
  const ns = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const relationships = (entries) =>
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    entries.map(([type, path], i) =>
      `<Relationship Id="rId${i + 1}" Type="${rel}/${type}" Target="${path}"/>`).join("") +
    "</Relationships>";
  zip.file("_rels/.rels", relationships([["officeDocument", "word/document.xml"]]));
  zip.file("word/_rels/document.xml.rels", relationships([["styles", "styles.xml"], ["settings", "settings.xml"]]));
  zip.file("[Content_Types].xml", `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    ${["document", "styles", "settings"].map((p) =>
      `<Override PartName="/word/${p}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${p === "document" ? "document.main" : p}+xml"/>`).join("")}
  </Types>`);
  zip.file("word/settings.xml", `<w:settings xmlns:w="${ns}"><w:defaultTabStop w:val="720"/></w:settings>`);
  zip.file("word/styles.xml", `<w:styles xmlns:w="${ns}">
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/>
      <w:pPr><w:spacing w:after="0" w:line="360" w:lineRule="auto"/></w:pPr>
      <w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Tahoma"/><w:sz w:val="24"/></w:rPr>
    </w:style>
    <w:style w:type="paragraph" w:styleId="CenterBase"><w:name w:val="Center Base"/><w:basedOn w:val="Normal"/><w:pPr><w:jc w:val="center"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="TestTitle"><w:name w:val="Test Title"/><w:basedOn w:val="CenterBase"/></w:style>
  </w:styles>`);
  const p = (text, props = "") => `<w:p>${props ? "<w:pPr>" + props + "</w:pPr>" : ""}<w:r><w:t>${text.replaceAll("\t", "</w:t><w:tab/><w:t>").replaceAll("\n", "</w:t><w:br/><w:t>")}</w:t></w:r></w:p>`;
  const tab = (type, pos) => `<w:tab w:val="${type}" w:pos="${pos}"/>`;
  zip.file("word/document.xml", `<w:document xmlns:w="${ns}"><w:body>
    ${p("แบบทดสอบกึ่งกลาง", '<w:jc w:val="center"/>')}
    ${p("STYLE CENTER", '<w:pStyle w:val="TestTitle"/>')}
    ${p("RIGHT", '<w:pStyle w:val="TestTitle"/><w:jc w:val="right"/>')}
    ${p("START")}
    ${p("\tDEFAULT")}
    ${p("A\tLEFT\tMIDDLE\tEND", '<w:tabs>' + tab("left",1440) + tab("center",4320) + tab("right",7920) + '</w:tabs>')}
    ${p("FIRST\nNEXT", '<w:ind w:left="720" w:firstLine="360"/>')}
    ${p("HANG\nCONTINUE", '<w:ind w:left="1440" w:hanging="720"/>')}
    <w:p/>
    ${p("รหัส\t" + name, '<w:tabs>' + tab("left",2160) + '</w:tabs>')}
    <w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>
  </w:body></w:document>`);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
