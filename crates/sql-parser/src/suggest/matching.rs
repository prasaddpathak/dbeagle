//! Match classes (exact, prefix, word part, run together, substring), highlight ranges and a
//! bounded top-k.

use std::{borrow::Cow, collections::BinaryHeap};

pub(crate) const EXACT: u8 = 0;
pub(crate) const PREFIX: u8 = 1;
pub(crate) const WORD_PART: u8 = 2;
/// Pieces of several words typed together: `custnot` for `CustomerNotes`, `ord_it` for
/// `order_items`. Only for names of objects, never for functions or keywords.
pub(crate) const RUN_TOGETHER: u8 = 3;
pub(crate) const SUBSTRING: u8 = 4;

/// Shorter input would match half the schema.
const MIN_RUN: usize = 3;
/// Positions in the typed text are tracked as bits of a `u64`.
const MAX_RUN: usize = 63;
const MAX_WORDS: usize = 32;

fn fold_char(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

/// Lowercases one char to one char, so char positions in both forms agree.
pub(crate) fn fold(s: &str) -> String {
    if s.is_ascii() {
        s.to_ascii_lowercase()
    } else {
        s.chars().map(fold_char).collect()
    }
}

fn is_separator(c: char) -> bool {
    matches!(c, '_' | ' ' | '-' | '.' | '$' | '@')
}

/// Where one word of a name sits.
#[derive(Clone, Copy, Default)]
struct Word {
    /// Char index in the name.
    index: usize,
    /// Byte offsets in the folded name; `end` excludes trailing separators.
    start: usize,
    end: usize,
}

/// The first words of a name. Lives on the stack: this runs for every candidate that survives the
/// letter check.
struct Words {
    list: [Word; MAX_WORDS],
    count: usize,
}

impl Words {
    fn of(name: &str, lower: &str) -> Self {
        let mut words = Self {
            list: [Word::default(); MAX_WORDS],
            count: 0,
        };
        let mut previous: Option<char> = None;
        let mut following = name.chars().skip(1);
        for (index, (c, (byte, low))) in name.chars().zip(lower.char_indices()).enumerate() {
            let next = following.next();
            let separator = is_separator(c);
            let start = !separator
                && previous.is_none_or(|p| {
                    is_separator(p)
                        || (p.is_lowercase() && c.is_uppercase())
                        // The `P` of `XMLParser`.
                        || (p.is_uppercase()
                            && c.is_uppercase()
                            && next.is_some_and(char::is_lowercase))
                });
            previous = Some(c);
            if start {
                if words.count == MAX_WORDS {
                    break;
                }
                words.list[words.count] = Word {
                    index,
                    start: byte,
                    end: byte,
                };
                words.count += 1;
            }
            if !separator && words.count > 0 {
                words.list[words.count - 1].end = byte + low.len_utf8();
            }
        }
        words
    }

    fn as_slice(&self) -> &[Word] {
        &self.list[..self.count]
    }
}

/// Separators a user types between the pieces of a name.
fn is_typed_break(c: char) -> bool {
    matches!(c, '_' | ' ' | '-')
}

/// Whether every typed letter occurs in the name, in order. Every kind of match needs this, and it
/// turns most names away at once.
fn letters_in_order(lower: &str, needle: &str) -> bool {
    if lower.is_ascii() && needle.is_ascii() {
        let mut rest = lower.bytes();
        needle
            .bytes()
            .filter(|&b| !is_typed_break(b as char))
            .all(|b| rest.any(|r| r == b))
    } else {
        let mut rest = lower.chars();
        needle
            .chars()
            .filter(|&c| !is_typed_break(c))
            .all(|c| rest.any(|r| r == c))
    }
}

/// The word where the initials spelled by `needle` begin.
fn initials(words: &[Word], lower: &str, needle: &str) -> Option<usize> {
    let wanted = needle.chars().count();
    if wanted < 2 || wanted > words.len() {
        return None;
    }
    words.windows(wanted).position(|window| {
        window
            .iter()
            .map(|word| lower[word.start..].chars().next())
            .eq(needle.chars().map(Some))
    })
}

/// Which char ranges of the name the typed text covers when it is read as the beginnings of
/// consecutive words. `found` gets each `(char index, length)`, last first.
fn run_together(
    words: &[Word],
    lower: &str,
    needle: &str,
    mut found: impl FnMut(usize, usize),
) -> bool {
    let mut typed = ['\0'; MAX_RUN];
    let mut length = 0;
    for c in needle.chars() {
        if length == MAX_RUN {
            return false;
        }
        typed[length] = c;
        length += 1;
    }
    if length < MIN_RUN {
        return false;
    }
    let text = |word: &Word| &lower[word.start..word.end.max(word.start)];

    // Typed separators say where each piece ends: `ord_it`.
    if needle.contains(is_typed_break) {
        let pieces = || needle.split(is_typed_break);
        let count = pieces().count();
        if count > words.len() || pieces().all(str::is_empty) {
            return false;
        }
        let Some(window) = words.windows(count).find(|window| {
            window
                .iter()
                .zip(pieces())
                .all(|(word, piece)| text(word).starts_with(piece))
        }) else {
            return false;
        };
        for (word, piece) in window.iter().zip(pieces()) {
            if !piece.is_empty() {
                found(word.index, piece.chars().count());
            }
        }
        return true;
    }

    let shared = |from: usize, word: &Word| {
        typed[from..length]
            .iter()
            .zip(text(word).chars())
            .take_while(|(a, b)| **a == *b)
            .count()
    };
    for first in 0..words.len() {
        // `reached[i]` has a bit for each typed length the first `i + 1` words can account for.
        let mut reached = [0u64; MAX_WORDS];
        let mut at = 1u64;
        for (step, word) in words[first..].iter().enumerate() {
            let mut next = 0u64;
            let mut remaining = at;
            while remaining != 0 {
                let from = remaining.trailing_zeros() as usize;
                remaining &= remaining - 1;
                for taken in 1..=shared(from, word) {
                    next |= 1 << (from + taken);
                }
            }
            if next == 0 {
                break;
            }
            reached[step] = next;
            at = next;
            if step == 0 || next >> length & 1 == 0 {
                continue;
            }
            let mut end = length;
            for back in (0..=step).rev() {
                let before = if back == 0 { 1 } else { reached[back - 1] };
                let word = &words[first + back];
                let Some(from) = (0..end)
                    .find(|&from| before >> from & 1 == 1 && shared(from, word) >= end - from)
                else {
                    return false;
                };
                found(word.index, end - from);
                end = from;
            }
            return true;
        }
    }
    false
}

/// `needle` is already folded. An empty needle matches everything as a prefix. `names` is set for
/// database objects, which may also be matched by pieces run together.
pub(crate) fn classify(name: &str, lower: &str, needle: &str, names: bool) -> Option<u8> {
    if needle.is_empty() {
        return Some(PREFIX);
    }
    if lower.starts_with(needle) {
        return Some(if lower.len() == needle.len() {
            EXACT
        } else {
            PREFIX
        });
    }
    if !letters_in_order(lower, needle) {
        return None;
    }
    let inside = lower.contains(needle);
    let words = Words::of(name, lower);
    let words = words.as_slice();
    if inside && words.iter().any(|w| lower[w.start..].starts_with(needle))
        || initials(words, lower, needle).is_some()
    {
        return Some(WORD_PART);
    }
    if names && run_together(words, lower, needle, |_, _| {}) {
        return Some(RUN_TOGETHER);
    }
    inside.then_some(SUBSTRING)
}

/// Highlight ranges as `[start, length]` in UTF-16 units of `name`.
pub(crate) fn ranges(name: &str, needle: &str, names: bool) -> Vec<[usize; 2]> {
    if needle.is_empty() {
        return Vec::new();
    }
    let lower = fold(name);
    let mut offsets = Vec::with_capacity(name.len() + 1);
    let mut total = 0;
    for c in name.chars() {
        offsets.push(total);
        total += c.len_utf16();
    }
    offsets.push(total);
    let length = needle.chars().count();
    let range = |from: usize, len: usize| {
        [
            offsets[from],
            offsets[(from + len).min(offsets.len() - 1)] - offsets[from],
        ]
    };
    if lower.starts_with(needle) {
        return vec![range(0, length)];
    }
    let words = Words::of(name, &lower);
    let words = words.as_slice();
    if let Some(word) = words.iter().find(|w| lower[w.start..].starts_with(needle)) {
        return vec![range(word.index, length)];
    }
    if let Some(first) = initials(words, &lower, needle) {
        return words[first..first + length]
            .iter()
            .map(|word| range(word.index, 1))
            .collect();
    }
    let mut pieces = Vec::new();
    if names
        && run_together(words, &lower, needle, |from, len| {
            pieces.push(range(from, len))
        })
    {
        // They arrive in either order.
        pieces.sort_unstable();
        return pieces;
    }
    match lower.find(needle) {
        Some(byte) => vec![range(lower[..byte].chars().count(), length)],
        None => Vec::new(),
    }
}

/// Lower sorts first.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Rank<'a> {
    /// Exact/prefix, then word part, run together, substring.
    pub tier: u8,
    pub group: u8,
    pub class: u8,
    pub weight: u8,
    pub length: u32,
    pub order: u32,
    pub name: Cow<'a, str>,
}

struct Entry<'a, T> {
    rank: Rank<'a>,
    sequence: usize,
    value: T,
}

impl<T> PartialEq for Entry<'_, T> {
    fn eq(&self, other: &Self) -> bool {
        self.sequence == other.sequence
    }
}
impl<T> Eq for Entry<'_, T> {}
impl<T> PartialOrd for Entry<'_, T> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl<T> Ord for Entry<'_, T> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (&self.rank, self.sequence).cmp(&(&other.rank, other.sequence))
    }
}

/// Keeps the best `limit` entries; values are only built for entries that get in.
pub(crate) struct TopK<'a, T> {
    limit: usize,
    heap: BinaryHeap<Entry<'a, T>>,
    offered: usize,
}

impl<'a, T> TopK<'a, T> {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            heap: BinaryHeap::with_capacity(limit + 1),
            offered: 0,
        }
    }

    pub fn offer(&mut self, rank: Rank<'a>, value: impl FnOnce() -> T) {
        self.offered += 1;
        if self.heap.len() >= self.limit {
            match self.heap.peek() {
                Some(worst) if rank < worst.rank => {
                    self.heap.pop();
                }
                _ => return,
            }
        }
        self.heap.push(Entry {
            rank,
            sequence: self.offered,
            value: value(),
        });
    }

    pub fn truncated(&self) -> bool {
        self.offered > self.heap.len()
    }

    pub fn into_sorted(self) -> Vec<T> {
        self.heap
            .into_sorted_vec()
            .into_iter()
            .map(|e| e.value)
            .collect()
    }
}
