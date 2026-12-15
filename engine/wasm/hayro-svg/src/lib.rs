use std::alloc::{Layout, alloc, dealloc};
use std::cell::RefCell;
use std::sync::Arc;

// Single-threaded WASM module: store open documents by handle and last SVG buffer.
thread_local! {
    static DOCS: RefCell<Vec<Option<hayro_syntax::Pdf>>> = const { RefCell::new(Vec::new()) };
    static LAST_OUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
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
