/**
 * What the options of `text()` do, read back from the PDF it writes
 * (`pdfObjects.ts`) and, where pdfkit 0.20.2 was recorded doing the same, set
 * against its positions (`crates/vellum-engine/tests/fixtures/pdfkit-text.tsv`,
 * Liberation Sans). The layout itself is replayed in `compose/text.rs`; these
 * tests go through the TypeScript surface, which resolves the options on the
 * way (defaults, `true` into `…`, a continued text's inheritance).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PdfDocument, type TextOptions, Vellum } from "../../src/index.js";
import {
	type PdfDict,
	type PdfName,
	type PdfObjects,
	PdfStream,
	readObjects,
} from "./pdfObjects.js";

const vellum = new Vellum();
const fonts = (name: string) =>
	fileURLToPath(new URL(`../../fonts/${name}.ttf`, import.meta.url));
const SANS = fonts("LiberationSans-Regular");
const BOLD = fonts("LiberationSans-Bold");
const MONTSERRAT = fileURLToPath(
	new URL(
		"../../crates/vellum-engine/tests/fixtures/Montserrat-Bold-Subset.otf",
		import.meta.url,
	),
);
const A4_HEIGHT = 841.89;
/** Liberation Sans's ascender, hhea 1854 of 2048 units. */
const ASCENDER = 1854 / 2048;

const FR =
	"Les présentes conditions générales régissent l'ensemble des prestations fournies par l'entreprise à ses clients, qu'il s'agisse de travaux de rénovation, d'installations neuves ou d'interventions de dépannage. Toute commande implique l'acceptation sans réserve des conditions ci-après, à l'exclusion de tout autre document. Les devis sont valables trente jours à compter de leur date d'émission ; passé ce délai, les prix peuvent être révisés en fonction de l'évolution du coût des matériaux et de la main-d'œuvre.";

/** A document the way the pdfkit recordings were made: A4, Liberation Sans. */
function document(
	options: ConstructorParameters<typeof PdfDocument>[0] = {},
): PdfDocument {
	const doc = new PdfDocument({ size: "A4", compress: false, ...options });
	doc.font(SANS);
	return doc;
}

async function bytesOf(doc: PdfDocument): Promise<Buffer> {
	const chunks: Buffer[] = [];
	doc.on("data", (chunk: Buffer) => chunks.push(chunk));
	const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));
	doc.end();
	await done;
	return Buffer.concat(chunks);
}

interface Drawn {
	page: number;
	/** Where the line's baseline starts, in the page's top-down space. */
	x: number;
	y: number;
	size: number;
	/** The fill colour set before it, as written (`1 0 0`), or `0 0 0`. */
	fill: string;
}

function contentOf(read: PdfObjects, page: PdfDict): string {
	const contents = read.get(page, "Contents");
	const parts = Array.isArray(contents) ? contents : [contents];
	return parts
		.map((part) => read.resolve(part))
		.map((part) =>
			part instanceof PdfStream ? part.data.toString("latin1") : "",
		)
		.join("\n");
}

/** Every text run of the document, in drawing order. */
function runs(read: PdfObjects): Drawn[] {
	const out: Drawn[] = [];
	read.pages.forEach((page, index) => {
		let fill = "0 0 0";
		const token =
			/(-?[\d.]+ -?[\d.]+ -?[\d.]+) rg\b|\/\w+ (-?[\d.]+) Tf (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) Tm/g;
		for (const match of contentOf(read, page).matchAll(token)) {
			if (match[1] !== undefined) {
				fill = match[1];
			} else {
				out.push({
					page: index,
					size: Number(match[2]),
					x: Number(match[7]),
					y: Number(match[8]),
					fill,
				});
			}
		}
	});
	return out;
}

interface Recorded {
	page: number;
	x: number;
	y: number;
	text: string;
}

/** What pdfkit recorded for a scenario of the fixture. */
function recorded(name: string): {
	lines: Recorded[];
	links: number[][];
	end: number[];
	destinations: { name: string; x: number; y: number }[];
} {
	const file = readFileSync(
		new URL(
			"../../crates/vellum-engine/tests/fixtures/pdfkit-text.tsv",
			import.meta.url,
		),
		"utf8",
	);
	const lines: Recorded[] = [];
	const links: number[][] = [];
	const destinations: { name: string; x: number; y: number }[] = [];
	let end: number[] = [];
	for (const row of file.split("\n")) {
		if (row.startsWith("#") || row === "") continue;
		const fields = row.split("\t");
		if (fields[0] !== name) continue;
		const numbers = fields.slice(2).map(Number);
		if (fields[1] === "link") links.push(numbers.slice(0, 4));
		else if (fields[1] === "dest")
			destinations.push({
				name: fields[4] ?? "",
				x: numbers[0] ?? 0,
				y: numbers[1] ?? 0,
			});
		else if (fields[1] === "end") end = numbers;
		else if (/^\d+$/.test(fields[1] ?? "")) {
			lines.push({
				page: Number(fields[1]),
				x: Number(fields[2]),
				y: Number(fields[3]),
				text: row.split("\t").slice(4).join("\t"),
			});
		}
	}
	return { lines, links, end, destinations };
}

describe("text options: where pdfkit puts the text", () => {
	it("raises and lowers the text by each baseline pdfkit knows", async () => {
		const doc = document();
		doc.fontSize(14);
		const baselines = [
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
		] as const;
		baselines.forEach((baseline, index) => {
			doc.text(`Base ${baseline}`, 72, 72 + index * 30, { baseline });
		});
		const drawn = runs(readObjects(await bytesOf(doc)));
		const pdfkit = recorded("baseline_values").lines;
		expect(drawn).toHaveLength(baselines.length);
		expect(pdfkit).toHaveLength(baselines.length);
		drawn.forEach((run, index) => {
			// The baseline is the top of the line box pdfkit reports, plus the
			// ascender; the recording holds the top the baseline implies.
			expect(run.y, `${baselines[index]}`).toBeCloseTo(
				(pdfkit[index]?.y ?? 0) + ASCENDER * 14,
				2,
			);
			expect(run.x).toBeCloseTo(72, 3);
		});
	});

	it("measures and lays out with features as pdfkit does", async () => {
		const doc = document();
		doc.font(MONTSERRAT).fontSize(24);
		const plain = doc.widthOfString("Office Total");
		const smallCaps = doc.widthOfString("Office Total", {
			features: ["smcp"],
		});
		expect(plain).toBeCloseTo(Number(recorded("feature_smcp_off").end[3]), 2);
		expect(smallCaps).toBeCloseTo(Number(recorded("feature_smcp").end[3]), 2);
		expect(smallCaps).toBeGreaterThan(plain);

		// And `text()` carries them to the line it draws: the next line starts
		// where the narrower text ends, not at the wider one's.
		doc.text("Office Total", 72, 72, { features: ["smcp"], lineBreak: false });
		expect(doc.x - 72).toBeCloseTo(smallCaps, 2);
		doc.text("Office Total", 72, 120, { lineBreak: false });
		expect(doc.x - 72).toBeCloseTo(plain, 2);
	});

	it("puts a continued text's pieces on the line the first piece started, with its options", async () => {
		const doc = document();
		doc.fontSize(11);
		// `width` and `align` are given once: the pieces after the first
		// inherit them, the line is right-aligned as a whole.
		doc.text("Total : ", 72, 72, {
			width: 200,
			align: "right",
			continued: true,
		});
		doc.font(BOLD).text("1 200,00 CHF");
		const wide = doc.widthOfString("1 200,00 CHF");
		const drawn = runs(readObjects(await bytesOf(doc)));
		expect(drawn).toHaveLength(2);
		const last = drawn[1];
		// The line ends at the right edge of the 200 wide box.
		expect((last?.x ?? 0) + wide).toBeCloseTo(272, 1);
		// Both pieces are on the one line.
		expect(drawn[0]?.y).toBeCloseTo(last?.y ?? 0, 3);
	});

	it("leaves two columns eighteen points apart by default", async () => {
		const doc = document();
		doc.fontSize(9);
		doc.text(`${FR} ${FR}`, 72, 72, { width: 400, columns: 2, height: 120 });
		const drawn = runs(readObjects(await bytesOf(doc)));
		const pdfkit = recorded("column_gap_default").lines;
		expect(drawn.map((run) => [run.x, run.y - ASCENDER * 9])).toEqual(
			pdfkit.map((line) => [
				expect.closeTo(line.x, 2),
				expect.closeTo(line.y, 2),
			]),
		);
		// (400 - 18) / 2 wide, the second one starting 18 after the first.
		const second = Math.max(...drawn.map((run) => run.x));
		expect(second).toBeCloseTo(72 + (400 - 18) / 2 + 18, 3);

		const wide = document();
		wide.fontSize(9);
		wide.text(`${FR} ${FR}`, 72, 72, {
			width: 400,
			columns: 2,
			columnGap: 40,
			height: 120,
		});
		const apart = runs(readObjects(await bytesOf(wide)));
		expect(Math.max(...apart.map((run) => run.x))).toBeCloseTo(
			72 + (400 - 40) / 2 + 40,
			3,
		);
	});

	it("ends text cut by its height on an ellipsis, `…` for true", async () => {
		const given = { width: 200, height: 60 };
		const lastLine = async (ellipsis: boolean | string) => {
			const doc = document();
			doc.fontSize(11).text(FR, 72, 72, { ...given, ellipsis });
			const bytes = await bytesOf(doc);
			return {
				text: await vellum.extractText(bytes),
				lines: runs(readObjects(bytes)),
			};
		};
		const yes = await lastLine(true);
		const pdfkit = recorded("ellipsis_true").lines;
		expect(yes.lines).toHaveLength(pdfkit.length);
		expect(yes.text.trim().endsWith("rénovation,…")).toBe(true);
		expect(pdfkit[pdfkit.length - 1]?.text.endsWith("…")).toBe(true);

		const named = await lastLine(" [suite]");
		expect(named.text.trim().endsWith("[suite]")).toBe(true);
		expect(named.text).not.toContain("…");
	});
});

describe("text options: the page", () => {
	it("keeps the fill colour over a page break", async () => {
		const doc = document();
		doc.fillColor("red").fontSize(14);
		for (let i = 0; i < 6; i++) doc.text(FR);
		const drawn = runs(readObjects(await bytesOf(doc)));
		const pages = new Set(drawn.map((run) => run.page));
		expect(pages.size).toBeGreaterThan(1);
		for (const run of drawn)
			expect(run.fill, `page ${run.page + 1}`).toBe("1 0 0");
		// And nothing was drawn black before the first red.
		expect(drawn[0]?.fill).toBe("1 0 0");
	});

	it("measures the height text() takes, whatever the options", () => {
		const base = { width: 300 };
		const sets: Record<string, TextOptions> = {
			plain: base,
			justify: { ...base, align: "justify" },
			indent: { ...base, indent: 20 },
			indentAllLines: { ...base, indent: 20, indentAllLines: true },
			paragraphGap: { ...base, paragraphGap: 8 },
			lineGap: { ...base, lineGap: 3 },
			characterSpacing: { ...base, characterSpacing: 1 },
			wordSpacing: { ...base, wordSpacing: 3 },
			horizontalScaling: { ...base, horizontalScaling: 80 },
			everything: {
				...base,
				align: "justify",
				indent: 15,
				indentAllLines: true,
				paragraphGap: 6,
				lineGap: 2,
				characterSpacing: 0.5,
			},
		};
		const paragraphs = `${FR}\n${FR.slice(0, 200)}\n${FR.slice(100, 400)}`;
		for (const [name, options] of Object.entries(sets)) {
			const doc = document();
			doc.fontSize(11);
			const measured = doc.heightOfString(paragraphs, options);
			const top = doc.y;
			doc.text(paragraphs, 72, top, options);
			expect(doc.y - top, name).toBeCloseTo(measured, 3);
		}
	});

	it("measures a text cut by its height, or in columns, at its full length, as pdfkit does", () => {
		// pdfkit measures with no `height` and in a single column: the number
		// it gives is the whole text's, not what `text()` leaves on the page.
		const doc = document();
		doc.fontSize(11);
		const full = doc.heightOfString(FR, { width: 200 });
		expect(doc.heightOfString(FR, { width: 200, height: 40 })).toBeCloseTo(
			full,
			3,
		);
		// Columns narrow the line (400 - 20) / 2, but are not filled one after
		// the other: the whole text is measured in a single column.
		expect(
			doc.heightOfString(FR, { width: 400, columns: 2, columnGap: 20 }),
		).toBeCloseTo(doc.heightOfString(FR, { width: 190 }), 3);
		const top = doc.y;
		doc.text(FR, 72, top, { width: 200, height: 40 });
		expect(doc.y - top).toBeLessThan(full);
	});

	it("advances x past a line drawn without breaking", async () => {
		const doc = document();
		doc.fontSize(11);
		doc.text("Première partie", 72, 72, { lineBreak: false });
		expect(doc.x).toBeCloseTo(72 + doc.widthOfString("Première partie"), 3);
		expect(doc.y).toBeCloseTo(72, 3);
		const pdfkit = recorded("line_break_false");
		doc.text(" et la suite", { lineBreak: false });
		expect(doc.x).toBeCloseTo(Number(pdfkit.lines[2]?.x), 2);
		// A line that overruns the margin is not cut.
		doc.text(
			" jusqu'au bout, même quand elle passe la marge droite de la page et qu'elle continue encore bien au-delà",
			{
				lineBreak: false,
			},
		);
		expect(doc.y).toBeCloseTo(72, 3);
		expect(doc.x).toBeGreaterThan(595.28 - 72);
		const drawn = runs(readObjects(await bytesOf(doc)));
		expect(drawn.map((run) => run.y)).toEqual([
			expect.closeTo(72 + ASCENDER * 11, 2),
			expect.closeTo(72 + ASCENDER * 11, 2),
			expect.closeTo(72 + ASCENDER * 11, 2),
		]);
	});

	it("wraps and aligns a `lineBreak: false` text at the width it is given, as pdfkit does", async () => {
		const doc = document();
		doc.fontSize(11);
		doc.text("Une ligne qui dépasse sa largeur sans être coupée", 72, 72, {
			width: 100,
			lineBreak: false,
		});
		doc.text(" puis la suite", 72, 110, { width: 100 });
		const pdfkit = recorded("line_break_false_width");
		const drawn = runs(readObjects(await bytesOf(doc)));
		expect(drawn.map((run) => [run.x, run.y - ASCENDER * 11])).toEqual(
			pdfkit.lines.map((line) => [
				expect.closeTo(line.x, 2),
				expect.closeTo(line.y, 2),
			]),
		);
		expect(doc.y).toBeCloseTo(Number(pdfkit.end[1]), 2);

		// The width places the line, as it does without `lineBreak`.
		const centred = document();
		centred.fontSize(11);
		centred.text("Titre", 72, 72, {
			width: 200,
			align: "center",
			lineBreak: false,
		});
		const [title] = runs(readObjects(await bytesOf(centred)));
		expect(title?.x).toBeCloseTo(
			72 + 100 - centred.widthOfString("Titre") / 2,
			2,
		);
	});
});

describe("text options: right-to-left text", () => {
	const HEBREW = "שלום עולם";

	it("lays a Hebrew paragraph out right to left, at the right edge, and reads it back in order", async () => {
		const doc = document();
		doc.fontSize(14);
		doc.text(HEBREW, 72, 72, { width: 300 });
		const bytes = await bytesOf(doc);
		const [run] = runs(readObjects(bytes));
		// Aligned to the right: the line ends where the 300 wide box does.
		expect((run?.x ?? 0) + doc.widthOfString(HEBREW)).toBeCloseTo(372, 1);
		const read = await vellum.extractText(bytes);
		expect(read.split(/\s+/).filter(Boolean)).toEqual(["שלום", "עולם"]);
	});

	it("keeps a left-to-right paragraph's order around a Hebrew phrase", async () => {
		const doc = document();
		doc.fontSize(14);
		const line = `Le mot ${HEBREW} signifie la paix`;
		doc.text(line, 72, 72, { width: 400 });
		const bytes = await bytesOf(doc);
		const drawn = runs(readObjects(bytes));
		// Three runs, left to right: Latin, Hebrew, Latin.
		// (each Hebrew word is a run of its own, drawn reversed).
		expect(drawn).toHaveLength(4);
		const [latin, hebrew, , rest] = drawn;
		expect(latin?.x).toBeCloseTo(72, 2);
		expect(hebrew?.x).toBeCloseTo(72 + doc.widthOfString("Le mot "), 1);
		expect(rest?.x).toBeCloseTo(72 + doc.widthOfString(`Le mot ${HEBREW}`), 1);
		const read = await vellum.extractText(bytes);
		expect(read.replace(/\s+/g, " ").trim()).toBe(line);
	});

	it("puts a Hebrew phrase in a right-to-left paragraph with its Latin word in place", async () => {
		const doc = document();
		doc.fontSize(14);
		const line = `${HEBREW} Vellum ${HEBREW}`;
		doc.text(line, 72, 72, { width: 400 });
		const bytes = await bytesOf(doc);
		const drawn = runs(readObjects(bytes));
		// Right to left: the first words are at the right, so the runs are
		// drawn from the right edge towards the left.
		expect(drawn.length).toBeGreaterThanOrEqual(3);
		const xs = drawn.map((run) => run.x);
		expect(Math.min(...xs) + doc.widthOfString(line)).toBeCloseTo(472, 1);
		const read = await vellum.extractText(bytes);
		expect(read.split(/\s+/).filter(Boolean)).toEqual([
			"שלום",
			"עולם",
			"Vellum",
			"שלום",
			"עולם",
		]);
	});

	it("is right to left only when the paragraph is", async () => {
		// A paragraph that opens on Latin text stays left to right and left aligned.
		const doc = document();
		doc.text(`Vellum ${HEBREW}`, 72, 72, { width: 400 });
		const [first] = runs(readObjects(await bytesOf(doc)));
		expect(first?.x).toBeCloseTo(72, 2);
	});
});

describe("text options: links and destinations", () => {
	/** The annotation rectangles of a page, in the page's top-down space. */
	function rectangles(read: PdfObjects, page: PdfDict): number[][] {
		const annotations =
			(read.get(page, "Annots") as unknown[] | undefined) ?? [];
		return annotations.map((annotation) => {
			const [left, bottom, right, top] =
				read.numbers(annotation as never, "Rect") ?? [];
			return [
				left ?? 0,
				A4_HEIGHT - (top ?? 0),
				(right ?? 0) - (left ?? 0),
				(top ?? 0) - (bottom ?? 0),
			];
		});
	}

	function scenario(): PdfDocument {
		const doc = document();
		doc.fontSize(12);
		doc.text("Un lien externe", 72, 72, { link: "https://example.com/" });
		doc.text("Vers la destination", 72, 100, { goTo: "cible" });
		doc.text(
			"Un lien sur un paragraphe qui est coupé en plusieurs lignes dans la largeur donnée",
			72,
			130,
			{ width: 150, link: "https://example.com/long" },
		);
		doc.text("Cible", 72, 250, { destination: "cible" });
		doc.text("Centré", 72, 280, {
			width: 300,
			align: "center",
			link: "https://example.com/centre",
		});
		return doc;
	}

	it("covers the text with the annotation, where pdfkit puts it", async () => {
		const doc = scenario();
		const read = readObjects(await bytesOf(doc));
		const page = read.pages[0];
		if (page === undefined) throw new Error("no page");
		const found = rectangles(read, page);
		const pdfkit = recorded("link_rectangles").links;
		expect(found).toHaveLength(pdfkit.length);
		// pdfkit's rectangle runs on over the space a line ends with; this one
		// stops at the last word, at most a space (3.4 points at 12) shorter.
		found.forEach((rect, index) => {
			const theirs = pdfkit[index] ?? [];
			expect(rect[0], `left of ${index}`).toBeCloseTo(theirs[0] ?? 0, 2);
			expect(rect[1], `top of ${index}`).toBeCloseTo(theirs[1] ?? 0, 2);
			expect(rect[3], `height of ${index}`).toBeCloseTo(theirs[3] ?? 0, 2);
			const shorter = (theirs[2] ?? 0) - (rect[2] ?? 0);
			expect(shorter, `width of ${index}`).toBeGreaterThanOrEqual(-0.01);
			expect(shorter, `width of ${index}`).toBeLessThan(3.4);
		});
	});

	it("sends a goTo to the named destination, at the place text() put it", async () => {
		const doc = scenario();
		const read = readObjects(await bytesOf(doc));
		const destinations = read.nameTree(
			read.get(read.dict(read.catalog, "Names"), "Dests"),
		);
		const target = destinations.get("cible");
		const pdfkit = recorded("link_rectangles").destinations[0];
		expect(pdfkit?.name).toBe("cible");
		// [page /XYZ left top zoom], top measured from the bottom of the page.
		const array = target as unknown[];
		expect(read.pageIndex(array[0] as never)).toBe(0);
		expect((array[1] as PdfName).name).toBe("XYZ");
		expect(array[2]).toBeCloseTo(pdfkit?.x ?? 0, 3);
		expect(array[3]).toBeCloseTo(A4_HEIGHT - (pdfkit?.y ?? 0), 2);

		// The goTo link is the second annotation and names that destination.
		const page = read.pages[0];
		const [, goTo] = (read.get(page, "Annots") as unknown[]) ?? [];
		const named = read.get(goTo as never, "Dest") as { bytes: Buffer };
		expect(Buffer.from(named.bytes).toString("latin1")).toBe("cible");
	});

	it("sends a link given a page number to that page", async () => {
		const doc = document();
		doc.text("Début", { link: 1 });
		doc.addPage();
		doc.text("Fin", { link: 0 });
		const read = readObjects(await bytesOf(doc));
		const [first, second] = read.pages;
		const target = (page: PdfDict): number => {
			const [annotation] = (read.get(page, "Annots") as unknown[]) ?? [];
			const action = read.get(annotation as never, "A");
			const dest =
				read.get(annotation as never, "Dest") ??
				(action === undefined ? undefined : read.get(action, "D"));
			return read.pageIndex((dest as unknown[])[0] as never);
		};
		if (first === undefined || second === undefined) throw new Error("pages");
		expect(target(first)).toBe(1);
		expect(target(second)).toBe(0);
	});
});
