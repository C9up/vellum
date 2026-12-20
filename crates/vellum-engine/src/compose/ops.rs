//! What a page draws, kept until the document is written.
//!
//! krilla writes pages one after the other and cannot go back to one, while
//! a document may: a footer saying "page 3 of 12" is written on page 3 once
//! page 12 exists. So each page keeps its drawing as a list, laid out and
//! positioned already, each operation with the state it was drawn in, and
//! the list is played into krilla when the document ends.

use std::sync::Arc;

use krilla::geom::{Point, Size};
use krilla::num::NormalizedF32;
use krilla::paint::{Fill, FillRule, Stroke};
use krilla::surface::Surface;
use krilla::text::{GlyphId, KrillaGlyph};

use super::fonts::LoadedFont;
use super::graphics::{
    build_path, krilla_transform, maps_finitely, segment_bounds, Clip, Matrix, Paint, PaintBook,
    Segment, StrokeStyle,
};
use super::images::LoadedImage;

/// One glyph of a run, as shaping placed it, in thousandths of an em.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PlacedGlyph {
    pub glyph: u32,
    /// The bytes of the run's text this glyph stands for.
    pub text_start: usize,
    pub text_end: usize,
    pub advance: f32,
    pub x_offset: f32,
    pub y_offset: f32,
}

/// How a shape is filled.
#[derive(Debug, Clone, PartialEq)]
pub struct FillSpec {
    pub paint: Paint,
    pub opacity: f32,
    pub rule: FillRule,
}

/// How a shape is stroked.
#[derive(Debug, Clone, PartialEq)]
pub struct StrokeSpec {
    pub paint: Paint,
    pub opacity: f32,
    pub style: StrokeStyle,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Op {
    /// Glyphs of one font, one size, drawn from `origin` (the baseline, in
    /// the user space `ctm` maps to the page).
    Glyphs {
        font: usize,
        size: f32,
        origin: (f32, f32),
        /// What the glyphs say, so the document can be searched and copied
        /// from.
        text: String,
        glyphs: Vec<PlacedGlyph>,
        fill: Option<FillSpec>,
        stroke: Option<StrokeSpec>,
        ctm: Matrix,
        clips: Arc<Vec<Clip>>,
    },
    /// An image, drawn into `[0, size]` of the user space `ctm` maps.
    Image {
        image: usize,
        size: Size,
        ctm: Matrix,
        opacity: f32,
        clips: Arc<Vec<Clip>>,
    },
    /// An SVG drawing, scaled to `size` in the user space `ctm` maps.
    Svg {
        svg: usize,
        size: Size,
        ctm: Matrix,
        clips: Arc<Vec<Clip>>,
    },
    /// The start of a marked sequence, by its handle (see `tagging`).
    BeginMark(usize),
    EndMark,
    /// A path in user space, filled, stroked or both.
    Path {
        segments: Arc<[Segment]>,
        fill: Option<FillSpec>,
        stroke: Option<StrokeSpec>,
        ctm: Matrix,
        clips: Arc<Vec<Clip>>,
    },
}

impl Op {
    /// The clips a drawing operation is under; `None` for a mark, which
    /// stands outside every clip so marked content and clips never overlap.
    fn clips(&self) -> Option<&Arc<Vec<Clip>>> {
        match self {
            Op::Glyphs { clips, .. }
            | Op::Path { clips, .. }
            | Op::Image { clips, .. }
            | Op::Svg { clips, .. } => Some(clips),
            Op::BeginMark(_) | Op::EndMark => None,
        }
    }
}

/// The paint krilla takes. A tiling pattern is drawn into a stream of its
/// own: one tile `x_step` by `y_step`, starting at the box's corner, with
/// the drawing again for each neighbouring copy that reaches into it. Used
/// uncoloured, every path of the tile is painted in the colour given, as a
/// reader paints a PDF uncoloured pattern.
fn paint(surface: &mut Surface, paint: Paint, resources: &Resources<'_>) -> krilla::paint::Paint {
    let Paint::Pattern(index, tint) = paint else {
        return resources.paints.krilla(paint);
    };
    let Some(pattern) = resources.paints.patterns.get(index) else {
        return resources.paints.krilla(Paint::BLACK);
    };
    let tinted: Vec<Op>;
    let ops = match tint {
        None => &pattern.ops,
        Some(colour) => {
            tinted = pattern
                .ops
                .iter()
                .cloned()
                .map(|mut op| {
                    if let Op::Path { fill, stroke, .. } = &mut op {
                        if let Some(fill) = fill {
                            fill.paint = Paint::Colour(colour);
                        }
                        if let Some(stroke) = stroke {
                            stroke.paint = Paint::Colour(colour);
                        }
                    }
                    op
                })
                .collect();
            &tinted
        }
    };
    let (x0, y0, x1, y1) = pattern.bbox;
    let ((first_x, _), (first_y, _)) = pattern.reach();
    let mut builder = surface.stream_builder();
    {
        let mut tile = builder.surface();
        for column in first_x..=0 {
            for row in first_y..=0 {
                let shift = [
                    1.0,
                    0.0,
                    0.0,
                    1.0,
                    column as f32 * pattern.x_step - x0,
                    row as f32 * pattern.y_step - y0,
                ];
                tile.push_transform(&krilla_transform(shift));
                if let Ok(Some(clip)) = build_path(&[
                    Segment::Move(x0, y0),
                    Segment::Line(x1, y0),
                    Segment::Line(x1, y1),
                    Segment::Line(x0, y1),
                    Segment::Close,
                ]) {
                    tile.push_clip_path(&clip, &FillRule::NonZero);
                }
                replay(&mut tile, ops, resources, &[], &[]);
                tile.pop();
                tile.pop();
            }
        }
        tile.finish();
    }
    krilla::paint::Pattern {
        stream: builder.finish(),
        transform: krilla_transform([1.0, 0.0, 0.0, 1.0, x0, y0]),
        width: pattern.x_step,
        height: pattern.y_step,
    }
    .into()
}

fn fill(surface: &mut Surface, spec: &FillSpec, resources: &Resources<'_>) -> Fill {
    Fill {
        paint: paint(surface, spec.paint, resources),
        opacity: NormalizedF32::new(spec.opacity).unwrap_or(NormalizedF32::ONE),
        rule: spec.rule,
    }
}

fn stroke(surface: &mut Surface, spec: &StrokeSpec, resources: &Resources<'_>) -> Stroke {
    Stroke {
        paint: paint(surface, spec.paint, resources),
        width: spec.style.width,
        miter_limit: spec.style.miter_limit,
        line_cap: spec.style.cap,
        line_join: spec.style.join,
        opacity: NormalizedF32::new(spec.opacity).unwrap_or(NormalizedF32::ONE),
        dash: spec.style.krilla_dash(),
    }
}

/// What the operations of a page refer to.
pub struct Resources<'a> {
    pub fonts: &'a [LoadedFont],
    pub svgs: &'a [usvg::Tree],
    pub images: &'a [LoadedImage],
    pub paints: &'a PaintBook,
}

/// What a page's marks answered, by mark handle, in the order drawn.
pub type Marked = Vec<(usize, krilla::tagging::Identifier)>;

pub fn replay(
    surface: &mut Surface,
    ops: &[Op],
    resources: &Resources<'_>,
    marks: &[super::tagging::Mark],
    held: &[bool],
) -> Marked {
    let mut marked = Vec::new();
    let mut open = false;
    let mut index = 0;
    while index < ops.len() {
        let Some(clips) = ops[index].clips().cloned() else {
            match ops[index] {
                Op::BeginMark(id) if !open => {
                    let tagged = |mark: &&super::tagging::Mark| {
                        matches!(mark, super::tagging::Mark::Artifact(_))
                            || held.get(id).copied().unwrap_or(false)
                    };
                    if let Some(mark) = marks.get(id).filter(tagged) {
                        let identifier = surface.start_tagged(super::tagging::content_tag(mark));
                        marked.push((id, identifier));
                        open = true;
                    }
                }
                Op::EndMark if open => {
                    surface.end_tagged();
                    open = false;
                }
                _ => {}
            }
            index += 1;
            continue;
        };
        // Operations under the same clips share one push of them.
        let mut end = index + 1;
        while end < ops.len()
            && ops[end]
                .clips()
                .is_some_and(|next| Arc::ptr_eq(next, &clips))
        {
            end += 1;
        }
        let mut pushed = 0;
        for clip in clips.iter() {
            // Checked when the clip was taken; an empty one clips
            // everything, a point away from the page standing for it.
            let path = build_path(&clip.segments).ok().flatten().or_else(|| {
                build_path(&[
                    Segment::Move(-1.0, -1.0),
                    Segment::Line(-1.0, -1.0),
                    Segment::Close,
                ])
                .ok()
                .flatten()
            });
            if let Some(path) = path {
                surface.push_clip_path(&path, &clip.rule);
                pushed += 1;
            }
        }
        for op in &ops[index..end] {
            draw(surface, op, resources);
        }
        for _ in 0..pushed {
            surface.pop();
        }
        index = end;
    }
    // krilla panics on a page left with a sequence open.
    if open {
        surface.end_tagged();
    }
    marked
}

/// Draw one operation. One whose drawing would not stay finite numbers on the
/// page is left out: krilla unwraps the transformed bounds of what it draws,
/// and the transform and the coordinates are each checked finite but their
/// product is not.
fn draw(surface: &mut Surface, op: &Op, resources: &Resources<'_>) {
    let fonts = resources.fonts;
    match op {
        Op::BeginMark(_) | Op::EndMark => {}
        Op::Svg { svg, size, ctm, .. } => {
            use krilla_svg::{SurfaceExt, SvgSettings};
            let Some(tree) = resources.svgs.get(*svg) else {
                return;
            };
            if !maps_finitely(*ctm, (0.0, 0.0, size.width(), size.height())) {
                return;
            }
            surface.push_transform(&krilla_transform(*ctm));
            surface.draw_svg(tree, *size, SvgSettings::default());
            surface.pop();
        }
        Op::Image {
            image,
            size,
            ctm,
            opacity,
            ..
        } => {
            let Some(image) = resources.images.get(*image) else {
                return;
            };
            if !maps_finitely(*ctm, (0.0, 0.0, size.width(), size.height())) {
                return;
            }
            surface.push_transform(&krilla_transform(*ctm));
            let translucent = *opacity < 1.0;
            if translucent {
                surface.push_opacity(NormalizedF32::new(*opacity).unwrap_or(NormalizedF32::ONE));
            }
            surface.draw_image(image.krilla.clone(), *size);
            if translucent {
                surface.pop();
            }
            surface.pop();
        }
        Op::Glyphs {
            font,
            size,
            origin,
            text,
            glyphs,
            fill: fill_spec,
            stroke: stroke_spec,
            ctm,
            ..
        } => {
            let Some(font) = fonts.get(*font) else {
                return;
            };
            // Generous bounds for the run: a few ems around the advances.
            let reach: f32 = glyphs
                .iter()
                .map(|glyph| glyph.advance.abs() + glyph.x_offset.abs() + glyph.y_offset.abs())
                .sum::<f32>()
                / 1000.0
                * size;
            let room = 4.0 * size;
            let run = (
                origin.0 - room,
                origin.1 - room,
                origin.0 + reach + room,
                origin.1 + room,
            );
            if !maps_finitely(*ctm, run) {
                return;
            }
            let glyphs: Vec<KrillaGlyph> = glyphs
                .iter()
                .map(|glyph| {
                    KrillaGlyph::new(
                        GlyphId::new(glyph.glyph),
                        glyph.advance / 1000.0,
                        glyph.x_offset / 1000.0,
                        glyph.y_offset / 1000.0,
                        0.0,
                        glyph.text_start..glyph.text_end,
                        None,
                    )
                })
                .collect();
            surface.push_transform(&krilla_transform(*ctm));
            let fill = fill_spec
                .as_ref()
                .map(|spec| fill(surface, spec, resources));
            let stroke = stroke_spec
                .as_ref()
                .map(|spec| stroke(surface, spec, resources));
            surface.set_fill(fill);
            surface.set_stroke(stroke);
            surface.draw_glyphs(
                Point::from_xy(origin.0, origin.1),
                &glyphs,
                font.krilla.clone(),
                text,
                *size,
                false,
            );
            surface.pop();
        }
        Op::Path {
            segments,
            fill: fill_spec,
            stroke: stroke_spec,
            ctm,
            ..
        } => {
            if fill_spec.is_none() && stroke_spec.is_none() {
                return;
            }
            let Ok(Some(path)) = build_path(segments) else {
                return;
            };
            let Some((x0, y0, x1, y1)) = segment_bounds(segments) else {
                return;
            };
            let pen = stroke_spec.as_ref().map_or(0.0, |spec| {
                spec.style.width.abs() * spec.style.miter_limit.max(1.0)
            });
            if !maps_finitely(*ctm, (x0 - pen, y0 - pen, x1 + pen, y1 + pen)) {
                return;
            }
            surface.push_transform(&krilla_transform(*ctm));
            let fill = fill_spec
                .as_ref()
                .map(|spec| fill(surface, spec, resources));
            let stroke = stroke_spec
                .as_ref()
                .map(|spec| stroke(surface, spec, resources));
            surface.set_fill(fill);
            surface.set_stroke(stroke);
            surface.draw_path(&path);
            surface.pop();
        }
    }
}
