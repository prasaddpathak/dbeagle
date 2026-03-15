use serde::Serialize;

use crate::dialect::SqlDialectName;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletionContext {
    pub dialect: SqlDialectName,
    pub compatibility_mode: Option<&'static str>,
    pub cursor_offset: usize,
    pub current_word: String,
    pub preceding_keyword: Option<String>,
    pub clause: &'static str,
    pub expects_identifier: bool,
    pub expects_relation: bool,
    pub expects_column: bool,
    pub within_string: bool,
    pub within_quoted_identifier: bool,
    pub parenthesis_depth: usize,
    pub suggestion_kinds: Vec<&'static str>,
}

pub fn completion_context(
    sql: &str,
    cursor_offset: usize,
    dialect: SqlDialectName,
) -> CompletionContext {
    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    enum ScanState {
        Normal,
        SingleQuote,
        DoubleQuote,
        BacktickQuote,
        LineComment,
        BlockComment(u32),
    }

    let safe_cursor = sql
        .char_indices()
        .map(|(index, _)| index)
        .chain(std::iter::once(sql.len()))
        .take_while(|index| *index <= cursor_offset.min(sql.len()))
        .last()
        .unwrap_or(0);
    let prefix = &sql[..safe_cursor];

    let mut state = ScanState::Normal;
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut parenthesis_depth = 0usize;
    let mut chars = prefix.chars().peekable();

    while let Some(ch) = chars.next() {
        match state {
            ScanState::Normal => match ch {
                '\'' => {
                    flush_current(&mut current, &mut tokens);
                    state = ScanState::SingleQuote;
                }
                '"' => {
                    flush_current(&mut current, &mut tokens);
                    state = ScanState::DoubleQuote;
                }
                '`' => {
                    flush_current(&mut current, &mut tokens);
                    state = ScanState::BacktickQuote;
                }
                '-' if matches!(chars.peek(), Some('-')) => {
                    flush_current(&mut current, &mut tokens);
                    chars.next();
                    state = ScanState::LineComment;
                }
                '/' if matches!(chars.peek(), Some('*')) => {
                    flush_current(&mut current, &mut tokens);
                    chars.next();
                    state = ScanState::BlockComment(1);
                }
                '(' => {
                    flush_current(&mut current, &mut tokens);
                    parenthesis_depth += 1;
                    tokens.push("(".to_string());
                }
                ')' => {
                    flush_current(&mut current, &mut tokens);
                    parenthesis_depth = parenthesis_depth.saturating_sub(1);
                    tokens.push(")".to_string());
                }
                '.' | ',' => {
                    flush_current(&mut current, &mut tokens);
                    tokens.push(ch.to_string());
                }
                _ if is_word_character(ch) => current.push(ch),
                _ => flush_current(&mut current, &mut tokens),
            },
            ScanState::SingleQuote => {
                if ch == '\'' {
                    if matches!(chars.peek(), Some('\'')) {
                        chars.next();
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::DoubleQuote => {
                if ch == '"' {
                    if matches!(chars.peek(), Some('"')) {
                        chars.next();
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::BacktickQuote => {
                if ch == '`' {
                    if matches!(chars.peek(), Some('`')) {
                        chars.next();
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::LineComment => {
                if ch == '\n' {
                    state = ScanState::Normal;
                }
            }
            ScanState::BlockComment(depth) => {
                if ch == '/' && matches!(chars.peek(), Some('*')) {
                    chars.next();
                    state = ScanState::BlockComment(depth + 1);
                } else if ch == '*' && matches!(chars.peek(), Some('/')) {
                    chars.next();
                    if depth == 1 {
                        state = ScanState::Normal;
                    } else {
                        state = ScanState::BlockComment(depth - 1);
                    }
                }
            }
        }
    }

    let current_word = if state == ScanState::Normal {
        current.clone()
    } else {
        String::new()
    };

    let preceding_keyword = tokens
        .iter()
        .rev()
        .find(|token| is_keyword(token))
        .map(|token| token.to_ascii_uppercase());

    let clause = detect_clause(&tokens);
    let expects_identifier =
        matches!(tokens.last().map(String::as_str), Some(".") | Some(",")) || !current_word.is_empty();
    let expects_relation = matches!(
        preceding_keyword.as_deref(),
        Some("FROM") | Some("JOIN") | Some("USE") | Some("TABLE") | Some("INTO")
    );
    let expects_column = !expects_relation
        && matches!(
            clause,
            "select" | "where" | "having" | "group_by" | "order_by" | "join_condition"
        );
    let within_string = state == ScanState::SingleQuote;
    let within_quoted_identifier =
        matches!(state, ScanState::DoubleQuote | ScanState::BacktickQuote);
    let suggestion_kinds = if within_string {
        Vec::new()
    } else if expects_relation {
        vec!["catalog", "schema", "table", "view"]
    } else if expects_column || matches!(tokens.last().map(String::as_str), Some(".")) {
        vec!["column", "function", "keyword"]
    } else {
        vec!["keyword", "function", "table", "view"]
    };

    CompletionContext {
        dialect,
        compatibility_mode: dialect.compatibility_mode(),
        cursor_offset: safe_cursor,
        current_word,
        preceding_keyword,
        clause,
        expects_identifier,
        expects_relation,
        expects_column,
        within_string,
        within_quoted_identifier,
        parenthesis_depth,
        suggestion_kinds,
    }
}

fn flush_current(current: &mut String, tokens: &mut Vec<String>) {
    if current.is_empty() {
        return;
    }

    tokens.push(current.clone());
    current.clear();
}

fn is_word_character(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || matches!(ch, '_' | '$')
}

fn is_keyword(token: &str) -> bool {
    matches!(
        token.to_ascii_uppercase().as_str(),
        "SELECT"
            | "FROM"
            | "WHERE"
            | "JOIN"
            | "ON"
            | "GROUP"
            | "ORDER"
            | "HAVING"
            | "WITH"
            | "LIMIT"
            | "OFFSET"
            | "BY"
            | "USE"
            | "TABLE"
            | "INTO"
    )
}

fn detect_clause(tokens: &[String]) -> &'static str {
    let uppercase_tokens = tokens
        .iter()
        .map(|token| token.to_ascii_uppercase())
        .collect::<Vec<_>>();

    if ends_with_pair(&uppercase_tokens, "ORDER", "BY") {
        return "order_by";
    }

    if ends_with_pair(&uppercase_tokens, "GROUP", "BY") {
        return "group_by";
    }

    for token in uppercase_tokens.iter().rev() {
        match token.as_str() {
            "SELECT" => return "select",
            "FROM" => return "from",
            "JOIN" => return "join",
            "ON" => return "join_condition",
            "WHERE" => return "where",
            "HAVING" => return "having",
            "WITH" => return "with",
            "LIMIT" => return "limit",
            "OFFSET" => return "offset",
            _ => {}
        }
    }

    "unknown"
}

fn ends_with_pair(tokens: &[String], left: &str, right: &str) -> bool {
    if tokens.len() < 2 {
        return false;
    }

    tokens[tokens.len() - 2] == left && tokens[tokens.len() - 1] == right
}

#[cfg(test)]
mod tests {
    use super::completion_context;
    use crate::dialect::SqlDialectName;

    #[test]
    fn infers_from_clause_for_relation_completion() {
        let context = completion_context("SELECT * FROM ord", "SELECT * FROM ord".len(), SqlDialectName::Trino);

        assert_eq!(context.clause, "from");
        assert!(context.expects_relation);
        assert_eq!(context.current_word, "ord");
    }

    #[test]
    fn tracks_cursor_inside_string_literals() {
        let context = completion_context("SELECT 'hel", "SELECT 'hel".len(), SqlDialectName::Ansi);

        assert!(context.within_string);
        assert!(context.suggestion_kinds.is_empty());
    }
}
