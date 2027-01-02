//! Pages that fit in one message whatever the rows hold.
//!
//! A page is filled row by row until `max_bytes` of JSON, and says when it stopped early, so that the
//! caller can ask for the rest. Long values that would crowd out everything else are replaced by their
//! first `PREVIEW_BYTES`; each is listed in `clipped` with its full size and the row it is stored in, and
//! `cell_text` returns all of it in parts.
use std::borrow::Cow;

use crate::long::LONG_BYTES;
use crate::types::{BoundedPageView, CellText, ClippedCell, ViewOptions};
use crate::view::value_to_string;
use crate::{CellValue, Error, Result, ResultStoreCore};

pub(super) const PREVIEW_BYTES: usize = 1024;
/// What a page may hold at least and at most. One RPC message is at most 8 MB.
const PAGE_LIMITS: (usize, usize) = (64 << 10, 7 << 20);
/// JSON of one entry of `clipped`, with the largest numbers.
const CLIPPED_BYTES: usize = 72;
/// JSON around the rows, without the columns.
const ENVELOPE_BYTES: usize = 512;

/// The length of `text` as a JSON string.
fn json_length(text: &str) -> usize {
    2 + text
        .bytes()
        .map(|byte| match byte {
            b'"' | b'\\' | b'\n' | b'\r' | b'\t' | 0x08 | 0x0c => 2,
            0..0x20 => 6,
            _ => 1,
        })
        .sum::<usize>()
}

/// The longest start of `bytes` that is valid UTF-8 and at most `length` long.
pub(super) fn text_start(mut bytes: Vec<u8>, length: usize) -> String {
    bytes.truncate(length);
    if let Err(error) = std::str::from_utf8(&bytes) {
        bytes.truncate(error.valid_up_to());
    }
    String::from_utf8(bytes).expect("cut at the end of the valid part")
}

impl ResultStoreCore {
    /// Long values up to the returned length are sent whole, longer ones as a preview.
    fn whole_up_to(&self, rows: &[usize], budget: usize) -> usize {
        let mut lengths: Vec<usize> = rows
            .iter()
            .flat_map(|&row| {
                (0..self.data.width())
                    .filter_map(move |column| self.data.long(column, row).map(|cell| cell.len()))
            })
            .collect();
        lengths.sort_unstable();
        let mut whole = 0usize;
        let mut limit = 0;
        for (index, &length) in lengths.iter().enumerate() {
            whole += length;
            if whole + (lengths.len() - index - 1) * PREVIEW_BYTES > budget {
                return limit;
            }
            limit = length;
        }
        usize::MAX
    }

    /// The cells of one row, its length as JSON, and which cells were cut to `preview` bytes.
    fn bounded_row(
        &self,
        row: usize,
        whole_up_to: usize,
        preview: usize,
    ) -> (Vec<CellValue<'_>>, usize, Vec<(usize, usize)>) {
        let mut length = 2;
        let mut clipped = Vec::new();
        let cells = (0..self.data.width())
            .map(|column| {
                let cut = match self.data.long(column, row) {
                    Some(cell) if cell.len() > whole_up_to.max(preview) => {
                        clipped.push((column, cell.len()));
                        // A character more than asked for, so that one cut in half can go.
                        Some(text_start(cell.range(0, preview + 4), preview))
                    }
                    _ => None,
                };
                let cell = match cut {
                    Some(text) => CellValue::Text(Cow::Owned(text)),
                    None => match self.data.get(column, row) {
                        // Only for a row of so many columns that even previews do not fit.
                        CellValue::Text(text)
                            if preview < PREVIEW_BYTES && text.len() > preview =>
                        {
                            clipped.push((column, text.len()));
                            CellValue::Text(Cow::Owned(text_start(
                                text.as_bytes()[..text.len().min(preview + 4)].to_vec(),
                                preview,
                            )))
                        }
                        cell => cell,
                    },
                };
                length += 1 + match &cell {
                    CellValue::Null => 4,
                    CellValue::Bool(_) => 5,
                    // JavaScript writes some floats longer than Rust, but never longer than this.
                    CellValue::Number(number) => number.to_string().len().max(25),
                    CellValue::Text(text) => json_length(text),
                    CellValue::Nested(_) => value_to_string(&cell).len(),
                };
                cell
            })
            .collect();
        (cells, length + clipped.len() * CLIPPED_BYTES, clipped)
    }

    /// At most `limit` rows from `offset`, and at least one if there is one, in `max_bytes` of JSON.
    pub fn bounded_page(
        &self,
        offset: usize,
        limit: usize,
        options: &ViewOptions,
        max_bytes: usize,
    ) -> Result<BoundedPageView<'_>> {
        let indices = self.build_view_indices(options)?;
        let start = offset.min(indices.len());
        let wanted = &indices[start..start.saturating_add(limit).min(indices.len())];
        let header: usize = self
            .columns
            .iter()
            .map(|column| {
                24 + json_length(&column.name)
                    + column.column_type.as_deref().map_or(0, json_length)
            })
            .sum();
        let max_bytes = max_bytes
            .clamp(PAGE_LIMITS.0, PAGE_LIMITS.1)
            .max(header + ENVELOPE_BYTES + PAGE_LIMITS.0);
        // Most of the page is left for what cannot be clipped and for what JSON adds by escaping.
        let whole_up_to = self.whole_up_to(wanted, max_bytes / 4);

        let mut rows = Vec::with_capacity(wanted.len());
        let mut clipped = Vec::new();
        let mut used = header + ENVELOPE_BYTES;
        for &source in wanted {
            let (mut cells, mut length, mut cut) =
                self.bounded_row(source, whole_up_to, PREVIEW_BYTES);
            if used + length > max_bytes {
                if !rows.is_empty() {
                    break;
                }
                let mut preview = PREVIEW_BYTES;
                while used + length > max_bytes {
                    if preview < 8 {
                        return Err(Error::from_reason(
                            "A row of this result is too wide to show. Export the result or select fewer columns.",
                        ));
                    }
                    (cells, length, cut) = self.bounded_row(source, 0, preview);
                    preview /= 2;
                }
            }
            clipped.extend(cut.into_iter().map(|(column, bytes)| ClippedCell {
                row: rows.len(),
                column,
                bytes,
                source,
            }));
            rows.push(cells);
            used += length;
        }
        Ok(BoundedPageView {
            columns: &self.columns,
            more: rows.len() < wanted.len(),
            rows,
            clipped,
            offset: start,
            limit,
            total_rows: self.row_count(),
            visible_rows: indices.len(),
            finalized: self.finalized,
        })
    }

    /// A part of the text of one cell, from byte `start`. `row` counts in the order the rows arrived.
    pub fn cell_text(
        &self,
        column: usize,
        row: usize,
        start: usize,
        max_bytes: usize,
    ) -> Result<CellText> {
        if column >= self.data.width() || row >= self.row_count() {
            return Err(Error::from_reason("The result has no such cell."));
        }
        // JSON makes a byte at most six times longer.
        let max_bytes = max_bytes.clamp(4, PAGE_LIMITS.1 / 6);
        let (part, bytes) = match self.data.long(column, row) {
            Some(cell) => (cell.range(start, max_bytes), cell.len()),
            None => {
                let cell = self.data.get(column, row);
                let text = value_to_string(&cell);
                let from = start.min(text.len());
                debug_assert!(text.len() < 4 * LONG_BYTES);
                (
                    text.as_bytes()[from..text.len().min(from + max_bytes)].to_vec(),
                    text.len(),
                )
            }
        };
        let text = text_start(part, max_bytes);
        let next = start + text.len();
        if text.is_empty() && start < bytes {
            return Err(Error::from_reason(
                "The start is not at the beginning of a character.",
            ));
        }
        Ok(CellText {
            text,
            bytes,
            next: (next < bytes).then_some(next),
        })
    }
}
