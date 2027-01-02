#![cfg_attr(not(feature = "node-api"), allow(dead_code))]

use std::sync::Arc;

use napi::bindgen_prelude::{AsyncTask, Buffer, Result};
use napi::{Env, Error, Task};
#[cfg(feature = "node-api")]
use napi_derive::napi;
use serde::Serialize;

use dbeagle_results::storage::{Storage, StorageLimits};
use dbeagle_results::types::{ChartRequest, ColumnProfileRequest, IngestPage, ViewOptions};
use dbeagle_results::{CellValue, DisposableStore, ResultStoreCore};

fn native_error(error: dbeagle_results::Error) -> Error {
    Error::from_reason(error.to_string())
}

#[cfg_attr(feature = "node-api", napi)]
pub struct ResultStore {
    inner: Arc<DisposableStore>,
}

/// Changes what all results of this process may take. Anything left out keeps its value.
#[cfg_attr(feature = "node-api", napi(object))]
pub struct ResultStorageLimits {
    pub memory_bytes: Option<f64>,
    pub memory_without_disk_bytes: Option<f64>,
    pub disk_bytes: Option<f64>,
    pub disk_reserve_bytes: Option<f64>,
    pub directory: Option<String>,
}

#[cfg_attr(feature = "node-api", napi)]
pub fn configure_result_storage(limits: ResultStorageLimits) {
    let storage = Storage::shared();
    let current = storage.limits();
    let bytes = |given: Option<f64>, current: u64| given.map_or(current, |bytes| bytes as u64);
    storage.set_limits(StorageLimits {
        memory: bytes(limits.memory_bytes, current.memory),
        memory_without_disk: bytes(
            limits.memory_without_disk_bytes,
            current.memory_without_disk,
        ),
        disk: bytes(limits.disk_bytes, current.disk),
        disk_reserve: bytes(limits.disk_reserve_bytes, current.disk_reserve),
        directory: limits.directory.map(Into::into).or(current.directory),
    });
}

/// Work on a store that can take long, such as the first look at a new sort or an export. It runs on
/// a worker thread, so that meanwhile other queries go on and can be cancelled.
pub struct StoreTask<T> {
    store: Arc<DisposableStore>,
    work: Work<T>,
}

/// The outer error is the store's, the inner one from encoding the answer.
type Work<T> = Box<dyn Fn(&ResultStoreCore) -> dbeagle_results::Result<Result<T>> + Send>;

impl<T: Send + 'static> StoreTask<T> {
    fn start(
        store: &ResultStore,
        work: impl Fn(&ResultStoreCore) -> dbeagle_results::Result<Result<T>> + Send + 'static,
    ) -> AsyncTask<Self>
    where
        Self: Task,
    {
        AsyncTask::new(Self {
            store: store.inner.clone(),
            work: Box::new(work),
        })
    }

    fn run(&self) -> Result<T> {
        self.store
            .read(|store| (self.work)(store))
            .map_err(native_error)?
    }
}

impl Task for StoreTask<Vec<u8>> {
    type Output = Vec<u8>;
    type JsValue = Buffer;

    fn compute(&mut self) -> Result<Vec<u8>> {
        self.run()
    }

    fn resolve(&mut self, _: Env, bytes: Vec<u8>) -> Result<Buffer> {
        Ok(bytes.into())
    }
}

impl Task for StoreTask<u32> {
    type Output = u32;
    type JsValue = u32;

    fn compute(&mut self) -> Result<u32> {
        self.run()
    }

    fn resolve(&mut self, _: Env, count: u32) -> Result<u32> {
        Ok(count)
    }
}

pub struct BenchmarkStore {
    inner: ResultStoreCore,
}

impl ResultStore {
    fn create() -> Self {
        Self {
            inner: Arc::default(),
        }
    }

    fn append_page_impl(&self, payload: Buffer) -> Result<u32> {
        let page = decode_page(payload.as_ref())?;
        self.inner
            .write(|store| {
                store.append_page(page)?;
                Ok(store.row_count() as u32)
            })
            .map_err(native_error)
    }

    fn finalize_store_impl(&self) -> Result<()> {
        self.inner
            .write(ResultStoreCore::finalize)
            .map_err(native_error)
    }

    fn is_finalized_impl(&self) -> Result<bool> {
        self.inner
            .read(|store| Ok(store.is_finalized()))
            .map_err(native_error)
    }

    fn row_count_impl(&self) -> Result<u32> {
        self.inner
            .read(|store| Ok(store.row_count() as u32))
            .map_err(native_error)
    }

    fn count_rows_impl(&self, options: Option<Buffer>) -> Result<u32> {
        let view_options = self.decode_view_options(options)?;
        self.inner
            .read(|store| Ok(store.count_rows(&view_options)? as u32))
            .map_err(native_error)
    }

    fn get_page_impl(&self, offset: u32, limit: u32, options: Option<Buffer>) -> Result<Buffer> {
        let view_options = self.decode_view_options(options)?;
        // Encoded under the read lock, from text still in the store.
        self.inner
            .read(|store| {
                let page = store.view_page(offset as usize, limit as usize, &view_options)?;
                Ok(encode_payload(&page))
            })
            .map_err(native_error)?
    }

    fn chart_impl(&self, payload: Buffer) -> Result<Buffer> {
        let request: ChartRequest = decode_payload(payload, "chart payload")?;
        let response = self
            .inner
            .read(|store| store.chart(request))
            .map_err(native_error)?;
        encode_payload(&response)
    }

    fn column_profile_impl(&self, payload: Buffer) -> Result<Buffer> {
        let request: ColumnProfileRequest = decode_payload(payload, "column profile payload")?;
        let response = self
            .inner
            .read(|store| store.column_profile(request))
            .map_err(native_error)?;
        encode_payload(&response)
    }

    fn bounded_page_impl(
        &self,
        offset: u32,
        limit: u32,
        max_bytes: u32,
        options: Option<Buffer>,
    ) -> Result<AsyncTask<StoreTask<Vec<u8>>>> {
        let options = self.decode_view_options(options)?;
        Ok(StoreTask::start(self, move |store| {
            let (offset, limit) = (offset as usize, limit as usize);
            let page = store.bounded_page(offset, limit, &options, max_bytes as usize)?;
            Ok(encode_payload_bytes(&page))
        }))
    }

    fn cell_text_impl(&self, column: u32, row: u32, start: u32, max_bytes: u32) -> Result<Buffer> {
        self.inner
            .read(|store| {
                let text = store.cell_text(
                    column as usize,
                    row as usize,
                    start as usize,
                    max_bytes as usize,
                )?;
                Ok(encode_payload(&text))
            })
            .map_err(native_error)?
    }

    fn usage_impl(&self) -> Result<Buffer> {
        self.inner
            .read(|store| Ok(encode_payload(&store.usage())))
            .map_err(native_error)?
    }

    fn export_csv_impl(&self, path: String, options: Option<Buffer>) -> Result<u32> {
        let view_options = self.decode_view_options(options)?;
        self.inner
            .read(|store| Ok(store.export_csv(&path, &view_options)? as u32))
            .map_err(native_error)
    }

    fn export_json_impl(&self, path: String, options: Option<Buffer>) -> Result<u32> {
        let view_options = self.decode_view_options(options)?;
        self.inner
            .read(|store| Ok(store.export_json(&path, &view_options)? as u32))
            .map_err(native_error)
    }

    /// Frees the rows now instead of when V8 collects the handle. Safe to repeat.
    fn dispose_impl(&self) {
        // Waiting for an export still reading the store, and freeing it, would stall the event loop,
        // so both happen on their own thread. If none can start, V8 frees the store with its handle.
        self.inner.close();
        let store = self.inner.clone();
        let _ = std::thread::Builder::new()
            .name("dbeagle-free".into())
            .spawn(move || drop(store.take()));
    }
}

#[cfg(feature = "node-api")]
#[napi]
impl ResultStore {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::create()
    }

    #[napi]
    pub fn append_page(&self, payload: Buffer) -> Result<u32> {
        self.append_page_impl(payload)
    }

    #[napi]
    pub fn finalize_store(&self) -> Result<()> {
        self.finalize_store_impl()
    }

    #[napi]
    pub fn is_finalized(&self) -> Result<bool> {
        self.is_finalized_impl()
    }

    #[napi]
    pub fn row_count(&self) -> Result<u32> {
        self.row_count_impl()
    }

    #[napi]
    pub fn count_rows(&self, options: Option<Buffer>) -> Result<u32> {
        self.count_rows_impl(options)
    }

    #[napi]
    pub fn get_page(&self, offset: u32, limit: u32, options: Option<Buffer>) -> Result<Buffer> {
        self.get_page_impl(offset, limit, options)
    }

    #[napi]
    pub fn chart(&self, payload: Buffer) -> Result<Buffer> {
        self.chart_impl(payload)
    }

    #[napi]
    pub fn column_profile(&self, payload: Buffer) -> Result<Buffer> {
        self.column_profile_impl(payload)
    }

    #[napi]
    pub fn export_csv(&self, path: String, options: Option<Buffer>) -> Result<u32> {
        self.export_csv_impl(path, options)
    }

    #[napi]
    pub fn export_json(&self, path: String, options: Option<Buffer>) -> Result<u32> {
        self.export_json_impl(path, options)
    }

    #[napi(ts_return_type = "Promise<Buffer>")]
    pub fn bounded_page(
        &self,
        offset: u32,
        limit: u32,
        max_bytes: u32,
        options: Option<Buffer>,
    ) -> Result<AsyncTask<StoreTask<Vec<u8>>>> {
        self.bounded_page_impl(offset, limit, max_bytes, options)
    }

    #[napi]
    pub fn cell_text(&self, column: u32, row: u32, start: u32, max_bytes: u32) -> Result<Buffer> {
        self.cell_text_impl(column, row, start, max_bytes)
    }

    #[napi]
    pub fn usage(&self) -> Result<Buffer> {
        self.usage_impl()
    }

    #[napi(ts_return_type = "Promise<Buffer>")]
    pub fn column_profile_async(&self, payload: Buffer) -> Result<AsyncTask<StoreTask<Vec<u8>>>> {
        let request: ColumnProfileRequest = decode_payload(payload, "column profile payload")?;
        Ok(StoreTask::start(self, move |store| {
            Ok(encode_payload_bytes(
                &store.column_profile(request.clone())?,
            ))
        }))
    }

    #[napi(ts_return_type = "Promise<number>")]
    pub fn export_async(
        &self,
        path: String,
        json: bool,
        options: Option<Buffer>,
    ) -> Result<AsyncTask<StoreTask<u32>>> {
        let options = self.decode_view_options(options)?;
        Ok(StoreTask::start(self, move |store| {
            let rows = match json {
                true => store.export_json(&path, &options)?,
                false => store.export_csv(&path, &options)?,
            };
            Ok(Ok(rows as u32))
        }))
    }

    #[napi]
    pub fn dispose(&self) {
        self.dispose_impl()
    }
}

impl BenchmarkStore {
    pub fn new() -> Self {
        Self {
            inner: ResultStoreCore::default(),
        }
    }

    pub fn append_page(&mut self, payload: &[u8]) -> Result<u32> {
        let page = decode_page(payload)?;
        self.inner.append_page(page).map_err(native_error)?;
        Ok(self.inner.row_count() as u32)
    }

    pub fn finalize(&mut self) {
        self.inner.finalize().expect("the result is stored");
    }

    pub fn count_rows(&self, options: Option<&[u8]>) -> Result<u32> {
        let view_options = decode_view_options(options)?;
        Ok(self.inner.count_rows(&view_options).map_err(native_error)? as u32)
    }

    pub fn get_page(&self, offset: usize, limit: usize, options: Option<&[u8]>) -> Result<Vec<u8>> {
        let view_options = decode_view_options(options)?;
        let page = self
            .inner
            .view_page(offset, limit, &view_options)
            .map_err(native_error)?;
        encode_payload_bytes(&page)
    }

    pub fn column_profile(&self, payload: &[u8]) -> Result<Vec<u8>> {
        let request: ColumnProfileRequest = decode_payload(payload, "column profile payload")?;
        let response = self.inner.column_profile(request).map_err(native_error)?;
        encode_payload_bytes(&response)
    }

    pub fn export_csv(&self, path: String, options: Option<&[u8]>) -> Result<u32> {
        let view_options = decode_view_options(options)?;
        Ok(self
            .inner
            .export_csv(&path, &view_options)
            .map_err(native_error)? as u32)
    }
}

impl ResultStore {
    fn decode_view_options(&self, payload: Option<Buffer>) -> Result<ViewOptions> {
        payload
            .map(|buffer| decode_payload(buffer, "view options"))
            .transpose()
            .map(|options| options.unwrap_or_default())
    }
}

fn decode_view_options(payload: Option<&[u8]>) -> Result<ViewOptions> {
    payload
        .map(|buffer| decode_payload(buffer, "view options"))
        .transpose()
        .map(|options| options.unwrap_or_default())
}

fn decode_payload<T>(payload: impl AsRef<[u8]>, label: &str) -> Result<T>
where
    T: serde::de::DeserializeOwned,
{
    rmp_serde::from_slice(payload.as_ref()).map_err(|error| decode_error(label, error))
}

/// Text borrows from the payload until the store copies it.
fn decode_page(payload: &[u8]) -> Result<IngestPage<CellValue<'_>>> {
    rmp_serde::from_slice(payload).map_err(|error| decode_error("appendPage payload", error))
}

fn decode_error(label: &str, error: rmp_serde::decode::Error) -> Error {
    Error::from_reason(format!(
        "Failed to decode {label} from MessagePack: {error}"
    ))
}

fn encode_payload_bytes<T>(value: &T) -> Result<Vec<u8>>
where
    T: Serialize,
{
    rmp_serde::to_vec_named(value).map_err(|error| {
        Error::from_reason(format!("Failed to encode response as MessagePack: {error}"))
    })
}

fn encode_payload<T>(value: &T) -> Result<Buffer>
where
    T: Serialize,
{
    Ok(encode_payload_bytes(value)?.into())
}

// Only methods without a Buffer argument can be linked into a test binary.
#[cfg(all(test, feature = "node-api"))]
mod tests {
    use super::*;

    #[test]
    fn disposed_stores_report_it_instead_of_answering() {
        let store = ResultStore::create();
        assert_eq!(store.row_count_impl().unwrap(), 0);
        store.dispose_impl();
        store.dispose_impl();
        for error in [
            store.row_count_impl().map(drop).unwrap_err(),
            store.is_finalized_impl().map(drop).unwrap_err(),
            store.finalize_store_impl().unwrap_err(),
        ] {
            assert!(error.reason.contains("disposed"), "{error}");
        }
    }
}
