import { Exception } from "@c9up/flare";
/**
 * Documents built to take the process down.
 *
 * A panic in the engine is caught and becomes a rejected promise. A stack
 * overflow is not a panic: it ends the process, every request in it included.
 * Each document below once did; it must now come back as an answer.
 */
import { describe, expect, it } from "vitest";
import { Vellum } from "../../src/Vellum.js";
import { buildPdf, HELVETICA, onePage, stream } from "./rawPdf.js";

const DEEP = 200_000;

const OBJECTS =
	"the document nests arrays or dictionaries more than 512 levels deep";

/**
 * Every way of reading the part that nests too deep refuses it with a
 * coded error, rather than answering a page that silently lacks it. Measuring
 * a page reads no content, so it only refuses nesting in the page structure.
 */
async function expectRefusedAsTooDeep(
	pdf: Buffer,
	where: "structure" | "content",
	reason = OBJECTS,
): Promise<void> {
	const vellum = new Vellum();
	const refusals: Array<() => Promise<unknown>> = [
		() => vellum.render(pdf),
		() => vellum.renderAll(pdf),
		() => vellum.extractText(pdf),
		() => vellum.extractTextAll(pdf),
	];
	if (where === "structure") {
		refusals.push(() => vellum.dimensions(pdf));
	} else {
		await expect(vellum.dimensions(pdf)).resolves.toHaveLength(1);
	}
	for (const refusal of refusals) {
		const error = await refusal().then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(Exception);
		expect(error).toHaveProperty("code", expect.stringMatching(/^E_VELLUM_/));
		expect(error).toHaveProperty("message", reason);
	}
}

// Refusing a 200 000-deep document is linear (about 0.8 s here, 0.1 s at a
// eighth of the depth) but a shared CI runner, with the other hostile files in
// parallel, has gone past the 5 s default. What these tests assert is that the
// document is refused without exhausting the stack, not how fast.
describe("vellum > documents nested to overflow the stack", {
	timeout: 30_000,
}, () => {
	const vellum = new Vellum();

	it("refuses a page whose resources nest arrays 200 000 deep", async () => {
		const pdf = onePage(
			stream("", "q Q"),
			`/Foo ${"[".repeat(DEEP)}${"]".repeat(DEEP)}`,
		);
		await expectRefusedAsTooDeep(pdf, "structure");
	});

	it("refuses a page whose resources nest dictionaries 200 000 deep", async () => {
		const pdf = onePage(
			stream("", "q Q"),
			`/Foo ${"<< /A ".repeat(DEEP)}1${" >>".repeat(DEEP)}`,
		);
		await expectRefusedAsTooDeep(pdf, "structure");
	});

	it("refuses a page whose content stream nests arrays 200 000 deep", async () => {
		const pdf = onePage(
			stream("", `${"[".repeat(DEEP)}${"]".repeat(DEEP)} pop q Q`),
			HELVETICA,
		);
		await expectRefusedAsTooDeep(pdf, "content");
	});

	it("refuses content nested one level past the bound, and reads it just under", async () => {
		const nested = (depth: number) =>
			onePage(
				stream("", `${"[".repeat(depth)}${"]".repeat(depth)} pop q Q`),
				HELVETICA,
			);
		await expectRefusedAsTooDeep(nested(513), "content");
		const png = await vellum.render(nested(500));
		expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
	});

	it("refuses a page whose colour function nests braces 200 000 deep", async () => {
		const body = `{${"{".repeat(DEEP)}${"}".repeat(DEEP)} pop 0 }`;
		const pdf = onePage(
			stream("", "/CS0 cs 0.5 sc 0 0 100 100 re f"),
			"/ColorSpace << /CS0 [/Separation /Ink /DeviceGray 5 0 R] >>",
			[stream("/FunctionType 4 /Domain [0 1] /Range [0 1]", body)],
		);
		await expectRefusedAsTooDeep(
			pdf,
			"content",
			"the document nests calculator procedures more than 256 levels deep",
		);
	});

	it("is still alive to render an ordinary page afterwards", async () => {
		const pdf = onePage(
			stream("", "BT /F1 12 Tf 72 720 Td (still here) Tj ET"),
			HELVETICA,
		);
		await expect(vellum.extractText(pdf)).resolves.toBe("still here");
	});
});

/** A form that is a chain of `depth` fields, each the only child of the last. */
function fieldChain(depth: number): Buffer {
	const objects: string[] = [
		"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>",
	];
	for (let level = 0; level < depth; level++) {
		objects.push(`<< /T (a) /Kids [${5 + level} 0 R] >>`);
	}
	objects.push("<< /T (leaf) /FT /Tx /V (x) >>");
	return buildPdf(objects);
}

describe("vellum > a form tree deep enough to overflow the stack", () => {
	const vellum = new Vellum();
	const deep = fieldChain(30_000);

	it("refuses to read it", async () => {
		await expect(vellum.formFields(deep)).rejects.toThrow(
			/deeper than 64 levels/,
		);
	});

	it("refuses to fill, flatten or verify it", async () => {
		await expect(vellum.fillForm(deep, { "a.leaf": "y" })).rejects.toThrow(
			/deeper than 64/,
		);
		await expect(vellum.flattenForm(deep)).rejects.toThrow(/deeper than 64/);
		await expect(vellum.verifySignatures(deep)).rejects.toThrow(
			/deeper than 64/,
		);
	});

	it("still reads a form of ordinary depth", async () => {
		const fields = await vellum.formFields(fieldChain(3));
		expect(fields.map((field) => field.name)).toEqual(["a.a.a.leaf"]);
	});
});

const MIB = 1024 * 1024;

/** A page whose content is `copies` references to one Flate stream. */
function flateBomb(inflated: number, copies: number): Buffer {
	const contents = Array.from({ length: copies }, () => "4 0 R").join(" ");
	return buildPdf([
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents [${contents}] /Resources << ${HELVETICA} >> >>`,
		stream("", Buffer.alloc(inflated, " "), true),
	]);
}

describe("vellum > a stream that inflates past the decoding budget", () => {
	const vellum = new Vellum({ maxDecodedBytes: MIB });

	it("is refused when rendering and reading text", async () => {
		const pdf = flateBomb(16 * MIB, 1);
		await expect(vellum.render(pdf)).rejects.toThrow(/more than 1 MiB/);
		await expect(vellum.renderAll(pdf)).rejects.toThrow(
			/raise maxDecodedBytes/,
		);
		await expect(vellum.extractText(pdf)).rejects.toThrow(/more than 1 MiB/);
		await expect(vellum.extractTextAll(pdf)).rejects.toThrow(/more than 1 MiB/);
	});

	it("is charged for every reference to it", async () => {
		await expect(vellum.render(flateBomb(256 * 1024, 8))).rejects.toThrow(
			/more than 1 MiB/,
		);
		await expect(
			vellum.render(flateBomb(256 * 1024, 1)),
		).resolves.toBeInstanceOf(Buffer);
	});

	it("can be raised for one call", async () => {
		const pdf = flateBomb(2 * MIB, 1);
		await expect(vellum.render(pdf)).rejects.toThrow(/more than 1 MiB/);
		await expect(
			vellum.render(pdf, { maxDecodedBytes: 4 * MIB }),
		).resolves.toBeInstanceOf(Buffer);
	});
});

/** Form XObjects each drawing the next ten times, `levels` deep. */
function fanOut(levels: number): Buffer {
	const forms: Buffer[] = [];
	for (let level = 0; level < levels; level++) {
		const last = level + 1 === levels;
		const body = last
			? "BT /F1 1 Tf (a) Tj ET 0 0 1 1 re f"
			: Array(10).fill("/X Do").join(" ");
		const resources = last ? HELVETICA : `/XObject << /X ${6 + level} 0 R >>`;
		forms.push(
			stream(
				`/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << ${resources} >>`,
				body,
			),
		);
	}
	return buildPdf([
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /XObject << /X 5 0 R >> >> >>",
		stream("", "/X Do"),
		...forms,
	]);
}

/**
 * `pages` distinct 10 x 10 pt pages, each drawing one shared fan-out of
 * forms `levels` deep: 10^levels glyphs a page, ~130 bytes a page.
 */
function fanOutPages(pages: number, levels: number): Buffer {
	const firstForm = 4 + pages;
	const kids = Array.from({ length: pages }, (_, page) => `${4 + page} 0 R`);
	const objects: Array<string | Buffer> = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pages} >>`,
		stream("", "/X Do"),
	];
	for (let page = 0; page < pages; page++) {
		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] /Contents 3 0 R /Resources << /XObject << /X ${firstForm} 0 R >> >> >>`,
		);
	}
	for (let level = 0; level < levels; level++) {
		const last = level + 1 === levels;
		const body = last
			? "BT /F1 1 Tf (a) Tj ET"
			: Array(10).fill("/X Do").join(" ");
		const resources = last
			? HELVETICA
			: `/XObject << /X ${firstForm + level + 1} 0 R >>`;
		objects.push(
			stream(
				`/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << ${resources} >>`,
				body,
			),
		);
	}
	return buildPdf(objects);
}

describe("vellum > the pages of one call share a total", () => {
	// Each page under its own budget used to be the whole bound: twenty tiny
	// pages each just under it were a minute of work from a 24 KB file.
	const pdf = fanOutPages(20, 5);

	it("is applied by renderAll and extractTextAll", async () => {
		const vellum = new Vellum({
			maxOperations: 1_000_000,
			maxTotalOperations: 1_000_000,
		});
		const started = performance.now();
		await expect(vellum.extractTextAll(pdf)).rejects.toThrow(
			/raise maxTotalOperations/,
		);
		await expect(vellum.renderAll(pdf)).rejects.toThrow(
			/raise maxTotalOperations/,
		);
		expect(performance.now() - started).toBeLessThan(20_000);
		// Each page alone fits its own budget.
		await expect(vellum.extractText(pdf, { page: 20 })).resolves.toBeTypeOf(
			"string",
		);
	});

	it("is the caller's to raise, per call or in the configuration", async () => {
		await expect(
			new Vellum({ maxTotalOperations: 4_000_000 }).extractTextAll(pdf),
		).resolves.toHaveLength(20);
		await expect(
			new Vellum().renderAll(pdf, { maxTotalOperations: 1_000_000 }),
		).rejects.toThrow(/raise maxTotalOperations/);
	});

	it("refuses a total that is not a count", () => {
		for (const value of [-1, 0, 1.5, 2 ** 32]) {
			expect(
				() => new Vellum({ maxTotalOperations: value }),
				String(value),
			).toThrow(expect.objectContaining({ code: "E_VELLUM_INVALID_OPTIONS" }));
			expect(
				() => new Vellum({ maxTotalDecodedBytes: value }),
				String(value),
			).toThrow(expect.objectContaining({ code: "E_VELLUM_INVALID_OPTIONS" }));
		}
	});
});

describe("vellum > a document that asks for unbounded work", () => {
	it("stops a fan-out of forms once the operations run out", async () => {
		const vellum = new Vellum({ maxOperations: 1_000_000 });
		const pdf = fanOut(9);
		const started = performance.now();
		await expect(vellum.render(pdf)).rejects.toThrow(
			/more than 1000000 operations/,
		);
		await expect(vellum.extractText(pdf)).rejects.toThrow(
			/raise maxOperations/,
		);
		expect(performance.now() - started).toBeLessThan(10_000);
	});

	it("refuses renderAll before drawing pages that add up past the ceiling", async () => {
		const kids = Array.from(
			{ length: 40 },
			(_, page) => `${4 + page} 0 R`,
		).join(" ");
		const pdf = buildPdf([
			"<< /Type /Catalog /Pages 2 0 R >>",
			`<< /Type /Pages /Kids [${kids}] /Count 40 >>`,
			stream("", "0 0 7000 7000 re f"),
			...Array.from(
				{ length: 40 },
				() =>
					"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 7000 7000] /Contents 3 0 R >>",
			),
		]);
		const started = performance.now();
		await expect(new Vellum().renderAll(pdf)).rejects.toThrow(
			/raise maxTotalPixels/,
		);
		expect(performance.now() - started).toBeLessThan(2_000);
	});
});

describe("vellum > reading a large document", () => {
	const pages = 100_000;
	const kids = Array.from(
		{ length: pages },
		(_, page) => `${page + 3} 0 R`,
	).join(" ");
	const pdf = buildPdf([
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
		...Array.from(
			{ length: pages },
			() => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>",
		),
	]);
	const vellum = new Vellum();

	/** How many times a 5 ms timer fires while `work` runs. */
	async function ticksDuring(work: () => Promise<unknown>): Promise<number> {
		let ticks = 0;
		const timer = setInterval(() => {
			ticks++;
		}, 5);
		try {
			await work();
		} finally {
			clearInterval(timer);
		}
		return ticks;
	}

	it("leaves the event loop free while it is parsed", async () => {
		expect(await ticksDuring(() => vellum.inspect(pdf))).toBeGreaterThan(0);
		expect(await ticksDuring(() => vellum.dimensions(pdf))).toBeGreaterThan(0);
		expect(await ticksDuring(() => vellum.metadata(pdf))).toBeGreaterThan(0);
		expect(await ticksDuring(() => vellum.formFields(pdf))).toBeGreaterThan(0);
	});

	it("still answers", async () => {
		expect(await vellum.pageCount(pdf)).toBe(pages);
		expect((await vellum.dimensions(pdf)).length).toBe(pages);
		expect(await vellum.formFields(pdf)).toEqual([]);
	});
});

/** A 200 x 200 point page drawing `content`, with `extra` numbered from 5. */
function smallPage(
	content: string,
	resources: string,
	extra: Buffer[],
): Buffer {
	return buildPdf([
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << ${resources} >> >>`,
		stream("", content),
		...extra,
	]);
}

/** `count` distinct soft masks: drawing keeps a page-sized mask for each. */
function softMasks(count: number): Buffer {
	const groups: Buffer[] = [];
	let states = "";
	let content = "";
	for (let index = 0; index < count; index++) {
		groups.push(
			stream(
				"/Type /XObject /Subtype /Form /BBox [0 0 200 200] /Group << /S /Transparency /CS /DeviceGray >>",
				`0.${(index % 9) + 1} g 0 0 ${10 + index} 10 re f`,
			),
		);
		states += `/G${index} << /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G ${5 + index} 0 R >> >> `;
		content += `/G${index} gs 0 0 20 20 re f\n`;
	}
	return smallPage(content, `/ExtGState << ${states} >>`, groups);
}

/** One page-sized 1-bit stencil drawn `count` times. */
function stencilDraws(count: number): Buffer {
	const mask = stream(
		"/Type /XObject /Subtype /Image /ImageMask true /Width 200 /Height 200 /BitsPerComponent 1",
		Buffer.alloc(25 * 200),
		true,
	);
	let content = "";
	for (let index = 0; index < count; index++) {
		content += `0.${(index % 9) + 1} 0 0 rg q ${200 - index} 0 0 200 0 0 cm /Im1 Do Q\n`;
	}
	return smallPage(content, "/XObject << /Im1 5 0 R >>", [mask]);
}

describe("vellum > what drawing a page keeps", () => {
	const vellum = new Vellum({ maxDecodedBytes: MIB });

	it("charges a page-sized mask per soft mask to the decoding budget", async () => {
		await expect(vellum.render(softMasks(10))).resolves.toBeInstanceOf(Buffer);
		await expect(vellum.render(softMasks(40))).rejects.toThrow(
			/raise maxDecodedBytes/,
		);
		await expect(
			vellum.render(softMasks(40), { maxDecodedBytes: 4 * MIB }),
		).resolves.toBeInstanceOf(Buffer);
	});

	it("charges every draw of a stencil at the RGBA copy it keeps", async () => {
		await expect(vellum.render(stencilDraws(4))).resolves.toBeInstanceOf(
			Buffer,
		);
		await expect(vellum.render(stencilDraws(8))).rejects.toThrow(
			/raise maxDecodedBytes/,
		);
	});
});

/** A page whose dictionary holds a string of `count` backslashes. */
function backslashes(count: number): Buffer {
	return buildPdf([
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /X (${"\\\\".repeat(count)}) >>`,
	]);
}

describe("vellum > writing a document's strings back", () => {
	it("costs time in proportion to them, every one escaped", async () => {
		const vellum = new Vellum({
			signers: {
				seal: {
					async sign() {
						return Buffer.alloc(200, 0xab);
					},
				},
			},
		});
		// A mebibyte of backslashes: the square of it was an hour of work.
		const pdf = backslashes(1024 * 1024);
		const started = performance.now();
		const rotated = await vellum.rotate(pdf, 90);
		const signed = await vellum.sign(pdf, { signer: "seal" });
		expect(performance.now() - started).toBeLessThan(5_000);
		for (const written of [rotated, signed]) {
			expect(written.includes(`(${"\\\\".repeat(1024 * 1024)})`)).toBe(true);
		}
	});
});
