//! Text and nested values of `LONG_BYTES` or more, kept in blocks that are compressed on their own, so
//! that a preview, a comparison or a part of a huge value reads only the blocks it needs.
use std::borrow::Cow;
use std::cell::RefCell;
use std::cmp::Ordering;
use std::hash::{Hash, Hasher};

use crate::arena::{Arena, Span};
use crate::{Error, Result};

pub(super) const LONG_BYTES: usize = 1024;
pub(super) const BLOCK_BYTES: usize = 64 << 10;
/// Where a value is: a span, then its length.
pub(super) const REFERENCE_BYTES: usize = Span::BYTES + 4;

thread_local! {
    /// One unpacked block, so that reading the start of a million values allocates once.
    static UNPACKED: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Stores `bytes` and returns the reference to them. `scratch` is reused between calls.
pub(super) fn store(
    arena: &mut Arena,
    scratch: &mut Vec<u8>,
    bytes: &[u8],
) -> Result<[u8; REFERENCE_BYTES]> {
    let length = u32::try_from(bytes.len())
        .map_err(|_| Error::from_reason("A value is larger than 4 GB."))?;
    let mut block = |arena: &mut Arena, block: &[u8]| {
        scratch.resize(lz4_flex::block::get_maximum_output_size(block.len()), 0);
        // Kept only if it saves at least an eighth. A stored block as long as its text is not compressed.
        let packed = lz4_flex::block::compress_into(block, scratch)
            .ok()
            .filter(|&size| size <= block.len() - block.len() / 8)
            .map_or(block, |size| &scratch[..size]);
        arena.push(&[packed])
    };
    let span = if bytes.len() <= BLOCK_BYTES {
        block(arena, bytes)?
    } else {
        let mut spans = Vec::with_capacity(bytes.len().div_ceil(BLOCK_BYTES) * Span::BYTES);
        for part in bytes.chunks(BLOCK_BYTES) {
            spans.extend_from_slice(&block(arena, part)?.to_bytes());
        }
        arena.push(&[&spans])?
    };
    let mut reference = [0; REFERENCE_BYTES];
    reference[..Span::BYTES].copy_from_slice(&span.to_bytes());
    reference[Span::BYTES..].copy_from_slice(&length.to_le_bytes());
    Ok(reference)
}

/// A long value that has not been read yet. Nested values are their JSON text.
#[derive(Clone, Copy)]
pub(super) struct LongCell<'a> {
    arena: &'a Arena,
    span: Span,
    length: usize,
    pub(super) nested: bool,
}

impl<'a> LongCell<'a> {
    pub(super) fn new(arena: &'a Arena, reference: &[u8], nested: bool) -> Self {
        let (span, length) = reference.split_at(Span::BYTES);
        Self {
            arena,
            span: Span::from_bytes(span),
            length: u32::from_le_bytes(length.try_into().expect("four bytes")) as usize,
            nested,
        }
    }

    pub(super) fn len(&self) -> usize {
        self.length
    }

    fn blocks(&self) -> usize {
        self.length.div_ceil(BLOCK_BYTES)
    }

    fn stored(&self, block: usize) -> &'a [u8] {
        if self.length <= BLOCK_BYTES {
            return self.arena.get(self.span);
        }
        let spans = self.arena.get(self.span);
        self.arena.get(Span::from_bytes(
            &spans[block * Span::BYTES..(block + 1) * Span::BYTES],
        ))
    }

    fn block_length(&self, block: usize) -> usize {
        (self.length - block * BLOCK_BYTES).min(BLOCK_BYTES)
    }

    fn unpack_into(&self, block: usize, into: &mut [u8]) {
        let stored = self.stored(block);
        if stored.len() == into.len() {
            into.copy_from_slice(stored);
        } else {
            lz4_flex::block::decompress_into(stored, into)
                .expect("the store compressed these bytes itself");
        }
    }

    fn with_block<T>(&self, block: usize, work: impl FnOnce(&[u8]) -> T) -> T {
        let length = self.block_length(block);
        let stored = self.stored(block);
        if stored.len() == length {
            return work(stored);
        }
        UNPACKED.with_borrow_mut(|buffer| {
            buffer.resize(BLOCK_BYTES, 0);
            self.unpack_into(block, &mut buffer[..length]);
            work(&buffer[..length])
        })
    }

    /// The first block, which is all of the value unless it is longer than `BLOCK_BYTES`.
    pub(super) fn with_start<T>(&self, work: impl FnOnce(&[u8]) -> T) -> T {
        self.with_block(0, work)
    }

    fn block(&self, block: usize) -> Cow<'a, [u8]> {
        let stored = self.stored(block);
        if stored.len() == self.block_length(block) {
            return Cow::Borrowed(stored);
        }
        Cow::Owned(
            lz4_flex::block::decompress(stored, self.block_length(block))
                .expect("the store compressed these bytes itself"),
        )
    }

    pub(super) fn read(&self) -> Cow<'a, [u8]> {
        if self.length <= BLOCK_BYTES {
            return self.block(0);
        }
        let mut bytes = vec![0; self.length];
        for (block, part) in bytes.chunks_mut(BLOCK_BYTES).enumerate() {
            self.unpack_into(block, part);
        }
        Cow::Owned(bytes)
    }

    /// At most `length` bytes from `start`.
    pub(super) fn range(&self, start: usize, length: usize) -> Vec<u8> {
        let end = start.saturating_add(length).min(self.length);
        let mut bytes = Vec::with_capacity(end.saturating_sub(start));
        let mut at = start;
        while at < end {
            let block = at / BLOCK_BYTES;
            let from = at % BLOCK_BYTES;
            at = end.min((block + 1) * BLOCK_BYTES);
            self.with_block(block, |text| {
                bytes.extend_from_slice(&text[from..from + (at - (block * BLOCK_BYTES + from))]);
            });
        }
        bytes
    }

    /// Byte order, which for UTF-8 is the order of the text. Blocks stored alike are not unpacked.
    pub(super) fn compare(&self, other: &Self) -> Ordering {
        for block in 0..self.blocks().min(other.blocks()) {
            let same_length = self.block_length(block) == other.block_length(block);
            if same_length && self.stored(block) == other.stored(block) {
                continue;
            }
            // Unpacked first: `with_block` lends out the thread's only buffer.
            let right = other.block(block);
            let ordering = self.with_block(block, |left| left.cmp(&right));
            if ordering != Ordering::Equal {
                return ordering;
            }
        }
        self.length.cmp(&other.length)
    }

    /// `compare` with text shorter than `LONG_BYTES`.
    pub(super) fn compare_short(&self, short: &[u8]) -> Ordering {
        debug_assert!(short.len() < LONG_BYTES);
        self.with_block(0, |start| start.cmp(short))
    }
}

impl std::fmt::Debug for LongCell<'_> {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "LongCell({} bytes)", self.length)
    }
}

/// The same text always compresses to the same bytes, so equality needs no unpacking.
impl PartialEq for LongCell<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.nested == other.nested
            && self.length == other.length
            && (0..self.blocks()).all(|block| self.stored(block) == other.stored(block))
    }
}
impl Eq for LongCell<'_> {}

impl Hash for LongCell<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.length.hash(state);
        for block in 0..self.blocks() {
            state.write(self.stored(block));
        }
    }
}
