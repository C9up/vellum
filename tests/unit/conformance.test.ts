import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	PdfDocument,
	type PdfDocumentOptions,
	toBytes,
	Vellum,
} from "../../src/index.js";
import {
	PdfDict,
	type PdfObjects,
	PdfRef,
	PdfStream,
	type PdfValue,
	readObjects,
} from "./pdfObjects.js";

const vellum = new Vellum();

/**
 * When set, each profile's document is written there, for the CI job that
 * runs veraPDF over them.
 */
const OUT = process.env.VELLUM_CONFORMANCE_DIR;

const PROFILES = [
	"PDF/A-1b",
	"PDF/A-1a",
	"PDF/A-2b",
	"PDF/A-3b",
	"PDF/A-2a",
	"PDF/A-3a",
	"PDF/UA",
] as const;

/** An invoice-like page using every part that is tagged. */
function invoice(subset: (typeof PROFILES)[number]): PdfDocument {
	const doc = new PdfDocument({
		subset,
		tagged: true,
		lang: "fr-CH",
		displayTitle: true,
		info: { Title: "Facture 2026-041", Author: "Atelier" },
	});
	const section = doc.struct("Sect");
	doc.addStructure(section);
	doc.outline.addItem("Facture 2026-041").addItem("Conditions");
	doc
		.fontSize(18)
		.text("Facture 2026-041", { structParent: section, structType: "H1" });
	doc
		.fontSize(11)
		.text(
			"Les présentes conditions générales régissent les prestations.\nSeconde ligne.",
			{
				structParent: section,
				link: "https://c9up.dev",
			},
		);
	const list = doc.struct("L");
	section.add(list);
	doc.list(["Un", "Deux"], { structParent: list });
	doc.table({
		structParent: section,
		data: [
			[
				{ text: "Article", type: "TH", scope: "Column" },
				{ text: "Prix", type: "TH", scope: "Column" },
			],
			["Peinture", "1 200,00"],
		],
	});
	section.add(
		doc.struct("Figure", { alt: "Un carré bleu" }, () => {
			doc.rect(300, 600, 50, 50).fill("#336699");
		}),
	);
	// A footer below the margin, written the way pdfkit documents do it.
	doc.markContent("Artifact", { type: "Pagination" });
	const bottom = doc.page.margins.bottom;
	doc.page.margins.bottom = 0;
	doc.fontSize(8).text("Page 1/1", 72, 760);
	doc.page.margins.bottom = bottom;
	doc.endMarkedContent();
	return doc;
}

interface Node {
	type: string;
	/** Marked-content ids the element holds itself. */
	mcids: number[];
	children: Node[];
}

/** The structure tree as a reader walks it: /K followed from the root. */
function structureOf(objects: PdfObjects): Node {
	const trailer = objects.trailers.at(-1);
	const catalog = objects.resolve(trailer?.raw("Root"));
	const walk = (value: PdfValue | undefined): Node => {
		const node: Node = {
			type: objects.name(value, "S") ?? "Root",
			mcids: [],
			children: [],
		};
		const kids = objects.get(value, "K");
		for (const kid of Array.isArray(kids) ? kids : [kids]) {
			const resolved = objects.resolve(kid);
			if (typeof resolved === "number") node.mcids.push(resolved);
			else if (resolved instanceof PdfDict) {
				if (kid instanceof PdfRef) node.children.push(walk(kid));
			}
		}
		return node;
	};
	return walk(objects.get(catalog, "StructTreeRoot"));
}

function find(node: Node, type: string): Node[] {
	return [
		...(node.type === type ? [node] : []),
		...node.children.flatMap((child) => find(child, type)),
	];
}

/** The shape of a tree, as `L(LI(Lbl,LBody(L(...))))`. */
function shape(node: Node): string {
	return node.children.length === 0
		? node.type
		: `${node.type}(${node.children.map(shape).join(",")})`;
}

async function end(doc: PdfDocument): Promise<Buffer> {
	const bytes = toBytes(doc);
	doc.end();
	return Buffer.from(await bytes);
}

describe("PdfDocument — PDF/A and PDF/UA", () => {
	for (const subset of PROFILES) {
		it(`writes a ${subset} document that meets its standard`, async () => {
			const pdf = await end(invoice(subset));
			expect(await vellum.pageCount(pdf)).toBe(1);
			const text = await vellum.extractText(pdf);
			expect(text).toContain("Facture 2026-041");
			if (subset !== "PDF/UA") {
				const marker = subset.slice(-2, -1);
				expect(
					pdf.includes(Buffer.from(`pdfaid:part>${marker}<`)) ||
						pdf.includes(Buffer.from(`pdfaid:part="${marker}"`)),
				).toBe(true);
			}
			if (OUT !== undefined) {
				mkdirSync(OUT, { recursive: true });
				writeFileSync(join(OUT, `${subset.replace("/", "_")}.pdf`), pdf);
			}
		});
	}

	it("writes a PDF/A-3b invoice carrying its XML, as Factur-X does", async () => {
		const doc = invoice("PDF/A-3b");
		doc.file(Buffer.from('<?xml version="1.0"?><Invoice/>'), {
			name: "factur-x.xml",
			type: "text/xml",
			relationship: "Alternative",
			description: "Factur-X",
			modifiedDate: new Date(),
		});
		const pdf = await end(doc);
		if (OUT !== undefined) {
			mkdirSync(OUT, { recursive: true });
			writeFileSync(join(OUT, "PDF_A-3b+xml.pdf"), pdf);
		}
		expect(pdf.includes(Buffer.from("factur-x.xml"))).toBe(true);
	});

	it("refuses what a standard forbids, saying why", () => {
		const untitled = new PdfDocument({ subset: "PDF/UA", lang: "fr" });
		untitled.text("Sans titre ni sommaire");
		expect(() => untitled.end()).toThrow(
			expect.objectContaining({ code: "E_VELLUM_VALIDATION" }),
		);

		const custom = new PdfDocument({
			subset: "PDF/A-2b",
			info: { Dossier: "42" },
		});
		expect(() => custom.end()).toThrow(/information keys of your own/);

		const transparent = new PdfDocument({ subset: "PDF/A-1b" });
		transparent.rect(0, 0, 10, 10).fillOpacity(0.5).fill("red");
		expect(() => transparent.end()).toThrow(
			expect.objectContaining({ code: "E_VELLUM_VALIDATION" }),
		);
	});

	it("writes the structure a tagged document is read with", async () => {
		const options: PdfDocumentOptions = {
			tagged: true,
			compress: false,
			lang: "fr",
		};
		const doc = new PdfDocument(options);
		const article = doc.struct("Art", { lang: "fr" });
		doc.addStructure(article);
		doc.text("Titre", { structParent: article, structType: "H2" });
		const quote = doc.struct("BlockQuote");
		article.add(quote);
		quote.add(doc.markStructureContent("P"));
		doc.text("Citée");
		doc.endMarkedContent();
		const link = doc.struct("Link", [
			() => doc.link(72, 200, 50, 10, "https://c9up.dev"),
		]);
		article.add(link);
		const pdf = await end(doc);
		for (const tag of [
			"/StructTreeRoot",
			"/H2",
			"/BlockQuote",
			"/Link",
			"/OBJR",
			"/MarkInfo",
		]) {
			expect(pdf.includes(Buffer.from(tag)), tag).toBe(true);
		}
		expect(() => doc.struct("P").end().add(doc.struct("Span"))).toThrow(
			/already-ended/,
		);
	});

	it("tags a header cell as a TH holding its own content, and a sub-list inside its item", async () => {
		const doc = new PdfDocument({
			subset: "PDF/UA",
			tagged: true,
			compress: false,
			lang: "en",
			displayTitle: true,
			info: { Title: "Tagging" },
		});
		doc.outline.addItem("Tagging");
		const section = doc.struct("Sect");
		doc.addStructure(section);
		const list = doc.struct("L");
		section.add(list);
		doc.list(["One", ["Inner a", ["Deep"], "Inner b"], "Two"], {
			structParent: list,
		});
		doc.table({
			structParent: section,
			data: [
				[
					{ text: "Head", type: "TH", scope: "Column" },
					{ text: "Other", type: "TH", scope: "Column" },
				],
				["cell", "cell"],
			],
		});
		const pdf = await end(doc);
		if (OUT !== undefined) {
			mkdirSync(OUT, { recursive: true });
			writeFileSync(join(OUT, "PDF_UA+tagging.pdf"), pdf);
		}
		const objects = readObjects(pdf);
		const tree = structureOf(objects);

		// Sub-lists are an /L in the parent item's /LBody, not flat siblings.
		const lists = find(tree, "L");
		expect(lists).toHaveLength(3);
		expect(shape(lists[0] as Node)).toBe(
			"L(LI(Lbl,LBody(L(LI(Lbl,LBody(L(LI(Lbl,LBody)))),LI(Lbl,LBody)))),LI(Lbl,LBody))",
		);
		const bodies = find(lists[0] as Node, "LBody");
		expect(bodies.every((body) => body.mcids.length === 1)).toBe(true);

		// A header cell holds its own content, as a data cell does.
		const headers = find(tree, "TH");
		expect(headers).toHaveLength(2);
		const cells = find(tree, "TD");
		expect(cells).toHaveLength(2);
		for (const cell of [...headers, ...cells]) {
			expect(cell.mcids).toHaveLength(1);
			expect(cell.children).toHaveLength(0);
		}
		const page = [...objects.objects.values()].find(
			(value): value is PdfStream =>
				value instanceof PdfStream &&
				value.data.toString("latin1").includes("MCID"),
		);
		const content = page?.data.toString("latin1") ?? "";
		for (const cell of headers) {
			const id = cell.mcids[0] as number;
			// The marked content a TH points at is drawn on the page, and text
			// is shown inside it.
			expect(content).toMatch(new RegExp(`/MCID ${id}>>BDC[^]*?T[jJ][^]*?EMC`));
		}
		expect(new Set(headers.map((cell) => cell.mcids[0])).size).toBe(2);
	});
});
