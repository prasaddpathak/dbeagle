use serde::Serialize;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitStatement {
    pub index: usize,
    pub text: String,
    pub start_offset: usize,
    pub end_offset: usize,
    pub terminated: bool,
}

pub fn split_sql_statements(sql: &str) -> Vec<SplitStatement> {
    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    enum ScanState {
        Normal,
        SingleQuote,
        DoubleQuote,
        BacktickQuote,
        LineComment,
        BlockComment(u32),
    }

    let mut state = ScanState::Normal;
    let mut start_offset = 0usize;
    let mut statements = Vec::new();
    let mut chars = sql.char_indices().peekable();

    while let Some((index, ch)) = chars.next() {
        match state {
            ScanState::Normal => match ch {
                '\'' => state = ScanState::SingleQuote,
                '"' => state = ScanState::DoubleQuote,
                '`' => state = ScanState::BacktickQuote,
                '-' if matches!(chars.peek(), Some((_, '-'))) => {
                    chars.next();
                    state = ScanState::LineComment;
                }
                '/' if matches!(chars.peek(), Some((_, '*'))) => {
                    chars.next();
                    state = ScanState::BlockComment(1);
                }
                ';' => {
                    push_statement(sql, start_offset, index, true, &mut statements);
                    start_offset = index + ch.len_utf8();
                }
                _ => {}
            },
            ScanState::SingleQuote => {
                if ch == '\'' {
                    if matches!(chars.peek(), Some((_, '\''))) {
                        chars.next();
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::DoubleQuote => {
                if ch == '"' {
                    if matches!(chars.peek(), Some((_, '"'))) {
                        chars.next();
                    } else {
                        state = ScanState::Normal;
                    }
                }
            }
            ScanState::BacktickQuote => {
                if ch == '`' {
                    if matches!(chars.peek(), Some((_, '`'))) {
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
                if ch == '/' && matches!(chars.peek(), Some((_, '*'))) {
                    chars.next();
                    state = ScanState::BlockComment(depth + 1);
                } else if ch == '*' && matches!(chars.peek(), Some((_, '/'))) {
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

    push_statement(sql, start_offset, sql.len(), false, &mut statements);
    statements
}

fn push_statement(
    sql: &str,
    start_offset: usize,
    end_offset: usize,
    terminated: bool,
    statements: &mut Vec<SplitStatement>,
) {
    if start_offset >= end_offset {
        return;
    }

    let slice = &sql[start_offset..end_offset];
    let leading_trim = slice.len() - slice.trim_start().len();
    let trailing_trim = slice.len() - slice.trim_end().len();
    let trimmed_start = start_offset + leading_trim;
    let trimmed_end = end_offset.saturating_sub(trailing_trim);

    if trimmed_start >= trimmed_end {
        return;
    }

    statements.push(SplitStatement {
        index: statements.len(),
        text: sql[trimmed_start..trimmed_end].to_string(),
        start_offset: trimmed_start,
        end_offset: trimmed_end,
        terminated,
    });
}

#[cfg(test)]
mod tests {
    use super::split_sql_statements;

    #[test]
    fn splits_multiple_statements_without_breaking_strings() {
        let statements = split_sql_statements(
            "SELECT 'a;';\n-- comment ;\nSELECT * FROM foo;\n/* nested; */ SELECT 3",
        );

        assert_eq!(statements.len(), 3);
        assert_eq!(statements[0].text, "SELECT 'a;'");
        assert_eq!(statements[1].text, "-- comment ;\nSELECT * FROM foo");
        assert_eq!(statements[2].text, "/* nested; */ SELECT 3");
        assert!(statements[0].terminated);
        assert!(statements[1].terminated);
        assert!(!statements[2].terminated);
    }

    #[test]
    fn handles_nested_block_comments() {
        let statements =
            split_sql_statements("SELECT 1; /* outer /* inner */ still comment */ SELECT 2");

        assert_eq!(statements.len(), 2);
        assert_eq!(statements[0].text, "SELECT 1");
        assert_eq!(
            statements[1].text,
            "/* outer /* inner */ still comment */ SELECT 2"
        );
    }
}
