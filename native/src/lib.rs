mod result_store;

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::OnceLock;

use napi::bindgen_prelude::Result;
use napi::Error;
#[cfg(feature = "node-api")]
use napi_derive::napi;
pub use result_store::{
    configure_result_storage, BenchmarkStore, ResultStorageLimits, ResultStore,
};

static RAYON_POOL: OnceLock<Result<()>> = OnceLock::new();
static CONFIGURED_THREADS: AtomicU32 = AtomicU32::new(0);

#[cfg(all(target_os = "linux", target_env = "gnu"))]
extern "C" {
    fn malloc_trim(pad: usize) -> i32;
}

/// Returns glibc's free pages to the system. Elsewhere this does nothing: macOS is handled when the
/// process starts.
#[cfg_attr(feature = "node-api", napi)]
pub fn trim_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // SAFETY: malloc_trim only releases memory the allocator already holds as free.
    unsafe {
        malloc_trim(0);
    }
}

#[cfg_attr(feature = "node-api", napi)]
pub fn configure_native_threads(thread_count: Option<u32>) -> Result<()> {
    let Some(thread_count) = thread_count else {
        return Ok(());
    };

    if thread_count == 0 {
        return Ok(());
    }

    let existing_thread_count = CONFIGURED_THREADS.load(Ordering::SeqCst);
    if existing_thread_count != 0 {
        if existing_thread_count != thread_count {
            eprintln!(
        "DBeagle: native thread pool already initialized with {existing_thread_count} thread(s); ignoring reconfiguration to {thread_count}. Restart VS Code to apply the new value."
      );
        }
        return Ok(());
    }

    let initialization_result = RAYON_POOL.get_or_init(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(thread_count as usize)
            .build_global()
            .map_err(|error| {
                Error::from_reason(format!("Failed to initialize Rayon thread pool: {error}"))
            })
    });

    initialization_result.clone()?;

    CONFIGURED_THREADS.store(thread_count, Ordering::SeqCst);
    Ok(())
}
