/**
 * The pixels each vector primitive draws, read back through hayro: ends and
 * joins of a stroke, curves, per-corner radii, scale about an origin, a
 * gradient stop's opacity, every command of an SVG path, and `pattern()`.
 */

import { describe, expect, it } from "vitest";
import { errors, PdfDocument, toBytes, Vellum } from "../../src/index.js";
import { PdfStream, readObjects } from "./pdfObjects.js";
import { decodePng, type Pixels } from "./png.js";

const vellum = new Vellum();

type Colour = [number, number, number];
const BLACK: Colour = [0, 0, 0];
const WHITE: Colour = [255, 255, 255];
const RED: Colour = [255, 0, 0];
const BLUE: Colour = [0, 0, 255];

/** A 200 x 200 page with nothing on it, to draw on. */
function page(): PdfDocument {
	return new PdfDocument({ size: [200, 200], margin: 0 });
}

async function pixels(doc: PdfDocument): Promise<Pixels> {
	const bytes = toBytes(doc);
	doc.end();
	return decodePng(await vellum.render(Buffer.from(await bytes), { page: 1 }));
}

function near(pixel: Colour, expected: Colour, slack = 24): boolean {
	return pixel.every(
		(value, index) => Math.abs(value - (expected[index] ?? 0)) < slack,
	);
}

/** Each `[x, y, colour]` probe must read as that colour. */
function expectPixels(
	image: Pixels,
	probes: ReadonlyArray<readonly [number, number, Colour, string?]>,
): void {
	for (const [x, y, colour, why] of probes) {
		const got = image.at(x, y);
		expect(
			near(got, colour),
			`(${x}, ${y}) ${why ?? ""} wanted ${colour} got ${got}`,
		).toBe(true);
	}
}

describe("vector render — line caps", () => {
	/** Three 20 pt thick lines from x = 60 to 140, one per cap. */
	function caps(
		doc: PdfDocument,
		butt: "butt" | 0,
		round: "round" | 1,
		square: "square" | 2,
	) {
		for (const [y, cap] of [
			[30, butt],
			[100, round],
			[170, square],
		] as const) {
			doc.lineWidth(20).lineCap(cap).moveTo(60, y).lineTo(140, y).stroke();
		}
	}

	it("ends a stroke as butt, round or square, by name", async () => {
		const doc = page();
		caps(doc, "butt", "round", "square");
		const image = await pixels(doc);
		expectPixels(image, [
			[55, 30, WHITE, "butt stops at the end"],
			[145, 30, WHITE, "butt stops at the end"],
			[55, 100, BLACK, "round reaches past the end"],
			[145, 100, BLACK, "round reaches past the end"],
			[55, 170, BLACK, "square reaches past the end"],
			[145, 170, BLACK, "square reaches past the end"],
			[52, 92, WHITE, "round: outside the quarter circle"],
			[52, 162, BLACK, "square: the corner is filled"],
			[147, 162, BLACK, "square: the corner is filled"],
		]);
	});

	it("takes 0, 1 and 2 for butt, round and square", async () => {
		const doc = page();
		caps(doc, 0, 1, 2);
		const image = await pixels(doc);
		expectPixels(image, [
			[55, 30, WHITE, "0 is butt"],
			[55, 100, BLACK, "1 is round"],
			[52, 92, WHITE, "1 is round: the corner is cut"],
			[55, 170, BLACK, "2 is square"],
			[52, 162, BLACK, "2 is square: the corner is filled"],
		]);
	});

	it("refuses a cap it does not know", () => {
		expect(() => page().lineCap("pointy" as "butt")).toThrow();
		expect(() => page().lineCap(7 as 0)).toThrow();
	});
});

describe("vector render — line joins and the miter limit", () => {
	/** An L whose corner is at (ox, 30), arms 40 long, 20 thick. */
	function joins(doc: PdfDocument, joinsFor: [unknown, unknown, unknown]) {
		joinsFor.forEach((join, index) => {
			const ox = 20 + index * 60;
			doc
				.lineWidth(20)
				.lineJoin(join as "miter")
				.moveTo(ox, 70)
				.lineTo(ox, 30)
				.lineTo(ox + 40, 30)
				.stroke();
		});
	}

	// Relative to a corner at (ox, 30): (-9, -9) is past the miter's tip only
	// (12.7 from the corner), (-7, -6) is within the round join (8.5) but
	// beyond the bevel's cut (|dx| + |dy| > 10).
	function expectJoins(image: Pixels) {
		expectPixels(image, [
			[20 - 9, 30 - 9, BLACK, "miter fills the outer corner"],
			[20 - 7, 30 - 6, BLACK, "miter"],
			[80 - 9, 30 - 9, WHITE, "round stops short of the corner"],
			[80 - 7, 30 - 6, BLACK, "round bulges past the bevel"],
			[140 - 9, 30 - 9, WHITE, "bevel cuts the corner"],
			[140 - 7, 30 - 6, WHITE, "bevel cuts the corner"],
			[20 + 5, 30 + 5, BLACK, "the inside of every join is solid"],
			[80 + 5, 30 + 5, BLACK],
			[140 + 5, 30 + 5, BLACK],
		]);
	}

	it("joins as miter, round or bevel, by name", async () => {
		const doc = page();
		joins(doc, ["miter", "round", "bevel"]);
		expectJoins(await pixels(doc));
	});

	it("takes 0, 1 and 2 for miter, round and bevel", async () => {
		const doc = page();
		joins(doc, [0, 1, 2]);
		expectJoins(await pixels(doc));
	});

	/** A spike 46 degrees wide, its miter reaching 25 pt past the apex. */
	function spike(limit: number): PdfDocument {
		return page()
			.lineWidth(20)
			.lineJoin("miter")
			.miterLimit(limit)
			.moveTo(40, 190)
			.lineTo(100, 60)
			.lineTo(160, 190) as PdfDocument;
	}

	it("keeps the miter's point while it is within the limit", async () => {
		const doc = spike(4);
		doc.stroke();
		const image = await pixels(doc);
		// The apex is at y = 60: the point runs on to about y = 35.
		expectPixels(image, [[100, 42, BLACK, "the mitred point"]]);
	});

	it("falls back to a bevel past the limit", async () => {
		const doc = spike(2);
		doc.stroke();
		const image = await pixels(doc);
		expectPixels(image, [
			[100, 42, WHITE, "the point is cut off"],
			[100, 62, BLACK, "the bevel still covers the apex"],
		]);
	});

	it("refuses a miter limit below 1", () => {
		expect(() => page().miterLimit(0.5)).toThrow(
			errors.E_VELLUM_INVALID_OPTIONS,
		);
	});
});

describe("vector render — dash", () => {
	it("refuses a length of 0 or less through the document API", () => {
		for (const bad of [
			() => page().dash(-1),
			() => page().dash(0),
			() => page().dash([5, -1]),
			() => page().dash(5, { space: -2 }),
			() => page().dash([]),
		]) {
			expect(bad).toThrow(errors.E_VELLUM_INVALID_OPTIONS);
		}
	});

	it("leaves a document drawable after a refused dash", async () => {
		const doc = page();
		expect(() => doc.dash(-3)).toThrow(errors.E_VELLUM_INVALID_OPTIONS);
		doc.moveTo(0, 100).lineTo(200, 100).lineWidth(8).stroke();
		expectPixels(await pixels(doc), [[100, 100, BLACK, "still solid"]]);
	});
});

describe("vector render — ellipse, rounded rectangles and curves", () => {
	it("draws an ellipse of two radii", async () => {
		const doc = page();
		doc.ellipse(100, 100, 80, 30).fill("black");
		const image = await pixels(doc);
		expectPixels(image, [
			[100, 100, BLACK],
			[175, 100, BLACK, "inside the x radius"],
			[25, 100, BLACK, "inside the x radius"],
			[185, 100, WHITE, "past the x radius (80)"],
			[100, 125, BLACK, "inside the y radius"],
			[100, 75, BLACK, "inside the y radius"],
			[100, 135, WHITE, "past the y radius (30)"],
			[100, 65, WHITE, "past the y radius (30)"],
			[160, 125, WHITE, "inside the bounding circle, outside the ellipse"],
		]);
	});

	it("draws a circle when only one radius is given", async () => {
		const doc = page();
		doc.ellipse(100, 100, 40).fill("black");
		expectPixels(await pixels(doc), [
			[100, 135, BLACK],
			[135, 100, BLACK],
			[100, 145, WHITE],
			[130, 130, WHITE, "a circle has no corner"],
		]);
	});

	it("rounds each corner by its own radius", async () => {
		const doc = page();
		// topLeft, topRight, bottomRight, bottomLeft
		doc.roundedRect(20, 20, 160, 160, [60, 0, 30, 0]).fill("black");
		const image = await pixels(doc);
		expectPixels(image, [
			[100, 100, BLACK],
			[22, 22, WHITE, "top left is rounded by 60"],
			[35, 35, WHITE, "top left is rounded by 60"],
			[45, 45, BLACK, "inside the 60 arc"],
			[177, 22, BLACK, "top right is square"],
			[178, 178, WHITE, "bottom right is rounded by 30"],
			[165, 165, BLACK, "inside the 30 arc"],
			[22, 177, BLACK, "bottom left is square"],
		]);
	});

	it("takes a single radius for all four corners", async () => {
		const doc = page();
		doc.roundedRect(20, 20, 160, 160, 40).fill("black");
		expectPixels(await pixels(doc), [
			[22, 22, WHITE],
			[177, 22, WHITE],
			[177, 177, WHITE],
			[22, 177, WHITE],
			[100, 22, BLACK, "the straight edge"],
		]);
	});

	it("holds a radius to half the shorter side", async () => {
		const doc = page();
		// 160 x 60 with a radius of 1000: held to 30, a capsule.
		doc.roundedRect(20, 20, 160, 60, 1000).fill("black");
		// 60 x 80 with a radius of 1000: held to 30, the width's half.
		doc.roundedRect(20, 100, 60, 80, 1000).fill("blue");
		const image = await pixels(doc);
		expectPixels(image, [
			[22, 22, WHITE, "the corner is cut by the cap"],
			[22, 77, WHITE, "the corner is cut by the cap"],
			[23, 50, BLACK, "the cap reaches the left side at its middle"],
			[100, 22, BLACK, "the top is straight between the caps"],
			[100, 77, BLACK, "the bottom is straight between the caps"],
			[50, 22, BLACK, "the cap's centre column"],
			[22, 102, WHITE, "narrow shape: corner cut"],
			[50, 102, BLUE, "narrow shape: top of the cap"],
			[22, 140, BLUE, "narrow shape: straight left side"],
			[22, 177, WHITE, "narrow shape: corner cut"],
		]);
	});

	it("takes a missing or short radius array as 0 for the rest", async () => {
		const doc = page();
		doc.roundedRect(20, 20, 100, 100, [50]).fill("black");
		expectPixels(await pixels(doc), [
			[22, 22, WHITE, "only the first corner is rounded"],
			[117, 22, BLACK],
			[117, 117, BLACK],
			[22, 117, BLACK],
		]);
	});

	/** The cubic Bezier curve at `t`. */
	function cubic(p: readonly number[], t: number): [x: number, y: number] {
		const u = 1 - t;
		const w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
		const at = (offset: number) =>
			w.reduce((sum, weight, i) => sum + weight * (p[2 * i + offset] ?? 0), 0);
		return [Math.round(at(0)), Math.round(at(1))];
	}

	it("draws a cubic curve through its points, not through its handles", async () => {
		const doc = page();
		const points = [20, 180, 20, 20, 180, 20, 180, 180];
		doc
			.lineWidth(6)
			.moveTo(20, 180)
			.bezierCurveTo(20, 20, 180, 20, 180, 180)
			.stroke("black");
		const image = await pixels(doc);
		for (const t of [0.15, 0.25, 0.4, 0.5, 0.6, 0.75, 0.85]) {
			const [x, y] = cubic(points, t);
			expectPixels(image, [[x, y, BLACK, `t = ${t}`]]);
		}
		expectPixels(image, [
			[100, 100, WHITE, "inside the curve, off it"],
			[20, 20, WHITE, "the handle is not on the curve"],
			[180, 20, WHITE, "the handle is not on the curve"],
		]);
	});

	it("draws a true quadratic curve through its points", async () => {
		const doc = page();
		// P(t) = (1-t)² P0 + 2(1-t)t P1 + t² P2
		const at = (t: number): [number, number] => {
			const u = 1 - t;
			return [
				Math.round(u * u * 20 + 2 * u * t * 100 + t * t * 180),
				Math.round(u * u * 180 + 2 * u * t * 20 + t * t * 180),
			];
		};
		doc
			.lineWidth(6)
			.moveTo(20, 180)
			.quadraticCurveTo(100, 20, 180, 180)
			.stroke("black");
		const image = await pixels(doc);
		for (const t of [0.15, 0.25, 0.5, 0.75, 0.85]) {
			const [x, y] = at(t);
			expectPixels(image, [[x, y, BLACK, `t = ${t}`]]);
		}
		// pdfkit's `v` operator would pass nearer the handle (100, 20).
		expectPixels(image, [[100, 40, WHITE, "the handle is not on the curve"]]);
	});
});

describe("vector render — scale about an origin", () => {
	it("scales both ways about the origin, which stays put", async () => {
		const doc = page();
		doc
			.save()
			.scale(2, { origin: [100, 100] })
			.rect(90, 90, 10, 10)
			.fill("black")
			.restore();
		const image = await pixels(doc);
		// 90..100 about 100 at 2x: 80..100.
		expectPixels(image, [
			[90, 90, BLACK, "the scaled square"],
			[82, 82, BLACK],
			[98, 98, BLACK, "the origin corner is fixed"],
			[75, 75, WHITE, "outside the scaled square"],
			[105, 105, WHITE, "past the origin"],
		]);
	});

	it("scales each axis by its own factor about the origin", async () => {
		const doc = page();
		doc
			.save()
			.scale(3, 0.5, { origin: [50, 150] })
			.rect(40, 140, 10, 40)
			.fill("blue")
			.restore();
		// x: 40..50 -> 20..50; y: 140..180 -> 145..165.
		expectPixels(await pixels(doc), [
			[30, 155, BLUE],
			[22, 147, BLUE],
			[48, 163, BLUE],
			[30, 170, WHITE, "y stops at 165"],
			[30, 140, WHITE, "y starts at 145"],
			[15, 155, WHITE, "x starts at 20"],
			[55, 155, WHITE, "x stops at 50"],
		]);
	});

	it("scales about the page's own origin without one", async () => {
		const doc = page();
		doc.save().scale(2).rect(20, 20, 10, 10).fill("red").restore();
		expectPixels(await pixels(doc), [
			[50, 50, RED],
			[35, 35, WHITE],
			[65, 65, WHITE],
		]);
	});
});

describe("vector render — gradient stop opacity", () => {
	it("fades a stop that is less than opaque into what is behind", async () => {
		const doc = page();
		const fade = doc
			.linearGradient(0, 0, 200, 0)
			.stop(0, "red", 1)
			.stop(1, "red", 0.25);
		doc.rect(0, 0, 200, 100).fill(fade);
		const image = await pixels(doc);
		const left = image.at(2, 50);
		const middle = image.at(100, 50);
		const right = image.at(197, 50);
		expect(left[0]).toBeGreaterThan(230);
		expect(left[1], "opaque at the first stop").toBeLessThan(40);
		// Red at 62% over white leaves 38% of green and blue.
		expect(middle[1]).toBeGreaterThan(70);
		expect(middle[1]).toBeLessThan(125);
		// Red at 25% over white leaves 75%.
		expect(right[1]).toBeGreaterThan(165);
		expect(right[1]).toBeLessThan(215);
		expectPixels(image, [[100, 150, WHITE, "nothing below the rectangle"]]);
	});

	it("starts from nothing with an opacity of 0", async () => {
		const doc = page();
		doc
			.rect(0, 0, 200, 100)
			.fill(
				doc
					.linearGradient(0, 0, 200, 0)
					.stop(0, "black", 0)
					.stop(1, "black", 1),
			);
		const image = await pixels(doc);
		expectPixels(image, [[2, 50, WHITE, "transparent at the first stop"]]);
		expect(image.at(197, 50)[0]).toBeLessThan(40);
		const middle = image.at(100, 50)[0];
		expect(middle).toBeGreaterThan(90);
		expect(middle).toBeLessThan(165);
	});

	it("fades a radial gradient's stops too", async () => {
		const doc = page();
		doc
			.rect(0, 0, 200, 200)
			.fill(
				doc
					.radialGradient(100, 100, 0, 100, 100, 100)
					.stop(0, "blue", 1)
					.stop(1, "blue", 0),
			);
		const image = await pixels(doc);
		expect(image.at(100, 100)[2]).toBeGreaterThan(230);
		expect(image.at(100, 100)[0]).toBeLessThan(40);
		expect(image.at(100, 195)[0], "transparent at the rim").toBeGreaterThan(
			215,
		);
	});
});

describe("vector render — path() commands", () => {
	it("c: a relative cubic", async () => {
		const doc = page();
		// From (20, 100) the handles at (20, 40) and (80, 40), ending at (80, 100).
		doc.path("M20 100 c 0 -60 60 -60 60 0 z").fill("black");
		expectPixels(await pixels(doc), [
			[50, 80, BLACK, "under the bump"],
			[50, 62, BLACK, "the bump's top is at y = 55"],
			[50, 50, WHITE, "above the bump"],
			[50, 110, WHITE, "below the chord"],
			[22, 60, WHITE, "outside the curve"],
		]);
	});

	it("s: reflects the previous handle", async () => {
		const doc = page();
		// The second curve's first handle is the reflection of (60, 60): (60, 140).
		doc.path("M20 100 C 20 60 60 60 60 100 s 40 40 40 0 z").fill("black");
		expectPixels(await pixels(doc), [
			[40, 85, BLACK, "the first bump"],
			[40, 60, WHITE, "above the first bump"],
			// Reflected: the second bump reaches y = 130 at x = 80; held at the
			// current point it would stop at 115.
			[80, 122, BLACK, "the second bump bulges down"],
			[80, 85, WHITE, "above the chord"],
			[40, 115, WHITE, "below the chord, before the second bump"],
		]);
	});

	it("q: a relative quadratic", async () => {
		const doc = page();
		// Handle at (60, 20), ending at (100, 100): the top is at y = 60.
		doc.path("M20 100 q 40 -80 80 0 z").fill("black");
		expectPixels(await pixels(doc), [
			[60, 80, BLACK, "under the arch"],
			[60, 65, BLACK, "the arch's top is at y = 60"],
			[60, 50, WHITE, "above the arch"],
			[60, 110, WHITE, "below the chord"],
		]);
	});

	it("T: an absolute smooth quadratic, reflecting the handle", async () => {
		const doc = page();
		// The second handle is (120, 160), the reflection of (40, 40) about (80, 100).
		doc.path("M20 100 Q 40 40 80 100 T 140 100 Z").fill("black");
		expectPixels(await pixels(doc), [
			[50, 85, BLACK, "the first arch"],
			[115, 115, BLACK, "the second arch bulges down"],
			[115, 85, WHITE, "above the chord there is no arch"],
			[50, 115, WHITE, "below the chord, before the second arch"],
		]);
	});

	it("A: an absolute arc, with its sweep", async () => {
		const doc = page();
		doc.path("M 20 100 A 40 40 0 0 1 100 100 Z").fill("black");
		doc.path("M 20 140 A 40 40 0 0 0 100 140 Z").fill("blue");
		expectPixels(await pixels(doc), [
			[60, 80, BLACK, "sweep 1 goes over the top"],
			[60, 65, BLACK],
			[60, 50, WHITE, "past the radius"],
			[60, 120, WHITE, "nothing below the first chord"],
			[60, 160, BLUE, "sweep 0 goes under"],
			[60, 135, WHITE, "nothing above the second chord"],
			[60, 190, WHITE, "past the radius"],
		]);
	});

	it("A: a large arc takes the long way round", async () => {
		// Radius 40 over a chord of 56.6: the small arc has its centre at
		// (100, 100), the large one at (140, 60).
		const large = page();
		large.path("M 100 60 A 40 40 0 1 1 140 100 Z").fill("black");
		expectPixels(await pixels(large), [
			[150, 40, BLACK, "far side of the large arc's circle"],
			[125, 75, BLACK, "next to the chord"],
			[114, 86, WHITE, "the cut-off segment"],
		]);
		const small = page();
		small.path("M 100 60 A 40 40 0 0 1 140 100 Z").fill("black");
		expectPixels(await pixels(small), [
			[150, 40, WHITE, "the small arc stays near the chord"],
			[125, 75, BLACK, "between the chord and the arc"],
			[114, 86, WHITE],
		]);
	});
});

describe("vector render — pattern", () => {
	/** A 20 x 20 red square, repeated every 40 x 30. */
	function squares(doc: PdfDocument) {
		return doc.pattern([0, 0, 20, 20], 40, 30, (tile) => {
			tile.rect(0, 0, 20, 20).fill("red");
		});
	}

	it("repeats its tile at the step", async () => {
		const doc = page();
		const pattern = squares(doc);
		doc.rect(0, 0, 200, 200).fill(pattern);
		expectPixels(await pixels(doc), [
			[10, 10, RED, "the first copy"],
			[50, 10, RED, "one x step along"],
			[130, 10, RED, "three x steps along"],
			[10, 40, RED, "one y step down"],
			[10, 130, RED, "four y steps down"],
			[90, 100, RED, "diagonally"],
			[30, 10, WHITE, "the gap between copies in x"],
			[10, 25, WHITE, "the gap between copies in y"],
			[70, 125, WHITE, "a gap in both"],
		]);
	});

	it("is painted in the user space it is used in", async () => {
		const doc = page();
		const pattern = squares(doc);
		doc.save().translate(100, 50).rect(0, 0, 100, 100).fill(pattern).restore();
		expectPixels(await pixels(doc), [
			[110, 60, RED, "the tile starts where the user space does"],
			[150, 60, RED, "one step along"],
			[130, 60, WHITE, "the gap"],
			[105, 55, RED],
			[10, 10, WHITE, "outside the shape"],
		]);
	});

	it("is painted uncoloured as pdfkit's [pattern, colour]", async () => {
		const doc = page();
		const pattern = doc.pattern([0, 0, 20, 20], 40, 30, (tile) => {
			// Two colours in the tile: used uncoloured, both take the one given.
			tile.rect(0, 0, 20, 10).fill("red");
			tile.rect(0, 10, 20, 10).fill("green");
		});
		doc.rect(0, 0, 200, 90).fill([pattern, "blue"]);
		doc
			.rect(0, 90, 200, 50)
			.fillColor([pattern, [0, 0, 255]])
			.fill();
		doc.rect(0, 150, 200, 50).fill(pattern);
		expect(() => doc.fillColor([pattern, "not a colour"])).toThrow(
			/is not a colour/,
		);
		expectPixels(await pixels(doc), [
			[10, 5, BLUE, "what was red"],
			[10, 15, BLUE, "what was green"],
			[50, 35, BLUE, "every copy"],
			[30, 5, WHITE, "the gap stays empty"],
			[10, 95, BLUE, "set with fillColor, as an RGB array"],
			[10, 155, RED, "alone, the tile keeps its colours"],
		]);
	});

	it("strokes with a pattern", async () => {
		const doc = page();
		const pattern = squares(doc);
		doc
			.lineWidth(20)
			.moveTo(0, 100)
			.lineTo(200, 100)
			.strokeColor(pattern)
			.stroke();
		const image = await pixels(doc);
		// The line covers y = 90..110: the squares' rows at 60..80 and 90..110
		// (the second row of copies is at 90, 20 high).
		expectPixels(image, [
			[10, 95, RED, "a copy under the stroke"],
			[50, 95, RED, "the next copy"],
			[30, 95, WHITE, "the gap"],
			[10, 80, WHITE, "off the stroke"],
		]);
	});

	it("reads its box from a corner other than the origin", async () => {
		const doc = page();
		const pattern = doc.pattern([10, 10, 30, 30], 40, 40, (tile) => {
			tile.rect(10, 10, 20, 20).fill("blue");
		});
		doc.rect(0, 0, 200, 200).fill(pattern);
		expectPixels(await pixels(doc), [
			[20, 20, BLUE, "the copy at its box"],
			[60, 20, BLUE, "one step along"],
			[20, 60, BLUE, "one step down"],
			[5, 5, WHITE, "before the box"],
			[35, 20, WHITE, "the gap after the box"],
		]);
	});

	it("clips what is drawn outside its box", async () => {
		const doc = page();
		const pattern = doc.pattern([0, 0, 10, 10], 20, 20, (tile) => {
			tile.rect(-20, -20, 80, 80).fill("blue");
		});
		doc.rect(0, 0, 200, 200).fill(pattern);
		expectPixels(await pixels(doc), [
			[5, 5, BLUE, "inside the box"],
			[25, 5, BLUE, "inside the next box"],
			[15, 5, WHITE, "the drawing runs on, the box does not"],
			[5, 15, WHITE, "the drawing runs on, the box does not"],
			[15, 15, WHITE],
		]);
	});

	it("overlaps its neighbours when the box is larger than the step", async () => {
		const doc = page();
		const pattern = doc.pattern([0, 0, 20, 20], 10, 40, (tile) => {
			tile.rect(0, 0, 20, 20).fill("red");
		});
		doc.rect(0, 0, 200, 200).fill(pattern);
		expectPixels(await pixels(doc), [
			[5, 10, RED],
			[95, 10, RED, "no gap along x: each copy runs into the next"],
			[195, 10, RED],
			[95, 30, WHITE, "the gap in y"],
			[95, 50, RED, "the next row"],
		]);
	});

	it("keeps the tile's own colours, strokes and curves", async () => {
		const doc = page();
		const pattern = doc.pattern([0, 0, 40, 40], 40, 40, (tile) => {
			tile.rect(0, 0, 40, 40).fill("yellow");
			tile.circle(20, 20, 10).fill("blue");
			tile.lineWidth(4).moveTo(0, 0).lineTo(40, 0).stroke("red");
		});
		doc.rect(0, 0, 200, 200).fill(pattern);
		expectPixels(await pixels(doc), [
			[20, 20, BLUE],
			[5, 20, [255, 255, 0]],
			[100, 100, BLUE, "on the third tile"],
			[45, 10, [255, 255, 0]],
			[100, 1, RED, "the stroke along the top edge"],
		]);
	});

	it("takes the fill opacity it is painted with", async () => {
		const doc = page();
		const pattern = squares(doc);
		doc.fillColor(pattern, 0.5).rect(0, 0, 200, 200).fill();
		const image = await pixels(doc);
		const [red, green, blue] = image.at(10, 10);
		expect(red).toBeGreaterThan(230);
		expect(green).toBeGreaterThan(100);
		expect(green).toBeLessThan(155);
		expect(blue).toBeGreaterThan(100);
		expectPixels(image, [[30, 10, WHITE]]);
	});

	it("leaves the document's graphics state as it was", async () => {
		const doc = page();
		doc.fillColor("green").lineWidth(9);
		doc.pattern([0, 0, 20, 20], 20, 20, (tile) => {
			// None of this is undone by the drawing: pattern() undoes it.
			tile.save().translate(500, 500).scale(3).fillColor("red");
			tile.rect(0, 0, 5, 5).fill();
		});
		doc.rect(100, 100, 20, 20).fill();
		expectPixels(await pixels(doc), [
			[110, 110, [0, 128, 0], "the fill colour is the document's"],
			[90, 90, WHITE, "no transform leaked out"],
		]);
		// The saved state is the document's own: an unmatched restore is refused.
		expect(() => page().restore()).toThrow();
	});

	it("starts from the default state, whatever the document had", async () => {
		const doc = page();
		doc.fillColor("green").translate(50, 50).scale(2);
		const pattern = doc.pattern([0, 0, 20, 20], 20, 20, (tile) => {
			tile.rect(0, 0, 20, 20).fill();
		});
		doc.fillColor(pattern).rect(0, 0, 50, 50).fill();
		// Black, not green: the tile began from the defaults.
		expectPixels(await pixels(doc), [[75, 75, BLACK]]);
	});

	it("is written as a coloured tiling pattern with the step as its size", async () => {
		const doc = new PdfDocument({
			size: [200, 200],
			margin: 0,
			compress: false,
		});
		const pattern = squares(doc);
		doc.rect(0, 0, 200, 200).fill(pattern);
		const chunks: Buffer[] = [];
		doc.on("data", (chunk: Buffer) => chunks.push(chunk));
		const done = new Promise<void>((resolve) => doc.on("end", () => resolve()));
		doc.end();
		await done;
		const read = readObjects(Buffer.concat(chunks));
		const patterns = [...read.objects.values()].filter(
			(object): object is PdfStream =>
				object instanceof PdfStream && object.dict.has("PatternType"),
		);
		expect(patterns).toHaveLength(1);
		const [tiling] = patterns;
		expect(tiling?.dict.raw("PatternType")).toBe(1);
		expect(tiling?.dict.raw("PaintType")).toBe(1);
		expect(tiling?.dict.raw("XStep")).toBe(40);
		expect(tiling?.dict.raw("YStep")).toBe(30);
		expect(read.numbers(tiling?.dict, "BBox")).toEqual([0, 0, 40, 30]);
		expect(tiling?.dict.raw("Filter")).toBeUndefined();
	});

	it("refuses what a tile cannot hold", async () => {
		const doc = page();
		const text = () =>
			doc.pattern([0, 0, 20, 20], 20, 20, (tile) => {
				tile.text("no text in a tile");
			});
		expect(text).toThrow();
		const pageBreak = () =>
			doc.pattern([0, 0, 20, 20], 20, 20, (tile) => {
				tile.addPage();
			});
		expect(pageBreak).toThrow();
		// The failures left the document usable and in its own state.
		doc.rect(10, 10, 50, 50).fill("red");
		expectPixels(await pixels(doc), [[30, 30, RED]]);
	});

	it("rethrows what the drawing throws, and keeps the document usable", async () => {
		const doc = page();
		expect(() =>
			doc.pattern([0, 0, 20, 20], 20, 20, (tile) => {
				tile.fillColor("blue").translate(100, 100);
				throw new Error("boom");
			}),
		).toThrow("boom");
		doc.rect(10, 10, 50, 50).fill();
		expectPixels(await pixels(doc), [[30, 30, BLACK]]);
	});

	it("refuses a path left unpainted, and keeps a path pending before it", async () => {
		expect(() =>
			page().pattern([0, 0, 20, 20], 20, 20, (tile) => {
				tile.rect(0, 0, 5, 5);
			}),
		).toThrow(errors.E_VELLUM_INVALID_OPTIONS);
		// A path being built before pattern() is kept, the tile builds its own.
		const doc = page();
		doc.rect(100, 100, 20, 20);
		doc.pattern([0, 0, 20, 20], 20, 20, (tile) => {
			tile.rect(0, 0, 5, 5).fill();
		});
		doc.fill("red");
		expectPixels(await pixels(doc), [[110, 110, RED, "the pending rectangle"]]);
	});

	it("refuses an empty box, a step of 0 or less, and a pattern within a pattern", () => {
		const draw = (tile: PdfDocument) => tile.rect(0, 0, 5, 5).fill();
		for (const [box, x, y] of [
			[[0, 0, 0, 10], 10, 10],
			[[0, 0, 10, 10], 0, 10],
			[[0, 0, 10, 10], 10, -1],
			[[0, 0, 10, 10], Number.NaN, 10],
			[[0, 0, 10_000, 10], 10, 10],
		] as const) {
			expect(() => page().pattern([...box], x, y, draw)).toThrow(
				errors.E_VELLUM_INVALID_OPTIONS,
			);
		}
		const doc = page();
		const inner = doc.pattern([0, 0, 10, 10], 10, 10, draw);
		expect(() =>
			doc.pattern([0, 0, 20, 20], 20, 20, (tile) => {
				tile.rect(0, 0, 5, 5).fill(inner);
			}),
		).toThrow(errors.E_VELLUM_INVALID_OPTIONS);
	});
});
