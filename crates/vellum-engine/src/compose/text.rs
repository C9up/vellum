//! Flowing text into lines, the way pdfkit's `LineWrapper` does.
//!
//! The algorithm is pdfkit's, step for step, because a document ported from
//! pdfkit must break its lines at the same words and its pages at the same
//! lines: words run from one UAX #14 break opportunity to the next and carry
//! their trailing space; a word fits when its width, space included, fits
//! what is left of the line; a word wider than the line is cut; a soft hyphen
//! shows as `-` where the line breaks there; a paragraph's last line is never
//! justified; the first line of a paragraph never sits alone at the bottom of
//! a page.
//!
//! Where it differs, it does more: lines are put in visual order (UAX #9), so
//! Arabic and Hebrew read right; a word too long for the line is cut between
//! graphemes, not inside one.
//!
//! A page break hands control back to the caller ([`Step::NeedPage`]), which
//! adds the page — running whatever is listening for a new page, a header
//! drawn with `text()` included — and resumes. The run waits on a stack, so
//! text drawn while it waits does not disturb it.

use std::ops::Range;
use std::sync::Arc;

use rustybuzz::Feature;
use unicode_bidi::{BidiInfo, Level};
use unicode_linebreak::{linebreaks, BreakOpportunity};
use unicode_segmentation::UnicodeSegmentation;

use super::fonts::{parse_features, LoadedFont, Shaped};
use super::graphics::{concat, Matrix, Segment};
use super::links::LinkTarget;
use super::ops::{FillSpec, Op, PlacedGlyph, StrokeSpec};
use super::{ComposeError, Composer};
use krilla::paint::FillRule;

const SOFT_HYPHEN: char = '\u{00AD}';
const HYPHEN: &str = "-";
/// Words remembered with their widths; past this the cache starts over.
const WIDTH_CACHE_LIMIT: usize = 50_000;
/// The longest chunk the cache keeps, in bytes, which with the entry limit
/// bounds what it holds to a few megabytes.
const WIDTH_CACHE_CHUNK: usize = 64;
/// The longest text one `text()`, `heightOfString` or `boundsOfString`
/// call lays out, in bytes: a book chapter. Laying text out is linear in its
/// length, and this bounds what one call, run on the caller's thread, costs.
pub const MAX_TEXT_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Align {
    /// Left for a left-to-right paragraph, right for a right-to-left one.
    #[default]
    Start,
    Left,
    Center,
    Right,
    Justify,
}

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum Baseline {
    /// `y` is the top of the ascender.
    #[default]
    Top,
    Alphabetic,
    Middle,
    SvgMiddle,
    Bottom,
    Mathematical,
    Hanging,
    /// Points from `y` to the baseline, upwards (pdfkit's numeric baseline).
    Offset(f32),
}

/// `text()`'s options, already resolved by the caller: defaults applied,
/// earlier options of a continued paragraph merged in.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TextOptions {
    /// Wrap width. `None` (or 0) draws each line as given, and moves `x`.
    pub width: Option<f32>,
    pub height: Option<f32>,
    pub align: Align,
    pub line_gap: Option<f32>,
    pub paragraph_gap: f32,
    pub indent: Option<f32>,
    pub indent_all_lines: bool,
    pub columns: u32,
    pub column_gap: f32,
    /// Already resolved: `true` is `…`.
    pub ellipsis: Option<String>,
    pub continued: bool,
    pub character_spacing: Option<f32>,
    pub word_spacing: Option<f32>,
    /// Percent; 100 is none.
    pub horizontal_scaling: f32,
    pub features: Option<Vec<String>>,
    pub baseline: Baseline,
    /// Degrees, counter-clockwise on the page, about where the text starts.
    pub rotation: f32,
    /// The skew of a fake italic: pdfkit's `-tan(angle)`, or -0.25.
    pub oblique: Option<f32>,
    /// pdfkit's text render modes: fill (the default), stroke, or both.
    pub fill: bool,
    pub stroke: bool,
    pub underline: bool,
    pub strike: bool,
    pub link: Option<super::links::LinkTarget>,
    /// A link to a named destination.
    pub go_to: Option<String>,
    /// Name the place each line starts as a destination.
    pub destination: Option<String>,
    /// Mark each paragraph (each list item's label and body) as structure
    /// content, for the caller to hang in its structure tree.
    pub structure: bool,
}

/// What marks an item of a list.
#[derive(Debug, Clone, PartialEq)]
pub enum ListMarker {
    /// A filled circle of `radius`, centred `mid_line` below the line's top.
    Bullet { radius: f32, mid_line: f32 },
    /// `1.`, `A.`…
    Label(String),
}

/// One item of pdfkit's `list()`.
#[derive(Debug, Clone, PartialEq)]
pub struct ListItem {
    /// From 1.
    pub level: u32,
    pub marker: ListMarker,
    /// From the marker's left to the text.
    pub indent: f32,
    /// What each level adds.
    pub item_indent: f32,
}

#[derive(Debug, Clone, PartialEq)]
struct ListState {
    item: ListItem,
    /// pdfkit starts each item at level 1 and moves it on its first line.
    level: u32,
    marked: bool,
    /// Whether a section's offset is applied, so it comes off once.
    open: bool,
}

/// Whether a run of text finished or needs a page to go on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Done,
    NeedPage,
}

/// What a laid-out line is drawn with.
#[derive(Debug, Clone, Copy, PartialEq)]
struct LineInfo {
    text_width: Option<f32>,
    word_count: Option<usize>,
    line_width: Option<f32>,
    align: Align,
    rtl: bool,
}

/// What the run does with each line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Sink {
    /// Draw it, then move down (or right, unwrapped).
    Draw,
    /// Only move down: measuring.
    Measure,
    /// Move down and keep the widest line: the bounds of the text.
    Bounds,
}

/// pdfkit's `LineWrapper`: the state that lives across the lines of one
/// text, and across the texts of a continued paragraph.
#[derive(Debug, Clone)]
pub(crate) struct Wrapper {
    horizontal_scaling: f32,
    indent: f32,
    indent_all_lines: bool,
    character_spacing: f32,
    word_spacing: f32,
    columns: u32,
    column_gap: f32,
    line_width: f32,
    space_left: f32,
    start_x: f32,
    start_y: f32,
    column: u32,
    ellipsis: Option<String>,
    continued_x: f32,
    indent_applied: bool,
    height: Option<f32>,
    max_y: f32,
    /// Hooks pdfkit registers with `once('line')`, run after the next line.
    after_line: Vec<AfterLine>,
    align_override: Option<Align>,
}

impl Wrapper {
    /// Whether a word of `width` fits in the space left, give or take a few
    /// roundings. pdfkit counts in doubles and this engine in floats: a table
    /// measures a cell, then lays it out again at that width, and the words'
    /// widths taken off the line one by one can leave the last of them a
    /// rounding short. The slack is a few floats of the line's width, far
    /// below anything a reader shows.
    fn fits(&self, width: f32) -> bool {
        width <= self.space_left + self.line_width.abs().max(1.0) * f32::EPSILON * 32.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum AfterLine {
    /// Take the first-line indent back off.
    Unindent { indent: f32, continued: bool },
    /// With `indentAllLines`, only the continuation offset comes off.
    RemoveContinuation(f32),
    /// End of a paragraph: its gap, and the alignment justify had replaced.
    ParagraphEnd { gap: f32 },
}

/// Where a suspended run picks up once its page exists.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Resume {
    /// Before the first word: the orphan check moved to a new page.
    Start,
    /// After a line was emitted at the bottom of a page.
    AfterLine,
}

/// One break opportunity: the text before it, back to the previous one, is
/// a word.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Break {
    position: usize,
    required: bool,
}

/// A piece of a word cut because it was wider than the line.
///
/// The word and where its graphemes start are kept whole, shared between its
/// pieces, and the rest is a position in them: collecting and re-joining the
/// rest once per line made cutting one long word quadratic in its length.
#[derive(Debug, Clone, PartialEq)]
struct Piece {
    /// The whole word being cut.
    word: Arc<str>,
    /// Where each grapheme of `word` starts, then its length.
    bounds: Arc<[usize]>,
    /// The first grapheme of the rest still to place.
    from: usize,
    /// The width of the rest: measured when `exact`, otherwise derived from
    /// the previous piece's, which is only ever used to tell that the rest
    /// does not fit the line.
    width: f32,
    exact: bool,
    /// The break the whole word ends at.
    end: Break,
    /// The break before this piece; `None` on the first piece of the text.
    last: Option<Break>,
}

/// One `text()` call in progress.
#[derive(Debug, Clone)]
pub(crate) struct TextRun {
    text: String,
    options: TextOptions,
    features: Vec<Feature>,
    wrapper: Wrapper,
    sink: Sink,
    breaks: Vec<Break>,
    next: usize,
    last: Option<Break>,
    pieces: Option<Piece>,
    buffer: String,
    text_width: f32,
    word_count: usize,
    line_count: usize,
    continue_y: f32,
    /// The direction of the paragraph being wrapped.
    rtl: bool,
    /// The text width of the last line out: where a continued text picks up.
    last_text_width: f32,
    /// A section ran out and only a new page lets the run go on.
    needs_page: bool,
    /// The widest line so far, for [`Sink::Bounds`].
    content_width: f32,
    /// The rotation the text is drawn under, about where it started; gone
    /// after a page break, as pdfkit's transform is.
    rotation: Option<Matrix>,
    /// Set when the run is an item of a list.
    list: Option<ListState>,
    /// Set when suspended.
    resume: Option<Resume>,
    /// State a suspended word callback needs to finish.
    pending: Option<PendingWord>,
    started: bool,
}

#[derive(Debug, Clone, PartialEq)]
struct PendingWord {
    word: String,
    width: f32,
    required: bool,
}

/// What the word callback asks of the loop.
enum Flow {
    Continue,
    Stop,
    Suspend,
}

fn first_strong_is_rtl(text: &str) -> bool {
    text.chars()
        .find_map(|character| match unicode_bidi::bidi_class(character) {
            unicode_bidi::BidiClass::L => Some(false),
            unicode_bidi::BidiClass::R | unicode_bidi::BidiClass::AL => Some(true),
            _ => None,
        })
        .unwrap_or(false)
}

/// Break opportunities as pdfkit's `linebreak` gives them: the end of the
/// text is never a required break.
fn break_opportunities(text: &str) -> Vec<Break> {
    linebreaks(text)
        .map(|(position, opportunity)| Break {
            position,
            required: opportunity == BreakOpportunity::Mandatory && position < text.len(),
        })
        .collect()
}

/// UTF-16 length, as JavaScript counts a string: what pdfkit multiplies
/// character spacing by.
fn js_length(text: &str) -> f32 {
    text.encode_utf16().count() as f32
}

impl Composer {
    pub fn current_font(&self) -> Result<&LoadedFont, ComposeError> {
        self.font
            .and_then(|index| self.fonts.get(index))
            .ok_or_else(|| ComposeError::new("NO_FONT", "no font is selected: call font() first"))
    }

    /// The advance of `text` at the current font and size, in thousandths
    /// of an em, shaped word by word as pdfkit does unless features are
    /// asked for. A standard font is measured whole, as pdfkit measures it.
    fn advance(&mut self, text: &str, features: &[Feature]) -> Result<f32, ComposeError> {
        let index = self.font.ok_or_else(|| {
            ComposeError::new("NO_FONT", "no font is selected: call font() first")
        })?;
        if !features.is_empty() || self.current_font()?.is_standard() {
            return self.current_font()?.width(text, 1000.0, features);
        }
        let mut total = 0.0;
        for chunk in text.split_inclusive([' ', '\t']) {
            // A word worth remembering is a word: a chunk longer than that is
            // a piece of a long one, measured once and not kept, or one long
            // word filled the cache with every rest of it.
            if chunk.len() > WIDTH_CACHE_CHUNK {
                total += self.current_font()?.width(chunk, 1000.0, &[])?;
                continue;
            }
            if let Some(width) = self.width_cache.get(&(index, chunk.to_string())) {
                total += width;
                continue;
            }
            let width = self.current_font()?.width(chunk, 1000.0, &[])?;
            if self.width_cache.len() >= WIDTH_CACHE_LIMIT {
                self.width_cache.clear();
            }
            self.width_cache.insert((index, chunk.to_string()), width);
            total += width;
        }
        Ok(total)
    }

    /// pdfkit's `widthOfString`.
    pub fn width_of_string(
        &mut self,
        text: &str,
        character_spacing: f32,
        horizontal_scaling: f32,
        features: &[Feature],
    ) -> Result<f32, ComposeError> {
        let font_width = self.advance(text, features)? / 1000.0 * self.font_size;
        Ok((font_width + character_spacing * (js_length(text) - 1.0)) * horizontal_scaling / 100.0)
    }

    pub fn current_line_height(&self, include_gap: bool) -> Result<f32, ComposeError> {
        Ok(self
            .current_font()?
            .line_height(self.font_size, include_gap))
    }

    pub fn move_down(&mut self, lines: f32) -> Result<(), ComposeError> {
        let moved = self.y + (self.current_line_height(true)? * lines + self.line_gap);
        self.move_to_line(moved)
    }

    pub fn move_up(&mut self, lines: f32) -> Result<(), ComposeError> {
        let moved = self.y - (self.current_line_height(true)? * lines + self.line_gap);
        self.move_to_line(moved)
    }

    /// Move the cursor down or up to `y`, refused when that is no longer a
    /// finite number: the next line would be written at `inf`.
    fn move_to_line(&mut self, y: f32) -> Result<(), ComposeError> {
        if !y.is_finite() {
            return Err(ComposeError::new(
                "INVALID_OPTIONS",
                "moving that many lines takes the cursor past finite numbers",
            ));
        }
        self.y = y;
        Ok(())
    }

    /// Start drawing `text` at the cursor. [`Step::NeedPage`] asks for a new
    /// page, then [`Self::resume_text`].
    pub fn text(&mut self, text: &str, options: &TextOptions) -> Result<Step, ComposeError> {
        self.page()?;
        let run = self.start_run(text, options, Sink::Draw)?;
        self.drive(run)
    }

    /// Pick up the run that asked for a page, now that it has one.
    pub fn resume_text(&mut self) -> Result<Step, ComposeError> {
        let run = self.suspended.pop().ok_or_else(|| {
            ComposeError::new("NOTHING_TO_RESUME", "no text is waiting for a page")
        })?;
        self.drive(run)
    }

    /// pdfkit's `heightOfString`: the same layout, drawing nothing, never
    /// breaking the page.
    pub fn height_of_string(
        &mut self,
        text: &str,
        options: &TextOptions,
    ) -> Result<f32, ComposeError> {
        let (x, y) = (self.x, self.y);
        let measuring = TextOptions {
            height: Some(f32::INFINITY),
            continued: false,
            ..options.clone()
        };
        let continued = self.wrapper.take();
        let run = self.start_run(text, &measuring, Sink::Measure);
        let result = run.and_then(|run| self.drive(run));
        self.wrapper = continued;
        let height = self.y - y;
        self.x = x;
        self.y = y;
        result.map(|_| height)
    }

    /// pdfkit's `boundsOfString`: `(width, height)` of what `text()` would
    /// draw, before any rotation. Never breaks the page — pdfkit's does,
    /// adding real pages to the document while it measures.
    pub fn bounds_of_string(
        &mut self,
        text: &str,
        options: &TextOptions,
    ) -> Result<(f32, f32), ComposeError> {
        let (x, y) = (self.x, self.y);
        // A height still stops the text where it would; without one, no
        // page break.
        let measuring = TextOptions {
            height: Some(options.height.unwrap_or(f32::INFINITY)),
            continued: false,
            ..options.clone()
        };
        let continued = self.wrapper.take();
        let width = self.measure_bounds(text, &measuring);
        self.wrapper = continued;
        let mut height = self.y - y;
        if let Some(limit) = options.height.filter(|limit| *limit != 0.0) {
            height = height.min(limit);
        }
        self.x = x;
        self.y = y;
        width.map(|width| (width, height))
    }

    fn measure_bounds(&mut self, text: &str, options: &TextOptions) -> Result<f32, ComposeError> {
        let mut run = self.start_run(text, options, Sink::Bounds)?;
        if options.width.is_some_and(|width| width != 0.0) {
            self.wrap(&mut run)?;
        } else {
            self.unwrapped(&mut run)?;
        }
        Ok(run.content_width)
    }

    fn start_run(
        &mut self,
        text: &str,
        options: &TextOptions,
        sink: Sink,
    ) -> Result<TextRun, ComposeError> {
        if text.len() > MAX_TEXT_BYTES {
            return Err(ComposeError::new(
                "INVALID_OPTIONS",
                format!(
                    "a text of {} bytes is over {MAX_TEXT_BYTES}: lay it out in several calls",
                    text.len()
                ),
            ));
        }
        self.current_font()?;
        let features = parse_features(options.features.as_deref().unwrap_or(&[]))?;
        // pdfkit collapses runs of white space when word spacing is set.
        let text = if options.word_spacing.is_some_and(|spacing| spacing != 0.0) {
            collapse_whitespace(text)
        } else {
            text.to_string()
        };
        let wrapper = match (sink, self.wrapper.take()) {
            (Sink::Draw, Some(wrapper)) => wrapper,
            _ => self.new_wrapper(options)?,
        };
        Ok(TextRun {
            breaks: break_opportunities(&text),
            rtl: first_strong_is_rtl(&text),
            text,
            options: options.clone(),
            features,
            wrapper,
            sink,
            next: 0,
            last: None,
            pieces: None,
            buffer: String::new(),
            text_width: 0.0,
            word_count: 0,
            line_count: 0,
            continue_y: self.y,
            last_text_width: 0.0,
            needs_page: false,
            content_width: 0.0,
            rotation: (options.rotation != 0.0)
                .then(|| rotation_about(-options.rotation, self.x, self.y)),
            list: None,
            resume: None,
            pending: None,
            started: false,
        })
    }

    fn new_wrapper(&self, options: &TextOptions) -> Result<Wrapper, ComposeError> {
        let horizontal_scaling = options.horizontal_scaling;
        let scale = horizontal_scaling / 100.0;
        let columns = options.columns.max(1);
        let column_gap = options.column_gap * scale;
        let width = options.width.unwrap_or(0.0);
        let line_width = (width * scale - column_gap * (columns as f32 - 1.0)) / columns as f32;
        let max_y = match options.height {
            Some(height) => self.y + height,
            None => self.page()?.max_y(),
        };
        Ok(Wrapper {
            horizontal_scaling,
            indent: options.indent.unwrap_or(0.0) * scale,
            indent_all_lines: options.indent_all_lines,
            character_spacing: options.character_spacing.unwrap_or(0.0) * scale,
            word_spacing: 0.0,
            columns,
            column_gap,
            line_width,
            space_left: line_width,
            start_x: self.x,
            start_y: self.y,
            column: 1,
            ellipsis: options.ellipsis.clone(),
            continued_x: 0.0,
            indent_applied: false,
            height: options.height,
            max_y,
            after_line: Vec::new(),
            align_override: None,
        })
    }

    fn drive(&mut self, mut run: TextRun) -> Result<Step, ComposeError> {
        let wraps = run.options.width.is_some_and(|width| width != 0.0);
        let step = if wraps {
            self.wrap(&mut run)?
        } else {
            self.unwrapped(&mut run)?;
            Step::Done
        };
        match step {
            Step::NeedPage => self.suspended.push(run),
            Step::Done => {
                if run.options.continued && run.sink == Sink::Draw && wraps {
                    self.wrapper = Some(run.wrapper);
                }
            }
        }
        Ok(step)
    }

    /// No width: each line as given, the cursor moving right after it.
    fn unwrapped(&mut self, run: &mut TextRun) -> Result<(), ComposeError> {
        let text = run.text.clone();
        for line in text.split('\n') {
            let info = LineInfo {
                text_width: None,
                word_count: None,
                line_width: None,
                align: run.options.align,
                rtl: first_strong_is_rtl(line),
            };
            match run.sink {
                Sink::Draw => {
                    self.fragment(line, self.x, self.y, run, &info)?;
                    let features = run.features.clone();
                    self.x += self.width_of_string(
                        line,
                        run.options.character_spacing.unwrap_or(0.0),
                        run.options.horizontal_scaling,
                        &features,
                    )?;
                }
                Sink::Measure => self.advance_line(run)?,
                Sink::Bounds => {
                    let features = run.features.clone();
                    let width = self.width_of_string(
                        line,
                        run.options.character_spacing.unwrap_or(0.0),
                        run.options.horizontal_scaling,
                        &features,
                    )?;
                    self.advance_bounds(run)?;
                    run.content_width = run.content_width.max(width);
                }
            }
        }
        Ok(())
    }

    fn line_gap_for(&self, run: &TextRun) -> f32 {
        match run.options.line_gap {
            Some(gap) if gap != 0.0 => gap,
            _ => self.line_gap,
        }
    }

    fn advance_line(&mut self, run: &TextRun) -> Result<(), ComposeError> {
        self.y += self.current_line_height(true)? + self.line_gap_for(run);
        Ok(())
    }

    /// pdfkit's bounds take the line gap with `??`, not `||`: an explicit 0
    /// wins over the document's gap.
    fn advance_bounds(&mut self, run: &TextRun) -> Result<(), ComposeError> {
        let gap = run.options.line_gap.unwrap_or(self.line_gap);
        self.y += self.current_line_height(true)? + gap;
        Ok(())
    }

    /// How wide a wrapped line is drawn: its text width, or for a justified
    /// line its words and the space spread between them. pdfkit adds the
    /// spread on top of a width that keeps the trailing space, and word and
    /// character spacing a second time on top of a width that already carries
    /// them; a justified line then measures wider than the line it fills.
    fn rendered_width(
        &mut self,
        line: &str,
        run: &TextRun,
        info: &LineInfo,
    ) -> Result<f32, ComposeError> {
        let line: String = line
            .chars()
            .filter(|&character| character != '\n')
            .collect();
        if line.is_empty() {
            return Ok(0.0);
        }
        let text_width = info.text_width.unwrap_or(0.0);
        let (Align::Justify, Some(line_width)) = (info.align, info.line_width) else {
            return Ok(text_width);
        };
        let character_spacing = run.options.character_spacing.unwrap_or(0.0);
        let features = run.features.clone();
        let words = line.split_whitespace().count();
        let compact: String = line.split_whitespace().collect();
        let compact_width = self.width_of_string(
            &compact,
            character_spacing,
            run.options.horizontal_scaling,
            &features,
        )?;
        let space = self.width_of_string(" ", 0.0, 100.0, &[])? + character_spacing;
        let spread = ((line_width - compact_width) / (words.max(2) - 1) as f32 - space).max(0.0);
        Ok(compact_width + (words.saturating_sub(1)) as f32 * (spread + space))
    }

    fn word_width(&mut self, run: &TextRun, word: &str) -> Result<f32, ComposeError> {
        let features = run.features.clone();
        Ok(self.width_of_string(
            word,
            run.wrapper.character_spacing,
            run.wrapper.horizontal_scaling,
            &features,
        )? + run.wrapper.character_spacing
            + run.wrapper.word_spacing)
    }

    fn can_fit(&mut self, run: &TextRun, word: &str, width: f32) -> Result<bool, ComposeError> {
        if !word.ends_with(SOFT_HYPHEN) {
            return Ok(run.wrapper.fits(width));
        }
        Ok(run.wrapper.fits(width + self.word_width(run, HYPHEN)?))
    }

    /// pdfkit's `wrap`, resumable.
    fn wrap(&mut self, run: &mut TextRun) -> Result<Step, ComposeError> {
        if !run.started {
            run.started = true;
            let scale_options = &run.options;
            let wrapper = &mut run.wrapper;
            wrapper.horizontal_scaling = scale_options.horizontal_scaling;
            let scale = wrapper.horizontal_scaling / 100.0;
            if let Some(indent) = scale_options.indent {
                wrapper.indent = indent * scale;
            }
            if let Some(spacing) = scale_options.character_spacing {
                wrapper.character_spacing = spacing * scale;
            }
            if let Some(spacing) = scale_options.word_spacing {
                wrapper.word_spacing = spacing * scale;
            }
            if let Some(ellipsis) = &scale_options.ellipsis {
                wrapper.ellipsis = Some(ellipsis.clone());
            }
            // Never begin on the page's edge, and never leave a first line
            // alone at its bottom.
            let next_y = self.y + self.current_line_height(true)?;
            // pdfkit carries on even when a maximum height is already
            // reached: the first line out then stops the run.
            if (self.y > run.wrapper.max_y || next_y > run.wrapper.max_y)
                && self.next_section(run)?.is_none()
            {
                run.resume = Some(Resume::Start);
                return Ok(Step::NeedPage);
            }
            self.section_start(run);
            run.continue_y = self.y;
        } else if let Some(resume) = run.resume.take() {
            self.after_page_break(run);
            self.section_start(run);
            match resume {
                Resume::Start => run.continue_y = self.y,
                Resume::AfterLine => {
                    if let Some(pending) = run.pending.take() {
                        self.finish_word(run, &pending.word, pending.width, pending.required);
                    }
                }
            }
        }

        loop {
            match self.next_word(run)? {
                None => break,
                Some(Flow::Continue) => {}
                Some(Flow::Stop) => {
                    run.word_count = 0;
                    run.buffer.clear();
                    break;
                }
                Some(Flow::Suspend) => {
                    run.resume = Some(Resume::AfterLine);
                    return Ok(Step::NeedPage);
                }
            }
        }

        if run.word_count > 0 {
            self.last_line(run);
            self.emit_line(run)?;
        }
        self.section_end(run);
        self.end_wrap(run);
        Ok(Step::Done)
    }

    fn end_wrap(&mut self, run: &mut TextRun) {
        if run.options.continued {
            if run.line_count > 1 {
                run.wrapper.continued_x = 0.0;
            }
            run.wrapper.continued_x += run.last_text_width;
            self.y = run.continue_y;
        } else {
            self.x = run.wrapper.start_x;
        }
    }

    /// The next word (or piece of one) through the word callback; `None`
    /// once the text is used up.
    fn next_word(&mut self, run: &mut TextRun) -> Result<Option<Flow>, ComposeError> {
        if let Some(piece) = run.pieces.take() {
            return self.next_piece(run, piece).map(Some);
        }
        let Some(&end) = run.breaks.get(run.next) else {
            return Ok(None);
        };
        run.next += 1;
        let start = run.last.map_or(0, |last| last.position);
        let word = run.text[start..end.position].to_string();
        let width = self.word_width(run, &word)?;
        if width > run.wrapper.line_width + run.wrapper.continued_x {
            let bounds: Arc<[usize]> = word
                .grapheme_indices(true)
                .map(|(at, _)| at)
                .chain(std::iter::once(word.len()))
                .collect();
            let piece = Piece {
                word: Arc::from(word),
                bounds,
                from: 0,
                width,
                exact: true,
                end,
                last: run.last,
            };
            return self.next_piece(run, piece).map(Some);
        }
        let last = run.last;
        let flow = self.on_word(run, &word, width, end, last)?;
        if !matches!(flow, Flow::Stop) {
            run.last = Some(end);
        }
        Ok(Some(flow))
    }

    /// pdfkit's cutting of a word wider than the line, a piece at a time.
    fn next_piece(&mut self, run: &mut TextRun, piece: Piece) -> Result<Flow, ComposeError> {
        let Piece {
            word,
            bounds,
            from,
            mut width,
            exact,
            end,
            last,
        } = piece;
        let total = bounds.len() - 1 - from;
        let prefix = |count: usize| -> &str { &word[bounds[from]..bounds[from + count]] };
        // A derived width only ever decides that the rest does not fit; when
        // it says it might, the rest is measured, so what is placed is
        // measured exactly as it would have been.
        if !exact && run.wrapper.fits(width) {
            width = self.word_width(run, prefix(total))?;
        }
        let rest_width = width;
        let mut count;
        let mut might_grow = false;
        if !run.wrapper.fits(width) {
            count = ((run.wrapper.space_left / (width / total as f32)).ceil() as usize).min(total);
            width = self.word_width(run, prefix(count))?;
            might_grow = run.wrapper.fits(width) && count < total;
        } else {
            count = total;
        }
        let mut must_shrink = !run.wrapper.fits(width) && count > 0;
        while must_shrink || might_grow {
            if must_shrink {
                count -= 1;
                width = self.word_width(run, prefix(count))?;
                must_shrink = !run.wrapper.fits(width) && count > 0;
            } else {
                count += 1;
                width = self.word_width(run, prefix(count))?;
                must_shrink = !run.wrapper.fits(width) && count > 0;
                might_grow = run.wrapper.fits(width) && count < total;
            }
        }
        if count == 0 && run.wrapper.space_left == run.wrapper.line_width {
            count = 1;
            width = self.word_width(run, prefix(count))?;
        }
        let head = prefix(count);
        let fake = Break {
            position: end.position,
            required: end.required || count < total,
        };
        // What is left is the rest less the head, as `word_width` measures
        // (the character spacing between the two, the spacing it adds to
        // every measurement): exact but for any kerning across the cut.
        let wrapper = &run.wrapper;
        let tail_width = rest_width - width + wrapper.character_spacing + wrapper.word_spacing
            - wrapper.character_spacing * wrapper.horizontal_scaling / 100.0;
        let flow = self.on_word(run, head, width, fake, last)?;
        if count < total && !matches!(flow, Flow::Stop) {
            run.pieces = Some(Piece {
                word: Arc::clone(&word),
                bounds: Arc::clone(&bounds),
                from: from + count,
                width: tail_width,
                exact: false,
                end,
                last: Some(Break {
                    position: end.position,
                    required: false,
                }),
            });
        } else if !matches!(flow, Flow::Stop) {
            run.last = Some(end);
        }
        Ok(flow)
    }

    /// The body of pdfkit's `eachWord` callback.
    fn on_word(
        &mut self,
        run: &mut TextRun,
        word: &str,
        width: f32,
        end: Break,
        last: Option<Break>,
    ) -> Result<Flow, ComposeError> {
        if last.is_none_or(|last| last.required) {
            self.first_line(run);
            if run.list.is_none() {
                self.mark_paragraph(run)?;
            }
            self.mark_list_item(run)?;
            run.wrapper.space_left = run.wrapper.line_width;
        }

        let fits = self.can_fit(run, word, width)?;
        if fits {
            run.buffer.push_str(word);
            run.text_width += width;
            run.word_count += 1;
        }
        if !(end.required || !fits) {
            run.wrapper.space_left -= width;
            return Ok(Flow::Continue);
        }

        let line_height = self.current_line_height(true)?;
        if let Some(ellipsis) = run.wrapper.ellipsis.clone() {
            if run.wrapper.height.is_some()
                && self.y + line_height * 2.0 > run.wrapper.max_y
                && run.wrapper.column >= run.wrapper.columns
            {
                self.apply_ellipsis(run, &ellipsis)?;
            }
        }

        if end.required {
            if !run.wrapper.fits(width) {
                self.emit_line(run)?;
                run.buffer = word.to_string();
                run.text_width = width;
                run.word_count = 1;
            }
            self.last_line(run);
        }

        if run.buffer.ends_with(SOFT_HYPHEN) {
            run.buffer.pop();
            run.buffer.push_str(HYPHEN);
            let hyphen = self.word_width(run, HYPHEN)?;
            run.wrapper.space_left -= hyphen;
        }

        self.emit_line(run)?;

        if self.y + line_height > run.wrapper.max_y {
            self.section_end(run);
            match self.next_section(run)? {
                Some(false) => return Ok(Flow::Stop),
                Some(true) => self.section_start(run),
                None => {
                    run.pending = Some(PendingWord {
                        word: word.to_string(),
                        width,
                        required: end.required,
                    });
                    return Ok(Flow::Suspend);
                }
            }
        }
        self.finish_word(run, word, width, end.required);
        Ok(Flow::Continue)
    }

    /// The end of the callback once the line is out: what the next line
    /// starts with.
    fn finish_word(&mut self, run: &mut TextRun, word: &str, width: f32, required: bool) {
        if required {
            run.wrapper.space_left = run.wrapper.line_width;
            run.buffer.clear();
            run.text_width = 0.0;
            run.word_count = 0;
        } else {
            run.wrapper.space_left = run.wrapper.line_width - width;
            run.buffer = word.to_string();
            run.text_width = width;
            run.word_count = 1;
        }
    }

    fn apply_ellipsis(&mut self, run: &mut TextRun, ellipsis: &str) -> Result<(), ComposeError> {
        let trimmed = run.buffer.trim_end().to_string();
        run.buffer = trimmed;
        let mut width = self.word_width(run, &format!("{}{ellipsis}", run.buffer))?;
        while !run.buffer.is_empty() && width > run.wrapper.line_width {
            run.buffer.pop();
            let trimmed = run.buffer.trim_end().to_string();
            run.buffer = trimmed;
            width = self.word_width(run, &format!("{}{ellipsis}", run.buffer))?;
        }
        if width <= run.wrapper.line_width {
            run.buffer.push_str(ellipsis);
        }
        let buffer = run.buffer.clone();
        run.text_width = self.word_width(run, &buffer)?;
        Ok(())
    }

    /// pdfkit's structure for a paragraph: its content marked from its first
    /// line, the paragraph before it closed.
    fn mark_paragraph(&mut self, run: &mut TextRun) -> Result<(), ComposeError> {
        if !run.options.structure || run.sink != Sink::Draw {
            return Ok(());
        }
        if self.open_mark.is_some() {
            self.end_mark()?;
        }
        let id = self.begin_mark(super::tagging::Mark::Structure)?;
        self.marked_contents.push(id);
        Ok(())
    }

    /// pdfkit's list `sectionStart`: the item's text starts past its marker
    /// and its level's indent.
    fn section_start(&mut self, run: &mut TextRun) {
        let Some(list) = run.list.as_mut() else {
            return;
        };
        if list.open {
            return;
        }
        let offset = list.item.indent + list.item.item_indent * (list.level as f32 - 1.0);
        self.x += offset;
        run.wrapper.line_width -= offset;
        list.open = true;
    }

    fn section_end(&mut self, run: &mut TextRun) {
        let Some(list) = run.list.as_mut() else {
            return;
        };
        if !list.open {
            return;
        }
        let offset = list.item.indent + list.item.item_indent * (list.level as f32 - 1.0);
        self.x -= offset;
        run.wrapper.line_width += offset;
        list.open = false;
    }

    /// pdfkit's list `firstLine`, once per item: move to the item's level,
    /// then draw its bullet or its label.
    fn mark_list_item(&mut self, run: &mut TextRun) -> Result<(), ComposeError> {
        let Some(list) = run.list.as_mut() else {
            return Ok(());
        };
        if list.marked {
            return Ok(());
        }
        list.marked = true;
        if list.item.level != list.level {
            let difference = list.item.item_indent * (list.item.level as f32 - list.level as f32);
            self.x += difference;
            run.wrapper.line_width -= difference;
            list.level = list.item.level;
        }
        let marker = list.item.marker.clone();
        let indent = list.item.indent;
        if run.sink != Sink::Draw {
            return Ok(());
        }
        let structure = run.options.structure;
        if structure {
            if self.open_mark.is_some() {
                self.end_mark()?;
            }
            let label = self.begin_mark(super::tagging::Mark::Structure)?;
            self.marked_contents.push(label);
        }
        match marker {
            ListMarker::Bullet { radius, mid_line } => {
                let (cx, cy) = (self.x - indent + radius, self.y + mid_line);
                let k = radius * 4.0 * (std::f32::consts::SQRT_2 - 1.0) / 3.0;
                let circle = [
                    Segment::Move(cx - radius, cy),
                    Segment::Cubic(cx - radius, cy - k, cx - k, cy - radius, cx, cy - radius),
                    Segment::Cubic(cx + k, cy - radius, cx + radius, cy - k, cx + radius, cy),
                    Segment::Cubic(cx + radius, cy + k, cx + k, cy + radius, cx, cy + radius),
                    Segment::Cubic(cx - k, cy + radius, cx - radius, cy + k, cx - radius, cy),
                    Segment::Close,
                ];
                self.paint_path(&circle, Some(FillRule::NonZero), false)?;
            }
            ListMarker::Label(label) => {
                let info = LineInfo {
                    text_width: None,
                    word_count: None,
                    line_width: None,
                    align: Align::Left,
                    rtl: false,
                };
                self.fragment(&label, self.x - indent, self.y, run, &info)?;
            }
        }
        if structure {
            self.end_mark()?;
            let body = self.begin_mark(super::tagging::Mark::Structure)?;
            self.marked_contents.push(body);
        }
        Ok(())
    }

    /// The structure content the last texts marked, in order; handed over
    /// once.
    pub fn take_marked_contents(&mut self) -> Vec<usize> {
        std::mem::take(&mut self.marked_contents)
    }

    /// Start one item of a list at the cursor; [`Step::NeedPage`] as for
    /// [`Self::text`].
    pub fn list_item(
        &mut self,
        text: &str,
        options: &TextOptions,
        item: ListItem,
    ) -> Result<Step, ComposeError> {
        self.page()?;
        // pdfkit's list wrapper is always a fresh one, and a continued
        // text's wrapper waits untouched.
        let continued = self.wrapper.take();
        let run = self.start_run(text, options, Sink::Draw);
        self.wrapper = continued;
        let mut run = run?;
        run.list = Some(ListState {
            item,
            level: 1,
            marked: false,
            open: false,
        });
        self.drive(run)
    }

    /// pdfkit's `firstLine` listener: the paragraph indent, or the offset a
    /// continued text carries on from.
    fn first_line(&mut self, run: &mut TextRun) {
        // The direction of the paragraph that starts here.
        let start = run.last.map_or(0, |last| last.position);
        let paragraph_end = run.text[start..]
            .find('\n')
            .map_or(run.text.len(), |offset| start + offset);
        run.rtl = first_strong_is_rtl(&run.text[start..paragraph_end]);

        let wrapper = &mut run.wrapper;
        let continuation = wrapper.continued_x;
        let indent = if continuation != 0.0 {
            continuation
        } else {
            wrapper.indent
        };
        if continuation != 0.0 || !wrapper.indent_applied {
            self.x += indent;
            wrapper.line_width -= indent;
            wrapper.indent_applied = true;
        }
        if run.options.indent_all_lines {
            if continuation != 0.0 {
                wrapper
                    .after_line
                    .push(AfterLine::RemoveContinuation(continuation));
            }
            return;
        }
        wrapper.after_line.push(AfterLine::Unindent {
            indent,
            continued: run.options.continued,
        });
    }

    /// pdfkit's `lastLine` listener.
    fn last_line(&mut self, run: &mut TextRun) {
        if run.options.align == Align::Justify {
            run.wrapper.align_override = Some(Align::Start);
        }
        run.wrapper.after_line.push(AfterLine::ParagraphEnd {
            gap: run.options.paragraph_gap,
        });
    }

    fn emit_line(&mut self, run: &mut TextRun) -> Result<(), ComposeError> {
        let text_width = run.text_width + run.wrapper.word_spacing * (run.word_count as f32 - 1.0);
        run.last_text_width = text_width;
        let info = LineInfo {
            text_width: Some(text_width),
            word_count: Some(run.word_count),
            line_width: Some(run.wrapper.line_width),
            align: run.wrapper.align_override.unwrap_or(run.options.align),
            rtl: run.rtl,
        };
        run.continue_y = self.y;
        let line = run.buffer.clone();
        match run.sink {
            Sink::Draw => {
                self.fragment(&line, self.x, self.y, run, &info)?;
                self.advance_line(run)?;
            }
            Sink::Measure => self.advance_line(run)?,
            Sink::Bounds => {
                self.advance_bounds(run)?;
                let width = self.rendered_width(&line, run, &info)?;
                run.content_width = run.content_width.max(width);
            }
        }
        run.line_count += 1;
        for hook in std::mem::take(&mut run.wrapper.after_line) {
            match hook {
                AfterLine::Unindent { indent, continued } => {
                    self.x -= indent;
                    run.wrapper.line_width += indent;
                    run.wrapper.indent_applied = false;
                    if continued && run.wrapper.continued_x == 0.0 {
                        run.wrapper.continued_x = run.wrapper.indent;
                    }
                    if !continued {
                        run.wrapper.continued_x = 0.0;
                    }
                }
                AfterLine::RemoveContinuation(continuation) => {
                    self.x -= continuation;
                    run.wrapper.line_width += continuation;
                }
                AfterLine::ParagraphEnd { gap } => {
                    self.y += gap;
                    run.wrapper.align_override = None;
                }
            }
        }
        Ok(())
    }

    /// pdfkit's `nextSection`: the next column, or the next page.
    /// `Some(false)` stops (a maximum height was reached), `None` needs a
    /// page first.
    fn next_section(&mut self, run: &mut TextRun) -> Result<Option<bool>, ComposeError> {
        run.wrapper.column += 1;
        if run.wrapper.column > run.wrapper.columns {
            if run.wrapper.height.is_some() {
                return Ok(Some(false));
            }
            run.needs_page = true;
            return Ok(None);
        }
        self.x += run.wrapper.line_width + run.wrapper.column_gap;
        self.y = run.wrapper.start_y;
        Ok(Some(true))
    }

    /// What pdfkit does once `continueOnNewPage` has added the page.
    fn after_page_break(&mut self, run: &mut TextRun) {
        run.needs_page = false;
        run.rotation = None;
        let Ok(page) = self.page() else {
            return;
        };
        let (top, max_y) = (page.setup.margins.top, page.max_y());
        let wrapper = &mut run.wrapper;
        wrapper.column = 1;
        wrapper.start_y = top;
        wrapper.max_y = max_y;
        if wrapper.indent_all_lines {
            if wrapper.indent_applied {
                self.x += if wrapper.continued_x != 0.0 {
                    wrapper.continued_x
                } else {
                    wrapper.indent
                };
            }
        } else {
            self.x = wrapper.start_x;
        }
    }

    /// pdfkit's `_fragment`: one line, aligned, shaped, in visual order.
    fn fragment(
        &mut self,
        text: &str,
        mut x: f32,
        y: f32,
        run: &TextRun,
        info: &LineInfo,
    ) -> Result<(), ComposeError> {
        let text: String = text
            .chars()
            .filter(|&character| character != '\n')
            .collect();
        if text.is_empty() {
            return Ok(());
        }
        let options = &run.options;
        let character_spacing = options.character_spacing.unwrap_or(0.0);
        let mut word_spacing = options.word_spacing.unwrap_or(0.0);
        let scaling = options.horizontal_scaling;
        let features = run.features.clone();
        let align = match info.align {
            Align::Start if info.rtl => Align::Right,
            Align::Start => Align::Left,
            other => other,
        };
        if let (Some(line_width), true) = (info.line_width, options.width.is_some()) {
            match align {
                Align::Right => {
                    let width = self.width_of_string(
                        text.trim_end(),
                        character_spacing,
                        scaling,
                        &features,
                    )?;
                    x += line_width - width;
                }
                Align::Center => {
                    x += line_width / 2.0 - info.text_width.unwrap_or(0.0) / 2.0;
                }
                Align::Justify => {
                    let words = text.split_whitespace().count();
                    let compact: String = text.split_whitespace().collect();
                    let text_width =
                        self.width_of_string(&compact, character_spacing, scaling, &features)?;
                    let space = self.width_of_string(" ", 0.0, 100.0, &[])? + character_spacing;
                    word_spacing =
                        ((line_width - text_width) / (words.max(2) - 1) as f32 - space).max(0.0);
                }
                Align::Left | Align::Start => {}
            }
        }

        let font = self.current_font()?;
        let size = self.font_size;
        let vertical = font.vertical;
        let dy = match options.baseline {
            Baseline::Offset(offset) => -offset,
            named => {
                let units = match named {
                    Baseline::SvgMiddle => 0.5 * vertical.x_height,
                    Baseline::Middle => 0.5 * (vertical.descender + vertical.ascender),
                    Baseline::Bottom => vertical.descender,
                    Baseline::Alphabetic => 0.0,
                    Baseline::Mathematical => 0.5 * vertical.ascender,
                    Baseline::Hanging => 0.8 * vertical.ascender,
                    Baseline::Top | Baseline::Offset(_) => vertical.ascender,
                };
                units / 1000.0 * size
            }
        };

        let glyph_runs =
            self.shape_line(&text, info.rtl, &features, word_spacing, character_spacing)?;
        let font_index = self
            .font
            .ok_or_else(|| ComposeError::new("NO_FONT", "no font is selected"))?;
        let line_height = self.current_line_height(false)?;
        let state = self.state.clone();
        // pdfkit: the text's rotation outside, then the oblique skew about
        // the line's start, then the horizontal scaling from it.
        let outer = run
            .rotation
            .map_or(state.ctm, |rotation| concat(state.ctm, rotation));
        let mut glyph_ctm = outer;
        if let Some(skew) = options.oblique {
            glyph_ctm = concat(glyph_ctm, [1.0, 0.0, 0.0, 1.0, x, y]);
            glyph_ctm = concat(glyph_ctm, [1.0, 0.0, skew, 1.0, -skew * dy, 0.0]);
            glyph_ctm = concat(glyph_ctm, [1.0, 0.0, 0.0, 1.0, -x, -y]);
        }
        let scale = scaling / 100.0;
        if scale != 1.0 {
            glyph_ctm = concat(glyph_ctm, [scale, 0.0, 0.0, 1.0, x * (1.0 - scale), 0.0]);
        }
        let fill = (!options.stroke || options.fill).then_some(FillSpec {
            paint: state.fill,
            opacity: state.fill_opacity,
            rule: FillRule::NonZero,
        });
        let stroke = options.stroke.then(|| StrokeSpec {
            paint: state.stroke,
            opacity: state.stroke_opacity,
            style: state.stroke_style.clone(),
        });

        let mut pen = x;
        let mut drawn = 0.0;
        let mut ops = Vec::with_capacity(glyph_runs.len() + 2);
        for glyphs in glyph_runs {
            let advance: f32 =
                glyphs.iter().map(|glyph| glyph.advance).sum::<f32>() / 1000.0 * size;
            drawn += glyphs.iter().map(|glyph| glyph.advance).sum::<f32>() / 1000.0 * size;
            ops.push(Op::Glyphs {
                font: font_index,
                size,
                origin: (pen, y + dy),
                text: text.clone(),
                glyphs,
                fill: fill.clone(),
                stroke: stroke.clone(),
                ctm: glyph_ctm,
                clips: state.clips.clone(),
            });
            pen += advance;
        }
        // The extent underline, strike-through, link and goTo cover: pdfkit's
        // `renderedWidth`, the line's words with the space that ends each
        // (the last one too) and the spacing its alignment added. A line
        // without a wrapper (no width) has no such figure in pdfkit, which
        // writes NaN; the whole line is covered then.
        let width = match (info.text_width, info.word_count) {
            (Some(text_width), Some(words)) => {
                text_width
                    + word_spacing * (words as f32 - 1.0)
                    + character_spacing * (text.encode_utf16().count() as f32 - 1.0)
            }
            _ => drawn * scale,
        };

        // Decorations, in the fill colour unless the text is stroked.
        let decoration = |line_y: f32, thickness: f32| Op::Path {
            segments: vec![Segment::Move(x, line_y), Segment::Line(x + width, line_y)].into(),
            fill: None,
            stroke: Some(StrokeSpec {
                paint: if options.stroke {
                    state.stroke
                } else {
                    state.fill
                },
                opacity: if options.stroke {
                    state.stroke_opacity
                } else {
                    state.fill_opacity
                },
                style: super::graphics::StrokeStyle {
                    width: thickness,
                    ..state.stroke_style.clone()
                },
            }),
            ctm: outer,
            clips: state.clips.clone(),
        };
        let thickness = if size < 10.0 {
            0.5
        } else {
            (size / 10.0).floor()
        };
        if options.underline {
            ops.push(decoration(y + line_height - thickness, thickness));
        }
        if options.strike {
            ops.push(decoration(y + line_height / 2.0, thickness));
        }
        self.page_mut()?.ops.extend(ops);

        // Links and destinations are placed under the text's rotation.
        let saved = self.state.ctm;
        self.state.ctm = outer;
        let placed = (|| {
            if let Some(target) = &options.link {
                self.link_with_alt(
                    x,
                    y,
                    width,
                    line_height,
                    target.clone(),
                    Some(text.trim().to_string()),
                )?;
            }
            if let Some(name) = &options.go_to {
                self.link_with_alt(
                    x,
                    y,
                    width,
                    line_height,
                    LinkTarget::Named(name.clone()),
                    Some(text.trim().to_string()),
                )?;
            }
            if let Some(name) = &options.destination {
                self.add_named_destination(name, x, y)?;
            }
            Ok(())
        })();
        self.state.ctm = saved;
        placed
    }

    /// The glyphs of one line, one list per visual run, with word and
    /// character spacing folded into the advances (krilla writes neither
    /// `Tw` nor `Tc`; pdfkit folds word spacing the same way).
    fn shape_line(
        &self,
        text: &str,
        paragraph_rtl: bool,
        features: &[Feature],
        word_spacing: f32,
        character_spacing: f32,
    ) -> Result<Vec<Vec<PlacedGlyph>>, ComposeError> {
        let font = self.current_font()?;
        let size = self.font_size;
        let to_units = 1000.0 / size;
        let level = if paragraph_rtl {
            Level::rtl()
        } else {
            Level::ltr()
        };
        let bidi = BidiInfo::new(text, Some(level));
        let Some(paragraph) = bidi.paragraphs.first() else {
            return Ok(Vec::new());
        };
        let (levels, runs) = bidi.visual_runs(paragraph, paragraph.range.clone());
        let space = if word_spacing != 0.0 {
            font.width(" ", size, &[])? + character_spacing
        } else {
            0.0
        };

        let mut out = Vec::with_capacity(runs.len());
        for range in runs {
            let rtl = levels.get(range.start).is_some_and(|level| level.is_rtl());
            let mut glyphs = Vec::new();
            for (chunk, offset) in chunks(
                text,
                range.clone(),
                features.is_empty() && !font.is_standard(),
                word_spacing != 0.0,
                rtl,
            ) {
                let shaped = font.shape(chunk, features, rtl)?;
                let mut placed = place(&shaped, chunk, offset);
                if let Some(last) = placed.last_mut() {
                    if word_spacing != 0.0 {
                        last.advance += (word_spacing + space) * to_units;
                    }
                }
                glyphs.extend(placed);
            }
            if character_spacing != 0.0 {
                for glyph in &mut glyphs {
                    glyph.advance += character_spacing * to_units;
                }
            }
            if !glyphs.is_empty() {
                out.push(glyphs);
            }
        }
        Ok(out)
    }
}

/// pdfkit's `rotate(angle, { origin: [x, y] })`, in degrees.
fn rotation_about(angle: f32, x: f32, y: f32) -> Matrix {
    let radians = angle.to_radians();
    let (sin, cos) = radians.sin_cos();
    let dx = x - (x * cos - y * sin);
    let dy = y - (x * sin + y * cos);
    [cos, sin, -sin, cos, dx, dy]
}

/// The pieces a run of a line is shaped in, in visual order, with their
/// byte offset in the line. pdfkit shapes word by word (a word carrying its
/// trailing space), and word by word without the spaces when word spacing
/// is set; with OpenType features, or a standard font, it shapes the whole
/// run.
fn chunks(
    text: &str,
    range: Range<usize>,
    split: bool,
    words_only: bool,
    rtl: bool,
) -> Vec<(&str, usize)> {
    let run = &text[range.clone()];
    let mut pieces: Vec<(&str, usize)> = if words_only {
        let mut out = Vec::new();
        let mut offset = 0;
        for word in run.split_inclusive(char::is_whitespace) {
            let trimmed = word.trim_end();
            if !trimmed.is_empty() {
                out.push((trimmed, range.start + offset));
            }
            offset += word.len();
        }
        out
    } else if split {
        let mut out = Vec::new();
        let mut offset = 0;
        for chunk in run.split_inclusive([' ', '\t']) {
            out.push((chunk, range.start + offset));
            offset += chunk.len();
        }
        out
    } else {
        vec![(run, range.start)]
    };
    if rtl {
        pieces.reverse();
    }
    pieces
}

/// Shaped glyphs with the bytes of the line each one stands for.
fn place(shaped: &[Shaped], chunk: &str, offset: usize) -> Vec<PlacedGlyph> {
    let mut starts: Vec<usize> = shaped.iter().map(|glyph| glyph.cluster).collect();
    starts.sort_unstable();
    starts.dedup();
    shaped
        .iter()
        .map(|glyph| {
            // The first cluster after this one, by binary search: a scan from
            // the start for every glyph made a long line quadratic.
            let end = starts
                .get(starts.partition_point(|&start| start <= glyph.cluster))
                .copied()
                .unwrap_or(chunk.len());
            PlacedGlyph {
                glyph: glyph.glyph,
                text_start: offset + glyph.cluster,
                text_end: offset + end,
                advance: glyph.advance,
                x_offset: glyph.x_offset,
                y_offset: glyph.y_offset,
            }
        })
        .collect()
}

/// Runs of white space become one space, as pdfkit's `/\s{2,}/g` does.
fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut run = 0;
    for character in text.chars() {
        if character.is_whitespace() {
            run += 1;
            if run == 1 {
                out.push(character);
            } else if run == 2 {
                out.pop();
                out.push(' ');
            }
        } else {
            run = 0;
            out.push(character);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compose::fonts::tests::liberation_sans;
    use crate::compose::{DocumentSettings, PageSetup, Sides};

    const A4: PageSetup = PageSetup {
        width: 595.28,
        height: 841.89,
        margins: Sides {
            top: 72.0,
            right: 72.0,
            bottom: 72.0,
            left: 72.0,
        },
        user_unit: 1.0,
    };

    const FR: &str = "Les présentes conditions générales régissent l'ensemble des prestations fournies par l'entreprise à ses clients, qu'il s'agisse de travaux de rénovation, d'installations neuves ou d'interventions de dépannage. Toute commande implique l'acceptation sans réserve des conditions ci-après, à l'exclusion de tout autre document. Les devis sont valables trente jours à compter de leur date d'émission ; passé ce délai, les prix peuvent être révisés en fonction de l'évolution du coût des matériaux et de la main-d'œuvre.";

    const FIXTURE: &str = include_str!("../../tests/fixtures/pdfkit-text.tsv");
    const ARABIC: &[u8] = include_bytes!("../../tests/fixtures/NotoSansArabic-Subset.ttf");
    const MONTSERRAT: &[u8] = include_bytes!("../../tests/fixtures/Montserrat-Bold-Subset.otf");

    #[derive(Debug, Clone, PartialEq)]
    struct Fragment {
        page: usize,
        text: String,
        x: f32,
        y: f32,
    }

    struct Expected {
        fragments: Vec<Fragment>,
        /// `(x, y, radius)` of each bullet.
        circles: Vec<(f32, f32, f32)>,
        end: (f32, f32, usize),
        result: Option<f32>,
        /// `(x1, y, x2, width)` of each underline or strike-through.
        rules: Vec<[f32; 4]>,
        /// `(x, y, width, height)` of each link or goTo.
        links: Vec<[f32; 4]>,
        /// `(x, y)` of each named destination, with its name.
        destinations: Vec<(String, f32, f32)>,
        /// The matrix each rotated or skewed fragment is drawn under.
        matrices: Vec<[f32; 6]>,
        /// The glyphs pdfkit encodes a text into.
        glyphs: Option<usize>,
        /// For each fragment, the word spacing and the width pdfkit stretched
        /// it to, when it stretched it.
        justified: Vec<Option<(f32, f32)>>,
    }

    fn expected(name: &str) -> Expected {
        let mut fragments = Vec::new();
        let mut circles = Vec::new();
        let mut end = None;
        let mut result = None;
        let mut rules = Vec::new();
        let mut links = Vec::new();
        let mut destinations = Vec::new();
        let mut matrices = Vec::new();
        let mut glyphs = None;
        let mut justified = Vec::new();
        let mut stretched = None;
        for line in FIXTURE.lines().filter(|line| !line.starts_with('#')) {
            let fields: Vec<&str> = line.splitn(6, '\t').collect();
            if fields[0] != name {
                continue;
            }
            let number = |index: usize| fields[index].parse::<f32>().unwrap();
            match fields[1] {
                "circle" => circles.push((number(2), number(3), number(4))),
                "rule" => rules.push([number(2), number(3), number(4), number(5)]),
                "link" => links.push([number(2), number(3), number(4), number(5)]),
                "dest" => destinations.push((fields[4].to_string(), number(2), number(3))),
                "ctm" => {
                    let values: Vec<f32> = line
                        .split('\t')
                        .skip(2)
                        .map(|value| value.parse().unwrap())
                        .collect();
                    matrices.push(values.try_into().unwrap());
                }
                "glyphs" => glyphs = Some(fields[2].parse().unwrap()),
                "justified" => stretched = Some((number(2), number(3))),
                "end" => {
                    end = Some((number(2), number(3), fields[4].parse().unwrap()));
                    result = fields.get(5).map(|value| value.parse().unwrap());
                }
                _ => {
                    let text = line.splitn(5, '\t').nth(4).unwrap().to_string();
                    fragments.push(Fragment {
                        page: fields[1].parse().unwrap(),
                        text,
                        x: number(2),
                        y: number(3),
                    });
                    justified.push(stretched.take());
                }
            }
        }
        Expected {
            fragments,
            circles,
            end: end.unwrap_or_else(|| panic!("no scenario {name}")),
            result,
            rules,
            links,
            destinations,
            matrices,
            glyphs,
            justified,
        }
    }

    fn bold() -> Vec<u8> {
        std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../fonts/LiberationSans-Bold.ttf"
        ))
        .unwrap()
    }

    /// A document as pdfkit starts one: A4, a first page, a font.
    fn document() -> Composer {
        let mut document = Composer::new(DocumentSettings {
            buffer_pages: true,
            ..DocumentSettings::default()
        })
        .unwrap();
        document.add_page(A4).unwrap();
        let sans = document.load_font(liberation_sans(), None, None).unwrap();
        document.set_font(sans).unwrap();
        document
    }

    /// What the TypeScript side does around a native `text()`: place the
    /// cursor, default the width, and add pages until the run is done.
    fn text(document: &mut Composer, text: &str, at: Option<(f32, f32)>, mut options: TextOptions) {
        if let Some((x, y)) = at {
            document.x = x;
            document.y = y;
        }
        if options.width.is_none() {
            let page = document.page().unwrap();
            options.width =
                Some((page.setup.width - document.x - page.setup.margins.right).max(0.0));
        }
        let mut step = document.text(text, &options).unwrap();
        while step == Step::NeedPage {
            document.add_page(A4).unwrap();
            step = document.resume_text().unwrap();
        }
    }

    fn unwrapped(document: &mut Composer, text: &str, x: f32, y: f32) {
        document.x = x;
        document.y = y;
        let step = document.text(text, &defaults()).unwrap();
        assert_eq!(step, Step::Done);
    }

    fn defaults() -> TextOptions {
        TextOptions {
            horizontal_scaling: 100.0,
            column_gap: 18.0,
            ..TextOptions::default()
        }
    }

    /// Every line drawn, with the top of its line box, as pdfkit reports it.
    fn fragments(document: &Composer) -> Vec<Fragment> {
        let mut out = Vec::new();
        for (page, contents) in document.pages.iter().enumerate() {
            for op in &contents.ops {
                let Op::Glyphs {
                    font,
                    size,
                    origin,
                    text,
                    ..
                } = op
                else {
                    continue;
                };
                let ascender = document.fonts[*font].vertical.ascender;
                out.push(Fragment {
                    page,
                    text: text.clone(),
                    x: origin.0,
                    y: origin.1 - ascender / 1000.0 * size,
                });
            }
        }
        out
    }

    fn assert_layout(name: &str, document: &Composer) {
        let expected = expected(name);
        let ours = fragments(document);
        let texts: Vec<&str> = ours.iter().map(|fragment| fragment.text.as_str()).collect();
        let theirs: Vec<&str> = expected
            .fragments
            .iter()
            .map(|fragment| fragment.text.as_str())
            .collect();
        assert_eq!(texts, theirs, "{name}: the lines differ from pdfkit's");
        for (ours, theirs) in ours.iter().zip(&expected.fragments) {
            assert_eq!(
                ours.page, theirs.page,
                "{name}: {:?} is on another page",
                ours.text
            );
            assert!(
                (ours.x - theirs.x).abs() < 0.01 && (ours.y - theirs.y).abs() < 0.01,
                "{name}: {:?} at ({}, {}), pdfkit puts it at ({}, {})",
                ours.text,
                ours.x,
                ours.y,
                theirs.x,
                theirs.y
            );
        }
        let (x, y, pages) = expected.end;
        assert!(
            (document.x - x).abs() < 0.01 && (document.y - y).abs() < 0.01,
            "{name}: the cursor ends at ({}, {}), pdfkit's at ({x}, {y})",
            document.x,
            document.y
        );
        assert_eq!(document.page_count(), pages, "{name}: page count");
    }

    #[test]
    fn a_paragraph_breaks_where_pdfkit_breaks_it() {
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            FR,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                ..defaults()
            },
        );
        assert_layout("paragraph", &document);
    }

    #[test]
    fn text_flows_onto_the_next_page() {
        let mut document = document();
        for _ in 0..12 {
            text(&mut document, FR, None, defaults());
        }
        assert_layout("pages", &document);
    }

    #[test]
    fn right_and_centre_alignment() {
        for (name, align) in [
            ("align_right", Align::Right),
            ("align_center", Align::Center),
        ] {
            let mut document = document();
            document.set_font_size(11.0).unwrap();
            text(
                &mut document,
                FR,
                Some((72.0, 72.0)),
                TextOptions {
                    width: Some(300.0),
                    align,
                    ..defaults()
                },
            );
            assert_layout(name, &document);
        }
    }

    #[test]
    fn helvetica_lines_sit_where_pdfkit_puts_them() {
        let mut document = document();
        let helvetica = document
            .load_font(liberation_sans(), None, Some("Helvetica"))
            .unwrap();
        document.set_font(helvetica).unwrap();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            FR,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                ..defaults()
            },
        );
        assert_layout("helvetica", &document);
    }

    #[test]
    fn a_text_laid_out_at_its_own_width_keeps_its_lines() {
        // A table measures a cell, then lays it out at the width measured:
        // the last word has to fit again, however the floats round.
        let mut document = document();
        let helvetica = document
            .load_font(liberation_sans(), None, Some("Helvetica"))
            .unwrap();
        document.set_font(helvetica).unwrap();
        document.set_font_size(9.0).unwrap();
        for text in [
            "1 190,00",
            "Évacuation des déchets et nettoyage de fin de chantier",
        ] {
            let measured = document
                .bounds_of_string(
                    text,
                    &TextOptions {
                        width: Some(193.28),
                        ..defaults()
                    },
                )
                .unwrap();
            let again = document
                .bounds_of_string(
                    text,
                    &TextOptions {
                        width: Some(measured.0),
                        ..defaults()
                    },
                )
                .unwrap();
            assert_eq!(again, measured, "{text}");
        }
    }

    #[test]
    fn indent_paragraph_gap_and_line_gap() {
        let mut document = document();
        document.set_font_size(10.0).unwrap();
        document.line_gap = 2.0;
        text(
            &mut document,
            &format!("{FR}\n{FR}"),
            Some((72.0, 100.0)),
            TextOptions {
                width: Some(250.0),
                indent: Some(20.0),
                paragraph_gap: 8.0,
                ..defaults()
            },
        );
        assert_layout("paragraphs", &document);
    }

    #[test]
    fn columns_within_a_height() {
        let mut document = document();
        document.set_font_size(9.0).unwrap();
        text(
            &mut document,
            &format!("{FR} {FR}"),
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(400.0),
                columns: 2,
                column_gap: 20.0,
                height: Some(120.0),
                ..defaults()
            },
        );
        assert_layout("columns", &document);
    }

    #[test]
    fn an_ellipsis_ends_text_cut_by_its_height() {
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            FR,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(200.0),
                height: Some(60.0),
                ellipsis: Some("…".into()),
                ..defaults()
            },
        );
        assert_layout("ellipsis", &document);
    }

    #[test]
    fn a_bold_word_inside_a_sentence() {
        let mut document = document();
        let sans = document.font.unwrap();
        let bold = document.load_font(bold(), None, None).unwrap();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            "Montant total de la prestation : ",
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(200.0),
                continued: true,
                ..defaults()
            },
        );
        document.set_font(bold).unwrap();
        // The options a continued text inherits, as the caller merges them.
        text(
            &mut document,
            "1 200,00 CHF",
            None,
            TextOptions {
                width: Some(200.0),
                continued: true,
                ..defaults()
            },
        );
        document.set_font(sans).unwrap();
        text(
            &mut document,
            " payable à trente jours net, sans escompte.",
            None,
            TextOptions {
                width: Some(200.0),
                ..defaults()
            },
        );
        assert_layout("continued", &document);
    }

    #[test]
    fn height_of_string_is_what_text_would_take() {
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        document.x = 72.0;
        document.y = 72.0;
        let options = TextOptions {
            width: Some(300.0),
            ..defaults()
        };
        let height = document.height_of_string(FR, &options).unwrap();
        let pdfkit = expected("height_of_string").result.unwrap();
        assert!(
            (height - pdfkit).abs() < 0.01,
            "{height} against pdfkit's {pdfkit}"
        );
        assert_eq!(
            (document.x, document.y),
            (72.0, 72.0),
            "measuring leaves the cursor"
        );
        assert!(document.pages[0].ops.is_empty(), "and draws nothing");

        text(&mut document, FR, None, options);
        assert!((document.y - 72.0 - height).abs() < 1e-3);
    }

    #[test]
    fn a_soft_hyphen_and_a_word_wider_than_the_line() {
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            "Les installa\u{00AD}tions électriques sont conformes",
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(90.0),
                ..defaults()
            },
        );
        assert_layout("soft_hyphen", &document);

        let mut document = self::document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            "Référence ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ABCDEFGHIJ fin",
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(120.0),
                ..defaults()
            },
        );
        assert_layout("long_word", &document);
    }

    /// One long unbroken word, cut across lines: each line used to collect
    /// and re-measure the whole rest of it, quadratic in its length.
    #[test]
    fn a_long_unbroken_word_is_cut_in_linear_time() {
        let word = "a".repeat(256 * 1024);
        let started = std::time::Instant::now();
        let mut document = self::document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            &word,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                ..defaults()
            },
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(20),
            "took {:?}",
            started.elapsed()
        );
        let drawn: usize = fragments(&document)
            .iter()
            .map(|fragment| fragment.text.len())
            .sum();
        assert_eq!(drawn, word.len(), "every piece is drawn");
    }

    /// With a supplied font, every measured chunk was cached under its own
    /// text: one long word left every rest of it there, gigabytes for a
    /// megabyte of text.
    #[test]
    fn a_long_word_does_not_fill_the_width_cache() {
        let mut document = self::document();
        let word = "a".repeat(128 * 1024);
        text(
            &mut document,
            &word,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                ..defaults()
            },
        );
        let held: usize = document
            .width_cache
            .keys()
            .map(|(_, chunk)| chunk.len())
            .sum();
        assert!(
            document
                .width_cache
                .keys()
                .all(|(_, chunk)| chunk.len() <= WIDTH_CACHE_CHUNK),
            "a chunk past {WIDTH_CACHE_CHUNK} bytes was kept"
        );
        assert!(held < 4 * 1024 * 1024, "the cache holds {held} bytes");
    }

    /// One line drawn as given: placing its glyphs scanned every cluster for
    /// each glyph, quadratic in the line's length.
    #[test]
    fn a_long_unwrapped_line_is_placed_in_linear_time() {
        let mut document = self::document();
        let line = "a".repeat(256 * 1024);
        let started = std::time::Instant::now();
        unwrapped(&mut document, &line, 72.0, 72.0);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(20),
            "took {:?}",
            started.elapsed()
        );
    }

    #[test]
    fn each_glyph_spans_to_the_next_cluster() {
        let shaped = |cluster| Shaped {
            glyph: 1,
            cluster,
            advance: 0.0,
            x_offset: 0.0,
            y_offset: 0.0,
        };
        let placed = place(&[shaped(0), shaped(0), shaped(2), shaped(5)], "abcdefg", 10);
        let spans: Vec<(usize, usize)> = placed
            .iter()
            .map(|glyph| (glyph.text_start, glyph.text_end))
            .collect();
        assert_eq!(spans, [(10, 12), (10, 12), (12, 15), (15, 17)]);
    }

    /// Moving past finite numbers would write the next line at `inf`.
    #[test]
    fn moving_the_cursor_past_finite_numbers_is_refused() {
        let mut document = self::document();
        let y = document.y;
        assert_eq!(
            document.move_down(1e38).unwrap_err().code,
            "INVALID_OPTIONS"
        );
        assert_eq!(document.move_up(1e38).unwrap_err().code, "INVALID_OPTIONS");
        assert_eq!(document.y, y, "the cursor stays where it was");
    }

    /// A line whose origin is not a finite number is left out of the page
    /// rather than written as `inf`.
    #[test]
    fn a_line_at_a_non_finite_position_is_not_written() {
        let mut document = self::document();
        document.x = f32::INFINITY;
        document.y = 80.0;
        let _ = document.text("hello", &defaults());
        document.x = 72.0;
        unwrapped(&mut document, "visible", 72.0, 100.0);
        let bytes = document.end().expect("the document ends");
        let parsed = lopdf::Document::load_mem(&bytes).unwrap();
        let page = *parsed.get_pages().values().next().unwrap();
        let content = parsed.get_page_content(page);
        let text = String::from_utf8_lossy(&content).to_lowercase();
        assert!(text.contains(" tf"), "the content is read: {text}");
        assert!(!text.contains("inf") && !text.contains("nan"), "{text}");
    }

    #[test]
    fn a_text_past_the_ceiling_is_refused() {
        let mut document = self::document();
        let error = document
            .text(&"a ".repeat(MAX_TEXT_BYTES / 2 + 1), &defaults())
            .expect_err("refused");
        assert!(error.to_string().contains("over 1048576"), "{error}");
    }

    #[test]
    fn a_first_line_is_never_left_alone_at_the_bottom() {
        let mut document = document();
        text(
            &mut document,
            FR,
            Some((72.0, 760.0)),
            TextOptions {
                width: Some(300.0),
                ..defaults()
            },
        );
        assert_layout("orphan", &document);
    }

    #[test]
    fn without_a_width_lines_are_drawn_as_given() {
        let mut document = document();
        unwrapped(&mut document, "Première\nSeconde", 100.0, 100.0);
        assert_layout("unwrapped", &document);
    }

    #[test]
    fn move_down_by_lines() {
        let mut document = document();
        text(&mut document, "A", Some((72.0, 72.0)), defaults());
        document.move_down(2.0).unwrap();
        text(&mut document, "B", None, defaults());
        assert_layout("move_down", &document);
    }

    #[test]
    fn character_and_word_spacing_and_scaling_break_where_pdfkit_does() {
        for (name, options) in [
            (
                "character_spacing",
                TextOptions {
                    character_spacing: Some(1.0),
                    ..defaults()
                },
            ),
            (
                "word_spacing",
                TextOptions {
                    word_spacing: Some(3.0),
                    ..defaults()
                },
            ),
            (
                "horizontal_scaling",
                TextOptions {
                    horizontal_scaling: 80.0,
                    ..defaults()
                },
            ),
        ] {
            let mut document = document();
            document.set_font_size(11.0).unwrap();
            text(
                &mut document,
                FR,
                Some((72.0, 72.0)),
                TextOptions {
                    width: Some(300.0),
                    ..options
                },
            );
            assert_layout(name, &document);
        }
    }

    fn glyph_ctms(document: &Composer) -> Vec<Matrix> {
        document.pages[0]
            .ops
            .iter()
            .filter_map(|op| match op {
                Op::Glyphs { ctm, .. } => Some(*ctm),
                Op::Path { .. }
                | Op::Image { .. }
                | Op::Svg { .. }
                | Op::BeginMark(_)
                | Op::EndMark => None,
            })
            .collect()
    }

    #[test]
    fn rotation_oblique_and_scaling_transform_the_glyphs() {
        let mut document = document();
        text(
            &mut document,
            "Tourné",
            Some((100.0, 100.0)),
            TextOptions {
                rotation: 90.0,
                ..defaults()
            },
        );
        let [a, b, c, d, e, f] = glyph_ctms(&document)[0];
        // 90° counter-clockwise on the page, about (100, 100).
        assert!((a.abs() + d.abs()) < 1e-5 && (b + 1.0).abs() < 1e-5 && (c - 1.0).abs() < 1e-5);
        assert!((a * 100.0 + c * 100.0 + e - 100.0).abs() < 1e-3);
        assert!((b * 100.0 + d * 100.0 + f - 100.0).abs() < 1e-3);

        let mut document = self::document();
        text(
            &mut document,
            "Penché",
            Some((72.0, 72.0)),
            TextOptions {
                oblique: Some(-0.25),
                horizontal_scaling: 50.0,
                ..defaults()
            },
        );
        let [a, _, c, _, _, _] = glyph_ctms(&document)[0];
        assert!((a - 0.5).abs() < 1e-6, "scaled horizontally: {a}");
        assert!((c + 0.25).abs() < 1e-6, "and skewed: {c}");
    }

    #[test]
    fn stroked_text_and_decorations() {
        let mut document = document();
        document.set_font_size(20.0).unwrap();
        text(
            &mut document,
            "Souligné ",
            Some((72.0, 72.0)),
            TextOptions {
                stroke: true,
                underline: true,
                strike: true,
                ..defaults()
            },
        );
        let line_height = document.current_line_height(false).unwrap();
        let visible = document
            .width_of_string("Souligné ", 0.0, 100.0, &[])
            .unwrap();
        let ops = &document.pages[0].ops;
        let Some(Op::Glyphs { fill, stroke, .. }) = ops.first() else {
            panic!("the text is drawn");
        };
        assert!(
            fill.is_none() && stroke.is_some(),
            "stroke only, as pdfkit's mode 1"
        );
        let lines: Vec<&[Segment]> = ops
            .iter()
            .filter_map(|op| match op {
                Op::Path { segments, .. } => Some(&segments[..]),
                Op::Glyphs { .. }
                | Op::Image { .. }
                | Op::Svg { .. }
                | Op::BeginMark(_)
                | Op::EndMark => None,
            })
            .collect();
        assert_eq!(lines.len(), 2, "an underline and a strike-through");
        let [Segment::Move(x0, y0), Segment::Line(x1, _)] = lines[0] else {
            panic!("a straight line");
        };
        // pdfkit: 2 points thick at 20 points, under the line box.
        assert!((y0 - (72.0 + line_height - 2.0)).abs() < 1e-3);
        assert_eq!(*x0, 72.0);
        assert!(
            (x1 - 72.0 - visible).abs() < 0.01,
            "the trailing space is underlined, as pdfkit does"
        );
        let [Segment::Move(_, strike), _] = lines[1] else {
            panic!("a straight line");
        };
        assert!((strike - (72.0 + line_height / 2.0)).abs() < 1e-3);
    }

    /// hayro hands filled-and-stroked text over twice, a fill then a
    /// stroke; it used to read back with every letter doubled.
    #[test]
    fn filled_and_stroked_text_reads_back_once() {
        let mut document = document();
        text(
            &mut document,
            "Contour",
            Some((72.0, 72.0)),
            TextOptions {
                fill: true,
                stroke: true,
                ..defaults()
            },
        );
        let bytes = document.end().unwrap();
        assert_eq!(crate::extract_text(&bytes, 0).unwrap(), "Contour");
    }

    #[test]
    fn links_and_destinations_are_written() {
        let mut document = document();
        text(
            &mut document,
            "Site",
            Some((72.0, 72.0)),
            TextOptions {
                link: Some(LinkTarget::Uri("https://c9up.dev".into())),
                ..defaults()
            },
        );
        text(
            &mut document,
            "Vers les conditions",
            Some((72.0, 100.0)),
            TextOptions {
                go_to: Some("conditions".into()),
                ..defaults()
            },
        );
        document.add_page(A4).unwrap();
        text(
            &mut document,
            "Conditions",
            Some((72.0, 72.0)),
            TextOptions {
                destination: Some("conditions".into()),
                link: Some(LinkTarget::Page(0)),
                ..defaults()
            },
        );
        let bytes = document.end().unwrap();
        let parsed = lopdf::Document::load_mem(&bytes).unwrap();
        let first = *parsed.get_pages().get(&1).unwrap();
        let annotations = parsed.get_page_annotations(first).unwrap();
        assert_eq!(annotations.len(), 2);
        let uri = annotations.iter().find_map(|annotation| {
            let action = annotation.get(b"A").ok()?;
            let action = match action {
                lopdf::Object::Reference(id) => parsed.get_dictionary(*id).ok()?,
                lopdf::Object::Dictionary(dictionary) => dictionary,
                _ => return None,
            };
            action.get(b"URI").ok()?.as_str().ok().map(<[u8]>::to_vec)
        });
        assert_eq!(uri.as_deref(), Some(&b"https://c9up.dev"[..]));
        let names = parsed.catalog().unwrap().get(b"Names").is_ok();
        assert!(names, "the destination is in the name tree");
    }

    #[test]
    fn a_link_must_go_somewhere_that_exists() {
        let mut document = document();
        text(
            &mut document,
            "Nulle part",
            None,
            TextOptions {
                go_to: Some("missing".into()),
                ..defaults()
            },
        );
        assert_eq!(document.end().unwrap_err().code, "INVALID_LINK");

        let mut document = self::document();
        text(
            &mut document,
            "Page 9",
            None,
            TextOptions {
                link: Some(LinkTarget::Page(9)),
                ..defaults()
            },
        );
        assert_eq!(document.end().unwrap_err().code, "INVALID_LINK");

        let mut document = self::document();
        let refused = document.text(
            "Clique",
            &TextOptions {
                width: Some(200.0),
                link: Some(LinkTarget::Uri("javascript:alert(1)".into())),
                ..defaults()
            },
        );
        assert_eq!(refused.unwrap_err().code, "INVALID_LINK");
    }

    /// What the TypeScript `list()` hands over: each item flattened with
    /// its level, labelled, measured as pdfkit measures a list.
    fn list(
        document: &mut Composer,
        items: &[(u32, &str)],
        kind: &str,
        at: (f32, f32),
        width: Option<f32>,
    ) {
        document.x = at.0;
        document.y = at.1;
        let ascender = document.current_font().unwrap().vertical.ascender;
        let unit = (ascender / 1000.0 * document.font_size()).round();
        let radius = unit / 3.0;
        let (indent, item_indent) = if kind == "bullet" {
            (radius * 5.0, radius * 8.0)
        } else {
            (unit * 2.0, unit * 2.0)
        };
        let mut numbers: Vec<u32> = Vec::new();
        for (level, text) in items {
            let depth = *level as usize;
            numbers.truncate(depth);
            numbers.resize(depth, 0);
            numbers[depth - 1] += 1;
            let n = numbers[depth - 1];
            let marker = match kind {
                "bullet" => ListMarker::Bullet {
                    radius,
                    mid_line: unit / 2.0,
                },
                "numbered" => ListMarker::Label(format!("{n}.")),
                _ => ListMarker::Label(format!(
                    "{}.",
                    char::from(b'A' + ((n - 1) % 26) as u8)
                        .to_string()
                        .repeat(((n - 1) / 26 + 1) as usize)
                )),
            };
            let width = width.unwrap_or_else(|| {
                let page = document.page().unwrap();
                page.setup.width - document.x - page.setup.margins.right
            });
            let options = TextOptions {
                width: Some(width),
                ..defaults()
            };
            let item = ListItem {
                level: *level,
                marker,
                indent,
                item_indent,
            };
            let mut step = document.list_item(text, &options, item).unwrap();
            while step == Step::NeedPage {
                document.add_page(A4).unwrap();
                step = document.resume_text().unwrap();
            }
        }
    }

    fn bullets(document: &Composer) -> Vec<(f32, f32)> {
        document.pages[0]
            .ops
            .iter()
            .filter_map(|op| match op {
                Op::Path { segments, .. } => match segments.first() {
                    Some(Segment::Move(x, y)) => Some((*x, *y)),
                    _ => None,
                },
                Op::Glyphs { .. }
                | Op::Image { .. }
                | Op::Svg { .. }
                | Op::BeginMark(_)
                | Op::EndMark => None,
            })
            .collect()
    }

    #[test]
    fn lists_lay_out_as_pdfkit_lays_them_out() {
        let items = [
            (
                1,
                "Premier élément assez long pour passer à la ligne suivante de la colonne",
            ),
            (2, "Sous-élément"),
            (2, "Autre sous-élément"),
            (1, "Dernier"),
        ];
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        list(&mut document, &items, "bullet", (72.0, 72.0), Some(200.0));
        assert_layout("list_bullet", &document);
        let expected = expected("list_bullet").circles;
        let ours = bullets(&document);
        assert_eq!(ours.len(), expected.len());
        for ((x, y), (cx, cy, radius)) in ours.iter().zip(&expected) {
            // A circle starts at its leftmost point.
            assert!(
                (x - (cx - radius)).abs() < 0.01 && (y - cy).abs() < 0.01,
                "bullet at ({x}, {y}), pdfkit's centre ({cx}, {cy})"
            );
        }

        let mut document = self::document();
        document.set_font_size(11.0).unwrap();
        let numbered = [
            (1, "Un"),
            (2, "Un point un"),
            (2, "Un point deux, plus long, pour couper la ligne ici même"),
            (1, "Deux"),
        ];
        list(
            &mut document,
            &numbered,
            "numbered",
            (72.0, 72.0),
            Some(200.0),
        );
        assert_layout("list_numbered", &document);

        let mut document = self::document();
        document.set_font_size(11.0).unwrap();
        list(
            &mut document,
            &[(1, "Alpha"), (1, "Bravo"), (1, "Charlie")],
            "lettered",
            (72.0, 72.0),
            None,
        );
        assert_layout("list_lettered", &document);
    }

    #[test]
    fn the_text_reads_back() {
        let mut document = document();
        text(
            &mut document,
            FR,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                ..defaults()
            },
        );
        let bytes = document.end().unwrap();
        let read = crate::extract_text(&bytes, 0).unwrap();
        let words = |text: &str| {
            text.split_whitespace()
                .map(str::to_string)
                .collect::<Vec<_>>()
        };
        assert_eq!(words(&read), words(FR));
    }

    #[test]
    fn a_right_to_left_paragraph_is_in_visual_order_and_aligned_right() {
        let mut document = document();
        let font = document.load_font(ARABIC.to_vec(), None, None).unwrap();
        document.set_font(font).unwrap();
        let line = "مرحبا بالعالم";
        text(
            &mut document,
            line,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                ..defaults()
            },
        );
        let Some(Op::Glyphs { origin, glyphs, .. }) = document.pages[0].ops.first() else {
            panic!("the line is drawn");
        };
        let width: f32 = glyphs.iter().map(|glyph| glyph.advance).sum::<f32>() / 1000.0 * 12.0;
        assert!(
            (origin.0 + width - 372.0).abs() < 0.5,
            "the line ends at the right edge: starts at {} and is {width} wide",
            origin.0
        );
        // Visual order: the first glyph drawn is the last letter written.
        assert!(glyphs[0].text_start > glyphs[glyphs.len() - 1].text_start);

        // And it reads back in the order it was written.
        let bytes = document.end().unwrap();
        let read = crate::extract_text(&bytes, 0).unwrap();
        assert_eq!(
            read.split_whitespace().collect::<Vec<_>>(),
            ["مرحبا", "بالعالم"]
        );
    }

    #[test]
    fn justified_lines_fill_the_width_but_the_last() {
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            FR,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                align: Align::Justify,
                ..defaults()
            },
        );
        let widths: Vec<f32> = document.pages[0]
            .ops
            .iter()
            .filter_map(|op| {
                let Op::Glyphs { glyphs, size, .. } = op else {
                    return None;
                };
                // The last glyph's advance carries the word spacing past the
                // line's end; what is drawn stops before it.
                let drawn: f32 = glyphs[..glyphs.len() - 1]
                    .iter()
                    .map(|glyph| glyph.advance)
                    .sum();
                Some((drawn + 600.0) / 1000.0 * size)
            })
            .collect();
        assert_eq!(widths.len(), 9);
        let (body, last) = widths.split_at(8);
        for width in body {
            assert!(
                (width - 300.0).abs() < 8.0,
                "a justified line spans the width: {width}"
            );
        }
        assert!(
            last[0] < 250.0,
            "the last line is not stretched: {}",
            last[0]
        );
    }
    /// pdfkit slices its strings by UTF-16 unit; these are all in the BMP.
    fn slice(text: &str, from: usize, to: usize) -> String {
        text.chars().skip(from).take(to - from).collect()
    }

    /// For each fragment drawn: its font, size, text and the points its
    /// glyphs advance, word spacing included.
    fn advances(document: &Composer) -> Vec<(usize, f32, String, f32)> {
        let mut out = Vec::new();
        for contents in &document.pages {
            for op in &contents.ops {
                if let Op::Glyphs {
                    font,
                    size,
                    text,
                    glyphs,
                    ..
                } = op
                {
                    let total: f32 = glyphs.iter().map(|glyph| glyph.advance).sum();
                    out.push((*font, *size, text.clone(), total / 1000.0 * size));
                }
            }
        }
        out
    }

    /// Each line pdfkit stretches to its width is stretched here to the same
    /// width, and the ones it leaves alone (a paragraph's last line, the
    /// pieces of a line a bold word cuts) are left alone.
    fn assert_stretched(name: &str, document: &Composer) {
        let expected = expected(name);
        let drawn = advances(document);
        assert_eq!(drawn.len(), expected.justified.len(), "{name}: fragments");
        assert!(
            expected.justified.iter().any(Option::is_some)
                && expected.justified.iter().any(Option::is_none),
            "{name}: pdfkit stretches some lines and not others"
        );
        for ((font, size, text, advance), stretch) in drawn.iter().zip(&expected.justified) {
            let face = &document.fonts[*font];
            match stretch {
                Some((spacing, width)) => {
                    // The last word carries its spacing past the line's end.
                    let space = face.width(" ", *size, &[]).unwrap();
                    assert!(
                        (advance - spacing - space - width).abs() < 0.05,
                        "{name}: {text:?} spans {} of the {width} pdfkit stretches it to",
                        advance - spacing - space
                    );
                }
                None => {
                    let natural = face.width(text, *size, &[]).unwrap();
                    assert!(
                        (advance - natural).abs() < 0.05,
                        "{name}: {text:?} is stretched to {advance}, pdfkit leaves it at {natural}"
                    );
                }
            }
        }
    }

    #[test]
    fn justified_lines_are_stretched_where_pdfkit_stretches_them() {
        let justified = TextOptions {
            width: Some(300.0),
            align: Align::Justify,
            ..defaults()
        };
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        text(&mut document, FR, Some((72.0, 72.0)), justified.clone());
        assert_layout("justify", &document);
        assert_stretched("justify", &document);

        // Each paragraph ends on a line left as it is, not only the text.
        let mut document = self::document();
        document.set_font_size(11.0).unwrap();
        let paragraphs = format!(
            "{}\n{}\n{}",
            slice(FR, 0, 150),
            slice(FR, 100, 260),
            slice(FR, 200, 330)
        );
        text(&mut document, &paragraphs, Some((72.0, 72.0)), justified);
        assert_layout("justify_paragraphs", &document);
        assert_stretched("justify_paragraphs", &document);
    }

    #[test]
    fn a_bold_word_in_a_justified_sentence_is_cut_and_aligned_like_the_rest() {
        let mut document = document();
        let sans = document.font.unwrap();
        let bold = document.load_font(bold(), None, None).unwrap();
        document.set_font_size(11.0).unwrap();
        let justified = TextOptions {
            width: Some(250.0),
            align: Align::Justify,
            continued: true,
            ..defaults()
        };
        text(
            &mut document,
            "Montant total de la prestation, hors taxes et hors frais de déplacement : ",
            Some((72.0, 72.0)),
            justified.clone(),
        );
        document.set_font(bold).unwrap();
        text(&mut document, "1 200,00 CHF", None, justified.clone());
        document.set_font(sans).unwrap();
        text(
            &mut document,
            " payable à trente jours net, sans escompte ni retenue de garantie.",
            None,
            TextOptions {
                continued: false,
                ..justified
            },
        );
        assert_layout("justify_continued", &document);
        assert_stretched("justify_continued", &document);
    }

    #[test]
    fn columns_are_eighteen_points_apart_unless_told_otherwise() {
        assert_eq!(defaults().column_gap, 18.0);
        let mut document = document();
        document.set_font_size(9.0).unwrap();
        text(
            &mut document,
            &format!("{FR} {FR}"),
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(400.0),
                columns: 2,
                height: Some(120.0),
                ..defaults()
            },
        );
        assert_layout("column_gap_default", &document);
    }

    #[test]
    fn an_ellipsis_of_true_is_the_ellipsis_character() {
        // The TypeScript side resolves `true` to this before it gets here.
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            FR,
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(200.0),
                height: Some(60.0),
                ellipsis: Some("…".into()),
                ..defaults()
            },
        );
        assert_layout("ellipsis_true", &document);
    }

    #[test]
    fn indent_all_lines_indents_every_line_of_every_paragraph() {
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            &format!("{FR}\nSeconde ligne du paragraphe, assez longue pour être coupée."),
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                indent: Some(20.0),
                indent_all_lines: true,
                ..defaults()
            },
        );
        assert_layout("indent_all_lines", &document);
    }

    #[test]
    fn a_soft_hyphen_at_the_break_is_drawn() {
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        text(
            &mut document,
            "Les installa\u{00AD}tions électriques sont conformes",
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(62.0),
                ..defaults()
            },
        );
        assert_layout("soft_hyphen_break", &document);
        let lines: Vec<String> = fragments(&document)
            .into_iter()
            .map(|fragment| fragment.text)
            .collect();
        assert_eq!(lines[0], "Les installa-", "a visible hyphen ends the line");
        assert_eq!(lines[1], "tions ");
    }

    #[test]
    fn without_line_breaks_the_cursor_moves_along_the_line() {
        let mut document = document();
        document.set_font_size(11.0).unwrap();
        unwrapped(&mut document, "Première partie", 72.0, 72.0);
        document.text(" et la suite", &defaults()).unwrap();
        // Back to wrapping, from where the cursor stopped.
        text(
            &mut document,
            " jusqu'au bout de la ligne qui ne coupe pas même quand elle dépasse largement la marge droite de la page",
            None,
            defaults(),
        );
        assert_layout("line_break_false", &document);
    }

    #[test]
    fn features_change_the_glyphs_pdfkit_changes() {
        let font = |document: &mut Composer| {
            let font = document.load_font(MONTSERRAT.to_vec(), None, None).unwrap();
            document.set_font(font).unwrap();
            document.set_font_size(24.0).unwrap();
        };
        let smcp = parse_features(&["smcp".to_string()]).unwrap();
        for (name, features) in [("feature_smcp", &smcp[..]), ("feature_smcp_off", &[][..])] {
            let mut document = document();
            font(&mut document);
            let options = TextOptions {
                features: (!features.is_empty()).then(|| vec!["smcp".to_string()]),
                ..defaults()
            };
            text(&mut document, "Office Total", Some((72.0, 72.0)), options);
            assert_layout(name, &document);
            let width = document
                .width_of_string("Office Total", 0.0, 100.0, features)
                .unwrap();
            let pdfkit = expected(name).result.unwrap();
            assert!(
                (width - pdfkit).abs() < 0.01,
                "{name}: {width} against pdfkit's {pdfkit}"
            );
        }

        // Ligatures are on by default: "ffi" is one glyph, as pdfkit shapes it.
        let mut document = self::document();
        font(&mut document);
        text(
            &mut document,
            "office affluent fifille",
            Some((72.0, 72.0)),
            defaults(),
        );
        assert_layout("feature_ligatures", &document);
        let Some(Op::Glyphs { glyphs, .. }) = document.pages[0].ops.first() else {
            panic!("the line is drawn");
        };
        assert_eq!(Some(glyphs.len()), expected("feature_ligatures").glyphs);
        assert!(glyphs.len() < "office affluent fifille".chars().count());
    }

    /// Word by word, a kerning pair between a space and a letter is lost, as
    /// pdfkit loses it; with `features`, the line is shaped as one run and
    /// keeps it, as pdfkit does.
    #[test]
    fn features_keep_the_kerning_around_spaces() {
        let drawn = |features: Option<Vec<String>>| {
            let mut document = document();
            document.set_font_size(100.0).unwrap();
            let options = TextOptions {
                features,
                ..defaults()
            };
            text(&mut document, "T A", Some((72.0, 72.0)), options);
            let Some(Op::Glyphs { glyphs, .. }) = document.pages[0].ops.first() else {
                panic!("the line is drawn");
            };
            // Thousandths of an em at 100 points: tenths of a point.
            glyphs.iter().map(|glyph| glyph.advance).sum::<f32>() / 10.0
        };
        let word_by_word = drawn(None);
        let kerned = drawn(Some(vec!["kern".to_string()]));
        let mut document = document();
        document.set_font_size(100.0).unwrap();
        let kern = parse_features(&["kern".to_string()]).unwrap();
        let measured = document.width_of_string("T A", 0.0, 100.0, &kern).unwrap();
        let unkerned = document.width_of_string("T A", 0.0, 100.0, &[]).unwrap();
        assert!(
            kerned < word_by_word - 1.0,
            "T and A pull in around the space: {kerned} against {word_by_word}"
        );
        assert!(
            (kerned - measured).abs() < 0.01,
            "{kerned} drawn, {measured} measured"
        );
        assert!(
            (word_by_word - unkerned).abs() < 0.01,
            "{word_by_word} drawn, {unkerned} measured"
        );
    }

    #[test]
    fn every_baseline_puts_the_text_where_pdfkit_puts_it() {
        let baselines = [
            Baseline::Alphabetic,
            Baseline::Top,
            Baseline::Bottom,
            Baseline::Middle,
            Baseline::Hanging,
            Baseline::Mathematical,
            Baseline::Bottom, // ideographic
            Baseline::SvgMiddle,
            Baseline::Middle, // svg-central
            Baseline::Offset(4.0),
            Baseline::Offset(-3.0),
        ];
        let mut document = document();
        document.set_font_size(14.0).unwrap();
        for (index, baseline) in baselines.iter().enumerate() {
            let label = match baseline {
                Baseline::Offset(offset) => format!("{offset}"),
                _ => [
                    "alphabetic",
                    "top",
                    "bottom",
                    "middle",
                    "hanging",
                    "mathematical",
                    "ideographic",
                    "svg-middle",
                    "svg-central",
                ][index]
                    .to_string(),
            };
            text(
                &mut document,
                &format!("Base {label}"),
                Some((72.0, 72.0 + index as f32 * 30.0)),
                TextOptions {
                    baseline: *baseline,
                    ..defaults()
                },
            );
        }
        assert_layout("baseline_values", &document);
    }

    #[test]
    fn rotation_and_oblique_place_the_glyphs_under_pdfkits_matrix() {
        let close = |ours: Matrix, theirs: [f32; 6], what: &str| {
            for (index, (ours, theirs)) in ours.iter().zip(theirs).enumerate() {
                assert!(
                    (ours - theirs).abs() < 0.01,
                    "{what}: {ours:?} against pdfkit's {theirs:?} at {index}"
                );
            }
        };
        let mut document = document();
        text(
            &mut document,
            "Texte tourné de 90°",
            Some((200.0, 300.0)),
            TextOptions {
                rotation: 90.0,
                ..defaults()
            },
        );
        text(
            &mut document,
            "Texte tourné de 30°",
            Some((200.0, 400.0)),
            TextOptions {
                rotation: 30.0,
                ..defaults()
            },
        );
        assert_layout("rotation", &document);
        let pdfkit = expected("rotation");
        for (ours, theirs) in glyph_ctms(&document).into_iter().zip(&pdfkit.matrices) {
            close(ours, *theirs, "rotation");
        }

        let mut document = self::document();
        let skew = |degrees: f32| -degrees.to_radians().tan();
        for (label, at, options) in [
            (
                "Penché par défaut",
                (72.0, 72.0),
                TextOptions {
                    oblique: Some(-0.25),
                    ..defaults()
                },
            ),
            (
                "Penché de 20°",
                (72.0, 100.0),
                TextOptions {
                    oblique: Some(skew(20.0)),
                    ..defaults()
                },
            ),
            (
                "Penché et relevé",
                (72.0, 130.0),
                TextOptions {
                    oblique: Some(skew(20.0)),
                    baseline: Baseline::Middle,
                    ..defaults()
                },
            ),
        ] {
            text(&mut document, label, Some(at), options);
        }
        assert_layout("oblique", &document);
        let pdfkit = expected("oblique");
        assert_eq!(pdfkit.matrices.len(), 3);
        for (ours, theirs) in glyph_ctms(&document).into_iter().zip(&pdfkit.matrices) {
            close(ours, *theirs, "oblique");
        }
    }

    #[test]
    fn underlines_and_strikes_are_drawn_where_and_as_thick_as_pdfkit_draws_them() {
        let mut document = document();
        document.set_font_size(9.0).unwrap();
        text(
            &mut document,
            "Petit souligné ",
            Some((72.0, 72.0)),
            TextOptions {
                underline: true,
                ..defaults()
            },
        );
        document.set_font_size(20.0).unwrap();
        text(
            &mut document,
            "Souligné barré ",
            Some((72.0, 100.0)),
            TextOptions {
                underline: true,
                strike: true,
                ..defaults()
            },
        );
        document.set_font_size(35.0).unwrap();
        text(
            &mut document,
            "Grand",
            Some((72.0, 140.0)),
            TextOptions {
                strike: true,
                ..defaults()
            },
        );
        document.set_font_size(14.0).unwrap();
        text(
            &mut document,
            "Aligné à droite souligné",
            Some((72.0, 200.0)),
            TextOptions {
                width: Some(300.0),
                align: Align::Right,
                underline: true,
                ..defaults()
            },
        );
        assert_layout("underline_strike", &document);
        let rules: Vec<[f32; 4]> = document.pages[0]
            .ops
            .iter()
            .filter_map(|op| match op {
                Op::Path {
                    segments,
                    stroke: Some(stroke),
                    ..
                } => match &segments[..] {
                    [Segment::Move(x1, y), Segment::Line(x2, _)] => {
                        Some([*x1, *y, *x2, stroke.style.width])
                    }
                    _ => None,
                },
                _ => None,
            })
            .collect();
        let theirs = expected("underline_strike").rules;
        assert_eq!(rules.len(), theirs.len(), "{rules:?} against {theirs:?}");
        // Each rule, down to the space the line ends on, is pdfkit's.
        for (ours, theirs) in rules.iter().zip(&theirs) {
            for (ours, theirs) in ours.iter().zip(theirs) {
                assert!(
                    (ours - theirs).abs() < 0.01,
                    "{rules:?} against pdfkit's {theirs:?}"
                );
            }
        }
    }

    /// pdfkit's link over a justified line is its text width plus the word
    /// spacing of every word but one, the space ending the line counted, so
    /// it can run past the line's width. Recorded with pdfkit 0.19.1 (the
    /// one in node_modules): link rectangles of `doc.text(..., { width: 300,
    /// align: "justify", link })`, Liberation Sans 12 at (72, 72).
    #[test]
    fn a_link_over_a_justified_line_is_as_wide_as_pdfkits() {
        let mut document = document();
        text(
            &mut document,
            "Les presentes conditions generales regissent lensemble des prestations fournies par lentreprise a ses clients",
            Some((72.0, 72.0)),
            TextOptions {
                width: Some(300.0),
                align: Align::Justify,
                link: Some(LinkTarget::Uri("http://a.b".into())),
                ..defaults()
            },
        );
        let links = &document.pages[0].links;
        let theirs = [(72.0, 303.334), (85.799, 303.334), (99.598, 56.021)];
        assert_eq!(links.len(), theirs.len());
        for (link, (top, width)) in links.iter().zip(theirs) {
            assert!((link.left - 72.0).abs() < 0.01);
            assert!((link.top - top).abs() < 0.01, "top {} / {top}", link.top);
            assert!(
                (link.right - link.left - width).abs() < 0.01,
                "width {} against pdfkit's {width}",
                link.right - link.left
            );
        }
    }

    #[test]
    fn links_and_destinations_cover_the_text_as_pdfkit_places_them() {
        let mut document = document();
        let uri = |url: &str| Some(LinkTarget::Uri(url.into()));
        text(
            &mut document,
            "Un lien externe",
            Some((72.0, 72.0)),
            TextOptions {
                link: uri("https://example.com/"),
                ..defaults()
            },
        );
        text(
            &mut document,
            "Vers la destination",
            Some((72.0, 100.0)),
            TextOptions {
                go_to: Some("cible".into()),
                ..defaults()
            },
        );
        text(
            &mut document,
            "Un lien sur un paragraphe qui est coupé en plusieurs lignes dans la largeur donnée",
            Some((72.0, 130.0)),
            TextOptions {
                width: Some(150.0),
                link: uri("https://example.com/long"),
                ..defaults()
            },
        );
        text(
            &mut document,
            "Cible",
            Some((72.0, 250.0)),
            TextOptions {
                destination: Some("cible".into()),
                ..defaults()
            },
        );
        text(
            &mut document,
            "Centré",
            Some((72.0, 280.0)),
            TextOptions {
                width: Some(300.0),
                align: Align::Center,
                link: uri("https://example.com/centre"),
                ..defaults()
            },
        );
        assert_layout("link_rectangles", &document);
        let expected = expected("link_rectangles");
        let links = &document.pages[0].links;
        assert_eq!(links.len(), expected.links.len());
        // A link covers the space after the last word, as pdfkit's does.
        for (link, theirs) in links.iter().zip(&expected.links) {
            let ours = [
                link.left,
                link.top,
                link.right - link.left,
                link.bottom - link.top,
            ];
            for (ours, theirs) in ours.iter().zip(theirs) {
                assert!(
                    (ours - theirs).abs() < 0.01,
                    "a link at {ours:?}, pdfkit's at {theirs:?}"
                );
            }
        }
        assert_eq!(document.destinations.len(), 1);
        let point = &document.destinations[0];
        let (name, x, y) = &expected.destinations[0];
        assert_eq!(&point.name, name);
        assert!((point.x - x).abs() < 0.01 && (point.y - y).abs() < 0.01);
    }
}
