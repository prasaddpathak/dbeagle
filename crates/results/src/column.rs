//! Compact storage for the rows, column by column.
//!
//! A column's rows are grouped into chunks of `CHUNK_ROWS`. A cell costs a four
//! byte slot plus its bytes. The chunk being filled is in ordinary buffers that
//! are reused; a full one moves into the arena. Text or nested values of
//! `LONG_BYTES` or more go into the arena on their own (see `long`), so a chunk
//! stays small.
use std::borrow::Cow;
use std::sync::Arc;

use serde_json::{Number, Value};

use crate::arena::{Arena, Span};
use crate::long::{self, LongCell, LONG_BYTES};
use crate::storage::Storage;
use crate::{CellValue, Result};

const CHUNK_ROWS: usize = 1024;
/// Up to this many columns have chunks of `CHUNK_ROWS`. Wider tables have shorter ones, which bounds the
/// buffers being filled to about this many MB.
const FULL_CHUNK_COLUMNS: usize = 32;
const SLOT_BYTES: usize = 4;

// The low bits of a slot; the rest is where the cell's bytes end in the chunk.
const KIND_BITS: u32 = 4;
const NULL: u32 = 0;
const FALSE: u32 = 1;
const TRUE: u32 = 2;
/// Little-endian, without the bytes that only repeat the sign.
const INT: u32 = 3;
/// Above `i64::MAX`.
const UINT: u32 = 4;
const FLOAT: u32 = 5;
const TEXT: u32 = 6;
/// An array or object as MessagePack.
const NESTED: u32 = 7;
const LONG_TEXT: u32 = 8;
/// As JSON text, which is what a preview, search or export of it needs.
const LONG_NESTED: u32 = 9;

/// Borrowed view of one chunk: a little-endian slot per row, then their bytes.
#[derive(Clone, Copy)]
struct Chunk<'a> {
    slots: &'a [u8],
    bytes: &'a [u8],
}

impl<'a> Chunk<'a> {
    fn cell(self, index: usize) -> (u32, &'a [u8]) {
        let slot = |index: usize| {
            let at = index * SLOT_BYTES;
            u32::from_le_bytes(
                self.slots[at..at + SLOT_BYTES]
                    .try_into()
                    .expect("four bytes"),
            )
        };
        let end = slot(index);
        let start = match index {
            0 => 0,
            _ => slot(index - 1) >> KIND_BITS,
        };
        (
            end & ((1 << KIND_BITS) - 1),
            &self.bytes[start as usize..(end >> KIND_BITS) as usize],
        )
    }
}

#[derive(Default)]
struct Column {
    /// Chunks in the arena: their slots, followed by their bytes.
    full: Vec<Span>,
    slots: Vec<u8>,
    bytes: Vec<u8>,
}

#[derive(Default)]
pub(super) struct Table {
    columns: Vec<Column>,
    /// Chunks have two to the power of this many rows: cells are looked up too often for a division.
    chunk_bits: u32,
    rows: usize,
    arena: Arena,
    /// Reused while compressing; released when the result is complete.
    scratch: Vec<u8>,
}

impl Table {
    pub(super) fn new(width: usize, storage: Arc<Storage>) -> Self {
        Self {
            chunk_bits: (CHUNK_ROWS * FULL_CHUNK_COLUMNS / width.max(1))
                .clamp(16, CHUNK_ROWS)
                .ilog2(),
            arena: Arena::new(storage),
            columns: std::iter::repeat_with(Column::default)
                .take(width)
                .collect(),
            ..Self::default()
        }
    }

    pub(super) fn width(&self) -> usize {
        self.columns.len()
    }

    /// Appends a row of `width` values. If that fails, the rows before it can still be read, but no more
    /// may be added.
    pub(super) fn push_row<'a>(
        &mut self,
        row: impl IntoIterator<Item = CellValue<'a>>,
    ) -> Result<()> {
        for (column, value) in row.into_iter().enumerate() {
            self.push(column, value)?;
        }
        self.rows += 1;
        Ok(())
    }

    /// Bytes in memory and bytes on disk.
    pub(super) fn usage(&self) -> (u64, u64) {
        self.arena.usage()
    }

    pub(super) fn rows(&self) -> usize {
        self.rows
    }

    fn push(&mut self, column: usize, value: CellValue<'_>) -> Result<()> {
        let column = &mut self.columns[column];
        if column.slots.len() == SLOT_BYTES << self.chunk_bits {
            column
                .full
                .push(self.arena.push(&[&column.slots, &column.bytes])?);
            column.slots.clear();
            column.bytes.clear();
        }
        let kind = match value {
            CellValue::Null => NULL,
            CellValue::Bool(false) => FALSE,
            CellValue::Bool(true) => TRUE,
            CellValue::Number(number) => push_number(&mut column.bytes, &number),
            CellValue::Text(text) if text.len() < LONG_BYTES => {
                column.bytes.extend_from_slice(text.as_bytes());
                TEXT
            }
            CellValue::Text(text) => {
                let reference = long::store(&mut self.arena, &mut self.scratch, text.as_bytes())?;
                column.bytes.extend_from_slice(&reference);
                LONG_TEXT
            }
            CellValue::Nested(value) => {
                let text = value.to_string();
                if text.len() < LONG_BYTES {
                    // Never longer than the JSON text, except for floats, which add a few bytes each.
                    let packed = rmp_serde::to_vec(&value).expect("a JSON value always encodes");
                    column.bytes.extend_from_slice(&packed);
                    NESTED
                } else {
                    let reference =
                        long::store(&mut self.arena, &mut self.scratch, text.as_bytes())?;
                    column.bytes.extend_from_slice(&reference);
                    LONG_NESTED
                }
            }
        };
        // At most `CHUNK_ROWS` values of a few KB, so the end fits.
        let slot = (column.bytes.len() as u32) << KIND_BITS | kind;
        column.slots.extend_from_slice(&slot.to_le_bytes());
        Ok(())
    }

    /// Moves the chunks still being filled into the arena and releases their buffers.
    /// No more values may be pushed.
    pub(super) fn seal(&mut self) -> Result<()> {
        for column in &mut self.columns {
            if !column.slots.is_empty() {
                column
                    .full
                    .push(self.arena.push(&[&column.slots, &column.bytes])?);
                column.slots = Vec::new();
                column.bytes = Vec::new();
            }
        }
        self.scratch = Vec::new();
        self.arena.settle_last()
    }

    fn slot(&self, column: usize, row: usize) -> (u32, &[u8]) {
        let column = &self.columns[column];
        let (chunk, index) = (row >> self.chunk_bits, row & ((1 << self.chunk_bits) - 1));
        let chunk = match column.full.get(chunk) {
            Some(&span) => {
                let stored = self.arena.get(span);
                // Only the last chunk, moved by `seal`, can have fewer rows.
                let rows = (self.rows - (chunk << self.chunk_bits)).min(1 << self.chunk_bits);
                let (slots, bytes) = stored.split_at(rows * SLOT_BYTES);
                Chunk { slots, bytes }
            }
            None => Chunk {
                slots: &column.slots,
                bytes: &column.bytes,
            },
        };
        chunk.cell(index)
    }

    /// The value, unread, if it is a long one.
    pub(super) fn long(&self, column: usize, row: usize) -> Option<LongCell<'_>> {
        let (kind, bytes) = self.slot(column, row);
        matches!(kind, LONG_TEXT | LONG_NESTED)
            .then(|| LongCell::new(&self.arena, bytes, kind == LONG_NESTED))
    }

    pub(super) fn is_null(&self, column: usize, row: usize) -> bool {
        self.slot(column, row).0 == NULL
    }

    pub(super) fn get(&self, column: usize, row: usize) -> CellValue<'_> {
        let (kind, bytes) = self.slot(column, row);
        match kind {
            NULL => CellValue::Null,
            FALSE => CellValue::Bool(false),
            TRUE => CellValue::Bool(true),
            INT => {
                let mut full = match bytes.last() {
                    Some(last) if last & 0x80 != 0 => [0xff; 8],
                    _ => [0; 8],
                };
                full[..bytes.len()].copy_from_slice(bytes);
                CellValue::Number(i64::from_le_bytes(full).into())
            }
            UINT => CellValue::Number(u64::from_le_bytes(eight(bytes)).into()),
            FLOAT => CellValue::Number(
                Number::from_f64(f64::from_le_bytes(eight(bytes)))
                    .expect("only finite floats are stored"),
            ),
            TEXT => CellValue::Text(Cow::Borrowed(text(bytes))),
            NESTED => CellValue::Nested(nested(bytes)),
            LONG_TEXT => CellValue::Text(match LongCell::new(&self.arena, bytes, false).read() {
                Cow::Borrowed(bytes) => Cow::Borrowed(text(bytes)),
                Cow::Owned(bytes) => {
                    Cow::Owned(String::from_utf8(bytes).expect("the store holds valid UTF-8"))
                }
            }),
            LONG_NESTED => CellValue::Nested(
                serde_json::from_slice(&LongCell::new(&self.arena, bytes, true).read())
                    .expect("the store encoded this value itself"),
            ),
            _ => unreachable!("unknown cell kind {kind}"),
        }
    }
}

/// Appends an integer or float and returns its kind.
fn push_number(into: &mut Vec<u8>, number: &Number) -> u32 {
    if let Some(integer) = number.as_i64() {
        let bytes = integer.to_le_bytes();
        let sign = if integer < 0 { 0xff } else { 0 };
        let mut length = bytes.len();
        // Drop a top byte while the one below it still carries the sign.
        while length > 0
            && bytes[length - 1] == sign
            && (if length > 1 { bytes[length - 2] } else { 0 }) & 0x80 == sign & 0x80
        {
            length -= 1;
        }
        into.extend_from_slice(&bytes[..length]);
        INT
    } else if let Some(integer) = number.as_u64() {
        into.extend_from_slice(&integer.to_le_bytes());
        UINT
    } else {
        let float = number
            .as_f64()
            .expect("a JSON number is an integer or float");
        into.extend_from_slice(&float.to_le_bytes());
        FLOAT
    }
}

fn eight(bytes: &[u8]) -> [u8; 8] {
    bytes.try_into().expect("eight bytes")
}

/// Text cells are read in tight loops, so they are not checked again.
fn text(bytes: &[u8]) -> &str {
    debug_assert!(std::str::from_utf8(bytes).is_ok());
    // SAFETY: callers pass exactly the bytes of a `str` stored under a text kind.
    unsafe { std::str::from_utf8_unchecked(bytes) }
}

fn nested(bytes: &[u8]) -> Value {
    rmp_serde::from_slice(bytes).expect("the store encoded this value itself")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::long::BLOCK_BYTES;
    use serde_json::json;

    fn noise(length: u32) -> String {
        (0..length)
            .map(|index| char::from(b'!' + (index.wrapping_mul(2_654_435_761) >> 25) as u8 % 90))
            .collect()
    }

    #[test]
    fn returns_every_value_across_chunk_and_length_boundaries() {
        let mut values = vec![json!(null), json!(true), json!(false), json!([]), json!({})];
        for shift in 0..63 {
            let power = 1i64 << shift;
            for number in [power - 1, power, -power, -power - 1] {
                values.push(json!(number));
            }
        }
        values.extend([
            json!(i64::MIN),
            json!(i64::MAX),
            json!(u64::MAX),
            json!(i64::MAX as u64 + 1),
            json!(-0.0),
            json!(0.1),
            json!(f64::MIN_POSITIVE),
            json!({"b": [1, -2.5, "x", null], "a": {"c": u64::MAX}}),
        ]);
        let noise = noise(3 * BLOCK_BYTES as u32);
        for length in [
            0,
            1,
            LONG_BYTES - 1,
            LONG_BYTES,
            LONG_BYTES + 1,
            5000,
            BLOCK_BYTES - 1,
            BLOCK_BYTES,
            BLOCK_BYTES + 1,
            2 * BLOCK_BYTES + 5,
        ] {
            values.push(json!("é".repeat(length / 2) + &"a".repeat(length % 2)));
            values.push(json!(noise[..length]));
            values.push(json!([noise[..length], "a".repeat(length)]));
        }
        values.push(json!("z".repeat(LONG_BYTES * 100)));

        // Two columns, so that their chunks interleave in the arena, and a partial last chunk.
        for rows in [7, CHUNK_ROWS, CHUNK_ROWS * 3 + 7] {
            let mut table = Table::new(2, Storage::shared());
            let check = |table: &Table| {
                for row in 0..table.rows() {
                    for column in 0..2 {
                        let expected = &values[(row + column * 11) % values.len()];
                        assert_eq!(
                            table.get(column, row),
                            CellValue::from(expected),
                            "row {row}"
                        );
                        assert_eq!(table.is_null(column, row), expected.is_null());
                    }
                }
            };
            for row in 0..rows {
                table
                    .push_row([row, row + 11].map(|at| CellValue::from(&values[at % values.len()])))
                    .unwrap();
            }
            check(&table);
            table.seal().unwrap();
            check(&table);
        }
    }
}
