//! How much memory and disk results may take, counted over every store of the process.
//!
//! Full slabs stay in memory until `memory` is used up. Later ones go to a temporary file per store,
//! which has no name (or, on Windows, goes with its last handle), so nothing is left behind even when
//! the process is killed, and no other user can open it. They are read back through a mapping: its
//! pages are clean, so the system can drop them at any time and they are not memory of the process.
use std::fs::File;
use std::io::{self, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, LazyLock, RwLock};

use memmap2::{Mmap, MmapOptions};

use crate::{Error, Result};

/// Mappings start at a multiple of this on every supported system.
const ALIGNMENT: u64 = 64 << 10;
const MIB: u64 = 1 << 20;

#[derive(Clone, Debug)]
pub struct StorageLimits {
    /// Bytes kept in memory before slabs go to disk.
    pub memory: u64,
    /// Bytes kept in memory when the disk cannot be used.
    pub memory_without_disk: u64,
    /// Bytes of temporary files.
    pub disk: u64,
    /// Free space on the volume that is never used.
    pub disk_reserve: u64,
    /// Where temporary files go; the system's temporary directory by default.
    pub directory: Option<PathBuf>,
}

impl Default for StorageLimits {
    fn default() -> Self {
        Self {
            memory: 128 * MIB,
            memory_without_disk: 256 * MIB,
            disk: 4096 * MIB,
            disk_reserve: 2048 * MIB,
            directory: None,
        }
    }
}

/// What a group of stores uses together.
#[derive(Default)]
pub struct Storage {
    limits: RwLock<StorageLimits>,
    memory: Arc<AtomicU64>,
    disk: Arc<AtomicU64>,
}

static SHARED: LazyLock<Arc<Storage>> = LazyLock::new(Arc::default);

impl Storage {
    pub fn new(limits: StorageLimits) -> Arc<Self> {
        Arc::new(Self {
            limits: RwLock::new(limits),
            ..Self::default()
        })
    }

    /// The one used by every store that is not given its own.
    pub fn shared() -> Arc<Self> {
        SHARED.clone()
    }

    /// Applies to slabs that fill up from now on.
    pub fn set_limits(&self, limits: StorageLimits) {
        *self
            .limits
            .write()
            .unwrap_or_else(|error| error.into_inner()) = limits;
    }

    pub fn limits(&self) -> StorageLimits {
        self.limits
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .clone()
    }

    pub fn memory_bytes(&self) -> u64 {
        self.memory.load(Relaxed)
    }

    pub fn disk_bytes(&self) -> u64 {
        self.disk.load(Relaxed)
    }

    pub(super) fn charge_memory(&self, bytes: usize) -> Charge {
        Charge::new(&self.memory, bytes as u64)
    }
}

/// Bytes counted until this is dropped.
pub(super) struct Charge {
    total: Arc<AtomicU64>,
    bytes: u64,
}

impl Charge {
    fn new(total: &Arc<AtomicU64>, bytes: u64) -> Self {
        total.fetch_add(bytes, Relaxed);
        Self {
            total: total.clone(),
            bytes,
        }
    }

    pub(super) fn bytes(&self) -> u64 {
        self.bytes
    }
}

impl Drop for Charge {
    fn drop(&mut self) {
        self.total.fetch_sub(self.bytes, Relaxed);
    }
}

pub(super) struct DiskSlab {
    bytes: Mmap,
    pub(super) charge: Charge,
}

impl DiskSlab {
    pub(super) fn bytes(&self) -> &[u8] {
        &self.bytes
    }
}

/// One store's temporary file. It is only ever appended to, and never through a mapping.
pub(super) struct SpillFile {
    file: File,
    directory: PathBuf,
    length: u64,
}

impl SpillFile {
    fn create(limits: &StorageLimits) -> io::Result<Self> {
        let directory = limits.directory.clone().unwrap_or_else(default_directory);
        Ok(Self {
            file: tempfile::tempfile_in(&directory)?,
            directory,
            length: 0,
        })
    }

    /// Moves `bytes` into the file, or says why not and leaves the file as it was.
    pub(super) fn append(
        file: &mut Option<Self>,
        storage: &Storage,
        bytes: &[u8],
    ) -> Result<DiskSlab> {
        let limits = storage.limits();
        let taken = (bytes.len() as u64).next_multiple_of(ALIGNMENT);
        if storage.disk_bytes() + taken > limits.disk {
            return Err(Error::from_reason(format!(
                "Results already use the {} allowed for them on disk.",
                size(limits.disk)
            )));
        }
        let failed = |error: io::Error| {
            Error::from_reason(format!(
                "The result could not be written to a temporary file: {error}."
            ))
        };
        if file.is_none() {
            *file = Some(Self::create(&limits).map_err(failed)?);
        }
        let this = file.as_mut().expect("created above");
        let free = fs4::available_space(&this.directory).map_err(failed)?;
        if free < limits.disk_reserve.saturating_add(taken) {
            return Err(Error::from_reason(format!(
                "The disk is too full to keep this result: {} are free and {} are left for everything else.",
                size(free),
                size(limits.disk_reserve)
            )));
        }
        let start = this.length;
        match this.write(start, bytes, taken) {
            Ok(mapped) => {
                this.length += taken;
                Ok(DiskSlab {
                    bytes: mapped,
                    charge: Charge::new(&storage.disk, taken),
                })
            }
            Err(error) => {
                // Gives the space of a partial write back at once.
                let _ = this.file.set_len(start);
                Err(failed(error))
            }
        }
    }

    fn write(&mut self, start: u64, bytes: &[u8], taken: u64) -> io::Result<Mmap> {
        self.file.seek(SeekFrom::Start(start))?;
        self.file.write_all(bytes)?;
        self.file.set_len(start + taken)?;
        // SAFETY: nobody else can open the file, and this range of it is never written or cut off again.
        unsafe {
            MmapOptions::new()
                .offset(start)
                .len(bytes.len())
                .map(&self.file)
        }
    }
}

/// `/tmp` is often held in memory on Linux, where `/var/tmp` is the one meant for large files.
fn default_directory() -> PathBuf {
    let disk_backed = PathBuf::from("/var/tmp");
    if cfg!(target_os = "linux") && std::env::var_os("TMPDIR").is_none() && disk_backed.is_dir() {
        return disk_backed;
    }
    std::env::temp_dir()
}

pub(super) fn size(bytes: u64) -> String {
    if bytes >= 1024 * MIB {
        format!("{:.1} GB", bytes as f64 / (1024 * MIB) as f64)
    } else {
        format!("{:.0} MB", bytes as f64 / MIB as f64)
    }
}
