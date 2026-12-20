import { describe, expect, it } from "vitest";
import { errors, PdfDocument } from "../../src/index.js";
import {
	type PdfDict,
	PdfName,
	type PdfObjects,
	PdfRef,
	type PdfValue,
	readObjects,
} from "./pdfObjects.js";

/** The document as a reader sees it: the objects of a `compress: false` PDF. */
async function read(doc: PdfDocument): Promise<PdfObjects> {
	const chunks: Buffer[] = [];
	doc.on("data", (chunk: Buffer) => chunks.push(chunk));
	const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));
	doc.end();
	await done;
	return readObjects(Buffer.concat(chunks));
}

function plain(options: ConstructorParameters<typeof PdfDocument>[0] = {}) {
	return new PdfDocument({ compress: false, ...options });
}

/** Letter, in points: the default page height, for the flipped y axis. */
const HEIGHT = 792;

/** A destination array read back: the page it opens, its view and arguments. */
function view(
	read: PdfObjects,
	value: PdfValue | undefined,
): { page: number; fit: string; args: Array<number | null> } {
	const array = read.resolve(value);
	if (!Array.isArray(array)) throw new Error("a destination is not an array");
	const [page, fit, ...args] = array;
	expect(page).toBeInstanceOf(PdfRef);
	expect(fit).toBeInstanceOf(PdfName);
	return {
		page: read.pageIndex(page),
		fit: (fit as PdfName).name,
		args: args.map((arg) => arg as number | null),
	};
}

function annotations(read: PdfObjects, subtype: string): PdfDict[] {
	return read
		.ofType(subtype)
		.filter((dict) => read.name(dict, "Type") !== "Action");
}

describe("PdfDocument — links read back", () => {
	it("covers the given box with a URI action", async () => {
		const doc = plain();
		doc.link(10, 20, 30, 40, "https://example.com/a");
		const objects = await read(doc);
		const [link] = annotations(objects, "Link");
		expect(link).toBeDefined();
		// The y axis is flipped: top-left origin in, bottom-left origin out.
		expect(objects.numbers(link, "Rect")).toEqual([
			10,
			HEIGHT - 20 - 40,
			10 + 30,
			HEIGHT - 20,
		]);
		const action = objects.dict(link, "A");
		expect(objects.name(action, "S")).toBe("URI");
		expect(objects.text(action, "URI")).toBe("https://example.com/a");
		expect(objects.get(objects.pages[0], "Annots")).toHaveLength(1);
	});

	it("links to a page by its number", async () => {
		const doc = plain();
		doc.addPage();
		doc.addPage();
		doc.link(10, 20, 30, 40, 1);
		doc.link(10, 70, 30, 40, 0);
		const objects = await read(doc);
		const links = annotations(objects, "Link");
		expect(links).toHaveLength(2);
		const targets = links.map((link) => {
			const dest = objects.get(link, "Dest");
			if (dest !== undefined) return view(objects, dest).page;
			const action = objects.dict(link, "A");
			expect(objects.name(action, "S")).toBe("GoTo");
			return view(objects, action.raw("D")).page;
		});
		expect(targets).toEqual([1, 0]);
		expect(objects.numbers(links[0], "Rect")).toEqual([
			10,
			HEIGHT - 60,
			40,
			HEIGHT - 20,
		]);
	});

	it("links to a named destination with goTo", async () => {
		const doc = plain();
		doc.addNamedDestination("cible", "FitH", 100);
		doc.addPage();
		doc.goTo(5, 6, 7, 8, "cible");
		const objects = await read(doc);
		const [link] = annotations(objects, "Link");
		expect(objects.numbers(link, "Rect")).toEqual([
			5,
			HEIGHT - 14,
			12,
			HEIGHT - 6,
		]);
		const dest = objects.get(link, "Dest");
		const action = objects.get(link, "A");
		const name =
			dest !== undefined
				? objects.text(link, "Dest")
				: objects.text(action, "D");
		expect(name).toBe("cible");
		const dests = objects.nameTree(
			objects.dict(objects.dict(objects.catalog, "Names"), "Dests"),
		);
		expect([...dests.keys()]).toEqual(["cible"]);
	});

	it("covers the area of a text link", async () => {
		const doc = plain();
		const width = doc.widthOfString("Bonjour le monde");
		doc.text("Bonjour le monde", 72, 100, {
			link: "https://example.com/t",
			lineBreak: false,
		});
		const objects = await read(doc);
		const [link] = annotations(objects, "Link");
		const [left, bottom = 0, right, top = 0] =
			objects.numbers(link, "Rect") ?? [];
		// The box starts at the text's origin and runs down one line.
		expect(left).toBe(72);
		expect(top).toBe(HEIGHT - 100);
		expect(right).toBeCloseTo(72 + width, 2);
		expect(top - bottom).toBeGreaterThan(8);
		expect(top - bottom).toBeLessThan(20);
		const action = objects.dict(link, "A");
		expect(objects.name(action, "S")).toBe("URI");
		expect(objects.text(action, "URI")).toBe("https://example.com/t");
	});

	it("refuses a link to a page that does not exist", () => {
		const doc = plain();
		doc.link(0, 0, 10, 10, 5);
		expect(() => doc.end()).toThrow();
	});
});

describe("PdfDocument — named destinations read back", () => {
	async function destinations(
		fill: (doc: PdfDocument) => void,
		pages = 1,
	): Promise<{ read: PdfObjects; dests: Map<string, PdfValue> }> {
		const doc = plain();
		for (let page = 1; page < pages; page++) doc.addPage();
		fill(doc);
		const objects = await read(doc);
		return {
			read: objects,
			dests: objects.nameTree(
				objects.dict(objects.dict(objects.catalog, "Names"), "Dests"),
			),
		};
	}

	it("writes XYZ at left, top, and without the zoom", async () => {
		const { read: objects, dests } = await destinations((doc) => {
			doc.addNamedDestination("xyz", "XYZ", 72, 100, 2);
			doc.addNamedDestination("default");
		});
		expect(view(objects, dests.get("xyz"))).toEqual({
			page: 0,
			fit: "XYZ",
			args: [72, HEIGHT - 100, 0],
		});
		expect(view(objects, dests.get("default"))).toEqual({
			page: 0,
			fit: "XYZ",
			args: [0, HEIGHT, 0],
		});
	});

	it("writes every other view with its arguments", async () => {
		const { read: objects, dests } = await destinations((doc) => {
			doc.addNamedDestination("fit", "Fit");
			doc.addNamedDestination("fitb", "FitB");
			doc.addNamedDestination("fith", "FitH", 200);
			doc.addNamedDestination("fitbh", "FitBH", 150);
			doc.addNamedDestination("fitv", "FitV", 50);
			doc.addNamedDestination("fitbv", "FitBV", 60);
			doc.addNamedDestination("fitr", "FitR", 72, 72, 300, 300);
		});
		const one = (name: string) => view(objects, dests.get(name));
		expect(one("fit")).toEqual({ page: 0, fit: "Fit", args: [] });
		expect(one("fitb")).toEqual({ page: 0, fit: "FitB", args: [] });
		expect(one("fith")).toEqual({
			page: 0,
			fit: "FitH",
			args: [HEIGHT - 200],
		});
		expect(one("fitbh")).toEqual({
			page: 0,
			fit: "FitBH",
			args: [HEIGHT - 150],
		});
		expect(one("fitv")).toEqual({ page: 0, fit: "FitV", args: [50] });
		expect(one("fitbv")).toEqual({ page: 0, fit: "FitBV", args: [60] });
		// left, bottom, right, top: the box's corners on the flipped axis.
		expect(one("fitr")).toEqual({
			page: 0,
			fit: "FitR",
			args: [72, HEIGHT - 300, 300, HEIGHT - 72],
		});
	});

	it("opens the page the destination was named on", async () => {
		const { read: objects, dests } = await destinations((doc) => {
			doc.addNamedDestination("un", "Fit");
			doc.addPage();
			doc.addNamedDestination("deux", "Fit");
			doc.addPage();
			doc.addNamedDestination("trois", "FitH", 10);
		}, 1);
		expect(view(objects, dests.get("un")).page).toBe(0);
		expect(view(objects, dests.get("deux")).page).toBe(1);
		expect(view(objects, dests.get("trois")).page).toBe(2);
	});
});

describe("PdfDocument — outline read back", () => {
	function items(objects: PdfObjects, parent: PdfValue | undefined) {
		const out: PdfDict[] = [];
		let current = objects.get(parent, "First");
		for (let guard = 0; current && guard < 100; guard++) {
			out.push(current as PdfDict);
			current = objects.get(current, "Next");
		}
		return out;
	}

	it("writes the tree with its first, last, next, prev and parent links", async () => {
		const doc = plain();
		const a = doc.outline.addItem("A");
		a.addItem("A1");
		a.addItem("A2").addItem("A2a");
		doc.outline.addItem("B");
		const objects = await read(doc);

		const root = objects.dict(objects.catalog, "Outlines");
		expect(objects.name(root, "Type")).toBe("Outlines");
		const top = items(objects, root);
		expect(top.map((item) => objects.text(item, "Title"))).toEqual(["A", "B"]);
		expect(objects.get(root, "Last")).toBe(top[1]);
		expect(objects.get(top[0], "Parent")).toBe(root);
		expect(objects.get(top[1], "Parent")).toBe(root);
		expect(objects.get(top[1], "Prev")).toBe(top[0]);
		expect(objects.get(top[0], "Prev")).toBeUndefined();
		expect(objects.get(top[1], "Next")).toBeUndefined();
		expect(objects.get(top[1], "First")).toBeUndefined();

		const children = items(objects, top[0]);
		expect(children.map((item) => objects.text(item, "Title"))).toEqual([
			"A1",
			"A2",
		]);
		expect(objects.get(top[0], "Last")).toBe(children[1]);
		for (const child of children)
			expect(objects.get(child, "Parent")).toBe(top[0]);
		expect(objects.get(children[1], "Prev")).toBe(children[0]);
		const [grandchild] = items(objects, children[1]);
		expect(objects.text(grandchild, "Title")).toBe("A2a");
		expect(objects.get(grandchild, "Parent")).toBe(children[1]);
		expect(objects.get(children[1], "Last")).toBe(grandchild);
	});

	it("counts the open descendants, negative when the entry is closed", async () => {
		const doc = plain();
		const open = doc.outline.addItem("open", { expanded: true });
		open.addItem("o1");
		open.addItem("o2");
		const closed = doc.outline.addItem("closed");
		closed.addItem("c1");
		closed.addItem("c2");
		doc.outline.addItem("leaf");
		const objects = await read(doc);
		const root = objects.dict(objects.catalog, "Outlines");
		const [openItem, closedItem, leaf] = items(objects, root);
		expect(objects.get(openItem, "Count")).toBe(2);
		expect(objects.get(closedItem, "Count")).toBe(-2);
		expect(objects.get(leaf, "Count")).toBeUndefined();
		// 3 entries at the top and the 2 children of the open one.
		expect(objects.get(root, "Count")).toBe(5);
	});

	it("opens on the current page, at the top left by default", async () => {
		const doc = plain();
		doc.outline.addItem("first");
		doc.addPage();
		doc.addPage();
		doc.outline.addItem("third");
		const objects = await read(doc);
		const [first, third] = items(
			objects,
			objects.dict(objects.catalog, "Outlines"),
		);
		expect(view(objects, objects.get(first, "Dest"))).toEqual({
			page: 0,
			fit: "XYZ",
			args: [0, HEIGHT, 0],
		});
		expect(view(objects, objects.get(third, "Dest")).page).toBe(2);
	});

	it("opens at the given left and top, merged with the defaults", async () => {
		const doc = plain();
		doc.outline.addItem("both", { left: 50, top: 100 });
		doc.outline.addItem("left", { left: 30 });
		doc.outline.addItem("top", { top: 200 });
		const objects = await read(doc);
		const [both, left, top] = items(
			objects,
			objects.dict(objects.catalog, "Outlines"),
		);
		const args = (item: PdfDict | undefined) =>
			view(objects, objects.get(item, "Dest")).args;
		expect(args(both)).toEqual([50, HEIGHT - 100, 0]);
		expect(args(left)).toEqual([30, HEIGHT, 0]);
		expect(args(top)).toEqual([0, HEIGHT - 200, 0]);
	});

	it("opens on the page given by pageNumber", async () => {
		const doc = plain();
		doc.addPage();
		doc.addPage();
		doc.outline.addItem("first page", { pageNumber: 0 });
		doc.outline.addItem("second page", { pageNumber: 1 });
		const objects = await read(doc);
		const [first, second] = items(
			objects,
			objects.dict(objects.catalog, "Outlines"),
		);
		expect(view(objects, objects.get(first, "Dest")).page).toBe(0);
		expect(view(objects, objects.get(second, "Dest")).page).toBe(1);
	});
});

describe("PdfDocument — annotations read back", () => {
	it("writes the rectangle, colour and contents of a note", async () => {
		const doc = plain();
		doc.note(72, 100, 20, 30, "Voir les conditions", { Name: "Help" });
		const objects = await read(doc);
		const [note] = annotations(objects, "Text");
		expect(objects.numbers(note, "Rect")).toEqual([
			72,
			HEIGHT - 130,
			92,
			HEIGHT - 100,
		]);
		expect(objects.text(note, "Contents")).toBe("Voir les conditions");
		expect(objects.name(note, "Name")).toBe("Help");
		const [red, green, blue] = objects.numbers(note, "C") ?? [];
		expect(red).toBeCloseTo(243 / 255, 5);
		expect(green).toBeCloseTo(223 / 255, 5);
		expect(blue).toBeCloseTo(92 / 255, 5);
	});

	it.each([
		["highlight", "Highlight"],
		["underline", "Underline"],
		["strike", "StrikeOut"],
	] as const)(
		"writes the quad points of %s over its rectangle",
		async (method, subtype) => {
			const doc = plain();
			doc[method](72, 100, 200, 12, { color: [10, 20, 30] });
			const objects = await read(doc);
			const [annot] = annotations(objects, subtype);
			expect(annot).toBeDefined();
			const top = HEIGHT - 100;
			const bottom = HEIGHT - 112;
			expect(objects.numbers(annot, "Rect")).toEqual([72, bottom, 272, top]);
			// Top-left, top-right, bottom-left, bottom-right.
			expect(objects.numbers(annot, "QuadPoints")).toEqual([
				72,
				top,
				272,
				top,
				72,
				bottom,
				272,
				bottom,
			]);
			const [red, green, blue] = objects.numbers(annot, "C") ?? [];
			expect(red).toBeCloseTo(10 / 255, 5);
			expect(green).toBeCloseTo(20 / 255, 5);
			expect(blue).toBeCloseTo(30 / 255, 5);
		},
	);

	it("writes a named colour", async () => {
		const doc = plain();
		doc.underline(72, 100, 200, 12, { color: "blue" });
		const objects = await read(doc);
		const [annot] = annotations(objects, "Underline");
		expect(objects.numbers(annot, "C")).toEqual([0, 0, 1]);
	});

	it("writes a line annotation from its end points", async () => {
		const doc = plain();
		doc.lineAnnotation(72, 160, 272, 180);
		const objects = await read(doc);
		const [line] = annotations(objects, "Line");
		expect(objects.numbers(line, "L")).toEqual([
			72,
			HEIGHT - 160,
			272,
			HEIGHT - 180,
		]);
		expect(objects.numbers(line, "Rect")).toEqual([
			72,
			HEIGHT - 180,
			272,
			HEIGHT - 160,
		]);
	});

	it("writes the box and contents of the shape and text annotations", async () => {
		const doc = plain();
		doc.rectAnnotation(72, 200, 100, 50);
		doc.ellipseAnnotation(200, 200, 100, 50);
		doc.textAnnotation(72, 260, 200, 30, "Texte libre");
		const objects = await read(doc);
		const [square] = annotations(objects, "Square");
		const [circle] = annotations(objects, "Circle");
		const [free] = annotations(objects, "FreeText");
		expect(objects.numbers(square, "Rect")).toEqual([
			72,
			HEIGHT - 250,
			172,
			HEIGHT - 200,
		]);
		expect(objects.numbers(circle, "Rect")).toEqual([
			200,
			HEIGHT - 250,
			300,
			HEIGHT - 200,
		]);
		expect(objects.numbers(free, "Rect")).toEqual([
			72,
			HEIGHT - 290,
			272,
			HEIGHT - 260,
		]);
		expect(objects.text(free, "Contents")).toBe("Texte libre");
	});

	it.each([
		["Text", "Text"],
		["Highlight", "Highlight"],
		["Underline", "Underline"],
		["StrikeOut", "StrikeOut"],
		["Square", "Square"],
		["Circle", "Circle"],
		["FreeText", "FreeText"],
	] as const)("annotate writes a %s", async (accepted, written) => {
		const doc = plain();
		doc.annotate(72, 340, 100, 20, {
			Subtype: accepted,
			Contents: "Générique",
		});
		const objects = await read(doc);
		const found = annotations(objects, written);
		expect(found).toHaveLength(1);
		expect(objects.numbers(found[0], "Rect")).toEqual([
			72,
			HEIGHT - 360,
			172,
			HEIGHT - 340,
		]);
	});

	it("annotate refuses a subtype outside the seven it accepts", () => {
		const doc = plain();
		expect(() =>
			doc.annotate(0, 0, 10, 10, {
				// biome-ignore lint/suspicious/noExplicitAny: a subtype pdfkit takes and vellum refuses
				Subtype: "Widget" as any,
			}),
		).toThrow(errors.E_VELLUM_INVALID_OPTIONS);
	});
});
