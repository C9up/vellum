import { describe, expect, it } from "vitest";
import { PdfDocument } from "../../src/index.js";
import {
	type PdfName,
	PdfRef,
	PdfStream,
	PdfString,
	readObjects,
} from "./pdfObjects.js";
import { buildPdf, stream } from "./rawPdf.js";

async function bytesOf(doc: PdfDocument): Promise<Buffer> {
	const chunks: Buffer[] = [];
	doc.on("data", (chunk: Buffer) => chunks.push(chunk));
	const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));
	doc.end();
	await done;
	return Buffer.concat(chunks);
}

describe("the object reader the read-back tests use", () => {
	it("reads values of every kind, references followed", () => {
		const pdf = buildPdf([
			"<< /Type /Catalog /Pages 2 0 R /Extra 4 0 R >>",
			"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
			"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.5 -1.25] >>",
			"<< /S (a\\(b\\)\\101\\\nc) /H <48 65 6C6C 6F> /U <FEFF00E9> /B true /N null /A#20B /x >>",
			stream("/Kind /Test", "payload", true),
		]);
		const read = readObjects(pdf);
		expect(read.pages).toHaveLength(1);
		expect(read.numbers(read.pages[0], "MediaBox")).toEqual([
			0, 0, 595.5, -1.25,
		]);
		const extra = read.dict(read.catalog, "Extra");
		expect(read.text(extra, "S")).toBe("a(b)Ac");
		expect(read.text(extra, "H")).toBe("Hello");
		expect(read.text(extra, "U")).toBe("é");
		expect(read.get(extra, "B")).toBe(true);
		expect(read.get(extra, "N")).toBe(null);
		expect(read.name(extra, "A B")).toBe("x");
		const data = read.objects.get(5);
		expect(data).toBeInstanceOf(PdfStream);
		expect((data as PdfStream).data.toString()).toBe("payload");
	});

	it("reads vellum's own output: an outline, a link and a named destination", async () => {
		const doc = new PdfDocument({ compress: false });
		doc.text("Bonjour", { link: "https://example.com" });
		doc.outline.addItem("A").addItem("B");
		doc.addNamedDestination("x", "FitH", 200);
		const read = readObjects(await bytesOf(doc));

		const outlines = read.dict(read.catalog, "Outlines");
		const first = read.dict(outlines, "First");
		expect(read.text(first, "Title")).toBe("A");
		expect(read.text(read.dict(first, "First"), "Title")).toBe("B");

		const [link] = read.ofType("Link");
		expect(read.text(read.dict(link, "A"), "URI")).toBe("https://example.com");

		const dests = read.nameTree(
			read.dict(read.dict(read.catalog, "Names"), "Dests"),
		);
		const target = dests.get("x") as unknown[];
		expect(target[0]).toBeInstanceOf(PdfRef);
		expect(read.pageIndex(target[0] as PdfRef)).toBe(0);
		expect((target[1] as PdfName).name).toBe("FitH");
		expect(target[2]).toBe(592);
		expect(new PdfString(Buffer.from("x")).text).toBe("x");
	});
});
