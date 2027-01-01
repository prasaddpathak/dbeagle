//! Append-only memory for stored values. Nothing in it moves or is reallocated,
//! and on macOS dropping it returns the pages to the system at once; memory
//! freed to the system allocator there stays in the process's footprint.

const FIRST_SLAB: usize = 64 << 10;
const LAST_SLAB: usize = 8 << 20;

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

#[derive(Default)]
pub(super) struct Arena {
    slabs: Vec<Slab>,
}

impl Arena {
    /// Stores the parts next to each other.
    pub(super) fn push(&mut self, parts: &[&[u8]]) -> Span {
        let length: usize = parts.iter().map(|part| part.len()).sum();
        if self.slabs.last().is_none_or(|slab| slab.free() < length) {
            let next = self
                .slabs
                .last()
                .map_or(FIRST_SLAB, |slab| (slab.capacity() * 2).min(LAST_SLAB));
            self.slabs.push(Slab::new(next.max(length)));
        }
        let index = self.slabs.len() - 1;
        let slab = &mut self.slabs[index];
        let start = slab.used().len();
        for part in parts {
            slab.append(part);
        }
        // A result is limited to far less than 4 GB.
        let narrow = |number: usize| u32::try_from(number).expect("the arena stays below 4 GB");
        Span {
            slab: narrow(index),
            start: narrow(start),
            length: narrow(length),
        }
    }

    pub(super) fn get(&self, span: Span) -> &[u8] {
        let start = span.start as usize;
        &self.slabs[span.slab as usize].used()[start..start + span.length as usize]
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
