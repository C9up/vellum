//! Preparing a document for signature, and putting the signature into it.
//!
//! A PDF signature covers a byte range **of the document it lives in**, which
//! makes the usual order impossible: the value cannot be computed and then
//! assembled, because assembling it would change what it covers. The document
//! is instead written with a hole where the value will go, the `/ByteRange`
//! records everything but the hole, and the value is later dropped into the
//! space reserved for it without moving a single other byte.
//!
//! That is also what makes a local key and a remote provider interchangeable:
//! whoever signs never sees the document, only the digest of it. The two
//! halves are deliberately separate functions with plain bytes between them,
//! so what happens in the middle — a key in a file, a call to a certified
//! provider — is not this module's business.
//!
//! The signature is written incrementally: the original bytes are preserved
//! untouched and a revision is appended. Rewriting the file would invalidate
//! any signature already on it, and destroy the very history a signature
//! exists to establish.

use std::collections::BTreeMap;

use lopdf::{dictionary, Dictionary, IncrementalDocument, Object, ObjectId};
use sha2::{Digest, Sha256};

/// What the signature says about itself.
#[derive(Debug, Clone, Default)]
pub struct SignatureOptions {
    /// Why the document was signed.
    pub reason: Option<String>,
    /// Where it was signed.
    pub location: Option<String>,
    /// How to reach the signatory.
    pub contact: Option<String>,
    /// Who signed, as it should be displayed.
    pub name: Option<String>,
    /// When, as an ISO 8601 instant. Omitted from the document when absent.
    pub signed_at: Option<String>,
    /// Bytes reserved for the signature value. A basic CMS needs a few
    /// thousand; one carrying a timestamp and revocation data needs more, and
    /// the room cannot be found later.
    pub capacity: usize,
}

/// The default reservation: comfortable for a timestamped signature, and
/// small enough not to matter next to the document.
pub const DEFAULT_CAPACITY: usize = 16384;

/// The smallest reservation accepted, in bytes.
///
/// It exists so a reservation can be told apart from any other hex string in
/// the document: nothing legitimate is a thousand zeros long. It is also far
/// below what any real signature needs.
const MINIMUM_CAPACITY: usize = 512;

/// A document waiting for its signature value.
#[derive(Debug, Clone)]
pub struct Prepared {
    /// The document, with the value reserved and empty. The `/ByteRange` is
    /// already final: dropping the value in changes no offset.
    pub document: Vec<u8>,
    /// What the signature has to be computed over.
    pub digest: [u8; 32],
}

/// What the signature fields this writes are called: `Signature1`, then
/// `Signature2` on a document already carrying the first, and so on. A form's
/// field names are unique (ISO 32000-2 §12.7.4), and a countersignature named
/// like the signature it follows would be reported under the same name.
const FIELD_PREFIX: &str = "Signature";

/// The first `SignatureN` name the document does not use yet.
fn free_field_name(document: &lopdf::Document) -> Result<String, String> {
    let taken: std::collections::HashSet<String> = crate::form::fields_of(document)?
        .into_iter()
        .map(|(_, field)| field.name)
        .collect();
    (1..)
        .map(|number| format!("{FIELD_PREFIX}{number}"))
        .find(|name| !taken.contains(name))
        .ok_or_else(|| "no signature field name is free".to_string())
}

/// Turn an ISO 8601 instant into the form a PDF date takes.
///
/// Only the shape is converted, not the instant: an input that is not a date
/// comes back unchanged rather than becoming a wrong one.
fn iso_to_pdf_date(iso: &str) -> String {
    let digits: String = iso
        .chars()
        .take_while(|character| *character != '+' && *character != 'Z')
        .filter(|character| character.is_ascii_digit())
        .collect();
    if digits.len() < 14 {
        return iso.to_string();
    }

    let zone = if iso.ends_with('Z') {
        "Z00'00'".to_string()
    } else {
        match iso.rfind(['+', '-']) {
            // The sign has to sit after the time, not inside the date.
            Some(at) if at > 10 => {
                let offset: String = iso[at..].chars().filter(|c| c.is_ascii_digit()).collect();
                if offset.len() >= 4 {
                    format!("{}{}'{}'", &iso[at..=at], &offset[..2], &offset[2..4])
                } else {
                    "Z00'00'".to_string()
                }
            }
            _ => "Z00'00'".to_string(),
        }
    };

    format!("D:{}{zone}", &digits[..14])
}

/// The `/AcroForm` dictionary of the document, created when it has none.
///
/// Returned by identifier, because both the caller and the catalog have to
/// point at the same one.
fn acro_form(incremental: &mut IncrementalDocument) -> Result<ObjectId, String> {
    let catalog_id = incremental
        .get_prev_documents()
        .trailer
        .get(b"Root")
        .and_then(|root| root.as_reference())
        .map_err(|error| format!("the document has no catalog: {error}"))?;

    incremental
        .opt_clone_object_to_new_document(catalog_id)
        .map_err(|error| format!("cannot take the catalog: {error}"))?;

    let existing = incremental
        .new_document
        .get_dictionary(catalog_id)
        .ok()
        .and_then(|catalog| catalog.get(b"AcroForm").ok().cloned());

    let form_id = match existing {
        Some(Object::Reference(id)) => {
            incremental
                .opt_clone_object_to_new_document(id)
                .map_err(|error| format!("cannot take the form: {error}"))?;
            id
        }
        // An inline form has to become an indirect one, since the revision
        // cannot rewrite the catalog's own bytes in place.
        Some(Object::Dictionary(dictionary)) => incremental.new_document.add_object(dictionary),
        _ => incremental.new_document.add_object(Dictionary::new()),
    };

    if let Ok(catalog) = incremental
        .new_document
        .get_object_mut(catalog_id)
        .and_then(|object| object.as_dict_mut())
    {
        catalog.set("AcroForm", Object::Reference(form_id));
    }

    Ok(form_id)
}

/// Write the signature field, its widget and its empty value.
fn add_signature_field(
    incremental: &mut IncrementalDocument,
    options: &SignatureOptions,
    capacity: usize,
    name: &str,
) -> Result<ObjectId, String> {
    let page_id = *incremental
        .get_prev_documents()
        .get_pages()
        .values()
        .next()
        .ok_or_else(|| "the document has no page".to_string())?;

    let mut signature = dictionary! {
        "Type" => "Sig",
        "Filter" => "Adobe.PPKLite",
        // The PAdES subfilter. A CMS detached signature, as ETSI EN 319 142
        // requires, rather than the older Adobe flavours.
        "SubFilter" => "ETSI.CAdES.detached",
        // Placeholder digits, wide enough that the real offsets always fit and
        // can be written over them without moving anything.
        "ByteRange" => vec![
            Object::Integer(0),
            Object::Integer(9_999_999_999),
            Object::Integer(9_999_999_999),
            Object::Integer(9_999_999_999),
        ],
        "Contents" => Object::String(vec![0; capacity], lopdf::StringFormat::Hexadecimal),
    };
    for (key, value) in [
        ("Reason", &options.reason),
        ("Location", &options.location),
        ("ContactInfo", &options.contact),
        ("Name", &options.name),
    ] {
        if let Some(value) = value {
            signature.set(key, Object::string_literal(value.as_str()));
        }
    }
    if let Some(signed_at) = &options.signed_at {
        signature.set("M", Object::string_literal(iso_to_pdf_date(signed_at)));
    }
    let signature_id = incremental.new_document.add_object(signature);

    // The field and its widget are one object, which is what an invisible
    // signature is: a zero-sized annotation carrying the value.
    let field_id = incremental.new_document.add_object(dictionary! {
        "Type" => "Annot",
        "Subtype" => "Widget",
        "FT" => "Sig",
        "T" => lopdf::text_string(name),
        "V" => Object::Reference(signature_id),
        "Rect" => vec![0.into(), 0.into(), 0.into(), 0.into()],
        // Printed, and its appearance locked.
        "F" => 132,
        "P" => Object::Reference(page_id),
    });

    // The page keeps whatever annotations it had; the widget joins them.
    incremental
        .opt_clone_object_to_new_document(page_id)
        .map_err(|error| format!("cannot take the page: {error}"))?;
    let existing = incremental
        .new_document
        .get_dictionary(page_id)
        .ok()
        .and_then(|page| page.get(b"Annots").ok().cloned());
    let mut annotations = match existing {
        Some(Object::Array(items)) => items,
        Some(Object::Reference(id)) => incremental
            .get_prev_documents()
            .get_object(id)
            .and_then(|object| object.as_array())
            .cloned()
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    annotations.push(Object::Reference(field_id));
    if let Ok(page) = incremental
        .new_document
        .get_object_mut(page_id)
        .and_then(|object| object.as_dict_mut())
    {
        page.set("Annots", Object::Array(annotations));
    }

    let form_id = acro_form(incremental)?;
    let existing = incremental
        .new_document
        .get_dictionary(form_id)
        .ok()
        .and_then(|form| form.get(b"Fields").ok().cloned());
    let mut fields = match existing {
        Some(Object::Array(items)) => items,
        Some(Object::Reference(id)) => incremental
            .get_prev_documents()
            .get_object(id)
            .and_then(|object| object.as_array())
            .cloned()
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    fields.push(Object::Reference(field_id));
    if let Ok(form) = incremental
        .new_document
        .get_object_mut(form_id)
        .and_then(|object| object.as_dict_mut())
    {
        form.set("Fields", Object::Array(fields));
        // Signatures exist and one of them is unsigned.
        form.set("SigFlags", 3);
    }

    Ok(signature_id)
}

/// The bytes of the indirect object `id`, header excluded, from where the
/// writer says it put it to where the next object it wrote starts.
///
/// Never found by searching for `id 0 obj`: the revision also re-writes the
/// page and the form of the document being signed, and their strings are the
/// document author's, free to spell that header, a byte range and a run of
/// zeros.
fn object_span(
    document: &[u8],
    offsets: &BTreeMap<ObjectId, usize>,
    id: ObjectId,
) -> Option<(usize, usize)> {
    let start = *offsets.get(&id)?;
    let header = format!("{} {} obj", id.0, id.1);
    if !document.get(start..)?.starts_with(header.as_bytes()) {
        return None;
    }
    let end = offsets
        .values()
        .copied()
        .filter(|&offset| offset > start)
        .min()
        .unwrap_or(document.len());
    Some((start + header.len(), end))
}

/// Find the span the signature value was reserved in, brackets included.
fn reserved_span(document: &[u8], capacity: usize) -> Option<(usize, usize)> {
    let mut needle = Vec::with_capacity(capacity * 2 + 2);
    needle.push(b'<');
    needle.extend(std::iter::repeat_n(b'0', capacity * 2));
    needle.push(b'>');

    let at = document
        .windows(needle.len())
        .position(|window| window == needle)?;
    Some((at, at + needle.len()))
}

/// Every run of zeros in angle brackets long enough to be a reservation.
fn zero_runs(document: &[u8]) -> Vec<(usize, usize)> {
    let mut runs = Vec::new();
    let mut from = 0;
    while let Some(offset) = document[from..].iter().position(|byte| *byte == b'<') {
        let open = from + offset;
        let zeros = document[open + 1..]
            .iter()
            .take_while(|byte| **byte == b'0')
            .count();
        let close = open + 1 + zeros;
        if zeros >= MINIMUM_CAPACITY * 2 && document.get(close) == Some(&b'>') {
            runs.push((open, close + 1));
            from = close + 1;
        } else {
            from = open + 1;
        }
    }
    runs
}

/// Find the reservation `prepare` made: the run of zeros that a byte range
/// in the document leaves out exactly, `[0 start end rest]` as `prepare`
/// writes it, reaching the end of the file.
///
/// A run of zeros alone could be anybody's: a document may already hold one,
/// an empty signature from another tool or one planted there, and the value
/// written into it would sign nothing. More than one candidate is refused
/// rather than guessed between.
fn reserved_run(document: &[u8]) -> Result<(usize, usize), String> {
    let mut found = zero_runs(document).into_iter().filter(|&(start, end)| {
        let range = format!("[0 {start} {end} {}", document.len() - end);
        document
            .windows(range.len())
            .any(|window| window == range.as_bytes())
    });
    match (found.next(), found.next()) {
        (Some(run), None) => Ok(run),
        (None, _) => Err("this document has no reserved signature space".to_string()),
        (Some(_), Some(_)) => {
            Err("this document has more than one reserved signature space".to_string())
        }
    }
}

/// Find the `/ByteRange` array, so the placeholder can be written over.
fn byte_range_span(document: &[u8]) -> Option<(usize, usize)> {
    let key = b"/ByteRange";
    let at = document.windows(key.len()).position(|w| w == key)?;
    let open = at + document[at..].iter().position(|byte| *byte == b'[')?;
    let close = open + document[open..].iter().position(|byte| *byte == b']')?;
    Some((open, close + 1))
}

/// Write a document with room for a signature, and say what has to be signed.
///
/// The document that comes back is complete and valid; it simply carries an
/// empty signature. Nothing else about it moves when the value arrives.
pub fn prepare(pdf: &[u8], options: &SignatureOptions) -> Result<Prepared, String> {
    let capacity = match options.capacity {
        0 => DEFAULT_CAPACITY,
        asked if asked < MINIMUM_CAPACITY => {
            return Err(format!(
            "a signature needs at least {MINIMUM_CAPACITY} bytes reserved, {asked} were asked for"
        ))
        }
        asked => asked,
    };

    let previous = crate::parse::parse(pdf)?;
    let name = free_field_name(&previous)?;
    let version = previous.version.clone();
    let mut incremental = IncrementalDocument::create_from(pdf.to_vec(), previous);
    // The appended revision carries a header of its own, which lopdf writes
    // from the new document's version — 1.4 by default. It is only a comment
    // and a reader ignores it, but a revision announcing a version older than
    // the document it extends is misleading to anyone reading the bytes.
    incremental.new_document.version = version;

    let signature_id = add_signature_field(&mut incremental, options, capacity, &name)?;

    let (mut document, offsets) = crate::write::save_incremental(&mut incremental)?;

    // Both are looked for in the signature dictionary just written, at the
    // offset the writer put it: the first `/ByteRange` of a signed document
    // is its previous signature's, and the page re-written beside the
    // dictionary may hold strings spelling one. The dictionary writes them
    // before any string the caller supplied, so text in a /Reason cannot be
    // taken for them either.
    let (body, body_end) = object_span(&document, &offsets, signature_id)
        .ok_or_else(|| "the signature dictionary was not written as expected".to_string())?;
    let dictionary = &document[body..body_end];
    let (hole_start, hole_end) = reserved_span(dictionary, capacity)
        .map(|(start, end)| (body + start, body + end))
        .ok_or_else(|| "the reserved signature space was not written as expected".to_string())?;
    let (range_start, range_end) = byte_range_span(dictionary)
        .map(|(start, end)| (body + start, body + end))
        .ok_or_else(|| "the byte range was not written as expected".to_string())?;
    if range_end > hole_start {
        return Err("the byte range was not written as expected".to_string());
    }

    // Everything but the hole, which is exactly what the signature covers.
    let tail = document.len() - hole_end;
    let written = format!("[0 {hole_start} {hole_end} {tail}");
    let room = range_end - range_start;
    if written.len() + 1 > room {
        return Err("the byte range does not fit its placeholder".to_string());
    }
    let mut replacement = written.into_bytes();
    replacement.resize(room - 1, b' ');
    replacement.push(b']');
    document[range_start..range_end].copy_from_slice(&replacement);

    let mut hasher = Sha256::new();
    hasher.update(&document[..hole_start]);
    hasher.update(&document[hole_end..]);

    Ok(Prepared {
        document,
        digest: hasher.finalize().into(),
    })
}

/// Put the signature value into the space `prepare` reserved for it.
///
/// Nothing else in the document is touched, which is the point: the bytes the
/// digest was taken over are the same bytes afterwards.
pub fn embed_signature(prepared: &[u8], value: &[u8]) -> Result<Vec<u8>, String> {
    // The reservation's size is not passed in; it is read back from the
    // document, as the run of zeros between the brackets.
    let (hole_start, hole_end) = reserved_run(prepared)?;

    let room = hole_end - hole_start - 2;
    if value.len() * 2 > room {
        return Err(format!(
            "the signature needs {} bytes of hex and only {room} were reserved — \
             prepare the document with a larger capacity",
            value.len() * 2
        ));
    }

    let mut signed = prepared.to_vec();
    let mut hex = Vec::with_capacity(room);
    for byte in value {
        hex.extend_from_slice(format!("{byte:02X}").as_bytes());
    }
    // The rest stays zero: the reservation keeps its length whatever the
    // signature's, because every offset in the document depends on it.
    hex.resize(room, b'0');
    signed[hole_start + 1..hole_end - 1].copy_from_slice(&hex);
    Ok(signed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{create_blank, form_fields, inspect};

    const A4: (f32, f32) = (595.28, 841.89);

    fn blank() -> Vec<u8> {
        create_blank(&[A4]).unwrap()
    }

    fn options() -> SignatureOptions {
        SignatureOptions {
            reason: Some("Mandat de prevoyance".to_string()),
            location: Some("Lausanne".to_string()),
            name: Some("Amelie Durand".to_string()),
            signed_at: Some("2026-09-04T14:30:00Z".to_string()),
            ..Default::default()
        }
    }

    /// Read the four numbers back out of the document.
    fn byte_range(document: &[u8]) -> Vec<usize> {
        let (start, end) = byte_range_span(document).expect("a byte range");
        String::from_utf8_lossy(&document[start + 1..end - 1])
            .split_whitespace()
            .map(|number| number.parse().expect("a number"))
            .collect()
    }

    /// The whole correctness of a signature rests on these four numbers: they
    /// have to cover every byte of the document except the reserved space,
    /// exactly, or the signature verifies against something that is not the
    /// document.
    #[test]
    fn the_byte_range_covers_everything_but_the_hole() {
        let prepared = prepare(&blank(), &options()).expect("preparing should succeed");
        let range = byte_range(&prepared.document);
        let (hole_start, hole_end) =
            reserved_run(&prepared.document).expect("the reservation is there");

        assert_eq!(range.len(), 4);
        assert_eq!(range[0], 0, "the first stretch starts at the beginning");
        assert_eq!(range[1], hole_start, "and stops where the hole opens");
        assert_eq!(range[2], hole_end, "the second resumes after it");
        assert_eq!(
            range[1] + range[3] + (hole_end - hole_start),
            prepared.document.len(),
            "and together they account for every byte of the file"
        );
        assert_eq!(
            range[2] + range[3],
            prepared.document.len(),
            "the second stretch runs to the end"
        );
    }

    /// The digest has to be over the covered ranges and nothing else. Computed
    /// here independently of the code that produced it.
    #[test]
    fn the_digest_is_over_what_the_byte_range_says() {
        let prepared = prepare(&blank(), &options()).expect("preparing should succeed");
        let range = byte_range(&prepared.document);

        let mut expected = Sha256::new();
        expected.update(&prepared.document[range[0]..range[0] + range[1]]);
        expected.update(&prepared.document[range[2]..range[2] + range[3]]);
        let expected: [u8; 32] = expected.finalize().into();

        assert_eq!(prepared.digest, expected);
    }

    /// The reason the two halves are separate: putting the value in must not
    /// disturb a single byte the digest was taken over.
    #[test]
    fn embedding_the_value_changes_nothing_else() {
        let prepared = prepare(&blank(), &options()).expect("preparing should succeed");
        let signed = embed_signature(&prepared.document, &[0xAB; 200]).expect("embedding");

        assert_eq!(
            signed.len(),
            prepared.document.len(),
            "the file cannot change length"
        );

        let range = byte_range(&signed);
        let mut after = Sha256::new();
        after.update(&signed[range[0]..range[0] + range[1]]);
        after.update(&signed[range[2]..range[2] + range[3]]);
        let after: [u8; 32] = after.finalize().into();

        assert_eq!(
            after, prepared.digest,
            "what was signed is still what the document holds"
        );
    }

    #[test]
    fn the_value_lands_where_it_was_reserved() {
        let prepared = prepare(&blank(), &options()).expect("preparing should succeed");
        let signed = embed_signature(&prepared.document, &[0x30, 0x82, 0x01]).expect("embedding");

        let (hole_start, hole_end) = reserved_run(&prepared.document).expect("a reservation");
        assert_eq!(
            &signed[hole_start + 1..hole_start + 7],
            b"308201",
            "the value goes in as hex, at the front of the space"
        );
        assert!(
            signed[hole_start + 7..hole_end - 1]
                .iter()
                .all(|byte| *byte == b'0'),
            "and the rest of the reservation stays as it was"
        );
    }

    /// The original bytes are preserved, not rewritten. Rewriting them would
    /// invalidate any signature already on the document and destroy the very
    /// history a signature exists to establish.
    #[test]
    fn the_document_it_signs_is_left_untouched() {
        let source = blank();
        let prepared = prepare(&source, &options()).expect("preparing should succeed");

        assert_eq!(
            &prepared.document[..source.len()],
            &source[..],
            "the previous revision has to survive byte for byte"
        );
        assert!(prepared.document.len() > source.len(), "and be added to");
    }

    /// A signature is a form field, so the document has to come back with one
    /// — and still be a document a reader can open.
    #[test]
    fn the_result_is_a_document_with_a_signature_field() {
        let prepared = prepare(&blank(), &options()).expect("preparing should succeed");
        let signed = embed_signature(&prepared.document, &[0xAB; 200]).expect("embedding");

        assert_eq!(inspect(&signed).expect("it parses").page_count, 1);
        let fields = form_fields(&signed).expect("it has a form");
        assert_eq!(fields.len(), 1);
        assert_eq!(fields[0].name, "Signature1");
        assert_eq!(fields[0].kind.as_str(), "signature");
    }

    /// Signing a document that already has a form adds to it rather than
    /// replacing it — a mandate is signed once its fields are filled.
    #[test]
    fn a_document_that_already_has_a_form_keeps_it() {
        let filled = crate::fill_form(
            &crate::fill::tests::form_document(),
            &[crate::FieldValue {
                name: "fullName".to_string(),
                value: "Amelie Durand".to_string(),
            }],
        )
        .expect("filling should succeed");
        let before = form_fields(&filled).expect("it has a form").len();

        let prepared = prepare(&filled, &options()).expect("preparing should succeed");
        let signed = embed_signature(&prepared.document, &[0xAB; 200]).expect("embedding");

        let after = form_fields(&signed).expect("it still has a form");
        assert_eq!(after.len(), before + 1, "the fields are kept and one added");
        assert!(after.iter().any(|field| field.name == "Signature1"));
    }

    #[test]
    fn refuses_a_signature_larger_than_the_space_reserved() {
        let prepared = prepare(&blank(), &options()).expect("preparing should succeed");
        let error = embed_signature(&prepared.document, &[0xAB; DEFAULT_CAPACITY + 1])
            .expect_err("it does not fit");
        assert!(error.contains("larger capacity"), "got {error:?}");
    }

    #[test]
    fn refuses_a_reservation_too_small_to_find_again() {
        let error = prepare(
            &blank(),
            &SignatureOptions {
                capacity: 8,
                ..Default::default()
            },
        )
        .expect_err("eight bytes is not a signature");
        assert!(error.contains("at least"), "got {error:?}");
    }

    /// The appended revision must not announce a version older than the
    /// document it extends.
    #[test]
    fn the_revision_keeps_the_document_version() {
        let source = blank();
        let before = inspect(&source).expect("it parses").version;
        let prepared = prepare(&source, &options()).expect("preparing should succeed");

        assert_eq!(
            inspect(&prepared.document).expect("it parses").version,
            before
        );
        // lopdf 0.46 stopped writing a second file header into an incremental
        // update (ISO 32000-1, 7.5.6): the version is the document's own, and
        // a second `%PDF-` would make the revision look like another file.
        let revision = String::from_utf8_lossy(&prepared.document[source.len()..]).to_string();
        assert!(
            !revision.contains("%PDF-"),
            "the revision should not carry a file header, got {:?}",
            &revision[..40.min(revision.len())]
        );
    }

    #[test]
    fn writes_the_date_in_the_form_a_pdf_takes() {
        assert_eq!(
            iso_to_pdf_date("2026-09-04T14:30:00Z"),
            "D:20260904143000Z00'00'"
        );
        assert_eq!(
            iso_to_pdf_date("2026-09-04T14:30:00+02:00"),
            "D:20260904143000+02'00'"
        );
        // Not a date: kept as it came rather than turned into a wrong one.
        assert_eq!(iso_to_pdf_date("yesterday"), "yesterday");
    }

    /// Sign `pdf` the way an application would: prepare, sign, embed.
    fn signed(pdf: &[u8]) -> Vec<u8> {
        let prepared = prepare(pdf, &options()).expect("preparing should succeed");
        let (key, certificate) = crate::cms::tests::key_and_certificate();
        let value = crate::sign_cms(
            &prepared.digest,
            &key,
            std::slice::from_ref(&certificate),
            "2026-09-04T14:30:00Z",
        )
        .expect("signing should succeed");
        embed_signature(&prepared.document, &value).expect("embedding should succeed")
    }

    /// Countersigning is what the incremental revision is for. The second
    /// signature is written into its own dictionary, under its own name, and
    /// the first is left exactly as it was: still matching what it signed,
    /// with the second revision reported as added after it.
    #[test]
    fn signing_a_signed_document_leaves_the_first_signature_intact() {
        let once = signed(&blank());
        let twice = signed(&once);
        assert_eq!(
            &twice[..once.len()],
            &once[..],
            "the first revision is kept"
        );

        let reports =
            crate::verify_signatures(&twice, &crate::TrustOptions::default()).expect("it reads");
        assert_eq!(reports.len(), 2);
        let names: Vec<&str> = reports.iter().map(|report| report.field.as_str()).collect();
        assert_eq!(names, ["Signature1", "Signature2"]);
        for report in &reports {
            assert!(
                report.digest_matches && report.signature_verifies,
                "{}: {:?}",
                report.field,
                report.problems
            );
        }
        let latest = &reports[1];
        assert!(latest.covers_whole_document, "{:?}", latest.problems);
        let first = &reports[0];
        assert!(!first.covers_whole_document);
        assert!(
            first
                .problems
                .iter()
                .any(|problem| problem.contains("added after this signature")),
            "{:?}",
            first.problems
        );
    }

    /// A document already holding a long run of zeros in brackets: the value
    /// goes into the space this signature reserved, not into that one.
    /// A document of the given object bodies, numbered from 1, with a
    /// classic cross-reference table.
    fn raw_pdf(bodies: &[String]) -> Vec<u8> {
        let mut pdf = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (index, body) in bodies.iter().enumerate() {
            offsets.push(pdf.len());
            pdf.extend_from_slice(format!("{} 0 obj\n{body}\nendobj\n", index + 1).as_bytes());
        }
        let xref_at = pdf.len();
        let size = bodies.len() + 1;
        pdf.extend_from_slice(format!("xref\n0 {size}\n0000000000 65535 f \n").as_bytes());
        for offset in offsets {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!("trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n")
                .as_bytes(),
        );
        pdf
    }

    #[test]
    fn a_run_of_zeros_already_in_the_document_is_not_taken_for_the_reservation() {
        let decoy = format!("<< /Junk <{}> >>", "0".repeat(4096));
        let pdf = raw_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>".to_string(),
            decoy,
        ]);

        let document = signed(&pdf);
        let reports =
            crate::verify_signatures(&document, &crate::TrustOptions::default()).expect("it reads");
        let report = &reports[0];
        assert!(
            report.covers_whole_document && report.digest_matches && report.signature_verifies,
            "{:?}",
            report.problems
        );
        assert!(
            document
                .windows(4098)
                .any(|window| window == format!("<{}>", "0".repeat(4096)).as_bytes()),
            "the decoy is untouched"
        );
    }

    /// The revision re-writes the page to add the widget, and the page's
    /// strings are the document author's. One spelling the header of the
    /// dictionary about to be written, a byte range and a reservation must
    /// not receive the signature: the dictionary is found where the writer
    /// put it, not by its header.
    #[test]
    fn a_page_string_spelling_the_signature_dictionary_does_not_take_the_signature() {
        // Objects 1-3 exist, so the signature dictionary will be object 4.
        let planted = format!(
            "\n4 0 obj\n<< /ByteRange [0 9999999999 9999999999 9999999999] /Contents <{}> >>",
            "0".repeat(DEFAULT_CAPACITY * 2)
        );
        let pdf = raw_pdf(&[
            "<< /Type /Catalog /Pages 2 0 R >>".to_string(),
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_string(),
            format!("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Note ({planted}) >>"),
        ]);

        let document = signed(&pdf);
        let reports =
            crate::verify_signatures(&document, &crate::TrustOptions::default()).expect("it reads");
        assert_eq!(reports.len(), 1);
        let report = &reports[0];
        assert!(
            report.covers_whole_document && report.digest_matches && report.signature_verifies,
            "{:?}",
            report.problems
        );
        let text = String::from_utf8_lossy(&document);
        assert!(
            text.contains("[0 9999999999 9999999999 9999999999]"),
            "the page's string is left as its author wrote it"
        );
    }
}
