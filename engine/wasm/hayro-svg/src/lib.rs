use std::alloc::{Layout, alloc, dealloc};
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use hayro_interpret::font::{Glyph, GlyphRun};
use hayro_interpret::kurbo::{BezPath, Cap, Join, PathEl, Rect};
use hayro_interpret::{
    BlendMode, ClipPath, Context, Device, DrawMode, DrawProps, Image, ImageDrawProps,
    InterpreterCache, InterpreterSettings, SoftMask, StrokeProps, TransformExt, interpret_page,
};

// Single-threaded WASM module: store open documents by handle and last output buffer.
thread_local! {
    static DOCS: RefCell<Vec<Option<hayro_syntax::Pdf>>> = const { RefCell::new(Vec::new()) };
    static LAST_OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn fnv1a_128_step(h: &mut u128, bytes: &[u8]) {
    const PRIME: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013b;
    for &b in bytes {
        *h ^= b as u128;
        *h = h.wrapping_mul(PRIME);
    }
}

fn hash_outline(path: &BezPath) -> u128 {
    let mut h: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
    let push_pt = |h: &mut u128, x: f64, y: f64| {
        let qx = (x * 1000.0).round() as i64;
        let qy = (y * 1000.0).round() as i64;
        fnv1a_128_step(h, &qx.to_le_bytes());
        fnv1a_128_step(h, &qy.to_le_bytes());
    };
    for el in path.elements() {
        match *el {
            PathEl::MoveTo(p) => {
                fnv1a_128_step(&mut h, &[1]);
                push_pt(&mut h, p.x, p.y);
            }
            PathEl::LineTo(p) => {
                fnv1a_128_step(&mut h, &[2]);
                push_pt(&mut h, p.x, p.y);
            }
            PathEl::QuadTo(p1, p2) => {
                fnv1a_128_step(&mut h, &[3]);
                push_pt(&mut h, p1.x, p1.y);
                push_pt(&mut h, p2.x, p2.y);
            }
            PathEl::CurveTo(p1, p2, p3) => {
                fnv1a_128_step(&mut h, &[4]);
                push_pt(&mut h, p1.x, p1.y);
                push_pt(&mut h, p2.x, p2.y);
                push_pt(&mut h, p3.x, p3.y);
            }
            PathEl::ClosePath => {
                fnv1a_128_step(&mut h, &[5]);
            }
        }
    }
    h
}

fn mix_stroke(h: &mut u128, sp: &StrokeProps) {
    let q = |v: f32| ((v as f64) * 1000.0).round() as i64;
    fnv1a_128_step(h, &q(sp.line_width).to_le_bytes());
    let cap: u8 = match sp.line_cap {
        Cap::Butt => 0,
        Cap::Round => 1,
        Cap::Square => 2,
    };
    let join: u8 = match sp.line_join {
        Join::Miter => 0,
        Join::Round => 1,
        Join::Bevel => 2,
    };
    fnv1a_128_step(h, &[cap, join]);
    fnv1a_128_step(h, &q(sp.miter_limit).to_le_bytes());
    fnv1a_128_step(h, &q(sp.dash_offset).to_le_bytes());
    fnv1a_128_step(h, &(sp.dash_array.len() as u32).to_le_bytes());
    for &d in &sp.dash_array {
        fnv1a_128_step(h, &q(d).to_le_bytes());
    }
}

fn mix_mode(mut h: u128, mode: &DrawMode) -> u128 {
    match mode {
        DrawMode::Fill(_) => {
            fnv1a_128_step(&mut h, &[10]);
        }
        DrawMode::Stroke(sp) => {
            fnv1a_128_step(&mut h, &[11]);
            mix_stroke(&mut h, sp);
        }
        DrawMode::FillAndStroke(_, sp) => {
            fnv1a_128_step(&mut h, &[12]);
            mix_stroke(&mut h, sp);
        }
        DrawMode::Invisible => {}
    }
    h
}

struct GlyphCollector {
    out: Vec<u8>,
    cache: HashMap<u128, Option<u128>>,
    // Track the immediately preceding Fill run so Fill+Stroke (2 Tr / 6 Tr),
    // which hayro-interpret splits into Fill followed by Stroke at identical
    // glyph origins, folds both into one digest instead of emitting two entries.
    last_fill: Vec<(usize, f32, f32)>,
}

impl<'a> Device<'a> for GlyphCollector {
    fn draw_path(&mut self, _path: &BezPath, _props: DrawProps<'a>, _draw_mode: &DrawMode) {}
    fn push_clip_path(&mut self, _clip_path: &ClipPath) {}
    fn push_transparency_group(
        &mut self,
        _opacity: f32,
        _mask: Option<SoftMask<'a>>,
        _blend_mode: BlendMode,
        _isolated: bool,
        _knockout: bool,
    ) {
    }
    fn draw_glyph_run(
        &mut self,
        glyph_run: &GlyphRun<'_, 'a>,
        props: DrawProps<'a>,
        mode: &DrawMode,
    ) {
        if matches!(mode, DrawMode::Invisible) {
            return;
        }
        let mut items: Vec<(f32, f32, u128)> = Vec::new();
        for pg in glyph_run.glyphs() {
            let Glyph::Outline(g) = &**pg else {
                continue;
            };
            let key = g.identifier().glyph_key();
            let digest = *self.cache.entry(key).or_insert_with(|| {
                let outline = g.outline();
                if outline.elements().is_empty() {
                    None
                } else {
                    Some(hash_outline(&outline))
                }
            });
            let Some(digest) = digest else {
                continue;
            };
            let origin = (props.transform * pg.transform()).translation();
            items.push((origin.x as f32, origin.y as f32, digest));
        }
        if let DrawMode::Stroke(sp) = mode
            && !items.is_empty()
            && items.len() == self.last_fill.len()
            && items
                .iter()
                .zip(self.last_fill.iter())
                .all(|((x, y, _), &(_, fx, fy))| (x - fx).abs() < 1e-3 && (y - fy).abs() < 1e-3)
        {
            for &(off, _, _) in &self.last_fill {
                let mut h = u128::from_le_bytes(self.out[off + 8..off + 24].try_into().unwrap());
                fnv1a_128_step(&mut h, &[12]);
                mix_stroke(&mut h, sp);
                self.out[off + 8..off + 24].copy_from_slice(&h.to_le_bytes());
            }
            self.last_fill.clear();
            return;
        }
        self.last_fill.clear();
        let record_fill = matches!(mode, DrawMode::Fill(_));
        for (ox, oy, base) in items {
            let off = self.out.len();
            let digest = mix_mode(base, mode);
            self.out.extend_from_slice(&ox.to_le_bytes());
            self.out.extend_from_slice(&oy.to_le_bytes());
            self.out.extend_from_slice(&digest.to_le_bytes());
            if record_fill {
                self.last_fill.push((off, ox, oy));
            }
        }
    }
    fn draw_image(&mut self, _image: Image<'a, '_>, _props: ImageDrawProps<'a>) {}
    fn pop_clip(&mut self) {}
    fn pop_transparency_group(&mut self) {}
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let layout = Layout::from_size_align(len, 1).unwrap();
    unsafe { alloc(layout) }
}

#[unsafe(no_mangle)]
pub extern "C" fn wasm_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let layout = Layout::from_size_align(len, 1).unwrap();
    unsafe { dealloc(ptr, layout) }
}

#[unsafe(no_mangle)]
pub extern "C" fn doc_open(ptr: *const u8, len: usize) -> i32 {
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec();
    let Ok(pdf) = hayro_syntax::Pdf::new(Arc::new(bytes)) else {
        return -1;
    };
    DOCS.with(|docs| {
        let mut docs = docs.borrow_mut();
        for (i, slot) in docs.iter_mut().enumerate() {
            if slot.is_none() {
                *slot = Some(pdf);
                return i as i32;
            }
        }
        docs.push(Some(pdf));
        (docs.len() - 1) as i32
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn doc_close(handle: i32) {
    if handle < 0 {
        return;
    }
    DOCS.with(|docs| {
        if let Some(slot) = docs.borrow_mut().get_mut(handle as usize) {
            *slot = None;
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn page_svg(handle: i32, page_idx: usize) -> i32 {
    if handle < 0 {
        return -1;
    }
    let result = DOCS.with(|docs| {
        let docs = docs.borrow();
        let Some(Some(pdf)) = docs.get(handle as usize) else {
            return None;
        };
        let pages = pdf.pages();
        let page = pages.get(page_idx)?;
        let cache = hayro_svg::RenderCache::new();
        let svg = hayro_svg::convert(
            page,
            &cache,
            &hayro_interpret::InterpreterSettings::default(),
            &hayro_svg::SvgRenderSettings::default(),
        );
        Some(svg.into_bytes())
    });
    match result {
        Some(bytes) => {
            let len = bytes.len() as i32;
            LAST_OUT.with(|out| *out.borrow_mut() = bytes);
            len
        }
        None => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn page_glyphs(handle: i32, page_idx: usize) -> i32 {
    if handle < 0 {
        return -1;
    }
    let result = DOCS.with(|docs| {
        let docs = docs.borrow();
        let Some(Some(pdf)) = docs.get(handle as usize) else {
            return None;
        };
        let pages = pdf.pages();
        let page = pages.get(page_idx)?;
        let cache = InterpreterCache::new();
        let mut state = Context::new(
            page.initial_transform(true).to_kurbo(),
            Rect::new(
                0.0,
                0.0,
                page.render_dimensions().0 as f64,
                page.render_dimensions().1 as f64,
            ),
            &cache,
            page.xref(),
            InterpreterSettings::default(),
        );
        let mut device = GlyphCollector {
            out: Vec::new(),
            cache: HashMap::new(),
            last_fill: Vec::new(),
        };
        interpret_page(page, &mut state, &mut device);
        Some(device.out)
    });
    match result {
        Some(bytes) => {
            let len = bytes.len() as i32;
            LAST_OUT.with(|out| *out.borrow_mut() = bytes);
            len
        }
        None => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn output_ptr() -> *const u8 {
    LAST_OUT.with(|out| out.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn clear_output() {
    LAST_OUT.with(|out| {
        let mut buf = out.borrow_mut();
        buf.clear();
        buf.shrink_to_fit();
    });
}
