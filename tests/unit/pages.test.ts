import { describe, expect, it } from "vitest";
import {
	PAGE_SIZES,
	PdfDocument,
	type PdfDocumentOptions,
	toBytes,
	Vellum,
} from "../../src/index.js";
import { readObjects } from "./pdfObjects.js";

const vellum = new Vellum();

async function bytesOf(doc: PdfDocument): Promise<Buffer> {
	const done = toBytes(doc);
	doc.end();
	return Buffer.from(await done);
}

/** Sizes come back as 32-bit floats: equal to the hundredth of a point. */
function expectSizes(
	actual: { width: number; height: number }[],
	expected: [number, number][],
): void {
	expect(actual).toHaveLength(expected.length);
	expected.forEach(([width, height], index) => {
		expect(actual[index]?.width).toBeCloseTo(width, 2);
		expect(actual[index]?.height).toBeCloseTo(height, 2);
	});
}

async function read(
	options: PdfDocumentOptions,
	write?: (doc: PdfDocument) => void,
) {
	const doc = new PdfDocument({ compress: false, ...options });
	write?.(doc);
	const pdf = await bytesOf(doc);
	return { pdf, objects: readObjects(pdf) };
}

/**
 * The page sizes of pdfkit 0.20.2, copied from its `SIZES` table
 * (`node_modules/pdfkit/js/pdfkit.js`, `const SIZES`), in points, portrait.
 */
const PDFKIT_SIZES: Record<string, [number, number]> = {
	"4A0": [4767.87, 6740.79],
	"2A0": [3370.39, 4767.87],
	A0: [2383.94, 3370.39],
	A1: [1683.78, 2383.94],
	A2: [1190.55, 1683.78],
	A3: [841.89, 1190.55],
	A4: [595.28, 841.89],
	A5: [419.53, 595.28],
	A6: [297.64, 419.53],
	A7: [209.76, 297.64],
	A8: [147.4, 209.76],
	A9: [104.88, 147.4],
	A10: [73.7, 104.88],
	B0: [2834.65, 4008.19],
	B1: [2004.09, 2834.65],
	B2: [1417.32, 2004.09],
	B3: [1000.63, 1417.32],
	B4: [708.66, 1000.63],
	B5: [498.9, 708.66],
	B6: [354.33, 498.9],
	B7: [249.45, 354.33],
	B8: [175.75, 249.45],
	B9: [124.72, 175.75],
	B10: [87.87, 124.72],
	C0: [2599.37, 3676.54],
	C1: [1836.85, 2599.37],
	C2: [1298.27, 1836.85],
	C3: [918.43, 1298.27],
	C4: [649.13, 918.43],
	C5: [459.21, 649.13],
	C6: [323.15, 459.21],
	C7: [229.61, 323.15],
	C8: [161.57, 229.61],
	C9: [113.39, 161.57],
	C10: [79.37, 113.39],
	RA0: [2437.8, 3458.27],
	RA1: [1729.13, 2437.8],
	RA2: [1218.9, 1729.13],
	RA3: [864.57, 1218.9],
	RA4: [609.45, 864.57],
	SRA0: [2551.18, 3628.35],
	SRA1: [1814.17, 2551.18],
	SRA2: [1275.59, 1814.17],
	SRA3: [907.09, 1275.59],
	SRA4: [637.8, 907.09],
	EXECUTIVE: [521.86, 756.0],
	FOLIO: [612.0, 936.0],
	LEGAL: [612.0, 1008.0],
	LETTER: [612.0, 792.0],
	TABLOID: [792.0, 1224.0],
};

describe("PdfDocument — pages read back from the bytes", () => {
	it("writes a document of pages of different sizes that vellum reads back", async () => {
		const doc = new PdfDocument({
			compress: false,
			info: { Title: "Mixed sizes", Author: "Atelier Dubois" },
		});
		doc.text("Letter");
		doc.addPage({ size: "A4" });
		doc.text("A4");
		doc.addPage({ size: "A5", layout: "landscape" });
		doc.text("A5 landscape");
		doc.addPage({ size: [300, 200] });
		doc.text("Custom");
		const pdf = await bytesOf(doc);

		expect((await vellum.inspect(pdf)).pageCount).toBe(4);
		expectSizes(await vellum.dimensions(pdf), [
			[612, 792],
			[595.28, 841.89],
			[595.28, 419.53],
			[300, 200],
		]);
		const metadata = await vellum.metadata(pdf);
		expect(metadata.title).toBe("Mixed sizes");
		expect(metadata.author).toBe("Atelier Dubois");
		expect(await vellum.extractText(pdf, { page: 3 })).toContain(
			"A5 landscape",
		);
	});

	it("keeps the document's size and layout on pages added without options", async () => {
		const { pdf } = await read({ size: "A4", layout: "landscape" }, (doc) => {
			doc.addPage();
		});
		expectSizes(await vellum.dimensions(pdf), [
			[841.89, 595.28],
			[841.89, 595.28],
		]);
	});

	it("matches every page size of pdfkit 0.20.2, whatever the case", async () => {
		expect(Object.keys(PAGE_SIZES).sort()).toEqual(
			Object.keys(PDFKIT_SIZES).sort(),
		);
		for (const [name, [width, height]] of Object.entries(PDFKIT_SIZES)) {
			expect(PAGE_SIZES[name as keyof typeof PAGE_SIZES], name).toEqual([
				width,
				height,
			]);
			const doc = new PdfDocument({ size: name.toLowerCase() });
			expect([doc.page.width, doc.page.height], name).toEqual([width, height]);
			const landscape = new PdfDocument({ size: name, layout: "landscape" });
			expect([landscape.page.width, landscape.page.height], name).toEqual([
				height,
				width,
			]);
		}
	});

	it("writes the size of a named page in the file", async () => {
		const { objects } = await read({ size: "tabloid" });
		expect(objects.numbers(objects.pages[0], "MediaBox")).toEqual([
			0, 0, 792, 1224,
		]);
	});
});

describe("PdfDocument — constructor options read back", () => {
	it("adds no page with autoFirstPage: false, and the first addPage is the first page", async () => {
		const doc = new PdfDocument({ compress: false, autoFirstPage: false });
		expect(doc.bufferedPageRange()).toEqual({ start: 0, count: 0 });
		doc.addPage({ size: "A5" });
		expect(doc.bufferedPageRange()).toEqual({ start: 0, count: 1 });
		const pdf = await bytesOf(doc);
		expect((await vellum.inspect(pdf)).pageCount).toBe(1);
		expectSizes(await vellum.dimensions(pdf), [[419.53, 595.28]]);

		const automatic = await read({});
		expect(automatic.objects.pages).toHaveLength(1);
	});

	it("writes /UserUnit on the pages, and none when it is 1", async () => {
		const scaled = await read({ userUnit: 2 }, (doc) => {
			doc.addPage();
		});
		expect(scaled.objects.pages).toHaveLength(2);
		for (const page of scaled.objects.pages)
			expect(scaled.objects.get(page, "UserUnit")).toBe(2);
		// The media box stays in default units: the unit scales it at display.
		expectSizes(await vellum.dimensions(scaled.pdf), [
			[612, 792],
			[612, 792],
		]);
		const plain = await read({});
		expect(plain.objects.get(plain.objects.pages[0], "UserUnit")).toBe(
			undefined,
		);
		const perPage = await read({}, (doc) => {
			doc.addPage({ userUnit: 3 });
		});
		expect(
			perPage.objects.pages.map((page) =>
				perPage.objects.get(page, "UserUnit"),
			),
		).toEqual([undefined, 3]);
	});

	it("refuses a userUnit outside what a page may carry", () => {
		expect(() => new PdfDocument({ userUnit: 0 })).toThrow();
		expect(() => new PdfDocument({ userUnit: -1 })).toThrow();
	});

	it.each([
		"singlePage",
		"oneColumn",
		"twoColumnLeft",
		"twoColumnRight",
		"twoPageLeft",
		"twoPageRight",
	] as const)("writes /PageLayout for %s", async (pageLayout) => {
		const { objects } = await read({ pageLayout });
		const expected = {
			singlePage: "SinglePage",
			oneColumn: "OneColumn",
			twoColumnLeft: "TwoColumnLeft",
			twoColumnRight: "TwoColumnRight",
			twoPageLeft: "TwoPageLeft",
			twoPageRight: "TwoPageRight",
		}[pageLayout];
		expect(objects.name(objects.catalog, "PageLayout")).toBe(expected);
	});

	it("refuses a pageLayout it does not know", () => {
		expect(() => new PdfDocument({ pageLayout: "book" as never })).toThrow();
	});

	it.each(["1.4", "1.5", "1.6", "1.7", "2.0"] as const)(
		"writes PDF version %s",
		async (pdfVersion) => {
			const { pdf } = await read({ pdfVersion });
			expect((await vellum.inspect(pdf)).version).toBe(pdfVersion);
			expect(pdf.subarray(0, 8).toString("latin1")).toBe(`%PDF-${pdfVersion}`);
		},
	);

	it("refuses a PDF version it cannot write", () => {
		expect(() => new PdfDocument({ pdfVersion: "1.3" as never })).toThrow();
	});

	it("uses the constructor font for the first text", async () => {
		const { objects } = await read({ font: "Courier-Bold" }, (doc) => {
			doc.text("Hello");
		});
		const names = objects
			.ofType("Font")
			.map((font) => objects.name(font, "BaseFont"));
		expect(names.some((name) => name?.endsWith("LiberationMono-Bold"))).toBe(
			true,
		);
		expect(names.some((name) => name?.includes("LiberationSans"))).toBe(false);
	});

	it("writes /Lang in the catalog", async () => {
		const { objects } = await read({ lang: "fr-CH" });
		expect(objects.text(objects.catalog, "Lang")).toBe("fr-CH");
	});

	it("writes /ViewerPreferences /DisplayDocTitle with displayTitle", async () => {
		const shown = await read({ displayTitle: true, info: { Title: "Devis" } });
		const preferences = shown.objects.dict(
			shown.objects.catalog,
			"ViewerPreferences",
		);
		expect(shown.objects.get(preferences, "DisplayDocTitle")).toBe(true);

		const plain = await read({ info: { Title: "Devis" } });
		const none = plain.objects.get(plain.objects.catalog, "ViewerPreferences");
		expect(
			none === undefined || plain.objects.get(none, "DisplayDocTitle") !== true,
		).toBe(true);
	});
});

describe("PdfDocument — the cursor across pages", () => {
	it("puts doc.x and doc.y back at the margins after every addPage()", () => {
		const doc = new PdfDocument({
			margins: { top: 30, left: 40, right: 50, bottom: 60 },
		});
		for (let page = 0; page < 3; page++) {
			doc.x = 200;
			doc.y = 300;
			doc.addPage();
			expect([doc.x, doc.y]).toEqual([40, 30]);
		}
		doc.addPage({ margin: 10 });
		expect([doc.x, doc.y]).toEqual([10, 10]);
		doc.addPage({ margins: [20, 5] });
		expect([doc.x, doc.y]).toEqual([5, 20]);
	});

	it("continueOnNewPage() adds a page with the options of the current one", () => {
		const doc = new PdfDocument({ size: "A5", bufferPages: true });
		doc.addPage({ size: "A4", layout: "landscape", margin: 20 });
		doc.x = 300;
		doc.y = 400;
		const before = doc.bufferedPageRange().count;
		expect(doc.continueOnNewPage()).toBe(doc);
		expect(doc.bufferedPageRange().count).toBe(before + 1);
		expect([doc.page.width, doc.page.height]).toEqual([841.89, 595.28]);
		expect(doc.page.layout).toBe("landscape");
		expect(doc.page.margins).toEqual({
			top: 20,
			right: 20,
			bottom: 20,
			left: 20,
		});
		expect([doc.x, doc.y]).toEqual([20, 20]);

		doc.continueOnNewPage({ size: "A6" });
		expect([doc.page.width, doc.page.height]).toEqual([297.64, 419.53]);
	});

	it("continueOnNewPage() fires pageAdded and keeps the pages in the file", async () => {
		const doc = new PdfDocument({ compress: false });
		let added = 0;
		doc.on("pageAdded", () => added++);
		doc.text("one");
		doc.continueOnNewPage();
		doc.text("two");
		expect(added).toBe(1);
		const pdf = await bytesOf(doc);
		expect((await vellum.inspect(pdf)).pageCount).toBe(2);
		expect(await vellum.extractText(pdf, { page: 2 })).toContain("two");
	});
});
