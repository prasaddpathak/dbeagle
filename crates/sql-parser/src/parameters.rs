use std::collections::HashMap;

use serde::Serialize;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedParameterOccurrence {
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedParameter {
    pub name: String,
    pub placeholder: String,
    pub occurrences: Vec<NamedParameterOccurrence>,
}

pub fn extract_named_parameters(sql: &str) -> Vec<NamedParameter> {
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
    let mut chars = sql.char_indices().peekable();
    let mut parameters: Vec<NamedParameter> = Vec::new();
    let mut parameter_indexes = HashMap::<String, usize>::new();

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
                '$' => {
                    let Some(&(next_index, next_ch)) = chars.peek() else {
                        continue;
                    };

                    if !is_identifier_start(next_ch) {
                        continue;
                    }

                    let mut name = String::new();
                    name.push(next_ch);
                    chars.next();
                    let mut end_offset = next_index + next_ch.len_utf8();

                    while let Some(&(candidate_index, candidate_ch)) = chars.peek() {
                        if !is_identifier_continue(candidate_ch) {
                            break;
                        }

                        name.push(candidate_ch);
                        end_offset = candidate_index + candidate_ch.len_utf8();
                        chars.next();
                    }

                    let occurrence = NamedParameterOccurrence {
                        start: index,
                        end: end_offset,
                    };

                    if let Some(existing_index) = parameter_indexes.get(&name).copied() {
                        parameters[existing_index].occurrences.push(occurrence);
                    } else {
                        parameter_indexes.insert(name.clone(), parameters.len());
                        parameters.push(NamedParameter {
                            name,
                            placeholder: sql[index..end_offset].to_string(),
                            occurrences: vec![occurrence],
                        });
                    }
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

    parameters
}

fn is_identifier_start(ch: char) -> bool {
    ch == '_' || ch.is_ascii_alphabetic()
}

fn is_identifier_continue(ch: char) -> bool {
    ch == '_' || ch.is_ascii_alphanumeric()
}

#[cfg(test)]
mod tests {
    use super::extract_named_parameters;

    #[test]
    fn extracts_named_parameters_in_first_seen_order() {
        let parameters = extract_named_parameters(
            "SELECT * FROM demo WHERE id = $customer_id AND region = $region AND org = $customer_id",
        );

        assert_eq!(parameters.len(), 2);
        assert_eq!(parameters[0].name, "customer_id");
        assert_eq!(parameters[0].placeholder, "$customer_id");
        assert_eq!(parameters[0].occurrences.len(), 2);
        assert_eq!(parameters[1].name, "region");
        assert_eq!(parameters[1].placeholder, "$region");
        assert_eq!(parameters[1].occurrences.len(), 1);
    }

    #[test]
    fn ignores_placeholders_inside_strings_and_comments() {
        let parameters = extract_named_parameters(
            "SELECT '$ignored' AS label /* $also_ignored */ FROM demo -- $comment\nWHERE id = $customer_id",
        );

        assert_eq!(parameters.len(), 1);
        assert_eq!(parameters[0].name, "customer_id");
    }

    #[test]
    fn ignores_unsupported_placeholder_shapes() {
        let parameters =
            extract_named_parameters("SELECT $customer_id, $1, :named, ?, $also_valid_2 FROM demo");

        assert_eq!(parameters.len(), 2);
        assert_eq!(
            parameters
                .iter()
                .map(|parameter| parameter.name.as_str())
                .collect::<Vec<_>>(),
            vec!["customer_id", "also_valid_2"]
        );
    }
}
