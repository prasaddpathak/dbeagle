//! Bytes the store holds per cell. Run one case per process:
//! `cargo test --release -p dbeagle_results --test memory -- --ignored --nocapture wide_1k`
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

use dbeagle_results::types::{ColumnDefinition, IngestPage};
use dbeagle_results::ResultStoreCore;
use serde_json::{json, Value};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
static BLOCKS: AtomicUsize = AtomicUsize::new(0);

fn grew(by: usize) {
    PEAK.fetch_max(LIVE.fetch_add(by, Relaxed) + by, Relaxed);
}

// SAFETY: every call is forwarded to the system allocator unchanged.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        grew(layout.size());
        BLOCKS.fetch_add(1, Relaxed);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Relaxed);
        BLOCKS.fetch_sub(1, Relaxed);
        System.dealloc(pointer, layout)
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        grew(size);
        LIVE.fetch_sub(layout.size(), Relaxed);
        System.realloc(pointer, layout, size)
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

#[cfg(target_os = "macos")]
fn zone_bytes() -> (usize, usize) {
    #[repr(C)]
    #[derive(Default)]
    struct Statistics {
        blocks_in_use: u32,
        size_in_use: usize,
        max_size_in_use: usize,
        size_allocated: usize,
    }
    extern "C" {
        fn malloc_zone_statistics(zone: *mut std::ffi::c_void, stats: *mut Statistics);
    }
    let mut stats = Statistics::default();
    // SAFETY: a null zone means every zone, and `stats` matches malloc_statistics_t.
    unsafe { malloc_zone_statistics(std::ptr::null_mut(), &mut stats) };
    (stats.size_in_use, stats.size_allocated)
}

#[cfg(not(target_os = "macos"))]
fn zone_bytes() -> (usize, usize) {
    (0, 0)
}

/// The process's physical footprint, which also counts memory the store maps itself.
#[cfg(target_os = "macos")]
fn footprint() -> usize {
    extern "C" {
        fn proc_pid_rusage(pid: i32, flavor: i32, buffer: *mut u64) -> i32;
    }
    let mut usage = [0u64; 48];
    // SAFETY: flavor 4 writes a rusage_info_v4, which is smaller than `usage`.
    unsafe { proc_pid_rusage(std::process::id() as i32, 4, usage.as_mut_ptr()) };
    // ri_phys_footprint follows the 16 byte uuid and seven counters.
    usage[9] as usize
}

#[cfg(not(target_os = "macos"))]
fn footprint() -> usize {
    0
}

/// 32 hex digits that differ per seed, standing in for `md5(i::text)`.
fn hex(seed: u64) -> String {
    let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut out = String::new();
    for _ in 0..2 {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        out.push_str(&format!("{state:016x}"));
    }
    out
}

fn columns(names: &[(&str, &str)]) -> Vec<ColumnDefinition> {
    names
        .iter()
        .map(|(name, kind)| ColumnDefinition {
            name: (*name).to_owned(),
            column_type: Some((*kind).to_owned()),
        })
        .collect()
}

struct Length(usize);

impl std::io::Write for Length {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 += bytes.len();
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn measure(
    name: &str,
    header: Vec<ColumnDefinition>,
    total: usize,
    row: impl Fn(usize) -> Vec<Value>,
) {
    let width = header.len();
    let (live, blocks, (in_use, allocated)) =
        (LIVE.load(Relaxed), BLOCKS.load(Relaxed), zone_bytes());
    PEAK.store(live, Relaxed);
    let before = footprint();
    let mut store = ResultStoreCore::new();
    // Counted without building the text, which would itself stay in the footprint.
    let mut json_bytes = Length(0);
    for start in (0..total).step_by(100) {
        let rows: Vec<Vec<Value>> = (start..(start + 100).min(total)).map(&row).collect();
        serde_json::to_writer(&mut json_bytes, &rows).unwrap();
        store
            .append_page(IngestPage {
                columns: header.clone(),
                rows,
            })
            .unwrap();
    }
    store.finalize();
    let (now_in_use, now_allocated) = zone_bytes();
    let held = LIVE.load(Relaxed) - live;
    let taken = footprint().saturating_sub(before);
    let mb = |bytes: usize| bytes as f64 / (1 << 20) as f64;
    println!(
        "{name}: rows {total} json {:.1} MB | held {:.1} MB ({:.1} B/cell) in {} blocks | peak {:.1} MB | footprint +{:.1} | zones +{:.1} in use, +{:.1} allocated",
        mb(json_bytes.0),
        mb(held),
        held as f64 / (total * width) as f64,
        BLOCKS.load(Relaxed) - blocks,
        mb(PEAK.load(Relaxed) - live),
        mb(taken),
        mb(now_in_use.saturating_sub(in_use)),
        mb(now_allocated.saturating_sub(allocated)),
    );
    drop(store);
    println!(
        "{name}: footprint after drop +{:.1} MB",
        mb(footprint().saturating_sub(before))
    );
}

#[test]
#[ignore = "measurement"]
fn orders() {
    let path = std::env::var("ORDERS_JSON").expect("set ORDERS_JSON to {columns, rows}");
    let mut page: IngestPage = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let rows = std::mem::take(&mut page.rows);
    measure("orders_postgres", page.columns, rows.len(), |i| {
        rows[i].clone()
    });
}

#[test]
#[ignore = "measurement"]
fn wide_1k() {
    let header = columns(&[("i", "int4"), ("v", "text")]);
    measure("wide_1k", header, 100_000, |i| {
        vec![json!(i), json!(hex(i as u64).repeat(32))]
    });
}

fn late(name: &str, wide: fn(u64) -> String) {
    let header = columns(&[("i", "int4"), ("v", "text")]);
    measure(name, header, 11_200, |i| {
        let value = if i < 8600 {
            "n".to_owned()
        } else {
            wide(i as u64)
        };
        vec![json!(i), json!(value)]
    });
}

#[test]
#[ignore = "measurement"]
fn late_postgres() {
    late("late_postgres", |i| hex(i).repeat(3200));
}

#[test]
#[ignore = "measurement"]
fn late_random() {
    late("late_random", |i| {
        (0..3200).map(|k| hex(i * 10_000 + k)).collect()
    });
}
