/**
 * The ```ts blocks of the PDF guide, run. Every block of every page under
 * `docs/{en,fr}/guides/digging-deeper/pdf/` is executed, so a block that drifts
 * from the API, or stops working, fails here instead of in a reader's project.
 *
 * Convention. A block is a fragment written for a reader, so it is run with
 * what the page leaves open:
 *
 * - `import { x } from '@c9up/vellum'` (and `.../services/main`, `#start/env.js`,
 *   `node:*`) binds the names from the modules the test maps them to.
 * - `export default defineConfig({...})` is the application's config file. The
 *   block boots a `Vellum` from it, as the provider does, and the rest of the
 *   block uses that service. Without one, `vellum` is a default `Vellum`.
 * - Names a block uses without declaring are a prelude, built here: `doc` (a
 *   fresh document per block), `pdf` (a four-page document), `signature` (a
 *   PNG), `logo`, `photo`, `fontPath`, `mandate` (a signed PDF), and a few
 *   others, listed in `freshScope` and `prepare`.
 * - `app.makePath(name)` resolves a file the application would hold, by file
 *   name, to the fixture standing in for it (see `APP_FILES`).
 * - A block the test cannot run is preceded, on the line above its fence, by
 *   `<!-- doc-test: skip: REASON -->`. The reason is required and says why.
 *   Skips are kept to what needs something the repo does not hold.
 *
 * The docs live in their own repository, next to `packages/`, and are not in
 * vellum's CI checkout: `vitest.config.ts` leaves this file out when `docs/`
 * is absent.
 */

import {
	createWriteStream,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as vellumModule from "../../src/index.js";
import * as servicesMain from "../../src/services/main.js";
import { clearVellum, setVellum } from "../../src/services/main.js";
import { encodePng } from "./png.js";

const here = dirname(fileURLToPath(import.meta.url));
const DOCS = resolve(here, "../../../../docs");
const PAGES = join("guides", "digging-deeper", "pdf");
const LANGS = ["en", "fr"] as const;
const present = LANGS.every((lang) => existsSync(join(DOCS, lang, PAGES)));

const FIXTURES = join(here, "../fixtures");
const FONT_DIR = join(here, "../../fonts");

/** Files the application would hold, by name, and the fixture each stands for. */
const APP_FILES = new Map<string, string>([
	// The docs name a font the repo does not ship; any TTF stands in for it.
	["Inter-Regular.ttf", join(FONT_DIR, "LiberationSerif-Regular.ttf")],
	// The docs name a trust anchor `.pem`; the fixture is the DER certificate.
	["authority.pem", join(FIXTURES, "authority.der")],
	["autorite.pem", join(FIXTURES, "authority.der")],
]);

const app = {
	makePath(relative: string): string {
		const file = APP_FILES.get(basename(relative));
		if (file === undefined) {
			throw new Error(`no stand-in for ${relative} in the doc examples`);
		}
		return file;
	},
};

/** Modules a block's `import` can name. `node:*` is imported for real. */
const MODULES = new Map<string, unknown>([
	["@c9up/vellum", vellumModule],
	["@c9up/vellum/services/main", servicesMain],
	// The application's env reader, with the one method the docs use.
	[
		"#start/env.js",
		{
			default: {
				get: (name: string, fallback: string) => process.env[name] ?? fallback,
			},
		},
	],
]);

async function importModule(specifier: string): Promise<unknown> {
	const known = MODULES.get(specifier);
	if (known !== undefined) return known;
	if (specifier.startsWith("node:")) return import(specifier);
	throw new Error(`the doc examples do not map the module ${specifier}`);
}

/** Boot a service from a config block, and make it the one the services answer. */
function boot(config: vellumModule.VellumConfig): vellumModule.Vellum {
	const service = new vellumModule.Vellum(config);
	setVellum(service);
	return service;
}

interface Block {
	page: string;
	index: number;
	line: number;
	source: string;
	skip: string | undefined;
}

const FENCE_OPEN = /^(\s*)```ts\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const SKIP_MARKER = /^<!--\s*doc-test:\s*skip:\s*(.+?)\s*-->$/;

/** The ```ts blocks of a page, in order, with the skip marker above each one. */
function extractBlocks(markdown: string): Array<Omit<Block, "page">> {
	const lines = markdown.split("\n");
	const blocks: Array<Omit<Block, "page">> = [];
	let index = 0;
	for (let i = 0; i < lines.length; i++) {
		const open = FENCE_OPEN.exec(lines[i] ?? "");
		if (!open) continue;
		const indent = open[1]?.length ?? 0;
		const body: string[] = [];
		let j = i + 1;
		while (j < lines.length && !FENCE_CLOSE.test(lines[j] ?? "")) {
			const line = lines[j] ?? "";
			body.push(
				line.startsWith(" ".repeat(indent)) ? line.slice(indent) : line,
			);
			j++;
		}
		const marker = SKIP_MARKER.exec((lines[i - 1] ?? "").trim());
		index++;
		blocks.push({
			index,
			line: i + 1,
			source: body.join("\n"),
			skip: marker?.[1],
		});
		i = j;
	}
	return blocks;
}

function pagesOf(
	lang: string,
): Array<{ page: string; blocks: Array<Omit<Block, "page">> }> {
	const dir = join(DOCS, lang, PAGES);
	return readdirSync(dir)
		.filter((file) => file.endsWith(".md"))
		.sort()
		.map((file) => ({
			page: file,
			blocks: extractBlocks(readFileSync(join(dir, file), "utf8")),
		}));
}

/** The import and export statements of a block become plain bindings. */
function compile(source: string): string {
	const file = ts.createSourceFile(
		"block.ts",
		source,
		ts.ScriptTarget.ES2022,
		true,
		ts.ScriptKind.TS,
	);
	const edits: Array<{ start: number; end: number; text: string }> = [];
	for (const statement of file.statements) {
		if (ts.isImportDeclaration(statement)) {
			edits.push({
				start: statement.getStart(file),
				end: statement.end,
				text: importBindings(statement),
			});
		} else if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
			edits.push({
				start: statement.getStart(file),
				end: statement.end,
				text: `const vellum = __boot(${statement.expression.getText(file)});`,
			});
		}
	}
	let text = source;
	for (const edit of edits.sort((a, b) => b.start - a.start)) {
		text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	}
	const output = ts.transpileModule(text, {
		compilerOptions: {
			target: ts.ScriptTarget.ES2022,
			module: ts.ModuleKind.ESNext,
		},
		reportDiagnostics: true,
	});
	if (output.diagnostics && output.diagnostics.length > 0) {
		const messages = output.diagnostics.map((d) =>
			ts.flattenDiagnosticMessageText(d.messageText, "\n"),
		);
		throw new SyntaxError(messages.join("\n"));
	}
	return output.outputText;
}

function importBindings(node: ts.ImportDeclaration): string {
	const specifier = JSON.stringify(
		(node.moduleSpecifier as ts.StringLiteral).text,
	);
	const clause = node.importClause;
	if (!clause) return `await __import(${specifier});`;
	if (clause.isTypeOnly) return "";
	const parts: string[] = [];
	if (clause.name) {
		parts.push(
			`const ${clause.name.text} = (await __import(${specifier})).default;`,
		);
	}
	const bindings = clause.namedBindings;
	if (bindings && ts.isNamespaceImport(bindings)) {
		parts.push(`const ${bindings.name.text} = await __import(${specifier});`);
	}
	if (bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0) {
		const names = bindings.elements.map((element) =>
			element.propertyName
				? `${element.propertyName.text}: ${element.name.text}`
				: element.name.text,
		);
		parts.push(`const { ${names.join(", ")} } = await __import(${specifier});`);
	}
	return parts.join("\n");
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
	...names: string[]
) => (...values: unknown[]) => Promise<unknown>;

/** Values built once: the sample documents every block can name. */
interface Shared {
	pdf: Buffer;
	contract: Buffer;
	annexe: Buffer;
	scan: Buffer;
	workOrder: Buffer;
	invoice: Buffer;
	mandate: Buffer;
	signature: Uint8Array;
	logo: Uint8Array;
	photo: Uint8Array;
	fontPath: string;
	directory: string;
}

let shared: Shared;

async function sample(pages: number): Promise<Buffer> {
	const doc = new vellumModule.PdfDocument();
	const bytes = vellumModule.toBytes(doc);
	for (let page = 1; page <= pages; page++) {
		if (page > 1) doc.addPage();
		doc.text(`Page ${page}`);
	}
	doc.end();
	return Buffer.from(await bytes);
}

async function prepare(): Promise<Shared> {
	const directory = mkdtempSync(join(tmpdir(), "vellum-doc-examples-"));
	return {
		// Four pages: `selectPages(pdf, [1, 3, 4])` needs them.
		pdf: await sample(4),
		contract: await sample(2),
		annexe: await sample(2),
		scan: await sample(2),
		workOrder: await sample(2),
		invoice: await sample(2),
		// Already signed (a checked-in fixture), so verification has a signature.
		mandate: readFileSync(join(FIXTURES, "signed.pdf")),
		signature: encodePng(40, 20, () => [0, 64, 133]),
		logo: encodePng(40, 20, (x) => (x < 20 ? [0, 64, 133] : [204, 229, 255])),
		photo: encodePng(60, 40, (x, y) => [x * 4, y * 6, 120]),
		fontPath: join(FONT_DIR, "LiberationSerif-Regular.ttf"),
		directory,
	};
}

/** A fresh scope per block: its own document and the default service. */
function freshScope(): Record<string, unknown> {
	return {
		PdfDocument: vellumModule.PdfDocument,
		toBytes: vellumModule.toBytes,
		Vellum: vellumModule.Vellum,
		defineConfig: vellumModule.defineConfig,
		vellum: new vellumModule.Vellum(),
		doc: new vellumModule.PdfDocument(),
		pdf: shared.pdf,
		// The English names and their French translations: a page names its
		// documents in one language or the other.
		contract: shared.contract,
		contrat: shared.contract,
		annexe: shared.annexe,
		scan: shared.scan,
		workOrder: shared.workOrder,
		bonDeTravail: shared.workOrder,
		invoice: shared.invoice,
		facture: shared.invoice,
		mandate: shared.mandate,
		mandat: shared.mandate,
		signature: shared.signature,
		logo: shared.logo,
		photo: shared.photo,
		fontPath: shared.fontPath,
		path: join(shared.directory, "devis.pdf"),
		createWriteStream,
		finished,
		readFileSync,
		app,
		reject: (reason: string) => {
			throw new Error(reason);
		},
		__import: importModule,
		__boot: boot,
	};
}

async function runBlock(source: string): Promise<void> {
	const scope = freshScope();
	setVellum(scope.vellum as vellumModule.Vellum);
	try {
		const run = new AsyncFunction(
			...Object.keys(scope),
			`{\n${compile(source)}\n}`,
		);
		await run(...Object.values(scope));
	} finally {
		clearVellum();
	}
}

const pages = present
	? Object.fromEntries(LANGS.map((lang) => [lang, pagesOf(lang)]))
	: undefined;

describe.skipIf(!present)("doc examples: the PDF guide's ts blocks run", () => {
	beforeAll(async () => {
		shared = await prepare();
	});

	afterAll(() => {
		if (shared) rmSync(shared.directory, { recursive: true, force: true });
	});

	for (const lang of LANGS) {
		describe(lang, () => {
			for (const { page, blocks } of pages?.[lang] ?? []) {
				// A page with no ts block has nothing to run.
				if (blocks.length === 0) continue;
				describe(page, () => {
					for (const block of blocks) {
						const name = `block ${block.index} (line ${block.line})`;
						if (block.skip !== undefined) {
							it.skip(`${name}: skipped, ${block.skip}`, () => {});
							continue;
						}
						it(name, async () => {
							await runBlock(block.source);
						});
					}
				});
			}
		});
	}

	it("en and fr have the same pages and the same blocks, skips included", () => {
		const shape = (lang: string) =>
			(pages?.[lang] ?? []).map(({ page, blocks }) => ({
				page,
				blocks: blocks.map((b) => (b.skip === undefined ? "run" : "skip")),
			}));
		expect(shape("fr")).toEqual(shape("en"));
	});
});
