mod result_store;
mod types;

use std::sync::OnceLock;

use napi::bindgen_prelude::Result;
use napi::Error;
use napi_derive::napi;
pub use result_store::ResultStore;

static RAYON_POOL: OnceLock<()> = OnceLock::new();

#[napi]
pub fn configure_native_threads(thread_count: Option<u32>) -> Result<()> {
  let Some(thread_count) = thread_count else {
    return Ok(());
  };

  if thread_count == 0 {
    return Ok(());
  }

  RAYON_POOL
    .get_or_try_init(|| {
      rayon::ThreadPoolBuilder::new()
        .num_threads(thread_count as usize)
        .build_global()
        .map_err(|error| Error::from_reason(format!("Failed to initialize Rayon thread pool: {error}")))
    })
    .map(|_| ())
}
