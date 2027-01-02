//! Sorting and min/max over keys that are parsed once per row.
//!
//! `compare_values` parses both cells into heap-allocated decimals on every
//! comparison. A `SortKey` is that parse done once; `SortKey::cmp_non_null`
//! must order exactly like `compare_values` does for non-null cells.
use std::borrow::Cow;
use std::cmp::Ordering;

use rayon::prelude::*;
use serde_json::Value;

use crate::types::{NullsPosition, SortDirection};

use crate::long::LongCell;
use crate::CellValue;

use super::view::{comparison_decimal, value_kind_rank, value_to_string, ExactDecimal};
use super::{PreparedSort, ResultStoreCore};

const HEAD_DIGITS: usize = 38;
/// Bytes of a text that its key holds.
const HEAD_BYTES: usize = 32;

#[derive(Debug)]
pub(super) enum SortKey<'a> {
    Null,
    Bool(bool),
    Number {
        /// -1, 0 or 1.
        sign: i8,
        magnitude: i64,
        /// First 38 significant digits, left aligned.
        head: u128,
        /// Any further significant digits (trailing zeros already removed).
        tail: Option<Box<[u8]>>,
    },
    Text(Cow<'a, str>),
    /// Arrays and objects, ordered by kind and then by their JSON text.
    Json(u8, Box<str>),
    /// Text, an array or an object of a column that has long ones: its rank, its bytes after those that all
    /// of them start with, and the value itself, which is only read if those do not decide. Unpacking every
    /// value would take as much memory as the result has text.
    Headed(u8, [u8; HEAD_BYTES], Textual<'a>),
}

#[derive(Debug)]
pub(super) enum Textual<'a> {
    Short(Cow<'a, str>),
    Long(LongCell<'a>),
}

impl<'a> Textual<'a> {
    fn with_start<T>(&self, work: impl FnOnce(&[u8]) -> T) -> T {
        match self {
            Textual::Short(text) => work(text.as_bytes()),
            Textual::Long(cell) => cell.with_start(work),
        }
    }

    /// Ends in zeros if the text does first, so a text that only goes on sorts behind it or looks equal.
    fn head(&self, skip: usize) -> [u8; HEAD_BYTES] {
        self.with_start(|start| {
            let rest = start.get(skip..).unwrap_or_default();
            let mut head = [0; HEAD_BYTES];
            let length = rest.len().min(HEAD_BYTES);
            head[..length].copy_from_slice(&rest[..length]);
            head
        })
    }

    fn compare(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Textual::Short(left), Textual::Short(right)) => left.cmp(right),
            (Textual::Long(left), Textual::Long(right)) => left.compare(right),
            (Textual::Long(left), Textual::Short(right)) => left.compare_short(right.as_bytes()),
            (Textual::Short(left), Textual::Long(right)) => {
                right.compare_short(left.as_bytes()).reverse()
            }
        }
    }
}

fn number_key<'a>(decimal: ExactDecimal) -> SortKey<'a> {
    let zero = decimal.digits == [0];
    let mut head = 0u128;
    for position in 0..HEAD_DIGITS {
        head = head * 10 + u128::from(decimal.digits.get(position).copied().unwrap_or(0));
    }
    SortKey::Number {
        sign: if zero {
            0
        } else if decimal.negative {
            -1
        } else {
            1
        },
        magnitude: decimal.magnitude,
        head,
        tail: (decimal.digits.len() > HEAD_DIGITS).then(|| decimal.digits[HEAD_DIGITS..].into()),
    }
}

impl<'a> SortKey<'a> {
    pub(super) fn new(value: CellValue<'a>, numeric_strings: bool) -> Self {
        if value.is_null() {
            return SortKey::Null;
        }
        if let Some(decimal) = comparison_decimal(&value, numeric_strings) {
            return number_key(decimal);
        }
        match value {
            CellValue::Bool(boolean) => SortKey::Bool(boolean),
            CellValue::Text(text) => SortKey::Text(text),
            other => SortKey::Json(value_kind_rank(&other), value_to_string(&other).into()),
        }
    }

    fn rank(&self) -> u8 {
        match self {
            SortKey::Null => 0,
            SortKey::Bool(_) => 1,
            SortKey::Number { .. } => 2,
            SortKey::Text(_) => 3,
            SortKey::Json(rank, _) | SortKey::Headed(rank, ..) => *rank,
        }
    }

    pub(super) fn cmp_non_null(&self, other: &Self) -> Ordering {
        match (self, other) {
            (
                SortKey::Number {
                    sign,
                    magnitude,
                    head,
                    tail,
                },
                SortKey::Number {
                    sign: other_sign,
                    magnitude: other_magnitude,
                    head: other_head,
                    tail: other_tail,
                },
            ) => sign.cmp(other_sign).then_with(|| {
                if *sign == 0 {
                    return Ordering::Equal;
                }
                let absolute = magnitude
                    .cmp(other_magnitude)
                    .then_with(|| head.cmp(other_head))
                    .then_with(|| tail.cmp(other_tail));
                if *sign < 0 {
                    absolute.reverse()
                } else {
                    absolute
                }
            }),
            (SortKey::Bool(left), SortKey::Bool(right)) => left.cmp(right),
            (SortKey::Text(left), SortKey::Text(right)) => left.cmp(right),
            (SortKey::Json(rank, left), SortKey::Json(other_rank, right)) => {
                rank.cmp(other_rank).then_with(|| left.cmp(right))
            }
            (SortKey::Headed(rank, head, left), SortKey::Headed(other_rank, other, right)) => rank
                .cmp(other_rank)
                .then_with(|| head.cmp(other))
                .then_with(|| left.compare(right)),
            _ => self.rank().cmp(&other.rank()),
        }
    }
}

fn long_rank(cell: &LongCell<'_>, first: u8) -> u8 {
    match (cell.nested, first) {
        (false, _) => 3,
        (true, b'{') => 5,
        (true, _) => 4,
    }
}

impl ResultStoreCore {
    /// The order of two long cells that are compared as text, read only as far as they are alike.
    pub(super) fn compare_long(
        &self,
        left: usize,
        right: usize,
        sort: &PreparedSort,
    ) -> Option<Ordering> {
        if sort.numeric_strings {
            return None;
        }
        let left = self.data.long(sort.column_index, left)?;
        let right = self.data.long(sort.column_index, right)?;
        let rank = |cell: &LongCell<'_>| long_rank(cell, cell.range(0, 1)[0]);
        Some(match (left.nested, right.nested) {
            (false, false) => left.compare(&right),
            _ => rank(&left)
                .cmp(&rank(&right))
                .then_with(|| left.compare(&right)),
        })
    }

    /// Text of a cell as it is sorted, with its rank.
    fn textual(&self, column: usize, row: usize) -> Option<(u8, Textual<'_>)> {
        if let Some(cell) = self.data.long(column, row) {
            return Some((
                cell.with_start(|start| long_rank(&cell, start[0])),
                Textual::Long(cell),
            ));
        }
        match self.get_cell_value(column, row) {
            CellValue::Text(text) => Some((3, Textual::Short(text))),
            nested @ CellValue::Nested(_) => Some((
                value_kind_rank(&nested),
                Textual::Short(Cow::Owned(value_to_string(&nested).into_owned())),
            )),
            _ => None,
        }
    }

    /// How many bytes all text of a column starts with, if it has long values. Documents and generated
    /// text often begin alike, and bytes that are the same everywhere say nothing about the order.
    fn shared_start(&self, column: usize, rows: &[usize]) -> Option<usize> {
        let long = rows
            .par_iter()
            .find_any(|&&row| self.data.long(column, row).is_some())?;
        let sample = self.data.long(column, *long)?.with_start(<[u8]>::to_vec);
        let shared = rows
            .par_iter()
            .fold(
                || sample.len(),
                |shared, &row| match self.textual(column, row) {
                    Some((_, text)) if shared > 0 => text.with_start(|start| {
                        start
                            .iter()
                            .zip(&sample[..shared])
                            .take_while(|(left, right)| left == right)
                            .count()
                    }),
                    _ => shared,
                },
            )
            .min();
        Some(shared.unwrap_or(0))
    }

    fn sort_key(&self, column: usize, row: usize, skip: usize) -> SortKey<'_> {
        match self.textual(column, row) {
            Some((rank, text)) => SortKey::Headed(rank, text.head(skip), text),
            None => SortKey::new(self.get_cell_value(column, row), false),
        }
    }

    /// Same order as `par_sort_by(compare_rows)`. `compare_rows` ends on the
    /// row index, so the order is total and an unstable sort is safe.
    pub(super) fn sort_indices(&self, indices: &mut [usize], sort: &[PreparedSort]) {
        let (first, rest) = (&sort[0], &sort[1..]);
        let column = first.column_index;
        let skip = match first.numeric_strings {
            true => None,
            false => self.shared_start(column, indices),
        };
        let mut keyed = indices
            .par_iter()
            .map(|&row| {
                (
                    match skip {
                        Some(skip) => self.sort_key(column, row, skip),
                        None => {
                            SortKey::new(self.get_cell_value(column, row), first.numeric_strings)
                        }
                    },
                    row,
                )
            })
            .collect::<Vec<_>>();
        keyed.par_sort_unstable_by(|(left, left_row), (right, right_row)| {
            let ordering = match (left, right) {
                (SortKey::Null, SortKey::Null) => Ordering::Equal,
                (SortKey::Null, _) => match first.nulls {
                    NullsPosition::First => Ordering::Less,
                    NullsPosition::Last => Ordering::Greater,
                },
                (_, SortKey::Null) => match first.nulls {
                    NullsPosition::First => Ordering::Greater,
                    NullsPosition::Last => Ordering::Less,
                },
                _ => match first.direction {
                    SortDirection::Asc => left.cmp_non_null(right),
                    SortDirection::Desc => left.cmp_non_null(right).reverse(),
                },
            };
            // `compare_rows` over the remaining criteria falls back to the row index.
            ordering.then_with(|| self.compare_rows(*left_row, *right_row, rest))
        });
        for (slot, (_, row)) in indices.iter_mut().zip(keyed) {
            *slot = row;
        }
    }

    /// First smallest and first largest non-null cell, in view order.
    pub(super) fn numeric_range(
        &self,
        column_index: usize,
        indices: &[usize],
    ) -> (Option<Value>, Option<Value>) {
        type Range<'a> = Option<((SortKey<'a>, usize), (SortKey<'a>, usize))>;
        let column = |row| self.get_cell_value(column_index, row);
        // rayon keeps left-to-right order in `reduce`, so ties keep the earlier row.
        let range = indices
            .par_iter()
            .filter(|&&row| !self.data.is_null(column_index, row))
            .fold(
                || None,
                |range: Range<'_>, &row| {
                    let key = SortKey::new(column(row), true);
                    Some(match range {
                        None => ((key, row), (SortKey::new(column(row), true), row)),
                        Some((low, high)) => {
                            if key.cmp_non_null(&low.0) == Ordering::Less {
                                ((key, row), high)
                            } else if key.cmp_non_null(&high.0) == Ordering::Greater {
                                (low, (key, row))
                            } else {
                                (low, high)
                            }
                        }
                    })
                },
            )
            .reduce(
                || None,
                |left, right| match (left, right) {
                    (None, other) | (other, None) => other,
                    (Some((low, high)), Some((next_low, next_high))) => Some((
                        if next_low.0.cmp_non_null(&low.0) == Ordering::Less {
                            next_low
                        } else {
                            low
                        },
                        if next_high.0.cmp_non_null(&high.0) == Ordering::Greater {
                            next_high
                        } else {
                            high
                        },
                    )),
                },
            );
        match range {
            Some(((_, low), (_, high))) => (
                Some(column(low).into_value()),
                Some(column(high).into_value()),
            ),
            None => (None, None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::view::compare_values;
    use serde_json::json;

    fn values() -> Vec<Value> {
        let long = "123456789012345678901234567890123456789012345";
        let mut values = vec![
            json!(true),
            json!(false),
            json!([]),
            json!([1]),
            json!({}),
            json!({"a": 1}),
            json!(0),
            json!(-1),
            json!(1.5),
            json!(2.5e300),
            json!(9007199254740993u64),
            json!(u64::MAX),
            json!(i64::MIN),
        ];
        values.extend(
            [
                "",
                "a",
                "A",
                "é",
                "true",
                "0",
                "-0",
                "0.000",
                "1",
                "1.0",
                "+1",
                "1e0",
                "10e-1",
                "-1",
                "9007199254740992",
                "9007199254740993",
                "1.00000000000000000001",
                "1.00000000000000000002",
                "-1.00000000000000000002",
                "1e-1000",
                "1e1000",
                ".5",
                "5.",
                "1e",
                " 1",
                "1e9223372036854775808",
                "100e9223372036854775807",
            ]
            .map(|text| json!(text)),
        );
        for text in [
            long.to_owned(),
            format!("{long}0"),
            format!("{long}1"),
            format!("-{long}"),
            long[..38].to_owned(),
            format!("{}000000", &long[..38]),
            format!("{}0000001", &long[..38]),
            format!("-{}", &long[..38]),
        ] {
            values.push(json!(text));
        }
        values
    }

    #[test]
    fn sort_keys_order_exactly_like_compare_values() {
        let values = values();
        for numeric_strings in [false, true] {
            for left in &values {
                for right in &values {
                    assert_eq!(
                        SortKey::new(left.into(), numeric_strings)
                            .cmp_non_null(&SortKey::new(right.into(), numeric_strings)),
                        compare_values(
                            &left.into(),
                            &right.into(),
                            NullsPosition::Last,
                            numeric_strings
                        ),
                        "{left} vs {right}, numeric_strings={numeric_strings}"
                    );
                }
            }
        }
    }
}
