import { describe, expect, it } from "vitest";
import { PdfDocument, toBytes, Vellum } from "../../src/index.js";
import {
	type PdfDict,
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

/** What a page's content stream holds that a table leaves behind. */
interface Box {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
	/** `rg` colour of a filled box, `undefined` for a stroked one. */
	fill?: string;
}

/** The content stream of page `index`, read back (top-left origin after its `cm`). */
function content(read: PdfObjects, index: number): string {
	const page = read.pages[index] as PdfDict;
	return (read.get(page, "Contents") as PdfStream).data.toString("latin1");
}

/** The cell rectangles drawn: borders (stroked) and backgrounds (filled). */
function boxes(stream: string, op: "S" | "f" = "S"): Box[] {
	const pattern =
		/(?:(?<c>[\d.]+ [\d.]+ [\d.]+) rg )?(?<x0>[\d.]+) (?<y0>[\d.]+) m (?<x1>[\d.]+) \k<y0> l \k<x1> (?<y1>[\d.]+) l \k<x0> \k<y1> l\s+h\s+(?<op>[fS])\b/g;
	const out: Box[] = [];
	for (const match of stream.matchAll(pattern)) {
		const g = match.groups as Record<string, string>;
		if (g.op !== op) continue;
		out.push({
			x0: Number(g.x0),
			y0: Number(g.y0),
			x1: Number(g.x1),
			y1: Number(g.y1),
			fill: g.c,
		});
	}
	return out;
}

/** Where each text run starts: the `Tm` of every `BT` block. */
function textStarts(stream: string): Array<{ x: number; y: number }> {
	return Array.from(
		stream.matchAll(/1 0 0 -1 (?<x>[\d.]+) (?<y>[\d.]+) Tm/g),
		(m) => ({ x: Number(m.groups?.x), y: Number(m.groups?.y) }),
	);
}

interface Node {
	type: string;
	attributes: Record<string, unknown>;
	children: Node[];
}

/** The structure element tree below the /StructTreeRoot. */
function structureTree(read: PdfObjects): Node[] {
	const toNode = (value: PdfValue | undefined): Node | undefined => {
		const dict = read.resolve(value);
		const type = read.name(dict, "S");
		if (type === undefined) return undefined;
		const attributes: Record<string, unknown> = {};
		const given = read.get(dict, "A");
		for (const entry of Array.isArray(given) ? given : [given]) {
			const holder = read.resolve(entry as PdfValue);
			if (holder === undefined || typeof holder !== "object") continue;
			for (const key of ["O", "Scope"] as const) {
				const name = read.name(holder, key);
				if (name !== undefined) attributes[key] = name;
			}
			for (const key of ["RowSpan", "ColSpan"] as const) {
				const number = read.get(holder, key);
				if (typeof number === "number") attributes[key] = number;
			}
		}
		return { type, attributes, children: nodes(read.get(dict, "K")) };
	};
	const nodes = (kids: PdfValue | undefined): Node[] => {
		const list = Array.isArray(kids) ? kids : kids === undefined ? [] : [kids];
		return list.flatMap((kid) => toNode(kid) ?? []);
	};
	const root = read.get(read.catalog, "StructTreeRoot");
	return nodes(read.get(root, "K"));
}

function find(nodes: Node[], type: string): Node[] {
	return nodes.flatMap((node) => [
		...(node.type === type ? [node] : []),
		...find(node.children, type),
	]);
}

describe("PdfDocument — tagged tables", () => {
	it("writes Table, TR, TH and TD with Scope, RowSpan and ColSpan, and the repeated header as an artifact", async () => {
		const doc = new PdfDocument({
			size: "A6",
			compress: false,
			tagged: true,
		});
		const section = doc.struct("Sect");
		doc.addStructure(section);
		const table = doc.table({
			structParent: section,
			headerRows: 1,
			columnStyles: [40, "*", 40],
		});
		table.row(
			["N°", "Désignation", "Qté"].map((text) => ({
				text,
				type: "TH" as const,
				scope: "Column" as const,
			})),
		);
		table.row([
			{ text: "A", rowSpan: 2 },
			{ text: "B", colSpan: 2 },
		]);
		table.row(["C", "D"]);
		for (let i = 1; i <= 40; i++) table.row([`${i}`, `Article ${i}`, "1"]);
		table.end();
		const read = readObjects(await bytesOf(doc));
		expect(read.pages.length).toBeGreaterThan(2);

		const tables = find(structureTree(read), "Table");
		expect(tables).toHaveLength(1);
		const rows = (tables[0] as Node).children;
		expect(rows.every((row) => row.type === "TR")).toBe(true);
		// Three rows' worth of spans, then 40 articles; the repeated headers
		// are not rows of the table.
		expect(rows).toHaveLength(1 + 2 + 40);

		const [head, spans, third] = rows as [Node, Node, Node];
		expect(head.children.map((cell) => cell.type)).toEqual(["TH", "TH", "TH"]);
		for (const cell of head.children)
			expect(cell.attributes).toEqual({ O: "Table", Scope: "Column" });

		// Both spans start in the row they are in, in column order, though the
		// rowSpan is drawn with the row that closes it.
		expect(spans.children.map((cell) => cell.type)).toEqual(["TD", "TD"]);
		expect(spans.children[0]?.attributes).toEqual({ O: "Table", RowSpan: 2 });
		expect(spans.children[1]?.attributes).toEqual({ O: "Table", ColSpan: 2 });
		// The row under a rowSpan holds only the cells it adds.
		expect(third.children).toHaveLength(2);
		for (const cell of third.children) {
			expect(cell.type).toBe("TD");
			expect(cell.attributes.RowSpan).toBeUndefined();
			expect(cell.attributes.ColSpan).toBeUndefined();
		}
		expect(find(rows, "TH")).toHaveLength(3);

		// The header drawn again on a later page is pagination, outside the tree:
		// the cells it holds are boxes, but none of them is tagged content.
		const tagged = (index: number) =>
			(content(read, index).match(/\/MCID \d+/g) ?? []).length;
		expect(content(read, 0)).not.toContain("/Type/Pagination");
		for (let index = 1; index < read.pages.length; index++) {
			const stream = content(read, index);
			expect(stream.trimStart()).toMatch(
				/^\/Artifact ?<<\/Type\/Pagination>>BDC/,
			);
			const artifact = stream.slice(0, stream.indexOf("EMC"));
			expect(boxes(artifact)).toHaveLength(3);
			expect(textStarts(artifact)).toHaveLength(3);
			// Three tagged cells for each body row, and none for the header.
			expect(tagged(index)).toBe(boxes(stream).length - 3);
		}
		// The first page's own header is tagged: its three cells.
		expect(tagged(0)).toBe(boxes(content(read, 0)).length);
	});
});

describe("PdfDocument — a long table", () => {
	it("keeps the header on every page and every row, cell by cell, inside the content area", async () => {
		const margins = { top: 60, bottom: 50, left: 40, right: 30 };
		const doc = new PdfDocument({
			size: "A5",
			compress: false,
			bufferPages: true,
			margins,
		});
		const table = doc.table({ headerRows: 1, columnStyles: [40, "*"] });
		table.row(["N°", "Désignation"]);
		for (let i = 1; i <= 200; i++) table.row([`${i}`, `Article ${i}`]);
		table.end();
		const pdf = await bytesOf(doc);
		const read = readObjects(pdf);
		const [width, height] = (
			read.numbers(read.pages[0], "MediaBox") as number[]
		).slice(2) as [number, number];
		const texts = await vellum.extractTextAll(pdf);
		expect(texts).toHaveLength(read.pages.length);
		expect(read.pages.length).toBeGreaterThan(5);

		const eps = 0.01;
		let bodyRows = 0;
		const seen: number[] = [];
		for (let index = 0; index < read.pages.length; index++) {
			const stream = content(read, index);
			// A row is the cells that share their top and bottom.
			const rows = new Map<string, Box[]>();
			for (const box of boxes(stream)) {
				const key = `${box.y0.toFixed(2)}:${box.y1.toFixed(2)}`;
				rows.set(key, [...(rows.get(key) ?? []), box]);
			}
			const ordered = [...rows.values()].sort(
				(a, b) => (a[0] as Box).y0 - (b[0] as Box).y0,
			);

			// The header is the first row, at the top of the content area.
			expect(
				texts[index]?.trimStart().startsWith("N°"),
				`page ${index + 1}`,
			).toBe(true);
			expect(((ordered[0] as Box[])[0] as Box).y0).toBeCloseTo(margins.top, 2);

			let below = margins.top;
			for (const row of ordered) {
				// One row, two cells, side by side across the same columns.
				expect(row).toHaveLength(2);
				const [a, b] = [...row].sort((p, q) => p.x0 - q.x0) as [Box, Box];
				expect(a.x1).toBeCloseTo(b.x0, 2);
				// Each cell entirely within the margins, none past the page's end.
				for (const cell of row) {
					expect(cell.x0).toBeGreaterThanOrEqual(margins.left - eps);
					expect(cell.x1).toBeLessThanOrEqual(width - margins.right + eps);
					expect(cell.y0).toBeGreaterThanOrEqual(margins.top - eps);
					expect(cell.y1).toBeLessThanOrEqual(height - margins.bottom + eps);
				}
				// No gap and no overlap with the row above.
				expect(a.y0).toBeCloseTo(below, 2);
				below = a.y1;
			}

			// The text of each row sits on one baseline inside that row.
			const baselines = new Map<string, number>();
			for (const start of textStarts(stream))
				baselines.set(start.y.toFixed(2), start.y);
			expect(baselines.size).toBe(ordered.length);
			for (const y of baselines.values()) {
				const holder = ordered.filter((row) => {
					const cell = row[0] as Box;
					return y > cell.y0 && y < cell.y1;
				});
				expect(holder).toHaveLength(1);
			}

			bodyRows += ordered.length - 1;
			for (const match of (texts[index] as string).matchAll(/Article (\d+)/g))
				seen.push(Number(match[1]));
		}
		// Every article once, in order, and one body row for each.
		expect(seen).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
		expect(bodyRows).toBe(200);
	});
});

describe("PdfDocument — table style levels", () => {
	/** A one-page table, its content stream read back. */
	async function drawn(
		options: Parameters<PdfDocument["table"]>[0],
	): Promise<string> {
		const doc = new PdfDocument({ size: "A5", compress: false });
		doc.table(options);
		return content(readObjects(await bytesOf(doc)), 0);
	}

	it("lets the cell win over the row, the row over the column, the column over the default", async () => {
		const stream = await drawn({
			defaultStyle: { backgroundColor: "#ff0000" },
			columnStyles: [{ backgroundColor: "#00ff00" }, undefined, undefined],
			rowStyles: (i) => (i === 1 ? { backgroundColor: "#0000ff" } : undefined),
			data: [
				["a", "b", "c"],
				["d", "e", { text: "f", backgroundColor: "#ffff00" }],
			],
		});
		const fills = boxes(stream, "f");
		expect(fills.map((box) => box.fill)).toEqual([
			"0 1 0", // column over default
			"1 0 0", // default alone
			"1 0 0",
			"0 0 1", // row over column
			"0 0 1", // row over default
			"1 1 0", // cell over row
		]);
	});

	it("applies the same rule to a property that every level sets", async () => {
		// Padding left, from the default up to the cell: the text starts where
		// the winning level says.
		const stream = await drawn({
			position: { x: 100, y: 100 },
			defaultStyle: { padding: [3, 3, 3, 2] },
			columnStyles: [{ padding: [3, 3, 3, 4] }, { padding: [3, 3, 3, 4] }],
			rowStyles: (i) => (i === 1 ? { padding: [3, 3, 3, 6] } : undefined),
			data: [
				["a", "b"],
				["c", "d"],
				["e", { text: "f", padding: [3, 3, 3, 8] }],
			],
		});
		const starts = textStarts(stream).map((start) => start.x);
		// Column 0 starts at 100, column 1 after the equal split of the page.
		const second = (boxes(stream)[1] as Box).x0;
		expect(starts).toEqual([
			104, // column over default
			second + 4,
			106, // row over column
			second + 6,
			104, // back to the column
			second + 8, // cell over column
		]);
	});

	it("gives a row at least its minHeight and at most its maxHeight", async () => {
		const long = "Un texte assez long pour occuper plusieurs lignes ".repeat(4);
		const stream = await drawn({
			columnStyles: [60, 60],
			rowStyles: (i) =>
				i === 0 ? { minHeight: 50 } : i === 1 ? { maxHeight: 30 } : undefined,
			data: [
				["court", "court"],
				[long, "court"],
				[long, "court"],
			],
		});
		const heights = new Map<string, number>();
		for (const box of boxes(stream))
			heights.set(box.y0.toFixed(2), box.y1 - box.y0);
		const [first, capped, free] = [...heights.values()] as [
			number,
			number,
			number,
		];
		expect(first).toBeCloseTo(50, 2);
		expect(capped).toBeCloseTo(30, 2);
		expect(free).toBeGreaterThan(30);
	});

	it("places the table at position and holds it to maxWidth", async () => {
		const stream = await drawn({
			position: { x: 100, y: 200 },
			maxWidth: 200,
			columnStyles: ["*", "*"],
			data: [["a", "b"]],
		});
		const [a, b] = boxes(stream) as [Box, Box];
		expect([a.x0, a.y0]).toEqual([100, 200]);
		expect(a.x1).toBeCloseTo(200, 2);
		expect(b.x0).toBeCloseTo(200, 2);
		expect(b.x1).toBeCloseTo(300, 2);
	});

	it("holds a column to its maxWidth and gives the rest to the others", async () => {
		const stream = await drawn({
			position: { x: 50, y: 50 },
			maxWidth: 300,
			columnStyles: [{ width: "*", maxWidth: 60 }, "*"],
			data: [["a", "b"]],
		});
		const [a, b] = boxes(stream) as [Box, Box];
		expect(a.x1 - a.x0).toBeCloseTo(60, 2);
		expect(b.x0).toBeCloseTo(110, 2);
	});
});
