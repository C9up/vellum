import { describe, expect, it } from "vitest";
import { PdfDocument, toBytes, Vellum } from "../../src/index.js";
import {
	type PdfObjects,
	type PdfStream,
	type PdfValue,
	readObjects,
} from "./pdfObjects.js";

const vellum = new Vellum();

async function bytesOf(doc: PdfDocument): Promise<Buffer> {
	const done = toBytes(doc);
	doc.end();
	return Buffer.from(await done);
}

/** Each page's content stream, as text: the documents here are not compressed. */
function pageContents(read: PdfObjects): string[] {
	return read.pages.map((page) =>
		(read.get(page, "Contents") as PdfStream).data.toString("latin1"),
	);
}

/** A coordinate as the content stream writes it, to a thousandth of a point. */
function point(text: string): number {
	return Math.round(Number(text) * 1000) / 1000;
}

/** The origin of each text line, `y` from the top, as its `Tm` gives it. */
function lineOrigins(content: string): Array<{ x: number; y: number }> {
	return [...content.matchAll(/1 0 0 -1 (\S+) (\S+) Tm/g)].map((match) => ({
		x: point(match[1] as string),
		y: point(match[2] as string),
	}));
}

/** The first point of each bullet's circle, which is its centre less the radius. */
function bulletStarts(content: string): Array<{ x: number; y: number }> {
	return [...content.matchAll(/(?:^|\s)(\S+) (\S+) m\b/g)].map((match) => ({
		x: point(match[1] as string),
		y: point(match[2] as string),
	}));
}

/** The children of a structure element, references followed. */
function children(read: PdfObjects, node: PdfValue | undefined): PdfValue[] {
	const kids = read.get(node, "K");
	const list = Array.isArray(kids) ? kids : kids === undefined ? [] : [kids];
	return list.map((kid) => read.resolve(kid) as PdfValue);
}

/** The /L element of a tree whose only root is a /Document holding it. */
function listElementOf(read: PdfObjects): PdfValue | undefined {
	const [document] = children(read, read.get(read.catalog, "StructTreeRoot"));
	expect(read.name(document, "S")).toBe("Document");
	const [list] = children(read, document);
	return list;
}

/**
 * pdfkit's distance from a bullet's centre to the baseline of its line, in
 * Helvetica 12 pt: a bullet sits on the middle of the line's first row.
 */
const BULLET_TO_BASELINE = 4.116;

describe("PdfDocument — lists, read back", () => {
	it("tags a list as /L with one /LI per item, each holding /Lbl and /LBody", async () => {
		const doc = new PdfDocument({
			compress: false,
			tagged: true,
			lang: "fr-CH",
			info: { Title: "Listes" },
		});
		const list = doc.struct("L");
		doc.addStructure(list);
		doc.list(["Un", ["Sous un", "Sous deux"], "Deux"], 72, 72, {
			structParent: list,
		});
		list.end();
		const read = readObjects(await bytesOf(doc));

		const listElement = listElementOf(read);
		expect(read.name(listElement, "S")).toBe("L");
		// A sub-list is an /L inside the parent item's /LBody (PDF/UA), not
		// siblings of it in the same /L.
		const items = children(read, listElement);
		expect(items.map((item) => read.name(item, "S"))).toEqual(["LI", "LI"]);
		for (const item of items) {
			expect(children(read, item).map((part) => read.name(part, "S"))).toEqual([
				"Lbl",
				"LBody",
			]);
		}
		const body = children(read, items[0])[1];
		// The body holds its own marked content (an MCID), then the sub-list.
		const nested = children(read, body).filter(
			(part) => typeof part !== "number",
		);
		expect(nested.map((part) => read.name(part, "S"))).toEqual(["L"]);
		const inner = children(read, nested[0]);
		expect(inner.map((item) => read.name(item, "S"))).toEqual(["LI", "LI"]);
		for (const item of inner) {
			expect(children(read, item).map((part) => read.name(part, "S"))).toEqual([
				"Lbl",
				"LBody",
			]);
		}
		expect(read.get(nested[0], "P")).toBe(body);
	});

	it("takes structTypes as given, and refuses a type a tagged PDF does not know", async () => {
		const build = (structTypes: readonly [string, string, string]) => {
			const doc = new PdfDocument({
				compress: false,
				tagged: true,
				lang: "fr-CH",
				info: { Title: "Listes" },
			});
			const list = doc.struct("L");
			doc.addStructure(list);
			doc.list(["Un", "Deux"], 72, 72, { structParent: list, structTypes });
			list.end();
			return doc;
		};

		const read = readObjects(await bytesOf(build(["Div", "Span", "P"])));
		const listElement = listElementOf(read);
		const items = children(read, listElement);
		expect(items.map((item) => read.name(item, "S"))).toEqual(["Div", "Div"]);
		expect(
			children(read, items[0]).map((part) => read.name(part, "S")),
		).toEqual(["Span", "P"]);

		await expect(bytesOf(build(["Item", "Label", "Body"]))).rejects.toThrow(
			expect.objectContaining({ code: "E_VELLUM_INVALID_STRUCTURE" }),
		);
	});

	it("letters items A to Z, then AA, BB as pdfkit does past Z", async () => {
		const doc = new PdfDocument({ compress: false });
		const items = Array.from({ length: 28 }, (_, index) => `Item ${index + 1}`);
		doc.list(items, 72, 72, { listType: "lettered" });
		const text = (await vellum.extractText(await bytesOf(doc))).replace(
			/\s+/g,
			"",
		);
		const labels = [...text.matchAll(/([A-Z]+)\.Item\d+/g)].map(
			(match) => match[1],
		);
		expect(labels).toHaveLength(28);
		expect(labels.slice(23)).toEqual(["X", "Y", "Z", "AA", "BB"]);
		expect(text).toContain("Z.Item26AA.Item27BB.Item28");
	});

	it.each(["bullet", "numbered"] as const)(
		"never leaves a %s alone at the foot of a page, across pages",
		async (listType) => {
			const doc = new PdfDocument({ compress: false, size: "A5" });
			const items = Array.from(
				{ length: 60 },
				(_, index) =>
					`Élément ${index + 1} avec un texte assez long pour passer à la ligne suivante dans la colonne`,
			);
			doc.list(items, 50, 50, { listType });
			const read = readObjects(await bytesOf(doc));
			const pages = pageContents(read);
			expect(pages.length).toBeGreaterThan(1);

			let markers = 0;
			for (const content of pages) {
				const lines = lineOrigins(content);
				const marks =
					listType === "bullet"
						? bulletStarts(content).map((start) => ({
								x: start.x,
								baseline: start.y + BULLET_TO_BASELINE,
							}))
						: lines
								.filter((line) => line.x === 50)
								.map((line) => ({ x: line.x, baseline: line.y }));
				for (const mark of marks) {
					markers++;
					// The item's text starts on the marker's line, to its right.
					expect(
						lines.some(
							(line) =>
								Math.abs(line.y - mark.baseline) < 0.01 && line.x > mark.x,
						),
					).toBe(true);
				}
			}
			expect(markers).toBe(60);
		},
	);

	it("places bullets and text with bulletRadius, textIndent and bulletIndent given", async () => {
		const doc = new PdfDocument({ compress: false, size: "A5" });
		doc.list(["Un", ["Sous un", "Sous deux"], "Deux"], 50, 50, {
			bulletRadius: 2,
			textIndent: 20,
			bulletIndent: 12,
		});
		const content = pageContents(readObjects(await bytesOf(doc)))[0] ?? "";
		// The values of pdfkit 0.20.2 for the same call, from its content stream.
		expect(bulletStarts(content)).toEqual([
			{ x: 50, y: 54.5 },
			{ x: 62, y: 68.372 },
			{ x: 62, y: 82.244 },
			{ x: 50, y: 96.116 },
		]);
		expect(lineOrigins(content)).toEqual([
			{ x: 70, y: 58.616 },
			{ x: 82, y: 72.488 },
			{ x: 82, y: 86.36 },
			{ x: 70, y: 100.232 },
		]);
	});

	it("applies the document's fill colour and the text options to a list", async () => {
		const doc = new PdfDocument({ compress: false, size: "A5" });
		doc
			.fillColor("red")
			.list(
				[
					"Un texte assez long pour passer sur plusieurs lignes dans la colonne",
					"Deux",
				],
				50,
				50,
				{ width: 180, align: "right", lineGap: 4, paragraphGap: 10 },
			);
		const content = pageContents(readObjects(await bytesOf(doc)))[0] ?? "";
		expect(content).toMatch(/1 0 0 (rg|scn)/);
		// The values of pdfkit 0.20.2 for the same call: a right-aligned line
		// per row, lineGap 4 between rows and paragraphGap 10 before "Deux".
		expect(lineOrigins(content)).toEqual([
			{ x: 97.628, y: 58.616 },
			{ x: 87.956, y: 76.488 },
			{ x: 145.952, y: 94.36 },
			{ x: 201.992, y: 122.232 },
		]);
	});
});
