import { describe, expect, it } from "vitest";
import {
	errors,
	PdfDocument,
	type Permissions,
	toBytes,
	Vellum,
} from "../../src/index.js";
import {
	PdfDict,
	type PdfObjects,
	PdfStream,
	readObjects,
} from "./pdfObjects.js";

const vellum = new Vellum();

async function bytesOf(doc: PdfDocument): Promise<Buffer> {
	const done = toBytes(doc);
	doc.end();
	return Buffer.from(await done);
}

/** A contact form with every kind of field pdfkit makes. */
function form(): PdfDocument {
	const doc = new PdfDocument({ size: "A5" });
	doc.initForm();
	doc.text("Nom", 40, 40);
	const client = doc.formField("client");
	doc.formText("nom", 40, 60, 200, 22, {
		parent: client,
		value: "Atelier Dubois",
		borderColor: "black",
		required: true,
	});
	doc.formText("remarques", 40, 90, 200, 50, { multiline: true, fontSize: 9 });
	doc.formCheckbox("accord", 40, 150, 14, 14, { value: "Yes" });
	doc.formRadioButton("livraison", 40, 175, 14, 14);
	doc.formCombo("devise", 40, 200, 80, 20, {
		select: ["CHF", "EUR"],
		value: "CHF",
	});
	doc.formList("options", 40, 230, 120, 40, {
		select: ["Pose", "Livraison", "Garantie"],
	});
	doc.formText("montant", 40, 280, 120, 20, {
		align: "right",
		format: {
			type: "number",
			nDec: 2,
			sepComma: true,
			currency: "CHF ",
			currencyPrepend: true,
		},
	});
	doc.formPushButton("envoyer", 40, 310, 80, 24, {
		label: "Envoyer",
		backgroundColor: "#dddddd",
	});
	return doc;
}

describe("PdfDocument — forms", () => {
	it("writes fields that read back, show their value, and fill", async () => {
		const pdf = await bytesOf(form());
		const fields = await vellum.formFields(pdf);
		const byName = new Map(fields.map((field) => [field.name, field]));
		for (const name of [
			"client.nom",
			"remarques",
			"accord",
			"livraison",
			"devise",
			"options",
			"montant",
			"envoyer",
		]) {
			expect(byName.has(name), name).toBe(true);
		}
		expect(byName.get("client.nom")?.value).toBe("Atelier Dubois");
		expect(byName.get("client.nom")?.required).toBe(true);
		expect(byName.get("remarques")?.multiline).toBe(true);
		expect(byName.get("devise")?.options).toEqual(["CHF", "EUR"]);
		const text = await vellum.extractText(pdf);
		expect(text).toContain("Atelier Dubois");
		expect(text).toContain("Envoyer");

		const filled = await vellum.fillForm(pdf, { remarques: "Livrer le matin" });
		expect(await vellum.extractText(filled)).toContain("Livrer le matin");
		expect(pdf.includes(Buffer.from("AFNumber_Keystroke(2,0,"))).toBe(true);
	});

	it("needs initForm first, and refuses a format that would carry script", () => {
		expect(() => new PdfDocument().formText("x", 0, 0, 10, 10)).toThrow(
			expect.objectContaining({ code: "E_VELLUM_NO_FORM" }),
		);
		const doc = new PdfDocument().initForm();
		expect(() =>
			doc.formText("date", 0, 0, 10, 10, {
				format: { type: "date", param: 'dd"); app.alert(1); ("' },
			}),
		).toThrow(errors.E_VELLUM_INVALID_OPTIONS);
		expect(() => doc.formText("a.b", 0, 0, 10, 10)).toThrow(
			errors.E_VELLUM_INVALID_OPTIONS,
		);
	});
});

/** The widgets of a document, by field name. */
function widgets(objects: PdfObjects) {
	return new Map(
		objects
			.ofType("Widget")
			.map((widget) => [objects.text(widget, "T") ?? "", widget]),
	);
}

describe("PdfDocument — appearances and defaults", () => {
	it("writes a defaultValue as the field's /DV, apart from its value", async () => {
		const doc = new PdfDocument({ compress: false });
		doc.initForm();
		doc.formText("ville", 40, 40, 120, 20, {
			value: "Lausanne",
			defaultValue: "Genève",
		});
		doc.formText("pays", 40, 70, 120, 20, { defaultValue: "Suisse" });
		doc.formText("libre", 40, 100, 120, 20);
		const objects = readObjects(await bytesOf(doc));
		const byName = widgets(objects);
		expect(objects.text(byName.get("ville"), "DV")).toBe("Genève");
		expect(objects.text(byName.get("ville"), "V")).toBe("Lausanne");
		expect(objects.text(byName.get("pays"), "DV")).toBe("Suisse");
		expect(byName.get("pays")?.has("V")).toBe(false);
		expect(byName.get("libre")?.has("DV")).toBe(false);
	});

	it("gives every kind of field an appearance, and leaves NeedAppearances out", async () => {
		const doc = new PdfDocument({ compress: false });
		doc.initForm();
		doc.formText("texte", 40, 40, 120, 20, { value: "Dubois" });
		doc.formText("vide", 40, 70, 120, 20);
		doc.formPushButton("bouton", 40, 100, 80, 24, { label: "Envoyer" });
		doc.formCombo("combo", 40, 130, 80, 20, {
			select: ["CHF", "EUR"],
			value: "CHF",
		});
		doc.formList("liste", 40, 160, 80, 40, { select: ["Pose", "Garantie"] });
		doc.formCheckbox("coche", 40, 210, 14, 14, { value: "Yes" });
		doc.formCheckbox("decoche", 40, 230, 14, 14);
		doc.formRadioButton("radio", 40, 250, 14, 14, { value: "Yes" });
		doc.formRadioButton("radio2", 40, 270, 14, 14);
		const objects = readObjects(await bytesOf(doc));
		const byName = widgets(objects);
		expect([...byName.keys()].sort()).toEqual(
			[
				"texte",
				"vide",
				"bouton",
				"combo",
				"liste",
				"coche",
				"decoche",
				"radio",
				"radio2",
			].sort(),
		);
		for (const name of ["texte", "vide", "bouton", "combo", "liste"]) {
			const normal = objects.get(objects.get(byName.get(name), "AP"), "N");
			expect(normal, `${name} /AP /N`).toBeInstanceOf(PdfStream);
		}
		for (const name of ["coche", "decoche", "radio", "radio2"]) {
			const states = objects.get(objects.get(byName.get(name), "AP"), "N");
			for (const state of ["Yes", "Off"])
				expect(
					objects.get(states, state),
					`${name} /AP /N /${state}`,
				).toBeInstanceOf(PdfStream);
		}
		expect(objects.name(byName.get("coche"), "AS")).toBe("Yes");
		expect(objects.name(byName.get("decoche"), "AS")).toBe("Off");
		expect(objects.name(byName.get("radio"), "AS")).toBe("Yes");
		expect(objects.name(byName.get("radio2"), "AS")).toBe("Off");
		const acroForm = objects.dict(objects.catalog, "AcroForm");
		expect(acroForm.has("NeedAppearances")).toBe(false);
	});

	it("draws a checked checkbox differently from an unchecked one", async () => {
		const page = async (value?: string) => {
			const doc = new PdfDocument({ size: [100, 60] });
			doc.initForm();
			doc.formCheckbox("accord", 30, 20, 30, 30, { value });
			return vellum.render(await bytesOf(doc));
		};
		const checked = await page("Yes");
		const unchecked = await page();
		expect(checked.equals(unchecked)).toBe(false);
		expect((await page("Yes")).equals(checked), "rendering is stable").toBe(
			true,
		);
	});
});

/** The /Encrypt dictionary, which a reader reads even in an encrypted file. */
function encryptionOf(objects: PdfObjects): PdfDict {
	const trailer = objects.trailers.at(-1);
	const encrypt = objects.resolve(trailer?.raw("Encrypt"));
	if (!(encrypt instanceof PdfDict)) throw new Error("no /Encrypt");
	return encrypt;
}

describe("PdfDocument — encryption", () => {
	it("encrypts with AES-256, under the permissions given", async () => {
		const doc = new PdfDocument({
			userPassword: "lecture",
			ownerPassword: "proprietaire",
			permissions: { printing: "highResolution", copying: true },
		});
		doc.text("Confidentiel");
		const pdf = await bytesOf(doc);
		expect((await vellum.inspect(pdf)).encrypted).toBe(true);
		expect(pdf.includes(Buffer.from("/AESV3"))).toBe(true);
		expect(pdf.includes(Buffer.from("Confidentiel"))).toBe(false);
	});

	it("opens without a password when only the owner's is set, as pdfkit does", async () => {
		// The usual "anyone may read, nobody may print" setup: the owner
		// password guards the permissions, and the user password stays empty.
		const doc = new PdfDocument({
			ownerPassword: "proprietaire",
			permissions: { copying: false },
		});
		doc.text("Lisible par tous");
		const pdf = await bytesOf(doc);
		expect((await vellum.inspect(pdf)).encrypted).toBe(true);
		expect(await vellum.extractText(pdf)).toContain("Lisible par tous");
		expect((await vellum.render(pdf)).subarray(1, 4).toString("latin1")).toBe(
			"PNG",
		);
	});

	it("writes the standard security handler of PDF 2.0: V 5, R 6, AES-256", async () => {
		const doc = new PdfDocument({
			compress: false,
			userPassword: "lecture",
			ownerPassword: "proprietaire",
		});
		doc.text("Confidentiel");
		const objects = readObjects(await bytesOf(doc));
		const encrypt = encryptionOf(objects);
		expect(encrypt.raw("Filter")).toMatchObject({ name: "Standard" });
		expect(encrypt.raw("V")).toBe(5);
		expect(encrypt.raw("R")).toBe(6);
		const filter = objects.dict(objects.dict(encrypt, "CF"), "StdCF");
		expect(objects.name(filter, "CFM")).toBe("AESV3");
		expect(objects.name(encrypt, "StmF")).toBe("StdCF");
		expect(objects.name(encrypt, "StrF")).toBe("StdCF");
	});

	it("grants only the permissions given, and refuses the others", async () => {
		const permissionsOf = async (permissions?: Permissions) => {
			const doc = new PdfDocument({
				compress: false,
				ownerPassword: "proprietaire",
				permissions,
			});
			doc.text("Permissions");
			const p = encryptionOf(readObjects(await bytesOf(doc))).raw("P");
			expect(typeof p).toBe("number");
			// /P is a signed 32-bit integer: bit n (from 1) is `1 << (n - 1)`.
			const granted = new Set<number>();
			for (const bit of [3, 4, 5, 6, 9, 10, 11, 12])
				if (((p as number) & (1 << (bit - 1))) !== 0) granted.add(bit);
			return [...granted];
		};
		// 3 print, 4 modify, 5 copy, 6 annotate, 9 fill forms, 10 accessibility,
		// 11 assemble, 12 print in high quality.
		expect(await permissionsOf()).toEqual([]);
		expect(await permissionsOf({})).toEqual([]);
		expect(await permissionsOf({ printing: "lowResolution" })).toEqual([3]);
		expect(
			await permissionsOf({ printing: "highResolution", copying: true }),
		).toEqual([3, 5, 12]);
		expect(
			await permissionsOf({
				modifying: true,
				annotating: true,
				fillingForms: true,
				contentAccessibility: true,
				documentAssembly: true,
			}),
		).toEqual([4, 6, 9, 10, 11]);
	});

	it("writes no encryption when permissions come without a password, as pdfkit does", async () => {
		const doc = new PdfDocument({
			compress: false,
			permissions: { printing: "lowResolution" },
		});
		doc.text("Sans mot de passe");
		const pdf = await bytesOf(doc);
		const objects = readObjects(pdf);
		expect(objects.trailers.some((trailer) => trailer.has("Encrypt"))).toBe(
			false,
		);
		expect((await vellum.inspect(pdf)).encrypted).toBe(false);
		expect(await vellum.extractText(pdf)).toContain("Sans mot de passe");
	});

	it("asks for the password when the user's is set", async () => {
		for (const passwords of [
			{ userPassword: "lecture" },
			{ userPassword: "lecture", ownerPassword: "proprietaire" },
		]) {
			const doc = new PdfDocument(passwords);
			doc.text("Confidentiel");
			const pdf = await bytesOf(doc);
			await expect(vellum.render(pdf)).rejects.toThrow(/PasswordProtected/);
		}
	});

	it("refuses encryption in PDF/A, which forbids it", () => {
		const doc = new PdfDocument({ subset: "PDF/A-2b", userPassword: "x" });
		expect(() => doc.end()).toThrow(
			expect.objectContaining({ code: "E_VELLUM_VALIDATION" }),
		);
	});
});
