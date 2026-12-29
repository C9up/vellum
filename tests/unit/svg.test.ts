import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jsQRModule from "jsqr";
import { describe, expect, it } from "vitest";
import { invoice } from "../../examples/documents.js";
import { errors, PdfDocument, toBytes, Vellum } from "../../src/index.js";
import {
	type PdfDict,
	PdfName,
	PdfStream,
	type PdfValue,
	readObjects,
} from "./pdfObjects.js";
import { decodePng, type Pixels } from "./png.js";

// jsqr ships CommonJS with an ES `export default` in its typings: under
// NodeNext the import is the function itself, which the typings do not say.
const jsQR = jsQRModule as unknown as typeof jsQRModule.default;

const vellum = new Vellum();

const MM = 72 / 25.4;

async function bytesOf(doc: PdfDocument): Promise<Buffer> {
	const bytes = toBytes(doc);
	doc.end();
	return Buffer.from(await bytes);
}

async function pixels(
	pdf: Buffer,
	options: { page?: number; width?: number } = {},
): Promise<Pixels> {
	return decodePng(await vellum.render(pdf, { page: 1, ...options }));
}

function dark(pixel: [number, number, number]): boolean {
	return pixel[0] + pixel[1] + pixel[2] < 384;
}

/** The box of the pixels in a window that satisfy `test`, or undefined. */
function extent(
	image: Pixels,
	window: { x0: number; y0: number; x1: number; y1: number },
	test: (pixel: [number, number, number]) => boolean,
): { x0: number; y0: number; x1: number; y1: number } | undefined {
	let box: { x0: number; y0: number; x1: number; y1: number } | undefined;
	const x1 = Math.min(Math.ceil(window.x1), image.width - 1);
	const y1 = Math.min(Math.ceil(window.y1), image.height - 1);
	for (let y = Math.floor(window.y0); y <= y1; y++) {
		for (let x = Math.floor(window.x0); x <= x1; x++) {
			if (!test(image.at(x, y))) continue;
			box = box
				? {
						x0: Math.min(box.x0, x),
						y0: Math.min(box.y0, y),
						x1: Math.max(box.x1, x),
						y1: Math.max(box.y1, y),
					}
				: { x0: x, y0: y, x1: x, y1: y };
		}
	}
	return box;
}

describe("the Swiss QR-bill of the invoice, read back from the render", () => {
	// What the invoice example puts in the bill: the Swiss Payments Code 0200
	// payload, one field a line.
	const PAYLOAD = [
		"SPC",
		"0200",
		"1",
		"CH4431999123000889012",
		"S",
		"Atelier Dubois Sàrl",
		"Rue du Lac 1",
		"",
		"1003",
		"Lausanne",
		"CH",
		"",
		"",
		"",
		"",
		"",
		"",
		"",
		"3178.14",
		"CHF",
		"S",
		"Client SA",
		"Chemin des Vignes 2",
		"",
		"1800",
		"Vevey",
		"CH",
		"QRR",
		"210000000003139471430009017",
		"",
		"EPD",
	].join("\n");

	// 2000 px across a 210 mm page: 9.5 px a mm, a module about 10 px.
	const WIDTH = 2000;
	const PX_PER_MM = WIDTH / 210;

	async function render() {
		const doc = new PdfDocument({
			size: "A4",
			bufferPages: true,
			compress: false,
		});
		invoice(doc);
		const pdf = await bytesOf(doc);
		expect(await vellum.pageCount(pdf)).toBe(1);
		return { pdf, image: await pixels(pdf, { width: WIDTH }) };
	}

	it("decodes to the expected payload, exactly", async () => {
		const { pdf, image } = await render();
		const rgba = new Uint8ClampedArray(image.width * image.height * 4);
		for (let y = 0; y < image.height; y++) {
			for (let x = 0; x < image.width; x++) {
				const [r, g, b] = image.at(x, y);
				const at = (y * image.width + x) * 4;
				rgba.set([r, g, b, 255], at);
			}
		}
		const code = jsQR(rgba, image.width, image.height);
		expect(code).not.toBeNull();
		expect(code?.data).toBe(PAYLOAD);
		// The amount in the payload is the total due the invoice prints.
		const text = (await vellum.extractTextAll(pdf)).join("\n");
		expect(text.replace(/\s+/g, "")).toContain("3178,14");
		// Rendering and reading the page back takes over 5 s on a CI runner.
	}, 30_000);

	it("is a 210 x 105 mm payment part at the foot of the A4 page, the code 46 x 46 mm", async () => {
		const { pdf, image } = await render();
		// The page: A4, from its own dictionary.
		const [, , pageWidth, pageHeight] =
			readObjects(pdf).numbers(readObjects(pdf).pages[0], "MediaBox") ?? [];
		expect(pageWidth).toBeCloseTo(210 * MM, 0);
		expect(pageHeight).toBeCloseTo(297 * MM, 0);

		// Measured on the render, to a millimetre: the dotted cut line at the
		// slip's top runs the width of the page, the dotted line at 62 mm runs
		// from the cut to the foot of the page. Dots are 1 pt, 0.35 mm.
		const tolerance = 1 * PX_PER_MM;
		const mm = (value: number) => value * PX_PER_MM;
		// The cut is the first row, below the invoice's own content, that is
		// dark across the page from its left edge.
		let cutY = -1;
		for (let y = Math.floor(mm(150)); y < image.height && cutY < 0; y++) {
			let darkPixels = 0;
			for (let x = 0; x < image.width; x++)
				if (dark(image.at(x, y))) darkPixels++;
			if (darkPixels > image.width * 0.3 && dark(image.at(0, y))) cutY = y;
		}
		expect(cutY).toBeGreaterThan(0);
		const cut = { y0: cutY };
		const edge = extent(
			image,
			{ x0: 0, y0: cutY - 2, x1: image.width, y1: cutY + 3 },
			dark,
		);
		expect(edge?.x0).toBeLessThan(tolerance);
		expect(Math.abs((edge?.x1 ?? 0) - image.width)).toBeLessThan(tolerance);
		const divider = extent(
			image,
			{ x0: mm(61), y0: mm(195), x1: mm(63), y1: image.height },
			dark,
		);
		expect(Math.abs((divider?.y1 ?? 0) - image.height)).toBeLessThan(tolerance);
		expect(
			Math.abs(((divider?.y1 ?? 0) - cut.y0) / PX_PER_MM - 105),
		).toBeLessThan(1);

		// The code: the box of its dark modules, in the payment part's column
		// between the title and the amount. 0.5 mm of tolerance.
		const code = extent(
			image,
			{ x0: mm(64), y0: mm(192 + 14), x1: mm(116), y1: mm(192 + 66) },
			dark,
		);
		expect(code).toBeDefined();
		if (!code) return;
		const width = (code.x1 - code.x0 + 1) / PX_PER_MM;
		const height = (code.y1 - code.y0 + 1) / PX_PER_MM;
		expect(Math.abs(width - 46)).toBeLessThan(0.5);
		expect(Math.abs(height - 46)).toBeLessThan(0.5);
		// Where the standard puts it: 67 mm from the slip's left, 17 mm from
		// its top.
		expect(Math.abs(code.x0 / PX_PER_MM - 67)).toBeLessThan(0.5);
		expect(Math.abs((code.y0 - cut.y0) / PX_PER_MM - 17)).toBeLessThan(0.5);
	});
});

const RED = '<rect width="10" height="10" fill="red"/>';
const svgOf = (body: string, size = 'width="10" height="10"') =>
	`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${size}>${body}</svg>`;

function page(size: [number, number] = [200, 200]): PdfDocument {
	return new PdfDocument({ size, margin: 0, compress: false });
}

describe("svg() — hostile markup", () => {
	it("refuses an XML entity expansion bomb, bounded", async () => {
		// Ten levels of ten: 10^10 copies of "ha" if expanded.
		let entities = '<!ENTITY a0 "ha">';
		for (let level = 1; level <= 10; level++)
			entities += `<!ENTITY a${level} "${`&a${level - 1};`.repeat(10)}">`;
		const bomb = `<?xml version="1.0"?><!DOCTYPE svg [${entities}]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><desc>&a10;</desc>${RED}</svg>`;
		const started = Date.now();
		expect(() => page().svg(bomb)).toThrow(
			expect.objectContaining({ code: "E_VELLUM_INVALID_SVG" }),
		);
		expect(Date.now() - started).toBeLessThan(5000);
	});

	it("never reads the file an external entity names", async () => {
		const directory = await mkdtemp(join(tmpdir(), "vellum-xxe-"));
		const secret = join(directory, "secret.txt");
		// Read as an attribute's value, this would paint the square red.
		await writeFile(secret, "#ff0000");
		for (const system of [
			`SYSTEM "file://${secret}"`,
			`SYSTEM "${secret}"`,
			`PUBLIC "-//x" "file://${secret}"`,
		]) {
			const markup = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY xxe ${system}>]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="&xxe;"/></svg>`;
			const doc = page();
			let refused: unknown;
			try {
				doc.svg(markup, 0, 0);
			} catch (error) {
				refused = error;
			}
			if (refused !== undefined) {
				// Refused outright is as good, naming nothing of the file.
				expect(refused).toBeInstanceOf(errors.E_VELLUM_INVALID_SVG);
				expect(String((refused as Error).message)).not.toContain(secret);
				continue;
			}
			const image = await pixels(await bytesOf(doc));
			const [r, g] = image.at(5, 5);
			expect(r > 200 && g < 60, `${system}: the file was read`).toBe(false);
		}
	});

	it("bounds nesting: a drawing's depth is drawn, thousands of <g> are refused, never a stack overflow", async () => {
		const nested = (depth: number) =>
			svgOf(`${"<g>".repeat(depth)}${RED}${"</g>".repeat(depth)}`);
		const doc = page();
		doc.svg(nested(100), 0, 0);
		const image = await pixels(await bytesOf(doc));
		const [r, g] = image.at(5, 5);
		expect(r > 200 && g < 100).toBe(true);
		for (const depth of [1000, 5000, 100_000]) {
			expect(() => page().svg(nested(depth))).toThrow(
				expect.objectContaining({
					code: "E_VELLUM_INVALID_SVG",
					message: expect.stringContaining("nests elements more than 256"),
				}),
			);
		}
	});

	it("never fetches a network reference", async () => {
		const connections: Socket[] = [];
		const server = createServer((socket) => {
			connections.push(socket);
			socket.destroy();
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		const url = `http://127.0.0.1:${port}`;
		try {
			const doc = page();
			doc.svg(
				svgOf(
					`<defs><style>@import url(${url}/a.css);</style><pattern id="x" xlink:href="${url}/pattern.svg"/></defs>` +
						`<rect width="1" height="1" fill="url(${url}/p.svg#x)"/>` +
						`<image href="${url}/a.png" width="10" height="10"/>` +
						`<image xlink:href="${url}/b.png" width="10" height="10"/>` +
						`<image href="${url}/c.svg" width="10" height="10"/>` +
						`<use xlink:href="${url}/d.svg#x"/>` +
						`<use href="${url}/e.svg#x"/>` +
						RED,
				),
				0,
				0,
			);
			const image = await pixels(await bytesOf(doc));
			// What is local still draws.
			const [r, g] = image.at(5, 5);
			expect(r > 200 && g < 60).toBe(true);
			// Give a connection that was started time to arrive.
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(connections).toHaveLength(0);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

/** The operators of the page's content, and the image XObjects of the file. */
async function read(doc: PdfDocument) {
	const objects = readObjects(await bytesOf(doc));
	const [first] = objects.pages;
	if (!first) throw new Error("no page");
	const contents = objects.get(first, "Contents");
	const streams = (Array.isArray(contents) ? contents : [contents]).map(
		(item: PdfValue | undefined) => objects.resolve(item),
	);
	const content = streams
		.map((stream) =>
			stream instanceof PdfStream ? stream.data.toString("latin1") : "",
		)
		.join("\n");
	const resources = objects.get(first, "Resources");
	const xobjects = objects.get(resources, "XObject");
	const named: PdfDict[] = [];
	return {
		content,
		images: objects.ofType("Image"),
		xobjects: xobjects && !Array.isArray(xobjects) ? xobjects : named,
		subtypes: [...objects.objects.values()]
			.map((value) => (value instanceof PdfStream ? value.dict : value))
			.map((dict) =>
				dict && !Array.isArray(dict)
					? objects.name(dict, "Subtype")
					: undefined,
			)
			.filter((name) => name !== undefined),
	};
}

describe("svg() — stays vector", () => {
	it("writes path operators to the page and no image XObject", async () => {
		const doc = page();
		doc.svg(
			svgOf(
				'<path d="M0 0 L10 0 L10 10 Z" fill="red"/><circle cx="5" cy="5" r="3" fill="blue"/>',
			),
			20,
			20,
			{ width: 100 },
		);
		const { content, images, subtypes } = await read(doc);
		// Path construction and painting, in the page or in a form it draws.
		expect(content).toMatch(/(^|\s)[\d.-]+ [\d.-]+ (m|l|c|re)(\s|$)/m);
		expect(content).toMatch(/(^|\s)(f|f\*|S|B)(\s|$)/m);
		expect(images).toHaveLength(0);
		expect(subtypes).not.toContain("Image");
	});

	it("keeps the PdfName type exported for readers of /XObject", () => {
		expect(new PdfName("Image").name).toBe("Image");
	});
});

describe("svg() — align inside fit", () => {
	// A 10 x 10 red square, fitted in a 100 x 40 box at (50, 80): 40 x 40.
	const SQUARE = svgOf(RED);

	async function redBox(options: Record<string, unknown>) {
		const doc = page([300, 200]);
		doc.svg(SQUARE, 50, 80, { fit: [100, 40], ...options });
		const image = await pixels(await bytesOf(doc), { width: 600 });
		return extent(
			image,
			{ x0: 0, y0: 0, x1: image.width, y1: image.height },
			([r, g, b]) => r > 200 && g < 60 && b < 60,
		);
	}

	it("places the drawing at the left, the centre or the right of the box", async () => {
		// 2 px a point; the box spans x 100..300 px, the drawing is 80 px wide.
		const left = await redBox({ align: "left" });
		const center = await redBox({ align: "center" });
		const right = await redBox({ align: "right" });
		const none = await redBox({});
		expect(left?.x0).toBeCloseTo(100, -1);
		expect(left?.x1).toBeCloseTo(180, -1);
		expect(center?.x0).toBeCloseTo(160, -1);
		expect(center?.x1).toBeCloseTo(240, -1);
		expect(right?.x0).toBeCloseTo(220, -1);
		expect(right?.x1).toBeCloseTo(300, -1);
		expect(none?.x0).toBe(left?.x0);
		for (const box of [left, center, right]) {
			expect(box?.y0).toBeCloseTo(160, -1);
			expect(box?.y1).toBeCloseTo(240, -1);
		}
	});
});
