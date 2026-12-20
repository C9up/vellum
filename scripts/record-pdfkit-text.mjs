#!/usr/bin/env node
// Records, with a real pdfkit, the layouts that
// crates/vellum-engine/tests/fixtures/pdfkit-text.tsv holds, in the file's own
// format. pdfkit is not a dependency of this package: install the version the
// fixture was recorded with somewhere else and give its path.
//
//   npm install pdfkit@0.20.2 --prefix /some/dir
//   node scripts/record-pdfkit-text.mjs /some/dir/node_modules/pdfkit [scenario...]
//
// Rows go to the standard output, one scenario after the other (all of them
// when none is named). The fonts are the ones in `fonts/`, Liberation Sans
// 2.1.5, so the numbers do not depend on the machine.
//
// Rows, in addition to the ones the tsv's header describes:
//   scenario  rule  x1  y  x2  lineWidth   an underline or a strike-through
//   scenario  link  x   y  width  height   a link or a goTo's rectangle
//   scenario  dest  x   y  name            a named destination
//   scenario  ctm   a b c d e f            the matrix a fragment's glyphs are
//                                          drawn under, in the page's top-down space
//   scenario  justified wordSpacing lineWidth  before a fragment pdfkit stretches
//   scenario  glyphs <count>               the glyphs pdfkit encodes a text into
//   scenario  width <number>               a widthOfString, past the page
//
// A fragment's `y` is the top of the line box its baseline implies: a text
// raised by `baseline` is recorded where an unraised one would sit to have the
// same baseline, which is what the layout tests compare.

import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [pdfkitPath, ...wanted] = process.argv.slice(2);
if (!pdfkitPath) {
  console.error("usage: record-pdfkit-text.mjs <path to the pdfkit package> [scenario...]");
  process.exit(2);
}
const PDFDocument = createRequire(import.meta.url)(join(resolve(pdfkitPath), "js", "pdfkit.js"));
const fonts = join(dirname(fileURLToPath(import.meta.url)), "..", "fonts");
const montserrat = join(fonts, "..", "crates", "vellum-engine", "tests", "fixtures", "Montserrat-Bold-Subset.otf");
const font = (name) => join(fonts, `LiberationSans-${name}.ttf`);

const FR =
  "Les présentes conditions générales régissent l'ensemble des prestations fournies par l'entreprise à ses clients, qu'il s'agisse de travaux de rénovation, d'installations neuves ou d'interventions de dépannage. Toute commande implique l'acceptation sans réserve des conditions ci-après, à l'exclusion de tout autre document. Les devis sont valables trente jours à compter de leur date d'émission ; passé ce délai, les prix peuvent être révisés en fonction de l'évolution du coût des matériaux et de la main-d'œuvre.";

// pdfkit rounds what it writes to three decimals.
const number = (value) => String(Math.round(value * 1000) / 1000);

function recorded() {
  const rows = [];
  const doc = new PDFDocument({ size: "A4", margin: 72 });
  let page = 0;
  doc.on("pageAdded", () => {
    page += 1;
  });
  doc.font(font("Regular"));

  const fragment = doc._fragment;
  doc._fragment = function (text, x, y, options) {
    const trace = { tm: null, ctm: null, rules: [], width: 0, size: 0 };
    const addContent = this.addContent;
    const transform = this.transform;
    const moveTo = this.moveTo;
    const lineTo = this.lineTo;
    const lineWidth = this.lineWidth;
    const link = this.link;
    const goTo = this.goTo;
    const named = this.addNamedDestination;
    const before = [];
    let flipped = false;
    this.addContent = function (content) {
      if (trace.tm === null && /Tm$/.test(content)) {
        trace.tm = content.split(" ").map(Number);
      }
      return addContent.call(this, content);
    };
    this.transform = function (...m) {
      // The flip into the text's own space comes last: the matrix before it
      // is the one the glyphs are placed under.
      if (!flipped && m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === -1 && m[5] === this.page.height) {
        trace.ctm = this._ctm.slice();
        flipped = true;
      }
      return transform.apply(this, m);
    };
    this.lineWidth = function (width) {
      before.push(width);
      return lineWidth.call(this, width);
    };
    this.moveTo = function (px, py) {
      trace.rules.push([px, py]);
      return moveTo.call(this, px, py);
    };
    this.lineTo = function (px, py) {
      trace.rules[trace.rules.length - 1].push(px, before[before.length - 1]);
      return lineTo.call(this, px, py);
    };
    this.link = function (lx, ly, w, h, ...rest) {
      rows.push(`link\t${number(lx)}\t${number(ly)}\t${number(w)}\t${number(h)}`);
      return link.call(this, lx, ly, w, h, ...rest);
    };
    this.goTo = function (lx, ly, w, h, ...rest) {
      rows.push(`link\t${number(lx)}\t${number(ly)}\t${number(w)}\t${number(h)}`);
      return goTo.call(this, lx, ly, w, h, ...rest);
    };
    this.addNamedDestination = function (name, ...rest) {
      rows.push(`dest\t${number(rest[1])}\t${number(rest[2])}\t${name}`);
      return named.call(this, name, ...rest);
    };
    const ruleStart = rows.length;
    // The spacing pdfkit adds to stretch a justified line to its width,
    // worked out as _fragment does, before it draws.
    let justified = null;
    if (options.align === "justify" && options.width) {
      const words = `${text}`.replace(/\n/g, "").trim().split(/\s+/);
      const natural = this.widthOfString(`${text}`.replace(/\n/g, "").replace(/\s+/g, ""), options);
      const space = this.widthOfString(" ") + (options.characterSpacing || 0);
      const spacing = Math.max(0, (options.lineWidth - natural) / Math.max(1, words.length - 1) - space);
      if (spacing > 0) justified = `justified\t${number(spacing)}\t${number(options.lineWidth)}`;
    }
    try {
      fragment.call(this, text, x, y, options);
    } finally {
      this.addContent = addContent;
      this.transform = transform;
      this.moveTo = moveTo;
      this.lineTo = lineTo;
      this.lineWidth = lineWidth;
      this.link = link;
      this.goTo = goTo;
      this.addNamedDestination = named;
    }
    if (trace.tm === null) return;
    const font = this._font;
    // Where the baseline is does not depend on the rounding of the position
    // pdfkit writes, so the top is only worked back from it when a baseline
    // moved the text.
    const top =
      options.baseline === undefined
        ? y
        : this.page.height - trace.tm[5] - (font.ascender / 1000) * this._fontSize;
    const line = [`${page}`, number(trace.tm[4]), number(top), `${text}`.replace(/\n/g, "")];
    // Decorations and links come before the glyphs, as pdfkit draws them.
    const extra = [];
    for (const [x1, y1, x2, width] of trace.rules.map((rule) => [rule[0], rule[1], rule[2], rule[3]])) {
      extra.push(`rule\t${number(x1)}\t${number(y1)}\t${number(x2)}\t${number(width)}`);
    }
    if (options.oblique || options.rotation) {
      // pdfkit's matrix includes the flip of the page into a top-down space;
      // the row holds the text's own, the one a top-down page is drawn under.
      const [a, b, c, d, e, f] = trace.ctm;
      extra.push(`ctm\t${[a, -b, c, -d, e, this.page.height - f].map(number).join("\t")}`);
    }
    if (justified) extra.push(justified);
    rows.splice(ruleStart, 0, ...extra);
    rows.push(line.join("\t"));
  };
  return { doc, rows, pages: () => page + 1 };
}

const scenarios = {
  paragraph(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 300 });
  },
  pages(doc) {
    for (let i = 0; i < 12; i++) doc.text(FR);
  },
  align_right(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 300, align: "right" });
  },
  align_center(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 300, align: "center" });
  },
  paragraphs(doc) {
    doc.fontSize(10).lineGap(2);
    doc.text(`${FR}\n${FR}`, 72, 100, { width: 250, indent: 20, paragraphGap: 8 });
  },
  columns(doc) {
    doc.fontSize(9).text(`${FR} ${FR}`, 72, 72, { width: 400, columns: 2, columnGap: 20, height: 120 });
  },
  ellipsis(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 200, height: 60, ellipsis: "…" });
  },
  continued(doc) {
    doc.fontSize(11);
    doc.text("Montant total de la prestation : ", 72, 72, { width: 200, continued: true });
    doc.font(font("Bold")).text("1 200,00 CHF", { continued: true });
    doc.font(font("Regular")).text(" payable à trente jours net, sans escompte.");
  },
  orphan(doc) {
    doc.text(FR, 72, 760, { width: 300 });
  },
  soft_hyphen(doc) {
    doc.fontSize(11).text("Les installa\u00ADtions électriques sont conformes", 72, 72, { width: 90 });
  },
  long_word(doc) {
    doc.fontSize(11).text("Référence ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJ fin", 72, 72, { width: 120 });
  },
  character_spacing(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 300, characterSpacing: 1 });
  },
  word_spacing(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 300, wordSpacing: 3 });
  },
  horizontal_scaling(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 300, horizontalScaling: 80 });
  },

  // Scenarios the options of the richer `text()` are checked against.
  justify(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 300, align: "justify" });
  },
  // A last line is left-aligned in each paragraph, not only the text's.
  justify_paragraphs(doc) {
    doc.fontSize(11).text(`${FR.slice(0, 150)}\n${FR.slice(100, 260)}\n${FR.slice(200, 330)}`, 72, 72, {
      width: 300,
      align: "justify",
    });
  },
  justify_continued(doc) {
    doc.fontSize(11);
    doc.text("Montant total de la prestation, hors taxes et hors frais de déplacement : ", 72, 72, {
      width: 250,
      align: "justify",
      continued: true,
    });
    doc.font(font("Bold")).text("1 200,00 CHF", { continued: true });
    doc.font(font("Regular")).text(" payable à trente jours net, sans escompte ni retenue de garantie.");
  },
  // The default gap is 18 points.
  column_gap_default(doc) {
    doc.fontSize(9).text(`${FR} ${FR}`, 72, 72, { width: 400, columns: 2, height: 120 });
  },
  ellipsis_true(doc) {
    doc.fontSize(11).text(FR, 72, 72, { width: 200, height: 60, ellipsis: true });
  },
  indent_all_lines(doc) {
    doc.fontSize(11).text(`${FR}\nSeconde ligne du paragraphe, assez longue pour être coupée.`, 72, 72, {
      width: 300,
      indent: 20,
      indentAllLines: true,
    });
  },
  // 62 wide, the soft hyphen falls at the break.
  soft_hyphen_break(doc) {
    doc.fontSize(11).text("Les installa\u00ADtions électriques sont conformes", 72, 72, { width: 62 });
  },
  line_break_false(doc) {
    doc.fontSize(11);
    doc.text("Première partie", 72, 72, { lineBreak: false });
    doc.text(" et la suite", { lineBreak: false });
    doc.text(" jusqu'au bout de la ligne qui ne coupe pas même quand elle dépasse largement la marge droite de la page");
  },
  line_break_false_width(doc) {
    doc.fontSize(11);
    doc.text("Une ligne qui dépasse sa largeur sans être coupée", 72, 72, { width: 100, lineBreak: false });
    doc.text(" puis la suite", 72, 110, { width: 100 });
  },
  // Features only switch OpenType features on; the cases below are the ones
  // Montserrat (liga, smcp) answer to, so the
  // width or the glyph count of a text moves when one is asked for.
  feature_ligatures(doc) {
    doc.font(montserrat).fontSize(24);
    const text = "office affluent fifille";
    doc.text(text, 72, 72);
    rowsOf(doc).push(`glyphs\t${doc._font.encode(text)[0].length}`);
  },
  feature_smcp(doc) {
    doc.font(montserrat).fontSize(24);
    doc.text("Office Total", 72, 72, { features: ["smcp"] });
    rowsOf(doc).push(`width\t${doc.widthOfString("Office Total", { features: ["smcp"] })}`);
  },
  feature_smcp_off(doc) {
    doc.font(montserrat).fontSize(24);
    doc.text("Office Total", 72, 72);
    rowsOf(doc).push(`width\t${doc.widthOfString("Office Total")}`);
  },
  baseline_values(doc) {
    doc.fontSize(14);
    const values = [
      "alphabetic",
      "top",
      "bottom",
      "middle",
      "hanging",
      "mathematical",
      "ideographic",
      "svg-middle",
      "svg-central",
      4,
      -3,
    ];
    values.forEach((baseline, i) => {
      doc.text(`Base ${baseline}`, 72, 72 + i * 30, { baseline });
    });
  },
  rotation(doc) {
    doc.fontSize(12).text("Texte tourné de 90°", 200, 300, { rotation: 90 });
    doc.text("Texte tourné de 30°", 200, 400, { rotation: 30 });
  },
  oblique(doc) {
    doc.fontSize(12);
    doc.text("Penché par défaut", 72, 72, { oblique: true });
    doc.text("Penché de 20°", 72, 100, { oblique: 20 });
    doc.text("Penché et relevé", 72, 130, { oblique: 20, baseline: "middle" });
  },
  underline_strike(doc) {
    doc.fontSize(9).text("Petit souligné ", 72, 72, { underline: true });
    doc.fontSize(20).text("Souligné barré ", 72, 100, { underline: true, strike: true });
    doc.fontSize(35).text("Grand", 72, 140, { strike: true });
    doc.fontSize(14).text("Aligné à droite souligné", 72, 200, { width: 300, align: "right", underline: true });
  },
  link_rectangles(doc) {
    doc.fontSize(12);
    doc.text("Un lien externe", 72, 72, { link: "https://example.com/" });
    doc.text("Vers la destination", 72, 100, { goTo: "cible" });
    doc.text("Un lien sur un paragraphe qui est coupé en plusieurs lignes dans la largeur donnée", 72, 130, {
      width: 150,
      link: "https://example.com/long",
    });
    doc.text("Cible", 72, 250, { destination: "cible" });
    doc.text("Centré", 72, 280, { width: 300, align: "center", link: "https://example.com/centre" });
  },
};

const rowsByDoc = new WeakMap();
function rowsOf(doc) {
  return rowsByDoc.get(doc);
}

for (const [name, run] of Object.entries(scenarios)) {
  if (wanted.length && !wanted.includes(name)) continue;
  const { doc, rows, pages } = recorded();
  rowsByDoc.set(doc, rows);
  run(doc);
  const end = [number(doc.x), number(doc.y), pages()];
  const widths = rows.filter((row) => row.startsWith("width\t"));
  const body = rows.filter((row) => !row.startsWith("width\t"));
  const result = widths.length ? `\t${widths[0].slice(6)}` : "";
  for (const row of body) console.log(`${name}\t${row}`);
  console.log(`${name}\tend\t${end.join("\t")}${result}`);
}
