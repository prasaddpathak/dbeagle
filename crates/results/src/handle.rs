//! A store that its host can empty before the host's own handle is collected.
use std::sync::{PoisonError, RwLock};

use crate::{Error, Result, ResultStoreCore};

const DISPOSED: &str =
    "This result store has been disposed and its rows are no longer available. Run the query again.";
const POISONED: &str = "ResultStore lock poisoned";

pub struct DisposableStore(RwLock<Option<ResultStoreCore>>);

impl Default for DisposableStore {
    fn default() -> Self {
        Self(RwLock::new(Some(ResultStoreCore::default())))
    }
}

impl DisposableStore {
    pub fn read<T>(&self, work: impl FnOnce(&ResultStoreCore) -> Result<T>) -> Result<T> {
        let guard = self.0.read().map_err(|_| Error::from_reason(POISONED))?;
        work(guard.as_ref().ok_or_else(|| Error::from_reason(DISPOSED))?)
    }

    pub fn write<T>(&self, work: impl FnOnce(&mut ResultStoreCore) -> Result<T>) -> Result<T> {
        let mut guard = self.0.write().map_err(|_| Error::from_reason(POISONED))?;
        work(guard.as_mut().ok_or_else(|| Error::from_reason(DISPOSED))?)
    }

    /// Takes the rows and cached views out, after calls in progress have
    /// finished. Every later call fails. Returns `None` if already disposed.
    /// The caller chooses where to drop the returned store.
    #[must_use]
    pub fn take(&self) -> Option<ResultStoreCore> {
        self.0
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
    }
}
