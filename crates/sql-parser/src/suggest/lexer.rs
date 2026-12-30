//! A tolerant tokenizer. It never fails: anything it does not recognise becomes an operator.
//! The same `scan` step drives the statement-bounds search and the statement tokenizer, so both
//! agree on where quotes, comments and dollar quotes end.

use super::dialect::Dialect;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Space,
    LineComment,
    BlockComment,
    Word,
    Quoted,
    Str,
    Num,
    Var,
    LParen,
    RParen,
    Comma,
    Dot,
    Semi,
    /// `::`
    Cast,
    Op,
    /// Stands in for the identifier chain being typed.
    Cursor,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Tok {
    pub kind: Kind,
    pub start: usize,
    pub end: usize,
    /// False for a quote or comment that never closed.
    pub closed: bool,
}

fn word_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || (!c.is_ascii() && !c.is_whitespace())
}

fn word_part(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$' || (!c.is_ascii() && !c.is_whitespace())
}

fn char_at(s: &str, i: usize) -> Option<char> {
    s.get(i..).and_then(|rest| rest.chars().next())
}

/// Returns the end of a quoted run that starts at `open` and whether it closed.
fn quoted_end(s: &str, open: usize, close: u8, backslash: bool) -> (usize, bool) {
    let b = s.as_bytes();
    let mut i = open + 1;
    while i < b.len() {
        if backslash && b[i] == b'\\' {
            i += 2;
            continue;
        }
        if b[i] == close {
            if b.get(i + 1) == Some(&close) {
                i += 2;
                continue;
            }
            return (i + 1, true);
        }
        i += 1;
    }
    (b.len(), false)
}

/// Text after the cursor that cannot plausibly be the rest of one quoted name.
fn looks_like_sql(rest: &str) -> bool {
    rest.contains(['\n', ',', '(', ')', ';', '='])
        || rest.split_ascii_whitespace().any(|word| {
            [
                "from", "where", "join", "on", "group", "order", "select", "set", "values",
            ]
            .iter()
            .any(|kw| word.eq_ignore_ascii_case(kw))
        })
}

/// A quoted identifier being typed at the cursor usually has no closing quote yet, so a later
/// quote (or none) must not swallow the rest of the statement.
fn quoted_ident(s: &str, open: usize, close: u8, cursor: usize) -> Tok {
    let (end, closed) = quoted_end(s, open, close, false);
    if open < cursor && end >= cursor {
        let inner_end = if closed { end - 1 } else { end };
        let rest = s.get(cursor..inner_end.max(cursor)).unwrap_or("");
        let before = s.get(open..cursor).unwrap_or("");
        if !before.contains('\n') && (!closed || looks_like_sql(rest)) {
            return Tok {
                kind: Kind::Quoted,
                start: open,
                end: cursor,
                closed: false,
            };
        }
    }
    Tok {
        kind: Kind::Quoted,
        start: open,
        end,
        closed,
    }
}

fn line_end(b: &[u8], from: usize) -> usize {
    b[from..]
        .iter()
        .position(|&c| c == b'\n')
        .map_or(b.len(), |p| from + p)
}

fn block_comment(b: &[u8], start: usize, nested: bool) -> (usize, bool) {
    let mut depth = 1usize;
    let mut i = start + 2;
    while i + 1 < b.len() {
        if b[i] == b'*' && b[i + 1] == b'/' {
            i += 2;
            depth -= 1;
            if depth == 0 {
                return (i, true);
            }
        } else if nested && b[i] == b'/' && b[i + 1] == b'*' {
            i += 2;
            depth += 1;
        } else {
            i += 1;
        }
    }
    (b.len(), false)
}

/// `$tag$` opening a dollar-quoted body, returning the delimiter length.
fn dollar_tag(s: &str, start: usize) -> Option<usize> {
    let mut i = start + 1;
    let mut first = true;
    while let Some(c) = char_at(s, i) {
        if c == '$' {
            return Some(i + 1 - start);
        }
        let ok = if first {
            word_start(c)
        } else {
            word_start(c) || c.is_ascii_digit()
        };
        if !ok {
            return None;
        }
        first = false;
        i += c.len_utf8();
    }
    None
}

fn run(s: &str, mut i: usize, pred: impl Fn(char) -> bool) -> usize {
    let b = s.as_bytes();
    while i < b.len() {
        if b[i] < 128 {
            if !pred(b[i] as char) {
                break;
            }
            i += 1;
        } else {
            match char_at(s, i) {
                Some(c) if pred(c) => i += c.len_utf8(),
                _ => break,
            }
        }
    }
    i
}

/// Lexes the token that begins at `i` (which must be a char boundary below `s.len()`).
pub(crate) fn scan(s: &str, i: usize, d: Dialect, cursor: usize) -> Tok {
    let b = s.as_bytes();
    let c = b[i];
    let next = b.get(i + 1).copied();
    let tok = |kind, end| Tok {
        kind,
        start: i,
        end,
        closed: true,
    };
    match c {
        b' ' | b'\t' | b'\r' | b'\n' | 0x0b | 0x0c => {
            tok(Kind::Space, run(s, i + 1, char::is_whitespace))
        }
        b'-' if next == Some(b'-') => Tok {
            kind: Kind::LineComment,
            start: i,
            end: line_end(b, i),
            closed: false,
        },
        b'#' if d.is_mysql() => Tok {
            kind: Kind::LineComment,
            start: i,
            end: line_end(b, i),
            closed: false,
        },
        b'/' if next == Some(b'*') => {
            let (end, closed) = block_comment(b, i, d.nested_comments());
            Tok {
                kind: Kind::BlockComment,
                start: i,
                end,
                closed,
            }
        }
        b'\'' => {
            let (end, closed) = quoted_end(s, i, b'\'', d.is_mysql());
            Tok {
                kind: Kind::Str,
                start: i,
                end,
                closed,
            }
        }
        b'"' if d.is_mysql() => {
            let (end, closed) = quoted_end(s, i, b'"', true);
            Tok {
                kind: Kind::Str,
                start: i,
                end,
                closed,
            }
        }
        b'"' => quoted_ident(s, i, b'"', cursor),
        b'`' if d.is_mysql() => quoted_ident(s, i, b'`', cursor),
        b'[' if d.is_mssql() => quoted_ident(s, i, b']', cursor),
        b'(' => tok(Kind::LParen, i + 1),
        b')' => tok(Kind::RParen, i + 1),
        b',' => tok(Kind::Comma, i + 1),
        b';' => tok(Kind::Semi, i + 1),
        b'.' => {
            let after_name = s[..i].chars().next_back().is_some_and(word_part);
            if !after_name && next.is_some_and(|n| n.is_ascii_digit()) {
                tok(Kind::Num, run(s, i + 1, |c| c.is_ascii_alphanumeric()))
            } else {
                tok(Kind::Dot, i + 1)
            }
        }
        b'0'..=b'9' => tok(
            Kind::Num,
            run(s, i + 1, |c| {
                c.is_ascii_alphanumeric() || c == '.' || c == '_'
            }),
        ),
        b':' if next == Some(b':') => tok(Kind::Cast, i + 2),
        b'$' if d.dollar_quotes() && dollar_tag(s, i).is_some() => {
            let len = dollar_tag(s, i).unwrap_or(1);
            let tag = &s[i..i + len];
            match s[i + len..].find(tag) {
                Some(p) => tok(Kind::Str, i + len + p + len),
                None => Tok {
                    kind: Kind::Str,
                    start: i,
                    end: s.len(),
                    closed: false,
                },
            }
        }
        b'#' if d.is_mssql() => tok(Kind::Word, run(s, i + 1, |c| word_part(c) || c == '#')),
        b'$' | b'@' | b':' => {
            let end = run(s, i + 1, |c| word_part(c) || c == '@');
            tok(if end > i + 1 { Kind::Var } else { Kind::Op }, end)
        }
        b'?' => tok(Kind::Var, i + 1),
        b'=' | b'<' | b'>' | b'!' | b'+' | b'*' | b'/' | b'%' | b'&' | b'|' | b'^' | b'~'
        | b'-' => tok(Kind::Op, i + 1),
        _ => {
            let first = char_at(s, i).unwrap_or('\u{fffd}');
            if first.is_whitespace() {
                return tok(
                    Kind::Space,
                    run(s, i + first.len_utf8(), char::is_whitespace),
                );
            }
            if !word_start(first) {
                return tok(Kind::Op, i + first.len_utf8());
            }
            // N'..', E'..', X'..', B'..' string prefixes.
            if next == Some(b'\'') && matches!(c.to_ascii_lowercase(), b'n' | b'e' | b'x' | b'b') {
                let backslash = d.is_mysql() || c.eq_ignore_ascii_case(&b'e');
                let (end, closed) = quoted_end(s, i + 1, b'\'', backslash);
                return Tok {
                    kind: Kind::Str,
                    start: i,
                    end,
                    closed,
                };
            }
            tok(Kind::Word, run(s, i + first.len_utf8(), word_part))
        }
    }
}

/// `GO` alone on its line separates Transact-SQL batches.
fn is_go_line(s: &str, t: Tok) -> bool {
    if t.kind != Kind::Word || !s[t.start..t.end].eq_ignore_ascii_case("go") {
        return false;
    }
    let before = s[..t.start]
        .bytes()
        .rev()
        .take_while(|&c| c != b'\n')
        .all(|c| c.is_ascii_whitespace());
    let after = s[t.end..]
        .bytes()
        .take_while(|&c| c != b'\n')
        .all(|c| c.is_ascii_whitespace() || c.is_ascii_digit());
    before && after
}

/// Byte bounds of the statement that contains the cursor.
pub(crate) fn statement_bounds(s: &str, cursor: usize, d: Dialect) -> (usize, usize) {
    let mut start = 0;
    let mut i = 0;
    while i < s.len() {
        let t = scan(s, i, d, cursor);
        if t.kind == Kind::Semi || (d.is_mssql() && is_go_line(s, t)) {
            if t.end <= cursor {
                start = t.end;
            } else if t.start >= cursor {
                return (start, t.start);
            }
        }
        i = t.end.max(i + 1);
    }
    (start, s.len())
}

pub(crate) struct Lexed {
    pub toks: Vec<Tok>,
    /// The cursor sits inside a comment.
    pub in_comment: bool,
}

pub(crate) fn tokenize(s: &str, start: usize, end: usize, d: Dialect, cursor: usize) -> Lexed {
    let mut toks = Vec::new();
    let mut in_comment = false;
    let mut i = start;
    while i < end {
        let t = scan(s, i, d, cursor);
        match t.kind {
            Kind::Space => {}
            Kind::LineComment | Kind::BlockComment => {
                in_comment |=
                    t.start < cursor && (cursor < t.end || (!t.closed && cursor == t.end));
            }
            _ => toks.push(t),
        }
        i = t.end.max(i + 1);
    }
    Lexed { toks, in_comment }
}

/// The name inside a quoted identifier.
pub(crate) fn unquote(text: &str, closed: bool) -> String {
    let mut chars = text.chars();
    let Some(open) = chars.next() else {
        return String::new();
    };
    let close = if open == '[' { ']' } else { open };
    let mut inner = chars.as_str();
    if closed {
        inner = inner.strip_suffix(close).unwrap_or(inner);
    }
    inner.replace(&format!("{close}{close}"), &close.to_string())
}
