//! Fonts a document draws with: loaded once, measured, shaped, embedded.
//!
//! A font file is input like any other upload, so it is bounded before it is
//! parsed and refused unless every parser the document relies on accepts it:
//! rustybuzz measures and shapes, krilla embeds. A file one of them rejects
//! would otherwise fail later, at a point where nothing says which font did.

use std::collections::VecDeque;
use std::hash::{BuildHasher, Hash, Hasher, RandomState};
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use rustybuzz::ttf_parser::name_id;
use rustybuzz::{Direction, Face, Feature, Script, ShapePlan, UnicodeBuffer};
use self_cell::self_cell;

use super::standard::StandardFace;
use super::ComposeError;
use crate::stamp_text::win_ansi;

/// Larger than any font a document has a use for: a full CJK family is about
/// 20 MiB.
pub const MAX_FONT_BYTES: usize = 64 * 1024 * 1024;

/// What sits above and below the baseline, in thousandths of an em.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Vertical {
    pub ascender: f32,
    pub descender: f32,
    pub line_gap: f32,
    pub cap_height: f32,
    pub x_height: f32,
}

/// A glyph as shaping placed it, in thousandths of an em.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Shaped {
    pub glyph: u32,
    /// Byte offset, in the shaped text, of the cluster the glyph belongs to.
    pub cluster: usize,
    pub advance: f32,
    pub x_offset: f32,
    pub y_offset: f32,
}

self_cell! {
    /// The parsed face beside the bytes it borrows from.
    struct ParsedFont {
        owner: Arc<Vec<u8>>,
        #[covariant]
        dependent: Face,
    }
}

/// How many shaping plans a font keeps: a document uses a handful, one per
/// script, direction and set of features.
const KEPT_PLANS: usize = 16;

/// What a shaping plan depends on, besides the face. The language is not in
/// it: nothing here sets one.
#[derive(PartialEq)]
struct PlanKey {
    direction: Direction,
    /// `None` for text that belongs to no script: digits, punctuation.
    script: Option<Script>,
    features: Vec<Feature>,
}

pub struct LoadedFont {
    /// Parsed once: reading the layout tables costs more than shaping a word.
    parsed: ParsedFont,
    /// The plans already prepared, oldest first.
    plans: Mutex<VecDeque<(PlanKey, Arc<ShapePlan>)>>,
    index: u32,
    pub krilla: krilla::text::Font,
    pub vertical: Vertical,
    /// The name the file gives itself, to tell two loads of one font apart.
    pub postscript_name: Option<String>,
    /// The standard font the file stands in for, laid out with its metrics.
    standard: Option<&'static StandardFace>,
}

fn invalid(reason: impl Into<String>) -> ComposeError {
    ComposeError::new("INVALID_FONT", reason)
}

/// A collection's header must fit the file before a parser walks it: the
/// face count is read from the file, and a count of four billion is not a
/// loop to run (nor an offset table to read past the end of the data).
fn check_collection(data: &[u8]) -> Result<(), ComposeError> {
    if !data.starts_with(b"ttcf") {
        return Ok(());
    }
    let word = |at: usize| {
        data.get(at..at + 4)
            .map(|bytes| u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize)
    };
    let count = word(8).ok_or_else(|| invalid("the font collection is cut short"))?;
    let table_end = count
        .checked_mul(4)
        .and_then(|bytes| bytes.checked_add(12))
        .filter(|&end| end <= data.len());
    if count == 0 || table_end.is_none() {
        return Err(invalid(
            "the font collection declares more faces than its header holds",
        ));
    }
    Ok(())
}

/// How many fonts the process remembers as verified: more than a document
/// set uses, few enough that the list costs nothing to scan.
const VERIFIED_FONTS: usize = 64;

/// The fonts whose every glyph has been subset once, by a keyed hash of their
/// bytes and face: the key is random per process, so no file can be made to
/// pass for one that was verified.
static VERIFIED: LazyLock<(RandomState, Mutex<VecDeque<u64>>)> =
    LazyLock::new(|| (RandomState::new(), Mutex::new(VecDeque::new())));

fn verified_key(data: &[u8], index: u32) -> u64 {
    let mut hasher = VERIFIED.0.build_hasher();
    data.hash(&mut hasher);
    index.hash(&mut hasher);
    hasher.finish()
}

fn is_verified(key: u64) -> bool {
    let verified = VERIFIED.1.lock().unwrap_or_else(PoisonError::into_inner);
    verified.contains(&key)
}

fn remember_verified(key: u64) {
    let mut verified = VERIFIED.1.lock().unwrap_or_else(PoisonError::into_inner);
    if verified.len() == VERIFIED_FONTS {
        verified.pop_front();
    }
    verified.push_back(key);
}

/// The face of a collection whose PostScript name is `family`.
fn face_named(data: &[u8], family: &str) -> Result<u32, ComposeError> {
    let count = rustybuzz::ttf_parser::fonts_in_collection(data).unwrap_or(1);
    (0..count)
        .find(|&index| {
            Face::from_slice(data, index)
                .and_then(|face| postscript_name(&face))
                .is_some_and(|name| name == family)
        })
        .ok_or_else(|| invalid(format!("the font file has no face named {family:?}")))
}

fn postscript_name(face: &Face) -> Option<String> {
    face.names()
        .into_iter()
        .filter(|name| name.name_id == name_id::POST_SCRIPT_NAME)
        .find_map(|name| name.to_string())
}

impl LoadedFont {
    /// `family` picks a face of a collection (TTC) by PostScript name, as
    /// it does for pdfkit; a single font ignores it. `standard` replaces the
    /// metrics with a standard face's.
    pub fn load(
        bytes: Vec<u8>,
        family: Option<&str>,
        standard: Option<&'static StandardFace>,
    ) -> Result<Self, ComposeError> {
        if bytes.len() > MAX_FONT_BYTES {
            return Err(invalid(format!(
                "a font file of {} bytes is over the limit of {MAX_FONT_BYTES}",
                bytes.len()
            )));
        }
        check_collection(&bytes)?;
        let index = match (family, rustybuzz::ttf_parser::fonts_in_collection(&bytes)) {
            (Some(family), Some(_)) => face_named(&bytes, family)?,
            _ => 0,
        };
        let face = Face::from_slice(&bytes, index)
            .ok_or_else(|| invalid("the file is not a font this engine can read"))?;
        let units = face.units_per_em() as f32;
        if units <= 0.0 {
            return Err(invalid("the font declares no units per em"));
        }
        let scale = 1000.0 / units;
        // Read as fontkit reads them, from `hhea`, so a supplied font lines
        // up exactly where it does with pdfkit.
        let hhea = face.tables().hhea;
        let vertical = match standard {
            Some(standard) => Vertical {
                ascender: standard.ascender,
                descender: standard.descender,
                line_gap: standard.line_gap(),
                cap_height: standard.cap_height,
                x_height: standard.x_height,
            },
            None => Vertical {
                ascender: f32::from(hhea.ascender) * scale,
                descender: f32::from(hhea.descender) * scale,
                line_gap: f32::from(hhea.line_gap) * scale,
                cap_height: face
                    .capital_height()
                    .map_or(f32::from(hhea.ascender), f32::from)
                    * scale,
                x_height: face.x_height().map_or(0.0, f32::from) * scale,
            },
        };
        let tables = face.tables();
        let outlines = tables.glyf.is_some() || tables.cff.is_some() || tables.cff2.is_some();
        if !outlines || tables.hmtx.is_none() || tables.cmap.is_none() {
            return Err(invalid(
                "the font lacks the outline, metric or character tables a document needs",
            ));
        }
        // The table directory can point past the end of the file and still
        // parse. Subsetting reads the glyphs themselves, as krilla will when
        // the document is written: a font that fails here would fail there.
        // Every glyph is tried, not a sample: which ones a document draws is
        // its own choice, and a damaged outline fails only when it is drawn.
        // That costs about a second on a full CJK font, so a font that passed
        // is remembered: a server loads the same few fonts for every document.
        let key = verified_key(&bytes, index);
        if !is_verified(key) {
            let mut probe = subsetter::GlyphRemapper::new();
            for glyph in 0..face.number_of_glyphs() {
                probe.remap(glyph);
            }
            subsetter::subset(&bytes, index, &probe)
                .map_err(|error| invalid(format!("the font cannot be subset: {error:?}")))?;
            remember_verified(key);
        }
        let postscript_name = postscript_name(&face);
        drop(face);

        let data = Arc::new(bytes);
        let krilla = krilla::text::Font::new(data.clone().into(), index)
            .ok_or_else(|| invalid("the font cannot be embedded"))?;
        let parsed = ParsedFont::try_new(data, |data| {
            Face::from_slice(data, index).ok_or_else(|| invalid("the font cannot be read"))
        })?;
        Ok(Self {
            parsed,
            plans: Mutex::new(VecDeque::new()),
            index,
            krilla,
            vertical,
            postscript_name,
            standard,
        })
    }

    /// Whether the font stands in for a standard one, which pdfkit measures
    /// and draws a whole string at a time rather than word by word.
    pub fn is_standard(&self) -> bool {
        self.standard.is_some()
    }

    fn face(&self) -> &Face<'_> {
        self.parsed.borrow_dependent()
    }

    /// The plan for text of this direction and script, prepared at its first
    /// use.
    fn plan(
        &self,
        direction: Direction,
        script: Option<Script>,
        features: &[Feature],
    ) -> Arc<ShapePlan> {
        let mut plans = self.plans.lock().unwrap_or_else(PoisonError::into_inner);
        let kept = plans.iter().find(|(key, _)| {
            key.direction == direction && key.script == script && key.features == features
        });
        if let Some((_, plan)) = kept {
            return Arc::clone(plan);
        }
        let plan = Arc::new(ShapePlan::new(
            self.face(),
            direction,
            script,
            None,
            features,
        ));
        if plans.len() == KEPT_PLANS {
            plans.pop_front();
        }
        let key = PlanKey {
            direction,
            script,
            features: features.to_vec(),
        };
        plans.push_back((key, Arc::clone(&plan)));
        plan
    }

    pub fn line_height(&self, size: f32, include_gap: bool) -> f32 {
        let gap = if include_gap {
            self.vertical.line_gap
        } else {
            0.0
        };
        (self.vertical.ascender + gap - self.vertical.descender) / 1000.0 * size
    }

    /// Shape one run of text in one direction.
    pub fn shape(
        &self,
        text: &str,
        features: &[Feature],
        rtl: bool,
    ) -> Result<Vec<Shaped>, ComposeError> {
        if text.is_empty() {
            return Ok(Vec::new());
        }
        let face = self.face();
        if let Some(standard) = self.standard.filter(|_| !rtl) {
            if let Some(shaped) = standard_layout(face, standard, text) {
                return Ok(shaped);
            }
        }
        let scale = 1000.0 / face.units_per_em() as f32;
        let mut buffer = UnicodeBuffer::new();
        buffer.push_str(text);
        buffer.guess_segment_properties();
        let direction = if rtl {
            Direction::RightToLeft
        } else {
            Direction::LeftToRight
        };
        buffer.set_direction(direction);
        let script = Some(buffer.script()).filter(|&script| script != rustybuzz::script::UNKNOWN);
        let plan = self.plan(direction, script, features);
        let shaped = rustybuzz::shape_with_plan(face, &plan, buffer);
        Ok(shaped
            .glyph_infos()
            .iter()
            .zip(shaped.glyph_positions())
            .map(|(info, position)| Shaped {
                glyph: info.glyph_id,
                cluster: info.cluster as usize,
                advance: position.x_advance as f32 * scale,
                x_offset: position.x_offset as f32 * scale,
                y_offset: position.y_offset as f32 * scale,
            })
            .collect())
    }

    /// The advance of `text`, in points at `size`.
    pub fn width(&self, text: &str, size: f32, features: &[Feature]) -> Result<f32, ComposeError> {
        let rtl = text.chars().any(is_strong_rtl);
        let advance: f32 = self
            .shape(text, features, rtl)?
            .iter()
            .map(|glyph| glyph.advance)
            .sum();
        Ok(advance / 1000.0 * size)
    }

    /// The file's bytes, as an SVG's text needs them.
    pub(crate) fn bytes(&self) -> &[u8] {
        self.parsed.borrow_owner()
    }

    /// Same file, same face: loading it again would embed it twice.
    pub fn is_same(&self, other: &LoadedFont) -> bool {
        self.index == other.index
            && (Arc::ptr_eq(self.parsed.borrow_owner(), other.parsed.borrow_owner())
                || self.bytes() == other.bytes())
    }
}

/// pdfkit's layout of a standard font: one glyph per character, each as wide
/// as the AFM says plus the pair it makes with the next, features ignored.
/// `None` when a character has no WinAnsi byte: pdfkit cannot draw it, and
/// the stand-in shapes the text instead.
fn standard_layout(face: &Face, standard: &StandardFace, text: &str) -> Option<Vec<Shaped>> {
    const SOFT_HYPHEN: u8 = 0xAD;
    let bytes = text.chars().map(win_ansi).collect::<Option<Vec<u8>>>()?;
    let glyph = |character: char| {
        face.glyph_index(character)
            .map_or(0, |glyph| u32::from(glyph.0))
    };
    Some(
        text.char_indices()
            .zip(&bytes)
            .enumerate()
            .map(|(index, ((cluster, character), &byte))| {
                // Invisible unless the line breaks there, as shaping leaves it.
                let (glyph, advance) = if byte == SOFT_HYPHEN {
                    (glyph(' '), 0.0)
                } else {
                    let next = bytes
                        .get(index + 1)
                        .copied()
                        .filter(|&next| next != SOFT_HYPHEN);
                    (glyph(character), standard.advance(byte, next))
                };
                Shaped {
                    glyph,
                    cluster,
                    advance,
                    x_offset: 0.0,
                    y_offset: 0.0,
                }
            })
            .collect(),
    )
}

/// Hebrew, Arabic and the scripts around them, which run right to left.
pub fn is_strong_rtl(character: char) -> bool {
    matches!(
        unicode_bidi::bidi_class(character),
        unicode_bidi::BidiClass::R | unicode_bidi::BidiClass::AL
    )
}

/// OpenType feature tags, as pdfkit takes them: each one switched on.
pub fn parse_features(tags: &[String]) -> Result<Vec<Feature>, ComposeError> {
    tags.iter()
        .map(|tag| {
            if tag.len() != 4 || !tag.bytes().all(|byte| byte.is_ascii_graphic()) {
                return Err(ComposeError::new(
                    "INVALID_OPTIONS",
                    format!("{tag:?} is not an OpenType feature tag"),
                ));
            }
            Ok(Feature::new(
                rustybuzz::ttf_parser::Tag::from_bytes_lossy(tag.as_bytes()),
                1,
                ..,
            ))
        })
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::compose::standard::standard;

    /// What `shape` gave before the face and the plans were kept: both built
    /// for the one call.
    fn shaped_afresh(
        font: &LoadedFont,
        text: &str,
        features: &[Feature],
        rtl: bool,
    ) -> Vec<Shaped> {
        let face = Face::from_slice(font.bytes(), font.index).unwrap();
        let scale = 1000.0 / face.units_per_em() as f32;
        let mut buffer = UnicodeBuffer::new();
        buffer.push_str(text);
        buffer.guess_segment_properties();
        buffer.set_direction(if rtl {
            Direction::RightToLeft
        } else {
            Direction::LeftToRight
        });
        let shaped = rustybuzz::shape(&face, features, buffer);
        shaped
            .glyph_infos()
            .iter()
            .zip(shaped.glyph_positions())
            .map(|(info, position)| Shaped {
                glyph: info.glyph_id,
                cluster: info.cluster as usize,
                advance: position.x_advance as f32 * scale,
                x_offset: position.x_offset as f32 * scale,
                y_offset: position.y_offset as f32 * scale,
            })
            .collect()
    }

    #[test]
    fn a_kept_plan_shapes_as_a_fresh_one() {
        let font = LoadedFont::load(liberation_sans(), None, None).unwrap();
        let texts = [
            "AVATAR fi ffl",
            "12 345,60 %",
            "Ελληνικά",
            "Привет, мир",
            "שלום 12",
            "e\u{301}te\u{301} नमस्ते",
            " ",
            "Ω mixed текст שלום",
        ];
        // More sets than a font keeps plans for: the first are prepared again.
        let sets: Vec<Vec<Feature>> = ["liga", "kern", "smcp", "tnum", "onum"]
            .iter()
            .map(|tag| parse_features(&[(*tag).to_string()]).unwrap())
            .chain([Vec::new(), vec![Feature::new(ttf_tag(b"kern"), 0, ..)]])
            .collect();
        for _ in 0..2 {
            for features in &sets {
                for rtl in [false, true] {
                    for text in texts {
                        assert_eq!(
                            font.shape(text, features, rtl).unwrap(),
                            shaped_afresh(&font, text, features, rtl),
                            "{text:?} {features:?} rtl={rtl}"
                        );
                    }
                }
            }
        }
        assert_eq!(font.plans.lock().unwrap().len(), KEPT_PLANS);
    }

    fn ttf_tag(tag: &[u8; 4]) -> rustybuzz::ttf_parser::Tag {
        rustybuzz::ttf_parser::Tag::from_bytes(tag)
    }

    pub fn liberation_sans() -> Vec<u8> {
        std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fonts/LiberationSans-Regular.ttf"
        ))
        .expect("the package ships Liberation Sans")
    }

    #[test]
    fn a_stand_in_takes_the_standard_vertical_metrics() {
        let helvetica = LoadedFont::load(liberation_sans(), None, standard("Helvetica")).unwrap();
        // pdfkit: (718 - (-207)) / 1000 * 12
        assert!((helvetica.line_height(12.0, false) - 11.1).abs() < 1e-4);

        let own = LoadedFont::load(liberation_sans(), None, None).unwrap();
        assert!(
            own.line_height(12.0, false) > 13.0,
            "Liberation's own hhea is taller"
        );
    }

    #[test]
    fn widths_match_helvetica() {
        let font = LoadedFont::load(liberation_sans(), None, standard("Helvetica")).unwrap();
        // Helvetica AFM: H 722, e 556, l 222, o 556.
        let width = font.width("Hello", 1000.0, &[]).unwrap();
        assert!(
            (width - (722.0 + 556.0 + 222.0 + 222.0 + 556.0)).abs() < 1.0,
            "got {width}"
        );
    }

    #[test]
    fn a_standard_font_measures_and_kerns_as_pdfkit_does() {
        let font = LoadedFont::load(liberation_sans(), None, standard("Helvetica")).unwrap();
        // pdfkit's widthOfString("valables") at 10pt: AFM widths, less the
        // v-a pair.
        let width = font.width("valables", 10.0, &[]).unwrap();
        assert!((width - 36.23).abs() < 1e-4, "got {width}");
        // A and V, 667 each, kerned by 70.
        assert_eq!(font.width("AV", 1000.0, &[]).unwrap(), 1264.0);
        // pdfkit's standard fonts have no ligatures, asked for or not.
        let liga = parse_features(&["liga".into()]).unwrap();
        assert_eq!(font.shape("fi", &liga, false).unwrap().len(), 2);
    }

    #[test]
    fn a_standard_font_draws_what_win_ansi_lacks_with_its_stand_in() {
        let font = LoadedFont::load(liberation_sans(), None, standard("Helvetica")).unwrap();
        // pdfkit has no glyph for Ω in Helvetica; Liberation Sans has one.
        let omega = font.shape("Ω", &[], false).unwrap();
        assert_eq!(omega.len(), 1);
        assert_ne!(omega[0].glyph, 0, "not .notdef");
        assert!(omega[0].advance > 0.0);
    }

    #[test]
    fn a_soft_hyphen_in_a_standard_font_takes_no_room() {
        let font = LoadedFont::load(liberation_sans(), None, standard("Helvetica")).unwrap();
        let split = font.width("in", 1000.0, &[]).unwrap() + font.width("to", 1000.0, &[]).unwrap();
        assert_eq!(font.width("in\u{AD}to", 1000.0, &[]).unwrap(), split);
    }

    #[test]
    fn refuses_what_is_not_a_font() {
        assert!(LoadedFont::load(b"not a font at all".to_vec(), None, None).is_err());
        assert!(LoadedFont::load(Vec::new(), None, None).is_err());
        let mut truncated = liberation_sans();
        truncated.truncate(2000);
        assert!(LoadedFont::load(truncated, None, None).is_err());
    }

    const CFF: &[u8] = include_bytes!("../../tests/fixtures/Montserrat-Bold-Subset.otf");
    const COLLECTION: &[u8] = include_bytes!("../../tests/fixtures/Pair.ttc");

    #[test]
    fn reads_an_opentype_font_with_cff_outlines() {
        let font = LoadedFont::load(CFF.to_vec(), None, None).unwrap();
        assert!(font.width("Devis", 12.0, &[]).unwrap() > 20.0);
        assert_eq!(font.postscript_name.as_deref(), Some("Montserrat-Bold"));
    }

    #[test]
    fn picks_a_face_of_a_collection_by_postscript_name() {
        let first = LoadedFont::load(COLLECTION.to_vec(), None, None).unwrap();
        assert_eq!(
            first.postscript_name.as_deref(),
            Some("NotoSansArabic-Regular")
        );
        let second =
            LoadedFont::load(COLLECTION.to_vec(), Some("VellumTestSans-Regular"), None).unwrap();
        assert_eq!(
            second.postscript_name.as_deref(),
            Some("VellumTestSans-Regular")
        );
        assert!(!first.is_same(&second));
        assert!(LoadedFont::load(COLLECTION.to_vec(), Some("Nope"), None).is_err());
        // A single font ignores the family, as fontkit does.
        assert!(LoadedFont::load(liberation_sans(), Some("Nope"), None).is_ok());
    }

    #[test]
    fn refuses_a_feature_that_is_not_a_tag() {
        assert!(parse_features(&["liga".into(), "kern".into()]).is_ok());
        assert!(parse_features(&["ligature".into()]).is_err());
        assert!(parse_features(&["li a".into()]).is_err());
    }
}
