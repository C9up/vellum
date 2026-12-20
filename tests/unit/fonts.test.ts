import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	A4,
	createBlank,
	errors,
	PdfDocument,
	toBytes,
	Vellum,
} from "../../src/index.js";
import { PdfStream, readObjects } from "./pdfObjects.js";

/**
 * The font the engine's own tests use. It is a fixture, not something the
 * package ships: nothing at runtime reads it.
 */
const testFont = fileURLToPath(
	new URL(
		"../../crates/vellum-engine/tests/fixtures/VellumTestSans.ttf",
		import.meta.url,
	),
);

describe("fonts declared in the configuration", () => {
	it("embeds a configured font and writes what WinAnsi cannot", async () => {
		const vellum = new Vellum({ fonts: { body: testFont } });
		const beyond = "Uměl Řehoř";

		// The standard fonts have no byte for these letters at all.
		await expect(
			vellum.stampText(createBlank([A4]), beyond, { y: 100 }),
		).rejects.toThrow(errors.E_VELLUM_STAMP_TEXT_FAILED);

		const stamped = await vellum.stampText(createBlank([A4]), beyond, {
			y: 100,
			font: "body",
		});
		await expect(vellum.extractText(stamped, { page: 1 })).resolves.toBe(
			beyond,
		);
	});

	it("leaves the standard fonts reachable by name", async () => {
		// A name that is not configured is not an error — it falls through to
		// the fonts every reader already has.
		const vellum = new Vellum({ fonts: { body: testFont } });
		const stamped = await vellum.stampText(createBlank([A4]), "Amelie", {
			y: 100,
			font: "Times-Roman",
		});

		await expect(vellum.extractText(stamped, { page: 1 })).resolves.toBe(
			"Amelie",
		);
	});

	it("refuses an unknown font rather than quietly using another", async () => {
		const vellum = new Vellum();
		await expect(
			vellum.stampText(createBlank([A4]), "Amelie", { font: "Comic Sans" }),
		).rejects.toThrow(/unknown font/);
	});

	it("says which configured font it could not read", async () => {
		const vellum = new Vellum({ fonts: { body: "/nowhere/Missing.ttf" } });
		await expect(
			vellum.stampText(createBlank([A4]), "Amelie", { font: "body" }),
		).rejects.toThrow(/configured as \/nowhere\/Missing\.ttf/);
	});

	it("reads a configured font once and reuses it", async () => {
		// A watermark loop should not re-read the file on every page.
		const vellum = new Vellum({ fonts: { body: testFont } });
		const first = await vellum.stampText(createBlank([A4]), "Amelie", {
			y: 100,
			font: "body",
		});
		const second = await vellum.stampText(createBlank([A4]), "Amelie", {
			y: 100,
			font: "body",
		});

		expect(second.length).toBe(first.length);
	});
});

const fixture = (name: string) =>
	fileURLToPath(
		new URL(
			`../../crates/vellum-engine/tests/fixtures/${name}`,
			import.meta.url,
		),
	);
const cff = fixture("Montserrat-Bold-Subset.otf");
const collection = fixture("Pair.ttc");
const liberation = fileURLToPath(
	new URL("../../fonts/LiberationSans-Regular.ttf", import.meta.url),
);

async function written(
	build: (doc: PdfDocument) => void,
	compress = true,
): Promise<Buffer> {
	const doc = new PdfDocument({ size: "A4", compress });
	build(doc);
	const done = toBytes(doc);
	doc.end();
	return Buffer.from(await done);
}

/** The length of the embedded font program (FontFile2, FontFile3) of each font written. */
function embeddedPrograms(pdf: Buffer): number[] {
	const objects = readObjects(pdf);
	return objects.ofType("FontDescriptor").flatMap((descriptor) => {
		const program = ["FontFile", "FontFile2", "FontFile3"]
			.map((key) => objects.get(descriptor, key))
			.find((value) => value instanceof PdfStream);
		return program instanceof PdfStream ? [program.raw.length] : [];
	});
}

describe("fontSize with units", () => {
	// pdfkit's line height for Helvetica is (718 + 207) / 1000 of the size.
	const sizeOf = (doc: PdfDocument) => doc.currentLineHeight() / 0.925;

	it.each([
		["12pt", 12],
		["10mm", (10 * 72) / 25.4],
		["1in", 72],
		["2cm", (2 * 72) / 2.54],
		["1pc", 12],
		["96px", 72],
		["18", 18],
	])("reads %s as points", (size, points) => {
		const doc = new PdfDocument();
		doc.fontSize(size);
		expect(sizeOf(doc)).toBeCloseTo(points, 4);
	});

	it("reads em against the size in force", () => {
		const doc = new PdfDocument();
		doc.fontSize(10).fontSize("1.5em");
		expect(sizeOf(doc)).toBeCloseTo(15, 4);
	});

	it("takes the size as the third argument of font() too", () => {
		const doc = new PdfDocument();
		doc.font("Helvetica", undefined, "20pt");
		expect(sizeOf(doc)).toBeCloseTo(20, 4);
		doc.font("Helvetica", 30);
		expect(sizeOf(doc)).toBeCloseTo(30, 4);
	});

	it("refuses a size that is not a length", () => {
		const doc = new PdfDocument();
		expect(() => doc.fontSize("big")).toThrow(errors.E_VELLUM_INVALID_OPTIONS);
		expect(() => doc.fontSize("12 furlongs")).toThrow(
			errors.E_VELLUM_INVALID_OPTIONS,
		);
	});
});

describe("a face of a collection from TypeScript", () => {
	const czech = "Uměl Řehoř";

	it("font(ttc, family) picks the face by PostScript name", async () => {
		const pdf = await written((doc) => {
			doc.font(collection, "VellumTestSans-Regular").text(czech);
		});
		await expect(new Vellum().extractText(pdf, { page: 1 })).resolves.toBe(
			czech,
		);
		const names = readObjects(pdf)
			.ofType("FontDescriptor")
			.map((descriptor) => readObjects(pdf).name(descriptor, "FontName"));
		expect(names.some((name) => name?.endsWith("VellumTestSans-Regular"))).toBe(
			true,
		);
	});

	it("registerFont(name, src, family) remembers the face", async () => {
		const pdf = await written((doc) => {
			doc.registerFont("Body", collection, "VellumTestSans-Regular");
			doc.font("Body").text(czech);
		});
		await expect(new Vellum().extractText(pdf, { page: 1 })).resolves.toBe(
			czech,
		);
	});

	it("without a family the first face is used, and another face is another font", async () => {
		const doc = new PdfDocument();
		const first = doc.font(collection).widthOfString("\u0627");
		const second = doc
			.font(collection, "VellumTestSans-Regular")
			.widthOfString("A");
		expect(first).toBeGreaterThan(0);
		expect(second).toBeGreaterThan(0);
		// The first face is the Arabic one: it has no Latin A.
		expect(doc.font(collection).widthOfString("A")).not.toBe(second);
	});

	it("refuses a face the collection does not hold", () => {
		const doc = new PdfDocument();
		expect(() => doc.font(collection, "No-Such-Face")).toThrow(
			errors.E_VELLUM_INVALID_FONT,
		);
		doc.registerFont("Ghost", collection, "No-Such-Face");
		expect(() => doc.font("Ghost")).toThrow(errors.E_VELLUM_INVALID_FONT);
	});
});

describe("text reads back through every kind of font", () => {
	const latin = "Éàâçèéêîôùûœ Devis no 2026-041";
	const beyond = "Uměl Řehoř, Łódż € Šž";

	it.each([
		["TrueType", liberation, "Dépôt à Noël, œuvre €"],
		["OpenType with CFF outlines", cff, latin],
		[
			"a TrueType font of unusual coverage",
			fixture("VellumTestSans.ttf"),
			beyond,
		],
	])("%s", async (_kind, font, text) => {
		const pdf = await written((doc) => {
			doc.font(font).text(text);
		});
		await expect(new Vellum().extractText(pdf, { page: 1 })).resolves.toBe(
			text,
		);
	});

	it("a face of a collection, beyond WinAnsi", async () => {
		const pdf = await written((doc) => {
			doc.font(collection, "VellumTestSans-Regular").text(beyond);
		});
		await expect(new Vellum().extractText(pdf, { page: 1 })).resolves.toBe(
			beyond,
		);
	});

	it("the first face of a collection, which is Arabic", async () => {
		const arabic = "مرحبا";
		const pdf = await written((doc) => {
			doc.font(collection).text(arabic);
		});
		const read = await new Vellum().extractText(pdf, { page: 1 });
		// Written right to left: the letters are the same either way round.
		expect([...read].sort()).toEqual([...arabic].sort());
	});
});

describe("fonts are embedded as subsets", () => {
	it.each([
		["TrueType", liberation, undefined],
		["OpenType with CFF outlines", cff, undefined],
		["a face of a collection", collection, "VellumTestSans-Regular"],
	])(
		"%s: the embedded program is a fraction of the file",
		async (_kind, font, family) => {
			const pdf = await written((doc) => {
				doc.font(font, family).text("Devis 2026");
			}, false);
			const sizes = embeddedPrograms(pdf);
			expect(sizes).toHaveLength(1);
			const source = readFileSync(font).length;
			expect(sizes[0]).toBeGreaterThan(0);
			expect(sizes[0]).toBeLessThan(source / 8);
		},
	);

	it("a font drawn on two pages is embedded once", async () => {
		const pdf = await written((doc) => {
			doc.font(liberation).text("one").addPage().text("two");
		}, false);
		expect(embeddedPrograms(pdf)).toHaveLength(1);
	});

	it("the same file drawn with more text embeds more of it", async () => {
		const few = embeddedPrograms(
			await written((doc) => doc.font(liberation).text("ab"), false),
		);
		const many = embeddedPrograms(
			await written(
				(doc) =>
					doc
						.font(liberation)
						.text("The quick brown fox jumps over the lazy dog 0123456789"),
				false,
			),
		);
		expect(many[0]).toBeGreaterThan(few[0] ?? 0);
	});
});

describe("standard font widths against the AFM", () => {
	// Advance widths in thousandths of an em, read from the AFM files that
	// pdfkit 0.20.2 ships (js/data/<name>.afm, "C n ; WX w ; N name"), for
	// the glyphs of CHARACTERS in that order. Standard fonts are drawn here
	// with the metric-compatible Liberation, but measured with these.
	const CHARACTERS = "0HeloWim éÇ€•—ÿ-fg";
	const AFM: Record<string, number[]> = {
		Helvetica: [
			556, 722, 556, 222, 556, 944, 222, 833, 278, 556, 722, 556, 350, 1000,
			500, 333, 278, 556,
		],
		"Helvetica-Bold": [
			556, 722, 556, 278, 611, 944, 278, 889, 278, 556, 722, 556, 350, 1000,
			556, 333, 333, 611,
		],
		"Helvetica-Oblique": [
			556, 722, 556, 222, 556, 944, 222, 833, 278, 556, 722, 556, 350, 1000,
			500, 333, 278, 556,
		],
		"Helvetica-BoldOblique": [
			556, 722, 556, 278, 611, 944, 278, 889, 278, 556, 722, 556, 350, 1000,
			556, 333, 333, 611,
		],
		"Times-Roman": [
			500, 722, 444, 278, 500, 944, 278, 778, 250, 444, 667, 500, 350, 1000,
			500, 333, 333, 500,
		],
		"Times-Bold": [
			500, 778, 444, 278, 500, 1000, 278, 833, 250, 444, 722, 500, 350, 1000,
			500, 333, 333, 500,
		],
		"Times-Italic": [
			500, 722, 444, 278, 500, 833, 278, 722, 250, 444, 667, 500, 350, 889, 444,
			333, 278, 500,
		],
		"Times-BoldItalic": [
			500, 778, 444, 278, 500, 889, 278, 778, 250, 444, 667, 500, 350, 1000,
			444, 333, 333, 500,
		],
		Courier: Array(18).fill(600),
		"Courier-Bold": Array(18).fill(600),
		"Courier-Oblique": Array(18).fill(600),
		"Courier-BoldOblique": Array(18).fill(600),
	};

	describe.each(Object.entries(AFM))("%s", (name, widths) => {
		it("measures each glyph as the AFM does", () => {
			const doc = new PdfDocument();
			doc.font(name);
			// A size of 1000 makes the width the AFM's own number.
			doc.fontSize(1000);
			const measured = [...CHARACTERS].map((character) =>
				doc.widthOfString(character),
			);
			expect(measured).toEqual(widths);
		});

		it("measures a string as the sum of its glyphs, apart from kerning", () => {
			const doc = new PdfDocument();
			doc.font(name).fontSize(1000);
			// No pair of these is kerned by any of the twelve AFM files.
			const text = "0 é€•—";
			const expected = [...text].reduce(
				(sum, character) =>
					sum + (widths[CHARACTERS.indexOf(character)] ?? NaN),
				0,
			);
			expect(doc.widthOfString(text)).toBe(expected);
		});
	});
});
