//! SQL suggestions for an editor: what fits at the cursor, and which metadata is missing to say
//! more. Token based, so it works on SQL that does not parse, and it only analyses the statement
//! the cursor is in.

mod collect;
mod dialect;
mod functions;
mod keywords;
mod lexer;
mod matching;
mod parse;
mod store;

#[cfg(test)]
mod tests;

use serde::{Deserialize, Serialize};

use self::{
    collect::{collect, Item, Options, Scope, Typed},
    dialect::Dialect,
    lexer::{statement_bounds, tokenize, unquote, Kind, Tok},
    parse::{close_open_parens, Ident, Parser, Want},
};
use crate::{dialect::SqlDialectName, error::ParserResult};

pub use store::suggest_apply_metadata;

const DEFAULT_LIMIT: usize = 50;
const MAX_LIMIT: usize = 1000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    sql: String,
    /// UTF-16 code units into `sql`.
    offset: usize,
    #[serde(default)]
    dialect: Option<String>,
    #[serde(default)]
    default_catalog: Option<String>,
    #[serde(default)]
    default_schema: Option<String>,
    #[serde(default)]
    explicit: bool,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Response {
    replace_start: usize,
    replace_end: usize,
    context: &'static str,
    items: Vec<Item>,
    truncated: bool,
    missing: Vec<Scope>,
}

/// Byte offset of a UTF-16 offset; inside a surrogate pair it moves to the pair's start.
fn byte_offset(sql: &str, utf16: usize) -> usize {
    let mut units = 0;
    for (byte, c) in sql.char_indices() {
        units += c.len_utf16();
        if units > utf16 {
            return byte;
        }
    }
    sql.len()
}

fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// What is being typed at the cursor, and the token list to analyse with it cut out.
struct Cut {
    toks: Vec<Tok>,
    qualifiers: Vec<Ident>,
    prefix: String,
    start: usize,
    end: usize,
    quoted: bool,
}

/// SQL Server's `@@ROWCOUNT` style functions are typed like names, not like variables. A lone `@`
/// usually starts a variable, so it only counts when suggestions were asked for.
fn read_at_names(sql: &str, toks: &mut [Tok], cursor: usize, explicit: bool) {
    for t in toks
        .iter_mut()
        .filter(|t| t.start < cursor && cursor <= t.end)
    {
        let text = &sql[t.start..t.end];
        let at_function = t.kind == Kind::Var && text.starts_with("@@");
        if at_function || (explicit && t.kind == Kind::Op && text == "@") {
            t.kind = Kind::Word;
        }
    }
}

/// `None` when nothing should be suggested: inside a literal, number, parameter or odd chain.
fn cut_at_cursor(sql: &str, mut toks: Vec<Tok>, cursor: usize) -> Option<Cut> {
    let name = |t: &Tok| matches!(t.kind, Kind::Word | Kind::Quoted);
    for t in &toks {
        let inside = t.start < cursor && (cursor < t.end || (cursor == t.end && !t.closed));
        match t.kind {
            Kind::Str if inside => return None,
            Kind::Num | Kind::Var if t.start < cursor && cursor <= t.end => return None,
            // The first character of `$name`, `:name` or `@name`.
            Kind::Op if t.end == cursor && matches!(&sql[t.start..t.end], "$" | ":" | "@") => {
                return None
            }
            _ => {}
        }
    }
    let before = toks.partition_point(|t| t.start < cursor);
    let mut under = before.checked_sub(1).filter(|&i| {
        let t = &toks[i];
        name(t) && (cursor < t.end || (cursor == t.end && (t.kind == Kind::Word || !t.closed)))
    });
    // `x.|name` replaces the name after the dot.
    if under.is_none() && before > 0 && toks[before - 1].kind == Kind::Dot {
        under = Some(before).filter(|&i| toks.get(i).is_some_and(|t| t.start == cursor && name(t)));
    }

    let (first, after) = match under {
        Some(i) => (i, i + 1),
        None => (before, before),
    };
    let (mut prefix, mut start, mut end, mut quoted) = (String::new(), cursor, cursor, false);
    if let Some(i) = under {
        let t = toks[i];
        start = t.start;
        end = t.end;
        quoted = t.kind == Kind::Quoted;
        let typed = sql.get(t.start..cursor.max(t.start)).unwrap_or("");
        prefix = if quoted {
            unquote(typed, false)
        } else {
            typed.to_string()
        };
    }

    let mut from = first;
    let mut qualifiers = Vec::new();
    while from > 0 && toks[from - 1].kind == Kind::Dot {
        match from.checked_sub(2).map(|i| toks[i]) {
            Some(t) if name(&t) => {
                let text = &sql[t.start..t.end];
                qualifiers.push(match t.kind {
                    Kind::Quoted => Ident {
                        name: unquote(text, t.closed),
                        quoted: true,
                    },
                    _ => Ident {
                        name: text.to_string(),
                        quoted: false,
                    },
                });
                from -= 2;
            }
            // SQL Server `database..table`.
            Some(t)
                if t.kind == Kind::Dot && !qualifiers.iter().any(|q: &Ident| q.name.is_empty()) =>
            {
                qualifiers.push(Ident {
                    name: String::new(),
                    quoted: false,
                });
                from -= 1;
            }
            // `f().x` and the like: members of an expression are unknown.
            _ => return None,
        }
        if qualifiers.len() > 4 {
            return None;
        }
    }
    qualifiers.reverse();
    toks.splice(
        from..after,
        [Tok {
            kind: Kind::Cursor,
            start: cursor,
            end: cursor,
            closed: true,
        }],
    );
    Some(Cut {
        toks,
        qualifiers,
        prefix,
        start,
        end,
        quoted,
    })
}

fn respond(connection_id: &str, request: &Request, dialect: Dialect) -> Response {
    let sql = request.sql.as_str();
    let cursor = byte_offset(sql, request.offset);
    let response = |start: usize, end: usize, context, items, truncated, missing| {
        let replace_start = utf16_len(&sql[..start]);
        Response {
            replace_start,
            replace_end: replace_start + utf16_len(&sql[start..end]),
            context,
            items,
            truncated,
            missing,
        }
    };
    let none = || response(cursor, cursor, "none", Vec::new(), false, Vec::new());

    let (from, to) = statement_bounds(sql, cursor, dialect);
    let mut lexed = tokenize(sql, from, to, dialect, cursor);
    if lexed.in_comment {
        return none();
    }
    if dialect.is_mssql() {
        read_at_names(sql, &mut lexed.toks, cursor, request.explicit);
    }
    let Some(mut cut) = cut_at_cursor(sql, lexed.toks, cursor) else {
        return none();
    };
    close_open_parens(sql, &mut cut.toks);
    let mut parser = Parser::new(sql, &cut.toks, dialect);
    parser.run();

    let mut start = cut.start;
    // A quote of another dialect typed before a table name is replaced along with it.
    let relation = matches!(&parser.found, Some(f) if matches!(f.want, Want::Relation { .. }));
    let stray_quote = cut
        .toks
        .iter()
        .any(|t| t.end == start && t.kind == Kind::Op && matches!(&sql[t.start..t.end], "`" | "["));
    if relation && cut.qualifiers.is_empty() && stray_quote {
        start -= 1;
    }
    let typed = Typed {
        prefix: cut.prefix,
        qualifiers: cut.qualifiers,
        quoted: cut.quoted,
        paren_follows: sql[cut.end..].trim_start().starts_with('('),
    };
    let options = Options {
        dialect,
        default_catalog: request.default_catalog.as_deref(),
        default_schema: request.default_schema.as_deref(),
        explicit: request.explicit,
        limit: request.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT),
    };
    store::with_connection(connection_id, |conn| {
        let answer = collect(conn, &parser, &options, &typed);
        if answer.context == "none" {
            none()
        } else {
            response(
                start,
                cut.end,
                answer.context,
                answer.items,
                answer.truncated,
                answer.missing,
            )
        }
    })
}

pub fn suggest(connection_id: &str, request_json: &str) -> ParserResult<String> {
    let request: Request = serde_json::from_str(request_json)?;
    let dialect = Dialect::new(SqlDialectName::from_option(request.dialect.as_deref())?);
    Ok(serde_json::to_string(&respond(
        connection_id,
        &request,
        dialect,
    ))?)
}
