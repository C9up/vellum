import { once } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32, createDeflate, deflateSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { errors, PdfDocument, toBytes, Vellum } from "../../src/index.js";
import { PdfName, type PdfRef, PdfStream, readObjects } from "./pdfObjects.js";
import { decodePng, type Pixels } from "./png.js";

const vellum = new Vellum();

type Colour = [number, number, number];
const RED: Colour = [255, 0, 0];
const BLUE: Colour = [0, 0, 255];
const WHITE: Colour = [255, 255, 255];

const fixtures = new URL("../fixtures/images/", import.meta.url);
const fixture = (name: string): Buffer => readFileSync(new URL(name, fixtures));
const fixturePath = (name: string): string =>
	fileURLToPath(new URL(name, fixtures));

function page(options: { compress?: boolean } = {}): PdfDocument {
	return new PdfDocument({ size: [200, 200], margin: 0, ...options });
}

async function pixels(doc: PdfDocument): Promise<Pixels> {
	const bytes = toBytes(doc);
	doc.end();
	return decodePng(await vellum.render(Buffer.from(await bytes), { page: 1 }));
}

async function written(doc: PdfDocument): Promise<Buffer> {
	const chunks: Buffer[] = [];
	doc.on("data", (chunk: Buffer) => chunks.push(chunk));
	const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));
	doc.end();
	await done;
	return Buffer.concat(chunks);
}

function near(pixel: Colour, expected: Colour, tolerance = 40): boolean {
	return pixel.every(
		(value, index) => Math.abs(value - (expected[index] ?? 0)) < tolerance,
	);
}

function chunk(type: string, body: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(body.length);
	const named = Buffer.concat([Buffer.from(type, "latin1"), body]);
	const check = Buffer.alloc(4);
	check.writeUInt32BE(crc32(named));
	return Buffer.concat([length, named, check]);
}

/** A PNG of the given 8-bit colour type whose IDAT is `idat`, as it is. */
function pngWith(
	width: number,
	height: number,
	colourType: number,
	idat: Buffer,
): Buffer {
	const body = Buffer.alloc(13);
	body.writeUInt32BE(width, 0);
	body.writeUInt32BE(height, 4);
	body.writeUInt8(8, 8);
	body.writeUInt8(colourType, 9);
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", body),
		chunk("IDAT", idat),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** An RGBA PNG, red on the left half and transparent on the right. */
function halfTransparent(width: number, height: number): Buffer {
	const raw = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const at = y * (width * 4 + 1) + 1 + x * 4;
			raw.set(x < width / 2 ? [255, 0, 0, 255] : [0, 0, 255, 0], at);
		}
	}
	return pngWith(width, height, 6, deflateSync(raw));
}

describe("PdfDocument — image formats, drawn", () => {
	// Every fixture is 16 x 8, its left half one colour and its right half
	// another; drawn 10 times as large at the top left, so (20, 40) is in the
	// left half and (140, 40) in the right one.
	const drawn = async (name: string): Promise<[Colour, Colour]> => {
		const doc = page();
		doc.image(fixture(name), 0, 0, { width: 160 });
		const image = await pixels(doc);
		return [image.at(20, 40), image.at(140, 40)];
	};

	const halves: [string, string][] = [
		["a JPEG in RGB", "rgb.jpg"],
		["a PNG with a palette", "palette.png"],
		["a 16-bit PNG", "rgb16.png"],
		["an interlaced (Adam7) PNG", "interlaced.png"],
		["a GIF", "image.gif"],
		["a lossless WebP", "image.webp"],
	];
	for (const [label, name] of halves) {
		it(`draws ${label} as red and blue halves`, async () => {
			const [left, right] = await drawn(name);
			expect(near(left, RED), `left ${left}`).toBe(true);
			expect(near(right, BLUE), `right ${right}`).toBe(true);
		});
	}

	it("leaves the colour a PNG tRNS chunk makes transparent to the page", async () => {
		const [left, right] = await drawn("trns.png");
		expect(near(left, RED)).toBe(true);
		expect(near(right, WHITE), `right ${right}`).toBe(true);
	});

	it("draws a PNG with an alpha channel over the page", async () => {
		const doc = page();
		doc.image(halfTransparent(40, 20), 0, 0);
		const image = await pixels(doc);
		expect(near(image.at(10, 10), RED)).toBe(true);
		expect(near(image.at(30, 10), WHITE)).toBe(true);
	});

	it("draws a grey JPEG in grey, dark on the left and light on the right", async () => {
		const [left, right] = await drawn("grey.jpg");
		expect(near(left, [40, 40, 40], 20), `left ${left}`).toBe(true);
		expect(near(right, [220, 220, 220], 20), `right ${right}`).toBe(true);
	});

	it("draws a CMYK JPEG in the colours of its inks", async () => {
		// Left red (0, 255, 255, 0), right blue (255, 255, 0, 0).
		const [left, right] = await drawn("cmyk.jpg");
		// A CMYK ink is not an RGB primary, so the page shows its own red and
		// blue: it is the hue that is asserted.
		expect(near(left, RED, 60), `left ${left}`).toBe(true);
		expect(
			right[2] > right[0] + 80 && right[2] > right[1] + 80,
			`right ${right}`,
		).toBe(true);
	});
});

describe("PdfDocument — image sources and cache", () => {
	it("draws an image from a file path, and opens it once", async () => {
		const path = fixturePath("palette.png");
		const doc = page();
		const opened = doc.openImage(path);
		expect([opened.width, opened.height]).toEqual([16, 8]);
		expect(doc.openImage(path), "the same path, the same image").toBe(opened);
		doc.image(path, 0, 0, { width: 160 });
		const image = await pixels(doc);
		expect(near(image.at(20, 40), RED)).toBe(true);
		expect(near(image.at(140, 40), BLUE)).toBe(true);
	});

	it("draws an image from an ArrayBuffer", async () => {
		const bytes = fixture("palette.png");
		const buffer = bytes.buffer.slice(
			bytes.byteOffset,
			bytes.byteOffset + bytes.byteLength,
		) as ArrayBuffer;
		const doc = page();
		doc.image(buffer, 0, 0, { width: 160 });
		const image = await pixels(doc);
		expect(near(image.at(20, 40), RED)).toBe(true);
		expect(near(image.at(140, 40), BLUE)).toBe(true);
	});

	it("embeds the same bytes once, whatever the kind of source", async () => {
		const bytes = fixture("palette.png");
		const copy = bytes.buffer.slice(
			bytes.byteOffset,
			bytes.byteOffset + bytes.byteLength,
		) as ArrayBuffer;
		const doc = page({ compress: false });
		doc.image(fixturePath("palette.png"), 0, 0);
		doc.image(fixturePath("palette.png"), 0, 20);
		doc.image(`data:image/png;base64,${bytes.toString("base64")}`, 0, 40);
		doc.image(new Uint8Array(bytes), 0, 60);
		doc.image(copy, 0, 80);
		const read = readObjects(await written(doc));
		const images = [...read.objects.values()].filter(
			(object) =>
				object instanceof PdfStream &&
				object.dict.raw("Subtype") instanceof PdfName &&
				(object.dict.raw("Subtype") as PdfName).name === "Image",
		);
		expect(images).toHaveLength(1);
	});
});

describe("PdfDocument — image sizes and placement", () => {
	it("stretches an image given both a width and a height", async () => {
		// 16 x 8 stretched to 100 x 100: halves 50 wide, the full height.
		const doc = page();
		doc.image(fixture("palette.png"), 0, 0, { width: 100, height: 100 });
		const image = await pixels(doc);
		expect(near(image.at(25, 90), RED)).toBe(true);
		expect(near(image.at(75, 90), BLUE)).toBe(true);
		expect(near(image.at(75, 99), BLUE), "to the bottom").toBe(true);
		expect(near(image.at(110, 50), WHITE)).toBe(true);
		expect(near(image.at(75, 105), WHITE)).toBe(true);
	});

	it("places an image at the right and at the bottom of its box", async () => {
		const doc = page();
		// Fitted: 100 x 50, at the bottom of a 100 x 100 box.
		doc.image(fixture("palette.png"), 0, 0, {
			fit: [100, 100],
			valign: "bottom",
		});
		// Turned by its EXIF orientation: 8 x 16, fitted 50 x 100, at the
		// right of an 80 x 100 box at x = 100: from 130 to 180.
		doc.image(fixture("exif6.jpg"), 100, 0, {
			fit: [80, 100],
			align: "right",
		});
		const image = await pixels(doc);
		expect(near(image.at(25, 75), RED)).toBe(true);
		expect(near(image.at(75, 75), BLUE)).toBe(true);
		expect(near(image.at(50, 25), WHITE), "above it").toBe(true);
		expect(near(image.at(135, 25), RED)).toBe(true);
		expect(near(image.at(175, 75), BLUE)).toBe(true);
		expect(near(image.at(110, 50), WHITE), "left of it").toBe(true);
	});
});

describe("PdfDocument — image options", () => {
	it("draws an EXIF-rotated JPEG as it is turned, and as stored with ignoreOrientation", async () => {
		const exif = fixture("exif6.jpg");
		// Stored 16 x 8, orientation 6: shown 8 wide and 16 high, the red left
		// half on top.
		const turned = page();
		turned.image(exif, 0, 0, { scale: 10 });
		const upright = await pixels(turned);
		expect(near(upright.at(40, 20), RED), "top is red").toBe(true);
		expect(near(upright.at(40, 140), BLUE), "bottom is blue").toBe(true);
		expect(near(upright.at(120, 40), WHITE), "8 wide").toBe(true);

		const stored = page();
		stored.image(exif, 0, 0, { scale: 10, ignoreOrientation: true });
		const asStored = await pixels(stored);
		expect(near(asStored.at(40, 40), RED), "left is red").toBe(true);
		expect(near(asStored.at(140, 40), BLUE), "right is blue").toBe(true);
		expect(near(asStored.at(40, 120), WHITE), "8 high").toBe(true);
	});

	it("writes the link, goTo and destination of an image on its box", async () => {
		const doc = page({ compress: false });
		doc.addNamedDestination("target");
		doc.image(fixture("palette.png"), 10, 20, {
			width: 60,
			link: "https://c9up.dev",
		});
		doc.image(fixture("palette.png"), 10, 120, {
			width: 60,
			goTo: "target",
			destination: "here",
		});
		const read = readObjects(await written(doc));
		const links = read.ofType("Link");
		expect(links).toHaveLength(2);
		// 60 x 30 boxes; PDF's y runs up from the bottom of the 200 high page.
		const [uri, goTo] = links;
		expect(read.numbers(uri, "Rect")).toEqual([10, 150, 70, 180]);
		expect(read.text(read.dict(uri, "A"), "URI")).toBe("https://c9up.dev");
		expect(read.numbers(goTo, "Rect")).toEqual([10, 50, 70, 80]);
		expect(read.text(goTo, "Dest")).toBe("target");

		const dests = read.nameTree(
			read.dict(read.dict(read.catalog, "Names"), "Dests"),
		);
		const here = dests.get("here") as unknown[];
		expect(read.pageIndex(here[0] as PdfRef)).toBe(0);
		expect((here[1] as PdfName).name).toBe("XYZ");
		expect(here.slice(2, 4)).toEqual([10, 80]);
	});
});

/** zlib of `bytes` zeros, streamed: the input never sits in memory. */
async function zeros(bytes: number): Promise<Buffer> {
	const deflate = createDeflate({ level: 9 });
	const parts: Buffer[] = [];
	deflate.on("data", (part: Buffer) => parts.push(part));
	const done = once(deflate, "end");
	const block = Buffer.alloc(1 << 20);
	for (let sent = 0; sent < bytes; sent += block.length) {
		if (!deflate.write(block)) await once(deflate, "drain");
	}
	deflate.end();
	await done;
	return Buffer.concat(parts);
}

describe("PdfDocument — hostile images", () => {
	let bomb: Buffer;
	beforeAll(async () => {
		// 1 GiB of zeros, about 1 MiB deflated.
		bomb = await zeros(2 ** 30);
	}, 120_000);

	/** Adds the image, then writes the document: what came of it, and what it cost. */
	async function attempt(png: Buffer): Promise<{
		added: string;
		ended: string;
		seconds: number;
		megabytes: number;
		size: number;
	}> {
		const before = process.resourceUsage().maxRSS;
		const start = performance.now();
		const doc = page();
		const code = (error: unknown): string =>
			(error as { code?: string }).code ?? String(error);
		let added = "added";
		let ended = "ended";
		let size = 0;
		try {
			doc.image(png, 0, 0);
		} catch (error) {
			added = code(error);
		}
		try {
			size = (await written(doc)).length;
		} catch (error) {
			ended = code(error);
		}
		return {
			added,
			ended,
			seconds: (performance.now() - start) / 1000,
			megabytes: (process.resourceUsage().maxRSS - before) / 1024,
			size,
		};
	}

	it("refuses a bomb whose header claims more than the limit, before inflating it", async () => {
		const result = await attempt(pngWith(20_000, 20_000, 0, bomb));
		expect(result.added).toBe("E_VELLUM_INVALID_IMAGE");
		expect(result.seconds).toBeLessThan(2);
		expect(result.megabytes).toBeLessThan(100);
	});

	it("reads a bomb within the limits for what its header claims, and no more", async () => {
		// 100 x 100 grey: 10 KB of samples, then a gigabyte of zeros that no
		// row asks for. Only the rows are decoded.
		const small = await attempt(pngWith(100, 100, 0, bomb));
		expect(small.added).toBe("added");
		expect(small.ended).toBe("ended");
		expect(small.seconds).toBeLessThan(2);
		expect(small.megabytes).toBeLessThan(100);
		expect(small.size).toBeLessThan(1_000_000);

		// At the limit: 8000 x 8000 is 64 MB of samples, and it is no more
		// than that that is allocated.
		const large = await attempt(pngWith(8000, 8000, 0, bomb));
		expect(large.added).toBe("added");
		expect(large.seconds).toBeLessThan(5);
		expect(large.megabytes).toBeLessThan(400);
	});

	it("bounds what a small image whose colour profile inflates to a gigabyte costs", async () => {
		const profile = Buffer.concat([Buffer.from("x\0\0"), bomb]);
		const ok = pngWith(100, 100, 0, deflateSync(Buffer.alloc(101 * 100)));
		const png = Buffer.concat([
			ok.subarray(0, 33),
			chunk("iCCP", profile),
			ok.subarray(33),
		]);
		// The decoder is allowed what the header's pixels need and a little
		// more: it gave up the profile after 430 MB and 1.6 s before that.
		const result = await attempt(png);
		expect(result.added).toBe("added");
		expect(result.ended).toBe("ended");
		expect(result.seconds).toBeLessThan(1);
		expect(result.megabytes).toBeLessThan(100);
	});

	it("refuses a JPEG with corrupt headers where it is given", () => {
		const jpeg = fixture("rgb.jpg");
		const table = Buffer.from(jpeg);
		const huffman = table.indexOf(Buffer.from([0xff, 0xc4]));
		table.fill(0xff, huffman + 5, huffman + 25);
		expect(() => page().image(table)).toThrow(errors.E_VELLUM_INVALID_IMAGE);
		const scan = jpeg.indexOf(Buffer.from([0xff, 0xda]));
		const noScan = jpeg.subarray(0, scan + 4);
		expect(() => page().image(noScan)).toThrow(errors.E_VELLUM_INVALID_IMAGE);
	});

	it("refuses a JPEG whose scan data is corrupt or cut, where it is given", () => {
		// The scan data is decoded (strict) once to check it; the bytes are
		// still the ones embedded.
		const jpeg = fixture("rgb.jpg");
		const scan = jpeg.indexOf(Buffer.from([0xff, 0xda]));
		const start = scan + 2 + jpeg.readUInt16BE(scan + 2);
		const corrupt = Buffer.from(jpeg);
		corrupt.fill(0xa5, start, corrupt.length - 2);
		expect(() => page().image(corrupt, 0, 0)).toThrow(
			errors.E_VELLUM_INVALID_IMAGE,
		);
		const cut = jpeg.subarray(0, start + Math.floor((jpeg.length - start) / 2));
		expect(() => page().image(cut, 0, 0)).toThrow(
			errors.E_VELLUM_INVALID_IMAGE,
		);
	});

	it.each(["rgb.jpg", "grey.jpg", "cmyk.jpg", "exif6.jpg"])(
		"passes the valid JPEG %s through as it is, DCT-encoded",
		async (name) => {
			const jpeg = fixture(name);
			const doc = page();
			doc.image(jpeg, 0, 0);
			const read = readObjects(await written(doc));
			const images = [...read.objects.values()].filter(
				(object): object is PdfStream =>
					object instanceof PdfStream &&
					read.name(object.dict, "Subtype") === "Image",
			);
			expect(images).toHaveLength(1);
			const [image] = images;
			expect(read.name(image?.dict, "Filter")).toBe("DCTDecode");
			expect(image?.raw.equals(jpeg)).toBe(true);
		},
	);
});
