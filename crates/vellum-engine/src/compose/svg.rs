//! SVG drawn into a page, as vectors.
//!
//! usvg's defaults are for trusted files: an `<image>` may name any file on
//! the machine and usvg reads it, and an image inlined as a `data:` URL goes
//! to krilla, which allocates it from whatever size its header claims. Here
//! no file is ever read, a nested SVG image is not followed, and an inlined
//! image is bounded by its header as a page image is. Text in the SVG uses
//! the fonts the document loaded.

use std::io::Read;
use std::sync::Arc;

use krilla::geom::Size;
use usvg::{Group, ImageHrefResolver, ImageKind, Node, Options, Paint, Tree};

use super::graphics::MAX_SEGMENTS;
use super::images::MAX_IMAGE_PIXELS;
use super::ops::Op;
use super::{ComposeError, Composer};

/// Larger than any drawing a document has a use for: the markup given, and
/// the markup a gzip SVG inflates to.
pub const MAX_SVG_BYTES: usize = 16 * 1024 * 1024;
/// Elements inside one another. A logo nests a dozen deep; usvg, the drawing
/// and the tree's drop each recurse once per level, and 800 levels already
/// overflowed a 2 MiB stack in a debug build.
pub const MAX_SVG_DEPTH: usize = 256;
/// Drawings in one document.
pub const MAX_SVGS: usize = 10_000;

/// The markup of `bytes`: as given, or inflated if it is gzip, never past
/// [`MAX_SVG_BYTES`].
///
/// usvg inflates a gzip SVG whole, so the byte limit bounded what was given
/// and not what it held: 33 MiB of markup came out of 32 KB.
fn markup(bytes: &[u8]) -> Result<std::borrow::Cow<'_, [u8]>, ComposeError> {
    if !bytes.starts_with(&[0x1f, 0x8b]) {
        return Ok(std::borrow::Cow::Borrowed(bytes));
    }
    let mut inflated = Vec::new();
    flate2::read::GzDecoder::new(bytes)
        .take(MAX_SVG_BYTES as u64 + 1)
        .read_to_end(&mut inflated)
        .map_err(|_| invalid("the SVG is gzip that cannot be inflated"))?;
    if inflated.len() > MAX_SVG_BYTES {
        return Err(invalid(format!(
            "the gzip SVG inflates past the limit of {MAX_SVG_BYTES} bytes"
        )));
    }
    Ok(std::borrow::Cow::Owned(inflated))
}

/// What drawing `group` costs: one per element and one per path segment,
/// counted where they are drawn. A `<use>` is expanded into a copy of what it
/// names, and a clip path, a mask or a pattern is drawn wherever it is
/// referenced, so one long path named a thousand times is a thousand paths.
/// Stops as soon as the count passes `left`.
fn drawing_cost(group: &Group, left: &mut usize) -> Result<(), ()> {
    spend(left, 1)?;
    if let Some(clip) = group.clip_path() {
        let mut clip = Some(clip);
        while let Some(current) = clip {
            drawing_cost(current.root(), left)?;
            clip = current.clip_path();
        }
    }
    if let Some(mask) = group.mask() {
        let mut mask = Some(mask);
        while let Some(current) = mask {
            drawing_cost(current.root(), left)?;
            mask = current.mask();
        }
    }
    for node in group.children() {
        match node {
            Node::Group(group) => drawing_cost(group, left)?,
            Node::Path(path) => {
                spend(left, 1 + path.data().verbs().len())?;
                for paint in [
                    path.fill().map(usvg::Fill::paint),
                    path.stroke().map(usvg::Stroke::paint),
                ]
                .into_iter()
                .flatten()
                {
                    if let Paint::Pattern(pattern) = paint {
                        drawing_cost(pattern.root(), left)?;
                    }
                }
            }
            Node::Image(image) => {
                spend(left, 1)?;
                if let ImageKind::SVG(tree) = image.kind() {
                    drawing_cost(tree.root(), left)?;
                }
            }
            Node::Text(text) => drawing_cost(text.flattened(), left)?,
        }
    }
    Ok(())
}

fn spend(left: &mut usize, cost: usize) -> Result<(), ()> {
    *left = left.checked_sub(cost).ok_or(())?;
    Ok(())
}

fn invalid(message: impl Into<String>) -> ComposeError {
    ComposeError::new("INVALID_SVG", message)
}

/// An inlined image, if its header's size is within bounds.
fn bounded(data: Arc<Vec<u8>>, kind: fn(Arc<Vec<u8>>) -> ImageKind) -> Option<ImageKind> {
    let size = imagesize::blob_size(&data).ok()?;
    let pixels = (size.width as u64).saturating_mul(size.height as u64);
    (pixels > 0 && pixels <= MAX_IMAGE_PIXELS).then(|| kind(data))
}

fn resolver<'a>() -> ImageHrefResolver<'a> {
    ImageHrefResolver {
        resolve_data: Box::new(|mime: &str, data: Arc<Vec<u8>>, _: &Options| match mime {
            "image/jpg" | "image/jpeg" => bounded(data, ImageKind::JPEG),
            "image/png" => bounded(data, ImageKind::PNG),
            "image/gif" => bounded(data, ImageKind::GIF),
            "image/webp" => bounded(data, ImageKind::WEBP),
            _ => None,
        }),
        // Never a file: an SVG is often someone else's.
        resolve_string: Box::new(|_: &str, _: &Options| None),
    }
}

impl Composer {
    /// Parse an SVG and answer its handle and its size in points.
    pub fn load_svg(&mut self, bytes: &[u8]) -> Result<(usize, f32, f32), ComposeError> {
        if bytes.len() > MAX_SVG_BYTES {
            return Err(invalid(format!(
                "an SVG of {} bytes is over the limit of {MAX_SVG_BYTES}",
                bytes.len()
            )));
        }
        if self.svgs.len() >= MAX_SVGS {
            return Err(invalid(format!(
                "a document takes at most {MAX_SVGS} SVG drawings"
            )));
        }
        let mut fonts = usvg::fontdb::Database::new();
        for font in &self.fonts {
            fonts.load_font_data(font.bytes().to_vec());
        }
        let family = fonts
            .faces()
            .next()
            .and_then(|face| face.families.first())
            .map(|(name, _)| name.clone());
        let mut options = Options {
            resources_dir: None,
            image_href_resolver: resolver(),
            fontdb: Arc::new(fonts),
            ..Options::default()
        };
        if let Some(family) = family {
            options.font_family = family;
        }
        // Read as text: given gzip, `from_data` would inflate it again, whole.
        let markup = markup(bytes)?;
        let text = std::str::from_utf8(&markup)
            .map_err(|_| invalid("the SVG cannot be read: it is not UTF-8 text"))?;
        // Parsed as usvg's `from_str` does, so that the nesting is known
        // before anything recurses through it.
        let xml = usvg::roxmltree::Document::parse_with_options(
            text,
            usvg::roxmltree::ParsingOptions {
                allow_dtd: true,
                ..Default::default()
            },
        )
        .map_err(|error| invalid(format!("the SVG cannot be read: {error}")))?;
        let mut depths = vec![0usize; xml.descendants().count()];
        for node in xml.descendants() {
            let depth = node
                .parent()
                .map_or(0, |parent| depths[parent.id().get_usize()] + 1);
            depths[node.id().get_usize()] = depth;
            if depth > MAX_SVG_DEPTH {
                return Err(invalid(format!(
                    "the SVG nests elements more than {MAX_SVG_DEPTH} deep"
                )));
            }
        }
        let tree = Tree::from_xmltree(&xml, &options)
            .map_err(|error| invalid(format!("the SVG cannot be read: {error}")))?;
        // A filter is drawn as pixels, four to a point and up to 5000 a side,
        // and some cost every pixel times their reach: one feMorphology of
        // radius 20 on a 500 pt square held the thread for 80 seconds at
        // end(). SVG markup is often a user's, and a filter is no vector
        // anyway, so a drawing that uses one is refused.
        if !tree.filters().is_empty() {
            return Err(invalid(
                "the SVG uses filters, which are drawn as pixels at a cost the markup sets: \
                 remove them, or draw the result as an image",
            ));
        }
        // A path drawn with `path()` holds at most MAX_SEGMENTS; an SVG
        // holds no more once what it references is expanded, checked before
        // anything is drawn or written.
        let mut left = MAX_SEGMENTS;
        if drawing_cost(tree.root(), &mut left).is_err() {
            return Err(invalid(format!(
                "the SVG draws more than {MAX_SEGMENTS} elements and path segments once its \
                 <use> elements, clip paths, masks and patterns are expanded"
            )));
        }
        let (width, height) = (tree.size().width(), tree.size().height());
        if !(width > 0.0 && height > 0.0 && width.is_finite() && height.is_finite()) {
            return Err(invalid("the SVG has no size"));
        }
        self.svgs.push(tree);
        Ok((self.svgs.len() - 1, width, height))
    }

    /// Draw a loaded SVG into the box `x`, `y`, `width`, `height` (user space).
    pub fn draw_svg(
        &mut self,
        handle: usize,
        x: f32,
        y: f32,
        width: f32,
        height: f32,
    ) -> Result<(), ComposeError> {
        if handle >= self.svgs.len() {
            return Err(invalid("no SVG has this handle"));
        }
        if ![x, y, width, height].iter().all(|value| value.is_finite()) {
            return Err(ComposeError::new(
                "INVALID_OPTIONS",
                "an SVG's box must be finite numbers",
            ));
        }
        let Some(size) = Size::from_wh(width, height) else {
            return Ok(());
        };
        let ctm = super::graphics::checked_concat(self.state.ctm, [1.0, 0.0, 0.0, 1.0, x, y])?;
        let op = Op::Svg {
            svg: handle,
            size,
            ctm,
            clips: self.state.clips.clone(),
        };
        self.page_mut()?.ops.push(op);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compose::{DocumentSettings, PageSetup, Sides};

    fn document() -> Composer {
        let mut document = Composer::new(DocumentSettings::default()).unwrap();
        document
            .add_page(PageSetup {
                width: 100.0,
                height: 100.0,
                margins: Sides {
                    top: 0.0,
                    right: 0.0,
                    bottom: 0.0,
                    left: 0.0,
                },
                user_unit: 1.0,
            })
            .unwrap();
        document
    }

    /// A filter costs every pixel times its reach, on the thread that ends
    /// the document: refused when the SVG is read, whichever filter it is
    /// and wherever it sits.
    #[test]
    fn an_svg_using_a_filter_is_refused() {
        for svg in [
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="500" height="500"><filter id="f"><feMorphology operator="dilate" radius="20"/></filter><rect width="500" height="500" filter="url(#f)"/></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><filter id="f"><feGaussianBlur stdDeviation="2"/></filter><g><g filter="url(#f)"><rect width="10" height="10"/></g></g></svg>"#,
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><filter id="f"><feTurbulence baseFrequency="0.1" numOctaves="10"/></filter><mask id="m"><rect width="10" height="10" fill="white" filter="url(#f)"/></mask><rect width="10" height="10" mask="url(#m)"/></svg>"#,
        ] {
            let error = document().load_svg(svg.as_bytes()).unwrap_err();
            assert_eq!(error.code, "INVALID_SVG");
            assert!(error.message.contains("filters"), "{}", error.message);
        }
    }

    /// One path referenced by `uses` `<use>` elements.
    fn reused(segments: usize, uses: usize) -> Vec<u8> {
        let mut path = String::from("M0 0");
        for index in 0..segments {
            path.push_str(&format!("L{} {}", index % 10, index * 7 % 10));
        }
        format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs><path id="p" d="{path}"/></defs>{}</svg>"##,
            r##"<use href="#p"/>"##.repeat(uses)
        )
        .into_bytes()
    }

    /// The bound `path()` has holds once `<use>` is expanded: a short SVG
    /// naming one long path many times is refused before it is drawn.
    #[test]
    fn an_svg_is_bounded_by_what_its_uses_expand_to() {
        let error = document().load_svg(&reused(1000, 1001)).unwrap_err();
        assert_eq!(error.code, "INVALID_SVG");
        assert!(error.message.contains("<use>"), "{}", error.message);
        assert!(document().load_svg(&reused(1000, 900)).is_ok());
    }

    /// A clip path is drawn wherever it is referenced, so it counts every
    /// time.
    #[test]
    fn a_clip_path_counts_wherever_it_is_used() {
        let mut path = String::from("M0 0");
        for index in 0..1000 {
            path.push_str(&format!("L{} {}", index % 10, index * 7 % 10));
        }
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><clipPath id="c"><path d="{path}"/></clipPath>{}</svg>"##,
            r##"<rect width="10" height="10" clip-path="url(#c)"/>"##.repeat(1001)
        );
        let error = document().load_svg(svg.as_bytes()).unwrap_err();
        assert!(error.message.contains("<use>"), "{}", error.message);
    }

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        use std::io::Write;
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    /// A gzip SVG is read, inflated under the same limit as the markup
    /// given, and inflated once.
    #[test]
    fn a_gzip_svg_is_inflated_under_the_byte_limit() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>"#;
        let (_, width, _) = document().load_svg(&gzip(svg)).unwrap();
        assert_eq!(width, 10.0);

        let mut padded =
            br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><!--"#.to_vec();
        padded.resize(MAX_SVG_BYTES, b' ');
        padded.extend_from_slice(br#"--><rect width="10" height="10"/></svg>"#);
        let error = document().load_svg(&gzip(&padded)).unwrap_err();
        assert_eq!(error.code, "INVALID_SVG");
        assert!(error.message.contains("inflates past"), "{}", error.message);

        // Gzip inside gzip is not inflated a second time.
        let error = document().load_svg(&gzip(&gzip(svg))).unwrap_err();
        assert_eq!(error.code, "INVALID_SVG");
        assert!(error.message.contains("not UTF-8"), "{}", error.message);
    }

    #[test]
    fn draws_an_svg_as_vectors_where_it_is_told() {
        let mut document = document();
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>"#;
        let (handle, width, height) = document.load_svg(svg).unwrap();
        assert_eq!((width, height), (10.0, 10.0));
        document.draw_svg(handle, 50.0, 50.0, 40.0, 40.0).unwrap();
        let bytes = document.end().unwrap();
        let png = crate::render_page(
            &bytes,
            0,
            &crate::RenderOptions {
                format: crate::ImageFormat::Png,
                ..Default::default()
            },
        )
        .unwrap();
        let pixmap = hayro::vello_cpu::Pixmap::from_png(std::io::Cursor::new(png)).unwrap();
        let at = |x: u32, y: u32| pixmap.data()[(y * u32::from(pixmap.width()) + x) as usize];
        assert!(
            at(70, 70).r > 200 && at(70, 70).g < 60,
            "red inside the box"
        );
        assert!(at(20, 20).g > 200, "blank outside it");
    }

    #[test]
    fn reads_no_file_and_bounds_inlined_images() {
        let mut document = document();
        // A file named by the SVG is not read, whatever it is.
        let file = br#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><image xlink:href="/etc/passwd" width="10" height="10"/></svg>"#;
        assert!(document.load_svg(file).is_ok());
        assert!(
            document.svgs[0].root().children().is_empty(),
            "the image is dropped"
        );

        // A PNG header claiming 100 000 x 100 000 pixels is dropped too.
        let mut png = Vec::new();
        image::RgbImage::new(1, 1)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        png[16..20].copy_from_slice(&100_000u32.to_be_bytes());
        png[20..24].copy_from_slice(&100_000u32.to_be_bytes());
        let encoded = base64_encode(&png);
        let bomb = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><image xlink:href="data:image/png;base64,{encoded}" width="10" height="10"/></svg>"#
        );
        let (handle, _, _) = document.load_svg(bomb.as_bytes()).unwrap();
        assert!(document.svgs[handle].root().children().is_empty());

        assert!(document.load_svg(b"<html>not an svg</html>").is_err());
    }

    /// Entities are bounded and an external one is never loaded: the
    /// expansion bomb is refused, and `SYSTEM` names nothing the parser reads.
    #[test]
    fn entities_are_bounded_and_never_external() {
        let mut entities = String::from(r#"<!ENTITY a0 "ha">"#);
        for level in 1..=10 {
            entities.push_str(&format!(
                r#"<!ENTITY a{level} "{}">"#,
                format!("&a{};", level - 1).repeat(10)
            ));
        }
        let bomb = format!(
            r#"<!DOCTYPE svg [{entities}]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><desc>&a10;</desc></svg>"#
        );
        let error = document().load_svg(bomb.as_bytes()).unwrap_err();
        assert_eq!(error.code, "INVALID_SVG");

        let external = br#"<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/hostname">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="&x;"/></svg>"#;
        let error = document().load_svg(external).unwrap_err();
        assert_eq!(error.code, "INVALID_SVG");
    }

    /// Nesting is bounded: what is admitted is drawn, and the rest refused
    /// before it can overflow a thread's stack (2 MiB here).
    #[test]
    fn deep_nesting_is_bounded_before_it_can_overflow_the_stack() {
        let nested = |depth: usize| {
            format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">{}<rect width="10" height="10"/>{}</svg>"#,
                r#"<g opacity="0.9">"#.repeat(depth),
                "</g>".repeat(depth)
            )
        };
        // A real drawing's depth is drawn.
        let mut document = document();
        let (handle, _, _) = document.load_svg(nested(100).as_bytes()).unwrap();
        document.draw_svg(handle, 0.0, 0.0, 10.0, 10.0).unwrap();
        document.end().unwrap();
        // Past the bound it is refused before anything recurses through it.
        for depth in [1000, 5000, 100_000] {
            let error = document.load_svg(nested(depth).as_bytes()).unwrap_err();
            assert_eq!(error.code, "INVALID_SVG");
        }
    }

    /// A network reference is dropped like a file: the resolver has no path
    /// to a socket (the crate holds no HTTP client at all).
    #[test]
    fn a_network_reference_is_dropped() {
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><image href="http://127.0.0.1:9/a.png" width="10" height="10"/><image xlink:href="https://example.invalid/b.svg" width="10" height="10"/></svg>"#;
        let mut document = document();
        let (handle, _, _) = document.load_svg(svg).unwrap();
        assert!(document.svgs[handle].root().children().is_empty());
    }

    fn base64_encode(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b = [
                chunk[0],
                *chunk.get(1).unwrap_or(&0),
                *chunk.get(2).unwrap_or(&0),
            ];
            let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
            for index in 0..4 {
                if index <= chunk.len() {
                    out.push(TABLE[((n >> (18 - index * 6)) & 63) as usize] as char);
                } else {
                    out.push('=');
                }
            }
        }
        out
    }
}
