//! Append-only storage for values. On macOS dropping a slab returns its pages to
//! the system at once; memory freed to the system allocator there stays in the
//! process's footprint. Slabs that fill up once memory is short go to disk.
use std::sync::Arc;

use crate::storage::{size, Charge, DiskSlab, SpillFile, Storage};
use crate::{Error, Result};

const FIRST_SLAB: usize = 64 << 10;
const LAST_SLAB: usize = 8 << 20;
/// What a result may always keep in memory. Without it, one that used everything up and failed would stop
/// even a query of one row until it is released.
const ALWAYS_ALLOWED: u64 = 8 << 20;

#[derive(Clone, Copy)]
pub(super) struct Span {
    slab: u32,
    start: u32,
    length: u32,
}

impl Span {
    pub(super) const BYTES: usize = 12;

    pub(super) fn to_bytes(self) -> [u8; Self::BYTES] {
        let mut bytes = [0; Self::BYTES];
        for (part, into) in [self.slab, self.start, self.length]
            .into_iter()
            .zip(bytes.chunks_exact_mut(4))
        {
            into.copy_from_slice(&part.to_le_bytes());
        }
        bytes
    }

    pub(super) fn from_bytes(bytes: &[u8]) -> Self {
        let part =
            |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"));
        Self {
            slab: part(0),
            start: part(4),
            length: part(8),
        }
    }
}

enum Stored {
    Memory { slab: Slab, _charge: Charge },
    Disk(DiskSlab),
}

impl Stored {
    fn bytes(&self) -> &[u8] {
        match self {
            Stored::Memory { slab, .. } => slab.used(),
            Stored::Disk(slab) => slab.bytes(),
        }
    }
}

pub(super) struct Arena {
    slabs: Vec<Stored>,
    storage: Arc<Storage>,
    // After `slabs`, so that the mappings go before the file they map.
    file: Option<SpillFile>,
}

impl Default for Arena {
    fn default() -> Self {
        Self::new(Storage::shared())
    }
}

impl Arena {
    pub(super) fn new(storage: Arc<Storage>) -> Self {
        Self {
            slabs: Vec::new(),
            storage,
            file: None,
        }
    }

    /// Stores the parts next to each other. After an error everything stored before is still there.
    pub(super) fn push(&mut self, parts: &[&[u8]]) -> Result<Span> {
        let length: usize = parts.iter().map(|part| part.len()).sum();
        let next = match self.slabs.last() {
            Some(Stored::Memory { slab, .. }) if slab.free() >= length => None,
            Some(Stored::Memory { slab, .. }) => Some((slab.capacity() * 2).min(LAST_SLAB)),
            Some(Stored::Disk(_)) => Some(LAST_SLAB),
            None => Some(FIRST_SLAB),
        };
        if let Some(next) = next {
            self.settle_last()?;
            let capacity = next.max(length);
            self.slabs.push(Stored::Memory {
                slab: Slab::new(capacity),
                _charge: self.storage.charge_memory(capacity),
            });
        }
        let index = self.slabs.len() - 1;
        let Some(Stored::Memory { slab, .. }) = self.slabs.last_mut() else {
            unreachable!("the last slab was just found or made in memory")
        };
        let start = slab.used().len();
        for part in parts {
            slab.append(part);
        }
        let narrow = |number: usize| {
            u32::try_from(number).map_err(|_| Error::from_reason("A value is larger than 4 GB."))
        };
        Ok(Span {
            slab: narrow(index)?,
            start: narrow(start)?,
            length: narrow(length)?,
        })
    }

    /// Moves the last slab to disk if memory is short. Nothing more may be added to it.
    pub(super) fn settle_last(&mut self) -> Result<()> {
        let limits = self.storage.limits();
        let Some(Stored::Memory { slab, .. }) = self.slabs.last() else {
            return Ok(());
        };
        if self.storage.memory_bytes() <= limits.memory || slab.used().is_empty() {
            return Ok(());
        }
        match SpillFile::append(&mut self.file, &self.storage, slab.used()) {
            Ok(slab) => {
                *self.slabs.last_mut().expect("checked above") = Stored::Disk(slab);
                Ok(())
            }
            // An unusable disk does not fail results that fit in memory.
            Err(_) if self.storage.memory_bytes() <= limits.memory_without_disk => Ok(()),
            Err(_) if self.usage().0 <= ALWAYS_ALLOWED => Ok(()),
            Err(error) => Err(Error::from_reason(format!(
                "{} Results in memory are limited to {} without it. Release other results, or select fewer rows or columns.",
                error.reason,
                size(limits.memory_without_disk)
            ))),
        }
    }

    pub(super) fn get(&self, span: Span) -> &[u8] {
        let start = span.start as usize;
        &self.slabs[span.slab as usize].bytes()[start..start + span.length as usize]
    }

    /// Bytes in memory and bytes on disk.
    pub(super) fn usage(&self) -> (u64, u64) {
        self.slabs
            .iter()
            .fold((0, 0), |(memory, disk), slab| match slab {
                Stored::Memory { slab, .. } => (memory + slab.used().len() as u64, disk),
                Stored::Disk(slab) => (memory, disk + slab.charge.bytes()),
            })
    }
}

#[cfg(target_os = "macos")]
use mapped::Slab;

#[cfg(target_os = "macos")]
mod mapped {
    use std::alloc::{handle_alloc_error, Layout};
    use std::ffi::c_void;
    use std::ptr::NonNull;

    const PROT_READ_WRITE: i32 = 0x01 | 0x02;
    const MAP_PRIVATE_ANONYMOUS: i32 = 0x0002 | 0x1000;

    extern "C" {
        fn mmap(
            address: *mut c_void,
            length: usize,
            protection: i32,
            flags: i32,
            file: i32,
            offset: i64,
        ) -> *mut c_void;
        fn munmap(address: *mut c_void, length: usize) -> i32;
    }

    /// An anonymous mapping. Pages never written take no memory.
    pub(super) struct Slab {
        base: NonNull<u8>,
        capacity: usize,
        length: usize,
    }

    // SAFETY: the mapping belongs to this value alone, and is written only through `&mut`.
    unsafe impl Send for Slab {}
    // SAFETY: as above.
    unsafe impl Sync for Slab {}

    impl Slab {
        pub(super) fn new(capacity: usize) -> Self {
            // SAFETY: a new private anonymous mapping aliases nothing.
            let base = unsafe {
                mmap(
                    std::ptr::null_mut(),
                    capacity,
                    PROT_READ_WRITE,
                    MAP_PRIVATE_ANONYMOUS,
                    -1,
                    0,
                )
            };
            // MAP_FAILED is -1.
            let base = NonNull::new(base.cast::<u8>()).filter(|base| base.as_ptr() as isize != -1);
            let Some(base) = base else {
                handle_alloc_error(Layout::array::<u8>(capacity).expect("a slab size is valid"))
            };
            Self {
                base,
                capacity,
                length: 0,
            }
        }

        pub(super) fn capacity(&self) -> usize {
            self.capacity
        }

        pub(super) fn free(&self) -> usize {
            self.capacity - self.length
        }

        pub(super) fn used(&self) -> &[u8] {
            // SAFETY: the first `length` bytes of the mapping have been written.
            unsafe { std::slice::from_raw_parts(self.base.as_ptr(), self.length) }
        }

        pub(super) fn append(&mut self, bytes: &[u8]) {
            assert!(bytes.len() <= self.free(), "the slab is full");
            // SAFETY: the destination is inside the mapping, past every slice handed out.
            unsafe {
                std::ptr::copy_nonoverlapping(
                    bytes.as_ptr(),
                    self.base.as_ptr().add(self.length),
                    bytes.len(),
                );
            }
            self.length += bytes.len();
        }
    }

    impl Drop for Slab {
        fn drop(&mut self) {
            // SAFETY: the mapping made in `new`, which nothing borrows any more.
            unsafe { munmap(self.base.as_ptr().cast(), self.capacity) };
        }
    }
}

#[cfg(not(target_os = "macos"))]
struct Slab(Vec<u8>);

#[cfg(not(target_os = "macos"))]
impl Slab {
    fn new(capacity: usize) -> Self {
        Self(Vec::with_capacity(capacity))
    }

    fn capacity(&self) -> usize {
        self.0.capacity()
    }

    fn free(&self) -> usize {
        self.0.capacity() - self.0.len()
    }

    fn used(&self) -> &[u8] {
        &self.0
    }

    fn append(&mut self, bytes: &[u8]) {
        self.0.extend_from_slice(bytes);
    }
}
