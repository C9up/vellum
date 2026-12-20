/**
 * Reads back the objects of a PDF that vellum wrote with `compress: false`,
 * so that a test asserts on what a reader would see (an annotation's /Rect,
 * an outline's /Count, a destination's arguments) instead of searching the
 * bytes for a substring that a longer name or another object also contains.
 *
 * It scans every `N G obj … endobj` in file order, a later one replacing an
 * earlier one, as an incremental update would. Object streams and
 * cross-reference streams are not unpacked: vellum does not write them when
 * compression is off, and a test that meets one fails on the missing object.
 */
import { inflateSync } from "node:zlib";

export class PdfName {
	constructor(readonly name: string) {}
}

export class PdfRef {
	constructor(
		readonly num: number,
		readonly gen: number,
	) {}
}

/** A string's bytes, latin1-decoded in `text` (or UTF-16 when it has a BOM). */
export class PdfString {
	constructor(readonly bytes: Buffer) {}
	get text(): string {
		if (this.bytes[0] === 0xfe && this.bytes[1] === 0xff) {
			const swapped = Buffer.from(this.bytes.subarray(2));
			swapped.swap16();
			return swapped.toString("utf16le");
		}
		return this.bytes.toString("latin1");
	}
}

export class PdfDict {
	constructor(readonly entries: Map<string, PdfValue>) {}
	has(key: string): boolean {
		return this.entries.has(key);
	}
	/** The raw value, a reference left as it is. */
	raw(key: string): PdfValue | undefined {
		return this.entries.get(key);
	}
}

export class PdfStream {
	constructor(
		readonly dict: PdfDict,
		readonly raw: Buffer,
	) {}
	/** The data, inflated when the stream is Flate-encoded. */
	get data(): Buffer {
		const filter = this.dict.raw("Filter");
		const flate =
			(filter instanceof PdfName && filter.name === "FlateDecode") ||
			(Array.isArray(filter) &&
				filter.length === 1 &&
				filter[0] instanceof PdfName &&
				filter[0].name === "FlateDecode");
		return flate ? inflateSync(this.raw) : this.raw;
	}
}

export type PdfValue =
	| number
	| boolean
	| null
	| PdfName
	| PdfString
	| PdfRef
	| PdfDict
	| PdfStream
	| PdfValue[];

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITERS = new Set([
	0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25,
]);

class Parser {
	constructor(
		private readonly bytes: Buffer,
		public at: number,
	) {}

	private skip(): void {
		while (this.at < this.bytes.length) {
			const byte = this.bytes[this.at] as number;
			if (WHITESPACE.has(byte)) this.at++;
			else if (byte === 0x25) {
				while (
					this.at < this.bytes.length &&
					this.bytes[this.at] !== 0x0a &&
					this.bytes[this.at] !== 0x0d
				)
					this.at++;
			} else break;
		}
	}

	private regular(): string {
		const start = this.at;
		while (this.at < this.bytes.length) {
			const byte = this.bytes[this.at] as number;
			if (WHITESPACE.has(byte) || DELIMITERS.has(byte)) break;
			this.at++;
		}
		return this.bytes.toString("latin1", start, this.at);
	}

	private peekKeyword(): string {
		const save = this.at;
		this.skip();
		const word = this.regular();
		this.at = save;
		return word;
	}

	value(): PdfValue {
		this.skip();
		const byte = this.bytes[this.at];
		if (byte === undefined) throw new Error("unexpected end of PDF");
		if (byte === 0x2f) {
			this.at++;
			return new PdfName(
				this.regular().replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) =>
					String.fromCharCode(Number.parseInt(hex, 16)),
				),
			);
		}
		if (byte === 0x28) return this.literal();
		if (byte === 0x3c) {
			if (this.bytes[this.at + 1] === 0x3c) return this.dict();
			return this.hex();
		}
		if (byte === 0x5b) {
			this.at++;
			const items: PdfValue[] = [];
			for (;;) {
				this.skip();
				if (this.bytes[this.at] === 0x5d) {
					this.at++;
					return items;
				}
				items.push(this.value());
			}
		}
		const word = this.regular();
		if (word === "true") return true;
		if (word === "false") return false;
		if (word === "null") return null;
		const number = Number(word);
		if (word === "" || Number.isNaN(number))
			throw new Error(`unexpected token "${word}" at ${this.at}`);
		if (/^\d+$/.test(word)) {
			const save = this.at;
			this.skip();
			const gen = this.regular();
			if (/^\d+$/.test(gen)) {
				this.skip();
				if (this.regular() === "R") return new PdfRef(number, Number(gen));
			}
			this.at = save;
		}
		return number;
	}

	private dict(): PdfDict {
		this.at += 2;
		const entries = new Map<string, PdfValue>();
		for (;;) {
			this.skip();
			if (this.bytes[this.at] === 0x3e && this.bytes[this.at + 1] === 0x3e) {
				this.at += 2;
				return new PdfDict(entries);
			}
			const key = this.value();
			if (!(key instanceof PdfName))
				throw new Error(`dictionary key is not a name at ${this.at}`);
			entries.set(key.name, this.value());
		}
	}

	private literal(): PdfString {
		this.at++;
		const out: number[] = [];
		let depth = 1;
		const escapes: Record<string, number> = {
			n: 0x0a,
			r: 0x0d,
			t: 0x09,
			b: 0x08,
			f: 0x0c,
		};
		while (this.at < this.bytes.length) {
			const byte = this.bytes[this.at++] as number;
			if (byte === 0x5c) {
				const next = this.bytes[this.at++] as number;
				const char = String.fromCharCode(next);
				if (char in escapes) out.push(escapes[char] as number);
				else if (next >= 0x30 && next <= 0x37) {
					let octal = char;
					while (
						octal.length < 3 &&
						(this.bytes[this.at] as number) >= 0x30 &&
						(this.bytes[this.at] as number) <= 0x37
					)
						octal += String.fromCharCode(this.bytes[this.at++] as number);
					out.push(Number.parseInt(octal, 8) & 0xff);
				} else if (next === 0x0d) {
					if (this.bytes[this.at] === 0x0a) this.at++;
				} else if (next !== 0x0a) out.push(next);
			} else if (byte === 0x28) {
				depth++;
				out.push(byte);
			} else if (byte === 0x29) {
				if (--depth === 0) return new PdfString(Buffer.from(out));
				out.push(byte);
			} else out.push(byte);
		}
		throw new Error("unterminated string");
	}

	private hex(): PdfString {
		const end = this.bytes.indexOf(0x3e, this.at);
		let digits = this.bytes
			.toString("latin1", this.at + 1, end)
			.replace(/\s/g, "");
		if (digits.length % 2) digits += "0";
		this.at = end + 1;
		return new PdfString(Buffer.from(digits, "hex"));
	}

	/** After an object's value: its stream data, when `stream` follows. */
	streamAfter(dict: PdfDict): PdfStream | undefined {
		if (this.peekKeyword() !== "stream") return undefined;
		this.skip();
		this.at += "stream".length;
		if (this.bytes[this.at] === 0x0d) this.at++;
		if (this.bytes[this.at] === 0x0a) this.at++;
		const length = dict.raw("Length");
		let end =
			typeof length === "number"
				? this.at + length
				: this.bytes.indexOf("endstream", this.at, "latin1");
		const data = this.bytes.subarray(this.at, end);
		end = this.bytes.indexOf("endstream", end, "latin1");
		this.at = end + "endstream".length;
		return new PdfStream(dict, Buffer.from(data));
	}
}

export class PdfObjects {
	readonly objects = new Map<number, PdfValue>();
	readonly trailers: PdfDict[] = [];

	constructor(readonly bytes: Buffer) {
		const header = /(\d+)\s+(\d+)\s+obj\b/g;
		const text = bytes.toString("latin1");
		let match = header.exec(text);
		while (match) {
			const parser = new Parser(bytes, match.index + match[0].length);
			const value = parser.value();
			const stream =
				value instanceof PdfDict ? parser.streamAfter(value) : undefined;
			this.objects.set(Number(match[1]), stream ?? value);
			header.lastIndex = parser.at;
			match = header.exec(text);
		}
		const trailer = /trailer\s*<</g;
		let found = trailer.exec(text);
		while (found) {
			const parser = new Parser(bytes, found.index + "trailer".length);
			this.trailers.push(parser.value() as PdfDict);
			found = trailer.exec(text);
		}
	}

	/** The value itself, references followed. */
	resolve(value: PdfValue | undefined): PdfValue | undefined {
		let current = value;
		for (let hops = 0; current instanceof PdfRef; hops++) {
			if (hops > 32) throw new Error("reference loop");
			current = this.objects.get(current.num);
		}
		return current;
	}

	/** `dict[key]`, references followed; a stream's dictionary stands for it. */
	get(from: PdfValue | undefined, key: string): PdfValue | undefined {
		const holder = this.resolve(from);
		const dict = holder instanceof PdfStream ? holder.dict : holder;
		if (!(dict instanceof PdfDict)) return undefined;
		return this.resolve(dict.raw(key));
	}

	dict(from: PdfValue | undefined, key: string): PdfDict {
		const value = this.get(from, key);
		if (value instanceof PdfStream) return value.dict;
		if (!(value instanceof PdfDict))
			throw new Error(`/${key} is not a dictionary`);
		return value;
	}

	name(from: PdfValue | undefined, key: string): string | undefined {
		const value = this.get(from, key);
		return value instanceof PdfName ? value.name : undefined;
	}

	text(from: PdfValue | undefined, key: string): string | undefined {
		const value = this.get(from, key);
		return value instanceof PdfString ? value.text : undefined;
	}

	numbers(from: PdfValue | undefined, key: string): number[] | undefined {
		const value = this.get(from, key);
		if (!Array.isArray(value)) return undefined;
		return value.map((item) => this.resolve(item) as number);
	}

	/** The trailer's /Root, or the object typed /Catalog. */
	get catalog(): PdfDict {
		for (const trailer of [...this.trailers].reverse()) {
			const root = this.resolve(trailer.raw("Root"));
			if (root instanceof PdfDict) return root;
		}
		for (const value of this.objects.values())
			if (value instanceof PdfDict && this.name(value, "Type") === "Catalog")
				return value;
		throw new Error("no catalog");
	}

	/** The pages in order, walking the page tree from the catalog. */
	get pages(): PdfDict[] {
		const out: PdfDict[] = [];
		const walk = (node: PdfValue | undefined): void => {
			const dict = this.resolve(node);
			if (!(dict instanceof PdfDict)) return;
			if (this.name(dict, "Type") === "Page") out.push(dict);
			else
				for (const kid of (this.get(dict, "Kids") as PdfValue[]) ?? [])
					walk(kid);
		};
		walk(this.catalog.raw("Pages"));
		return out;
	}

	/** Every dictionary (stream dictionaries included) whose /Type or /Subtype is `name`. */
	ofType(name: string): PdfDict[] {
		const out: PdfDict[] = [];
		for (const value of this.objects.values()) {
			const dict = value instanceof PdfStream ? value.dict : value;
			if (!(dict instanceof PdfDict)) continue;
			if (
				this.name(dict, "Type") === name ||
				this.name(dict, "Subtype") === name
			)
				out.push(dict);
		}
		return out;
	}

	/** A name tree (/Dests, /EmbeddedFiles…) flattened to its leaves. */
	nameTree(root: PdfValue | undefined): Map<string, PdfValue> {
		const out = new Map<string, PdfValue>();
		const walk = (node: PdfValue | undefined): void => {
			const names = this.get(node, "Names");
			if (Array.isArray(names))
				for (let i = 0; i + 1 < names.length; i += 2) {
					const key = this.resolve(names[i]);
					if (key instanceof PdfString)
						out.set(key.text, this.resolve(names[i + 1]) ?? null);
				}
			for (const kid of (this.get(node, "Kids") as PdfValue[]) ?? []) walk(kid);
		};
		walk(root);
		return out;
	}

	/** The index (from 0) of the page a reference points to, or -1. */
	pageIndex(ref: PdfValue | undefined): number {
		const target = this.resolve(ref);
		return this.pages.indexOf(target as PdfDict);
	}
}

export function readObjects(pdf: Buffer): PdfObjects {
	return new PdfObjects(pdf);
}
