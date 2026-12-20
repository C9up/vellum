import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { errors, PdfDocument, registerFile, toBytes } from "../../src/index.js";
import {
	PdfDict,
	type PdfName,
	type PdfObjects,
	type PdfRef,
	readObjects,
} from "./pdfObjects.js";

async function bytesOf(doc: PdfDocument): Promise<Buffer> {
	const done = toBytes(doc);
	doc.end();
	return Buffer.from(await done);
}

const XML = Buffer.from(
	'<?xml version="1.0"?><Invoice><ID>2026-041</ID></Invoice>',
);

describe("PdfDocument — embedded files", () => {
	it("embeds files from a path, bytes and a data URL, by name", async () => {
		const path = join(tmpdir(), `vellum-facture-${process.pid}.xml`);
		writeFileSync(path, XML);
		const doc = new PdfDocument({ compress: false });
		const options = { description: "La facture en XML" };
		const fromPath = doc.file(path, options);
		expect(fromPath.name).toBe(`vellum-facture-${process.pid}.xml`);
		expect(options).toEqual({ description: "La facture en XML" });
		doc.file(XML, {
			name: "copie.xml",
			type: "text/xml",
			relationship: "Data",
		});
		doc.file(
			`data:text/plain;base64,${Buffer.from("Bonjour").toString("base64")}`,
			{
				name: "note.txt",
			},
		);
		registerFile("/virtual/annexe.txt", Buffer.from("Annexe"), {
			birthtime: new Date(Date.UTC(2026, 0, 1)),
		});
		doc.file("/virtual/annexe.txt");
		const pdf = await bytesOf(doc);
		expect(pdf.includes(Buffer.from("/EmbeddedFiles"))).toBe(true);
		for (const name of ["copie.xml", "note.txt", "annexe.txt"]) {
			expect(pdf.includes(Buffer.from(name)), name).toBe(true);
		}
		expect(
			pdf.includes(Buffer.from(tmpdir())),
			"no server path in the document",
		).toBe(false);
		registerFile("/virtual/annexe.txt", undefined);
	});

	it("refuses a nameless file, one too large, and two under one name", () => {
		const doc = new PdfDocument({ maxFileBytes: 4 });
		expect(() => doc.file(Buffer.from("x"))).toThrow(/needs a name/);
		expect(() => doc.file(XML, { name: "big.xml" })).toThrow(
			expect.objectContaining({ code: "E_VELLUM_INVALID_OPTIONS" }),
		);
		const twice = new PdfDocument();
		twice.file(Buffer.from("a"), { name: "same.txt" });
		expect(() => twice.file(Buffer.from("b"), { name: "same.txt" })).toThrow(
			/two files are embedded under the name "same.txt"/,
		);
		expect(() => twice.file(Buffer.from("b"), { name: "same.txt" })).toThrow(
			expect.objectContaining({ code: "E_VELLUM_INVALID_OPTIONS" }),
		);
		// the document is still usable, and the first file is kept
		twice.file(Buffer.from("c"), { name: "other.txt" });
		expect(() => twice.end()).not.toThrow();
	});

	it("carries an XML alternative in PDF/A-3, and not in PDF/A-2", async () => {
		const ok = new PdfDocument({ subset: "PDF/A-3b" });
		ok.text("Facture 2026-041");
		ok.file(XML, {
			name: "factur-x.xml",
			type: "text/xml",
			relationship: "Alternative",
			description: "Factur-X",
			modifiedDate: new Date(),
		});
		const pdf = await bytesOf(ok);
		expect(pdf.includes(Buffer.from("/AFRelationship"))).toBe(true);

		const refused = new PdfDocument({ subset: "PDF/A-2b" });
		refused.file(XML, { name: "x.xml", type: "text/xml", description: "x" });
		expect(() => refused.end()).toThrow(errors.E_VELLUM_VALIDATION);
	});
});

/** The files the catalog's /AF lists, in order, with what each one says. */
function associatedFiles(objects: PdfObjects) {
	const list = objects.get(objects.catalog, "AF");
	if (!Array.isArray(list)) throw new Error("the catalog has no /AF");
	return list.map((entry) => {
		const spec = objects.resolve(entry);
		const embedded = objects.dict(spec, "EF");
		return {
			name: objects.text(spec, "F"),
			relationship: objects.name(spec, "AFRelationship"),
			params: objects.dict(objects.get(embedded, "F"), "Params"),
			objects,
		};
	});
}

function listedFiles(objects: PdfObjects): string[] {
	const names = objects.get(objects.catalog, "Names");
	return [...objects.nameTree(objects.get(names, "EmbeddedFiles")).keys()];
}

describe("PdfDocument — /AF and the options of file()", () => {
	it("lists every file in /AF with its relationship, and leaves a hidden one out of /EmbeddedFiles", async () => {
		const doc = new PdfDocument({ compress: false });
		doc.text("Annexes");
		const relationships = [
			"Source",
			"Data",
			"Alternative",
			"Supplement",
			"Unspecified",
		] as const;
		for (const relationship of relationships)
			doc.file(Buffer.from(relationship), {
				name: `${relationship}.txt`,
				relationship,
			});
		doc.file(Buffer.from("caché"), {
			name: "cache.txt",
			hidden: true,
			relationship: "Supplement",
		});
		const objects = readObjects(await bytesOf(doc));
		const files = associatedFiles(objects);
		expect(files.map(({ name, relationship }) => [name, relationship])).toEqual(
			[
				["Source.txt", "Source"],
				["Data.txt", "Data"],
				["Alternative.txt", "Alternative"],
				["Supplement.txt", "Supplement"],
				["Unspecified.txt", "Unspecified"],
				["cache.txt", "Supplement"],
			],
		);
		expect(listedFiles(objects).sort()).toEqual(
			relationships.map((relationship) => `${relationship}.txt`).sort(),
		);
	});

	it("writes a file's creation and modification dates in its parameters", async () => {
		const doc = new PdfDocument({ compress: false });
		doc.text("Dates");
		doc.file(Buffer.from("a"), {
			name: "a.txt",
			creationDate: new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
			modifiedDate: new Date(Date.UTC(2026, 5, 7, 8, 9, 10)),
		});
		doc.file(Buffer.from("b"), {
			name: "b.txt",
			hidden: true,
			creationDate: new Date(Date.UTC(2025, 11, 31, 23, 59, 59)),
		});
		const [shown, hidden] = associatedFiles(readObjects(await bytesOf(doc)));
		expect(shown?.params.raw("CreationDate")).toMatchObject({
			text: "D:20260102030405Z",
		});
		expect(shown?.params.raw("ModDate")).toMatchObject({
			text: "D:20260607080910Z",
		});
		expect(hidden?.params.raw("CreationDate")).toMatchObject({
			text: "D:20251231235959Z",
		});
	});

	it("lists the files of a PDF/A-3b document in /AF, the XML as Alternative", async () => {
		const doc = new PdfDocument({ subset: "PDF/A-3b", compress: false });
		doc.text("Facture 2026-041");
		const description = "Factur-X";
		doc.file(XML, {
			name: "factur-x.xml",
			type: "text/xml",
			relationship: "Alternative",
			description,
			modifiedDate: new Date(Date.UTC(2026, 0, 1)),
		});
		doc.file(Buffer.from("détail"), {
			name: "detail.txt",
			type: "text/plain",
			relationship: "Supplement",
			description,
			creationDate: new Date(Date.UTC(2026, 0, 1)),
			modifiedDate: new Date(Date.UTC(2026, 0, 1)),
		});
		const objects = readObjects(await bytesOf(doc));
		const files = associatedFiles(objects);
		expect(files.map(({ name, relationship }) => [name, relationship])).toEqual(
			[
				["factur-x.xml", "Alternative"],
				["detail.txt", "Supplement"],
			],
		);
		expect(listedFiles(objects).sort()).toEqual(["detail.txt", "factur-x.xml"]);
		expect(files[0]?.params).toBeInstanceOf(PdfDict);
	});
});

describe("PdfDocument — annotations and destinations", () => {
	it("writes every annotation pdfkit has", async () => {
		const doc = new PdfDocument({ compress: false });
		doc.note(72, 72, 20, 20, "Voir les conditions", { Name: "Help" });
		doc.highlight(72, 100, 200, 12);
		doc.underline(72, 120, 200, 12, { color: "blue" });
		doc.strike(72, 140, 200, 12);
		doc.lineAnnotation(72, 160, 272, 180);
		doc.rectAnnotation(72, 200, 100, 50);
		doc.ellipseAnnotation(200, 200, 100, 50);
		doc.textAnnotation(72, 260, 200, 30, "Texte libre");
		doc.fileAnnotation(72, 300, 20, 20, {
			src: XML,
			name: "annexe.xml",
			description: "Annexe",
		});
		doc.annotate(72, 340, 100, 20, {
			Subtype: "Square",
			Contents: "Générique",
		});
		const pdf = await bytesOf(doc);
		for (const subtype of [
			"/Text",
			"/Highlight",
			"/Underline",
			"/StrikeOut",
			"/Line",
			"/Square",
			"/Circle",
			"/FreeText",
			"/FileAttachment",
			"/QuadPoints",
		]) {
			expect(
				pdf.includes(Buffer.from(`/Subtype ${subtype}`)) ||
					pdf.includes(Buffer.from(subtype)),
				subtype,
			).toBe(true);
		}
		expect(pdf.includes(Buffer.from("/Help"))).toBe(true);
	});

	it("refuses annotations PDF/A cannot carry, and colours that are not RGB", () => {
		const archived = new PdfDocument({ subset: "PDF/A-2b" });
		archived.note(72, 72, 20, 20, "Note");
		expect(() => archived.end()).toThrow(
			expect.objectContaining({ code: "E_VELLUM_VALIDATION" }),
		);
		expect(() =>
			new PdfDocument().highlight(0, 0, 10, 10, { color: [0, 0, 0, 100] }),
		).toThrow(errors.E_VELLUM_INVALID_COLOR);
	});

	it("opens destinations with every view, read back with its arguments", async () => {
		const doc = new PdfDocument({ compress: false });
		doc.addNamedDestination("haut", "XYZ", 72, 100, 2);
		doc.addNamedDestination("page", "Fit");
		doc.addNamedDestination("bord", "FitB");
		doc.addNamedDestination("largeur", "FitH", 200);
		doc.addNamedDestination("bordh", "FitBH", 150);
		doc.addNamedDestination("hauteur", "FitV", 50);
		doc.addNamedDestination("bordv", "FitBV", 60);
		doc.addNamedDestination("cadre", "FitR", 72, 72, 300, 300);
		doc.goTo(72, 400, 100, 20, "cadre");
		const read = readObjects(await bytesOf(doc));
		const dests = read.nameTree(
			read.dict(read.dict(read.catalog, "Names"), "Dests"),
		);
		// The y axis is flipped on a 792 point page: 792 - y.
		const expected: Record<string, unknown[]> = {
			haut: ["XYZ", 72, 692, 0],
			page: ["Fit"],
			bord: ["FitB"],
			largeur: ["FitH", 592],
			bordh: ["FitBH", 642],
			hauteur: ["FitV", 50],
			bordv: ["FitBV", 60],
			cadre: ["FitR", 72, 492, 300, 720],
		};
		expect([...dests.keys()].sort()).toEqual(Object.keys(expected).sort());
		for (const [name, view] of Object.entries(expected)) {
			const [page, fit, ...args] = dests.get(name) as unknown[];
			expect(read.pageIndex(page as PdfRef), name).toBe(0);
			expect([(fit as PdfName).name, ...args], name).toEqual(view);
		}
	});
});
