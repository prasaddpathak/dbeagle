#![cfg_attr(not(feature = "node-api"), allow(dead_code))]

use napi::bindgen_prelude::{Buffer, Result};
use napi::Error;
#[cfg(feature = "node-api")]
use napi_derive::napi;
use serde::Serialize;

use dbeagle_results::types::{ChartRequest, ColumnProfileRequest, IngestPage, ViewOptions};
use dbeagle_results::{CellValue, DisposableStore, ResultStoreCore};

fn native_error(error: dbeagle_results::Error) -> Error {
    Error::from_reason(error.to_string())
}

#[cfg_attr(feature = "node-api", napi)]
pub struct ResultStore {
    inner: DisposableStore,
}

pub struct BenchmarkStore {
    inner: ResultStoreCore,
}

impl ResultStore {
    fn create() -> Self {
        Self {
            inner: DisposableStore::default(),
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
            .write(|store| {
                store.finalize();
                Ok(())
            })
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
        if let Some(store) = self.inner.take() {
            // Freeing millions of cells would stall the event loop, so it happens
            // on its own thread. If none can start, the closure is dropped here.
            let _ = std::thread::Builder::new()
                .name("dbeagle-free".into())
                .spawn(move || drop(store));
        }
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
        self.inner.finalize();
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
