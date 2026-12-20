import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { errors, PdfDocument, toBytes } from "../../src/index.js";

/**
 * A font is an upload like any other. Whatever its bytes say, `font()` either
 * refuses it with an E_VELLUM_INVALID_FONT, or the document draws with it and
 * is written to the end: never a crash of the process, never a hang. The same
 * is tried in Rust (`crates/vellum-engine/tests/hostile.rs`, `mod fonts`) with
 * far more iterations; this is the path through the binding.
 */

const fixtures = (name: string) =>
	readFileSync(
		fileURLToPath(
			new URL(
				`../../crates/vellum-engine/tests/fixtures/${name}`,
				import.meta.url,
			),
		),
	);
const liberation = readFileSync(
	fileURLToPath(
		new URL("../../fonts/LiberationSans-Regular.ttf", import.meta.url),
	),
);
const sans = fixtures("VellumTestSans.ttf");
const cff = fixtures("Montserrat-Bold-Subset.otf");
const collection = fixtures("Pair.ttc");

type Outcome = "refused" | "written";

/** Load `bytes` as a font, draw text with it, finish the document. */
async function draw(bytes: Uint8Array, family?: string): Promise<Outcome> {
	const doc = new PdfDocument({ size: "A4" });
	const done = toBytes(doc);
	try {
		doc.font(bytes, family).fontSize(12).text("Hello Řeé fi ŵ 0A a");
	} catch (error) {
		// The document is abandoned, as a caller would.
		doc.end();
		await done.catch(() => undefined);
		expect(error).toBeInstanceOf(errors.E_VELLUM_INVALID_FONT);
		return "refused";
	}
	doc.end();
	const pdf = Buffer.from(await done);
	expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
	return "written";
}

function patched(font: Buffer, edits: Record<number, number>): Buffer {
	const copy = Buffer.from(font);
	for (const [at, value] of Object.entries(edits))
		copy.writeUInt32BE(value, Number(at));
	return copy;
}

/** Offsets of the table records of a single font. */
function records(font: Buffer): number[] {
	return Array.from({ length: font.readUInt16BE(4) }, (_, i) => 12 + 16 * i);
}

describe("a hostile font through doc.font()", () => {
	it("refuses what is not a font", async () => {
		expect(await draw(Buffer.from("not a font at all"))).toBe("refused");
		expect(await draw(new Uint8Array(0))).toBe("refused");
		expect(await draw(liberation.subarray(0, 2000))).toBe("refused");
	});

	it("goes to the end, or refuses, for a table offset past the end of the file", async () => {
		for (const record of records(sans)) {
			for (const offset of [sans.length, 0xfffffff0, 0xffffffff]) {
				await draw(patched(sans, { [record + 8]: offset }));
			}
		}
	});

	it("goes to the end, or refuses, for a table length of 0x7fffffff", async () => {
		for (const font of [sans, cff]) {
			for (const record of records(font)) {
				await draw(patched(font, { [record + 12]: 0x7fffffff }));
			}
		}
	});

	it("goes to the end, or refuses, for a corrupted table directory", async () => {
		for (const byte of [4, 5, 12, 13, 14, 20, 21, 22, 23, 28, 40]) {
			for (const value of [0x00, 0xff, 0x80]) {
				const copy = Buffer.from(sans);
				copy[byte] = value;
				await draw(copy);
			}
		}
	});

	it("refuses a collection that claims more faces than it holds", async () => {
		expect(await draw(patched(collection, { 8: 0xffffffff }))).toBe("refused");
		expect(await draw(patched(collection, { 8: 0 }))).toBe("refused");
		await draw(
			patched(collection, { 12: 0xffffffff }),
			"VellumTestSans-Regular",
		);
	});

	it("refuses a file above the size limit, even if it starts as a font", async () => {
		const padded = new Uint8Array(64 * 1024 * 1024 + 1);
		padded.set(liberation);
		expect(await draw(padded)).toBe("refused");
		const doc = new PdfDocument();
		expect(() => doc.font(padded)).toThrow(errors.E_VELLUM_INVALID_FONT);
		expect(() => doc.font(padded)).toThrow(/over the limit/);
	});

	it("survives randomly corrupted bytes, seeded", async () => {
		// mulberry32: the same fonts are damaged the same way on every run.
		const random = (seed: number) => () => {
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
		const outcomes = { refused: 0, written: 0 };
		for (const [font, family, runs] of [
			[sans, undefined, 120],
			[cff, undefined, 120],
			[collection, "VellumTestSans-Regular", 60],
			[liberation, undefined, 15],
		] as const) {
			for (let seed = 1; seed <= runs; seed++) {
				const next = random(seed);
				const copy = Buffer.from(font);
				const directory = 12 + 16 * Math.min(font.readUInt16BE(4), 40);
				for (
					let hit = 0, hits = 1 + Math.floor(next() * 8);
					hit < hits;
					hit++
				) {
					const bound =
						next() < 0.5 ? Math.min(directory, copy.length) : copy.length;
					copy[Math.floor(next() * bound)] = Math.floor(next() * 256);
				}
				outcomes[await draw(copy, family)]++;
			}
		}
		// Both outcomes happen, so the loop is not one that always passes.
		expect(outcomes.refused).toBeGreaterThan(5);
		expect(outcomes.written).toBeGreaterThan(5);
	});
});
