//! A store that its host can empty before the host's own handle is collected.
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{PoisonError, RwLock};

use crate::{Error, Result, ResultStoreCore};

const DISPOSED: &str =
    "This result store has been disposed and its rows are no longer available. Run the query again.";
const POISONED: &str = "ResultStore lock poisoned";

pub struct DisposableStore {
    store: RwLock<Option<ResultStoreCore>>,
    disposed: AtomicBool,
}

impl Default for DisposableStore {
    fn default() -> Self {
        Self {
            store: RwLock::new(Some(ResultStoreCore::default())),
            disposed: AtomicBool::new(false),
        }
    }
}

impl DisposableStore {
    pub fn read<T>(&self, work: impl FnOnce(&ResultStoreCore) -> Result<T>) -> Result<T> {
        self.check()?;
        let guard = self
            .store
            .read()
            .map_err(|_| Error::from_reason(POISONED))?;
        work(guard.as_ref().ok_or_else(|| Error::from_reason(DISPOSED))?)
    }

    pub fn write<T>(&self, work: impl FnOnce(&mut ResultStoreCore) -> Result<T>) -> Result<T> {
        self.check()?;
        let mut guard = self
            .store
            .write()
            .map_err(|_| Error::from_reason(POISONED))?;
        work(guard.as_mut().ok_or_else(|| Error::from_reason(DISPOSED))?)
    }

    /// Makes every later call fail, without waiting for those in progress.
    pub fn close(&self) {
        self.disposed.store(true, SeqCst);
    }

    fn check(&self) -> Result<()> {
        match self.disposed.load(SeqCst) {
            true => Err(Error::from_reason(DISPOSED)),
            false => Ok(()),
        }
    }

    /// Takes the rows and cached views out, after calls in progress have
    /// finished. Every later call fails. Returns `None` if already disposed.
    /// The caller chooses where to drop the returned store.
    #[must_use]
    pub fn take(&self) -> Option<ResultStoreCore> {
        self.close();
        self.store
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
    }
}
