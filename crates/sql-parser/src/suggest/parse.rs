//! One pass over the statement's tokens that records SELECT blocks, their FROM sources and CTEs,
//! and what the cursor position wants. It does not require the SQL to be valid: unknown words
//! are skipped and unbalanced parentheses run to the end.

use super::{
    dialect::Dialect,
    lexer::{unquote, Kind, Tok},
};

/// Parentheses and subqueries nested deeper than this are not analysed (keeps the stack bounded).
const MAX_DEPTH: usize = 48;
/// CTEs searched when resolving one name.
const MAX_CTE_WALK: usize = 256;

#[derive(Clone, Debug)]
pub(crate) struct Ident {
    pub name: String,
    pub quoted: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SourceKind {
    Table,
    Cte(usize),
    Derived(usize),
    /// A table function; only its declared column aliases are known.
    Function,
}

#[derive(Debug)]
pub(crate) struct Source {
    pub path: Vec<Ident>,
    pub alias: Option<Ident>,
    pub column_aliases: Vec<Ident>,
    pub kind: SourceKind,
}

impl Source {
    /// The name the query refers to this source by.
    pub fn exposed(&self) -> Option<&Ident> {
        self.alias.as_ref().or_else(|| self.path.last())
    }
}

#[derive(Debug)]
pub(crate) struct Block {
    pub parent: Option<usize>,
    /// How many of the parent's sources are visible (LATERAL sees only the preceding ones).
    pub parent_limit: usize,
    cte_head: Option<usize>,
    pub sources: Vec<Source>,
    /// `DELETE alias FROM ...` / the written DML target.
    pub target_name: Option<Ident>,
    pub dml: bool,
    /// Token ranges of the select list items.
    pub items: Vec<(usize, usize)>,
    has_select: bool,
    /// The query already has its `FROM`.
    pub has_from: bool,
    /// First branch of the set operation this block belongs to.
    pub compound_of: Option<usize>,
}

#[derive(Debug)]
pub(crate) struct Cte {
    pub name: Ident,
    pub columns: Vec<Ident>,
    pub body: Option<usize>,
    prev: Option<usize>,
}

/// Words that start the next clause even right after a dot, when separated from it: the user
/// left `o.` unfinished. Written together (`o.from`) it is still a column.
const AFTER_UNFINISHED: &[&str] = &[
    "from",
    "where",
    "group",
    "order",
    "having",
    "limit",
    "offset",
    "fetch",
    "union",
    "intersect",
    "except",
    "join",
    "inner",
    "left",
    "right",
    "full",
    "cross",
    "natural",
    "outer",
    "on",
    "set",
    "values",
    "select",
    "returning",
    "window",
    "into",
    "using",
];

const SET_OPERATORS: &[&str] = &["union", "intersect", "except", "minus"];

/// Where inside an open `CASE` the cursor is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CaseAt {
    /// `CASE x |`
    Subject,
    When,
    Then,
    Else,
}

/// What follows `UNION` and friends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SetOperand {
    Union,
    /// `INTERSECT` or `EXCEPT`.
    Intersect,
    /// After `ALL`, `DISTINCT` or an opening parenthesis.
    Quantified,
}

/// The grammar position an operand is being written at, where it has keywords of its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Head {
    Other,
    /// Directly after `SELECT`.
    Select,
    /// After `SELECT DISTINCT` or `SELECT ALL`.
    Quantified,
    /// Directly after `CASE`.
    Case,
}

/// Where an expression is being written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Place {
    SelectList,
    Where,
    On,
    GroupBy,
    Having,
    OrderBy,
    SetValue,
    Returning,
    Values,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Keywords {
    Statement,
    AfterCte,
    AfterRelation,
    AfterInsertTarget,
    AfterUpdateTarget,
    Join,
    Operator(Place),
    Limit,
    Delete,
    As,
    Conflict,
    MergeWhen,
    MergeThen,
    Is,
    Case(CaseAt),
    SetOperand(SetOperand),
    /// After an operand inside parentheses in a select list, where `FROM` or `AS` only belong to
    /// some functions.
    Argument {
        from: bool,
        alias: bool,
    },
}

#[derive(Debug)]
pub(crate) enum Want {
    Nothing,
    Relation {
        start_of_group: bool,
    },
    Operand {
        place: Place,
        head: Head,
        start_of_group: bool,
        window: bool,
    },
    TargetColumns {
        exclude: Vec<String>,
    },
    UsingColumns,
    Keywords {
        set: Keywords,
        /// A new alias may be being typed here, so stay quiet on very short words.
        alias_slot: bool,
        joined: bool,
    },
    Databases,
}

#[derive(Debug)]
pub(crate) struct Found {
    pub block: usize,
    pub want: Want,
    /// Sources visible from an ON clause: those declared before the cursor.
    pub source_limit: usize,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Clause {
    Start,
    SelectList,
    From,
    On,
    Where,
    GroupBy,
    Having,
    OrderBy,
    Limit,
    Set,
    Values,
    Returning,
    IntoName,
    Delete,
    /// DROP / TRUNCATE / DESCRIBE: a relation and nothing else.
    Object,
    Alter,
    Create,
    Use,
    MergeWhen,
    Conflict,
    Other,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Rel {
    Expect,
    Named,
    Derived,
    AsAlias,
    Aliased,
    JoinWords,
    Done,
}

struct State {
    clause: Clause,
    rel: Rel,
    block: usize,
    first: usize,
    item_start: Option<usize>,
    set_lhs: bool,
    joined: bool,
    lateral: bool,
    insert: bool,
    insert_columns: bool,
    update: bool,
    merge: bool,
}

pub(crate) struct Parser<'a> {
    sql: &'a str,
    pub toks: &'a [Tok],
    close: Vec<usize>,
    dialect: Dialect,
    pub blocks: Vec<Block>,
    pub ctes: Vec<Cte>,
    pub found: Option<Found>,
}

fn matching_parens(toks: &[Tok]) -> Vec<usize> {
    let mut close = vec![toks.len(); toks.len()];
    let mut stack = Vec::new();
    for (i, t) in toks.iter().enumerate() {
        match t.kind {
            Kind::LParen => stack.push(i),
            Kind::RParen => {
                if let Some(open) = stack.pop() {
                    close[open] = i;
                }
            }
            _ => {}
        }
    }
    close
}

/// Ends a parenthesis that was never closed (`count(x| FROM t`) before the `FROM` or `WHERE` that
/// follows, so the rest of the statement is not read as its argument. Subqueries are left alone.
pub(crate) fn close_open_parens(sql: &str, toks: &mut Vec<Tok>) {
    let close = matching_parens(toks);
    let len = toks.len();
    let text = |t: &Tok| sql.get(t.start..t.end).unwrap_or("");
    let word = |t: &Tok, list: &[&str]| t.kind == Kind::Word && is_any(text(t), list);
    // One flag per open parenthesis: whether a later clause keyword may end it.
    let mut open: Vec<bool> = Vec::new();
    let mut insert: Vec<usize> = Vec::new();
    for (i, t) in toks.iter().enumerate() {
        match t.kind {
            Kind::LParen => {
                let query = toks
                    .get(i + 1)
                    .is_some_and(|t| word(t, &["select", "with"]));
                // `EXTRACT(year FROM x)` and friends own their `FROM`.
                let owns_from =
                    i > 0 && word(&toks[i - 1], &["extract", "substring", "trim", "overlay"]);
                open.push(close[i] == len && !query && !owns_from);
            }
            Kind::RParen => {
                open.pop();
            }
            _ if word(t, &["from", "where"]) && !(i > 0 && word(&toks[i - 1], &["distinct"])) => {
                while open.last() == Some(&true) {
                    open.pop();
                    insert.push(i);
                }
            }
            _ => {}
        }
    }
    if insert.is_empty() {
        return;
    }
    let mut out = Vec::with_capacity(len + insert.len());
    let mut pending = insert.into_iter().peekable();
    for (i, t) in toks.iter().enumerate() {
        while pending.next_if_eq(&i).is_some() {
            out.push(Tok {
                kind: Kind::RParen,
                start: t.start,
                end: t.start,
                closed: false,
            });
        }
        out.push(*t);
    }
    *toks = out;
}

fn is_any(word: &str, list: &[&str]) -> bool {
    list.iter().any(|k| word.eq_ignore_ascii_case(k))
}

/// Words that cannot be an implicit alias or column alias.
const NOT_ALIAS: &[&str] = &[
    "where",
    "on",
    "join",
    "inner",
    "left",
    "right",
    "full",
    "cross",
    "outer",
    "natural",
    "group",
    "order",
    "having",
    "limit",
    "union",
    "except",
    "intersect",
    "minus",
    "set",
    "using",
    "lateral",
    "apply",
    "window",
    "fetch",
    "offset",
    "for",
    "returning",
    "values",
    "select",
    "from",
    "as",
    "with",
    "when",
    "then",
    "else",
    "end",
    "output",
    "qualify",
    "straight_join",
    "and",
    "or",
    "not",
    "into",
    "pivot",
    "unpivot",
    "tablesample",
    "use",
    "force",
    "ignore",
    "option",
    "do",
    "update",
    "delete",
    "insert",
    "null",
    "true",
    "false",
    "is",
    "in",
    "like",
    "between",
];

/// Words after which an operand, not an operator, comes next.
const NEEDS_OPERAND: &[&str] = &[
    "select",
    "distinct",
    "all",
    "where",
    "and",
    "or",
    "not",
    "on",
    "by",
    "set",
    "having",
    "when",
    "then",
    "else",
    "case",
    "in",
    "like",
    "ilike",
    "between",
    "is",
    "return",
    "returning",
    "values",
    "top",
    "if",
    "while",
    "xor",
    "div",
    "mod",
    "regexp",
    "rlike",
    "escape",
    "output",
    // Only inside expressions: `EXTRACT(year FROM x)`, `IS DISTINCT FROM x`.
    "from",
    "for",
];

impl<'a> Parser<'a> {
    pub fn new(sql: &'a str, toks: &'a [Tok], dialect: Dialect) -> Self {
        Self {
            sql,
            toks,
            close: matching_parens(toks),
            dialect,
            blocks: Vec::new(),
            ctes: Vec::new(),
            found: None,
        }
    }

    pub fn run(&mut self) {
        self.query(0, self.toks.len(), None, usize::MAX, None, 0);
    }

    pub fn text(&self, i: usize) -> &'a str {
        let t = self.toks[i];
        self.sql.get(t.start..t.end).unwrap_or("")
    }

    fn kind(&self, i: usize) -> Option<Kind> {
        self.toks.get(i).map(|t| t.kind)
    }

    /// The bare word at `i`, unless it follows a dot (then it is a name, not a keyword).
    fn word(&self, i: usize) -> &'a str {
        match self.kind(i) {
            Some(Kind::Word) if i == 0 || self.toks[i - 1].kind != Kind::Dot => self.text(i),
            Some(Kind::Word)
                if self.toks[i - 1].end < self.toks[i].start
                    && is_any(self.text(i), AFTER_UNFINISHED) =>
            {
                self.text(i)
            }
            _ => "",
        }
    }

    fn is(&self, i: usize, keyword: &str) -> bool {
        self.word(i).eq_ignore_ascii_case(keyword)
    }

    fn prev_is(&self, i: usize, list: &[&str]) -> bool {
        i > 0 && is_any(self.word(i - 1), list)
    }

    pub fn ident(&self, i: usize) -> Option<Ident> {
        match self.kind(i)? {
            Kind::Word => Some(Ident {
                name: self.text(i).to_string(),
                quoted: false,
            }),
            Kind::Quoted => Some(Ident {
                name: unquote(self.text(i), self.toks[i].closed),
                quoted: true,
            }),
            _ => None,
        }
    }

    /// The CTE `name` refers to from `block`.
    pub fn find_cte(&self, block: usize, name: &str) -> Option<usize> {
        let mut next = self.blocks[block].cte_head;
        for _ in 0..MAX_CTE_WALK {
            let id = next?;
            if self.ctes[id].name.name.eq_ignore_ascii_case(name) {
                return Some(id);
            }
            next = self.ctes[id].prev;
        }
        None
    }

    /// CTEs visible from `block`, nearest first.
    pub fn visible_ctes(&self, block: usize) -> impl Iterator<Item = &Cte> {
        let mut next = self.blocks[block].cte_head;
        std::iter::from_fn(move || {
            let cte = &self.ctes[next?];
            next = cte.prev;
            Some(cte)
        })
        .take(MAX_CTE_WALK)
    }

    fn new_block(
        &mut self,
        parent: Option<usize>,
        parent_limit: usize,
        cte_head: Option<usize>,
    ) -> usize {
        self.blocks.push(Block {
            parent,
            parent_limit,
            cte_head,
            sources: Vec::new(),
            target_name: None,
            dml: false,
            items: Vec::new(),
            has_select: false,
            has_from: false,
            compound_of: None,
        });
        self.blocks.len() - 1
    }

    fn set_found(&mut self, block: usize, want: Want) {
        let source_limit = self.blocks[block].sources.len();
        self.found = Some(Found {
            block,
            want,
            source_limit,
        });
    }

    fn keywords(&mut self, block: usize, set: Keywords) {
        self.set_found(
            block,
            Want::Keywords {
                set,
                alias_slot: false,
                joined: false,
            },
        );
    }

    /// Whether the parentheses starting after `i` hold a query.
    fn opens_query(&self, mut i: usize) -> bool {
        for _ in 0..MAX_DEPTH {
            if self.kind(i) != Some(Kind::LParen) {
                break;
            }
            i += 1;
        }
        is_any(self.word(i), &["select", "with", "values"])
    }

    fn operand_expected(&self, i: usize, group_start: usize) -> bool {
        if i <= group_start {
            return true;
        }
        let p = i - 1;
        match self.toks[p].kind {
            Kind::LParen | Kind::Comma | Kind::Semi => true,
            Kind::Op => {
                if self.text(p) != "*" {
                    return true;
                }
                // `*` multiplies unless it is the select-star itself.
                !(p <= group_start
                    || matches!(
                        self.toks[p - 1].kind,
                        Kind::Comma | Kind::Dot | Kind::LParen
                    )
                    || is_any(self.word(p - 1), &["select", "distinct", "all"]))
            }
            Kind::Word => is_any(self.word(p), NEEDS_OPERAND),
            // `SELECT TOP 10 |`, `SELECT TOP (10) |`, `SELECT DISTINCT ON (a) |`
            Kind::Num => p > group_start && self.is(p - 1, "top"),
            Kind::RParen => {
                let mut depth = 0;
                for j in (group_start..=p).rev() {
                    match self.toks[j].kind {
                        Kind::RParen => depth += 1,
                        Kind::LParen => {
                            depth -= 1;
                            if depth == 0 {
                                return j > group_start
                                    && (self.is(j - 1, "top")
                                        || (self.is(j - 1, "on")
                                            && j > 1
                                            && self.is(j - 2, "distinct")));
                            }
                        }
                        _ => {}
                    }
                }
                false
            }
            _ => false,
        }
    }

    /// The part of an unclosed `CASE` the cursor is in, if any.
    fn case_at(&self, i: usize, group_start: usize) -> Option<CaseAt> {
        let (mut depth, mut closed, mut at) = (0usize, 0usize, None);
        for j in (group_start..i).rev() {
            match self.toks[j].kind {
                Kind::RParen => depth += 1,
                Kind::LParen if depth == 0 => break,
                Kind::LParen => depth -= 1,
                Kind::Word if depth == 0 => {
                    let word = self.word(j);
                    if word.eq_ignore_ascii_case("end") {
                        closed += 1;
                    } else if word.eq_ignore_ascii_case("case") {
                        if closed == 0 {
                            return Some(at.unwrap_or(CaseAt::Subject));
                        }
                        closed -= 1;
                    } else if is_any(word, &["select", "from", "where", "having", "by", "set"]) {
                        break;
                    } else if closed == 0 && at.is_none() {
                        at = [
                            ("when", CaseAt::When),
                            ("then", CaseAt::Then),
                            ("else", CaseAt::Else),
                        ]
                        .iter()
                        .find(|(k, _)| word.eq_ignore_ascii_case(k))
                        .map(|&(_, at)| at);
                    }
                }
                _ => {}
            }
        }
        None
    }

    /// Keywords for the position after a complete operand.
    fn after_operand(&self, i: usize, group_start: usize, nested: bool, place: Place) -> Keywords {
        if let Some(at) = self.case_at(i, group_start) {
            return Keywords::Case(at);
        }
        if nested && place == Place::SelectList && group_start > 1 {
            let function = self.word(group_start - 2);
            return Keywords::Argument {
                from: is_any(function, &["extract", "substring", "trim", "overlay"]),
                alias: is_any(function, &["cast", "try_cast"]),
            };
        }
        Keywords::Operator(place)
    }

    fn cursor_in_expression(
        &mut self,
        i: usize,
        group_start: usize,
        block: usize,
        place: Place,
        nested: bool,
    ) {
        let p = i.checked_sub(1).filter(|&p| p >= group_start);
        if p.is_some_and(|p| self.toks[p].kind == Kind::Cast || self.is(p, "as")) {
            return self.set_found(block, Want::Nothing);
        }
        // `x IS |` and `x IS NOT |` take only a handful of words.
        if p.is_some_and(|p| {
            self.is(p, "is") || (self.is(p, "not") && p > group_start && self.is(p - 1, "is"))
        }) {
            return self.keywords(block, Keywords::Is);
        }
        if self.operand_expected(i, group_start) {
            let head = match p {
                Some(p) if self.is(p, "select") => Head::Select,
                Some(p)
                    if is_any(self.word(p), &["distinct", "all"])
                        && p > group_start
                        && self.is(p - 1, "select") =>
                {
                    Head::Quantified
                }
                Some(p) if self.is(p, "case") => Head::Case,
                _ => Head::Other,
            };
            let want = Want::Operand {
                place,
                head,
                start_of_group: p.is_none() && group_start > 0,
                window: p.is_none() && group_start > 1 && self.is(group_start - 2, "over"),
            };
            self.set_found(block, want);
        } else {
            let set = self.after_operand(i, group_start, nested, place);
            self.keywords(block, set);
        }
    }

    /// Parentheses inside an expression: subqueries see this block as their outer scope.
    fn expression(&mut self, lo: usize, hi: usize, block: usize, place: Place, depth: usize) {
        let mut i = lo;
        while i < hi {
            match self.toks[i].kind {
                Kind::Cursor => self.cursor_in_expression(i, lo, block, place, true),
                Kind::LParen => {
                    let end = self.close[i].min(hi);
                    if depth < MAX_DEPTH {
                        if self.opens_query(i + 1) {
                            let head = self.blocks[block].cte_head;
                            self.query(i + 1, end, Some(block), usize::MAX, head, depth + 1);
                        } else {
                            self.expression(i + 1, end, block, place, depth + 1);
                        }
                    } else if self.toks[i..end].iter().any(|t| t.kind == Kind::Cursor) {
                        self.set_found(block, Want::Nothing);
                    }
                    i = end;
                }
                _ => {}
            }
            i += 1;
        }
    }

    /// Parses `WITH [RECURSIVE] a [(cols)] AS (...), ...`; returns the next token and CTE chain.
    fn with_clause(
        &mut self,
        mut i: usize,
        hi: usize,
        block: usize,
        depth: usize,
    ) -> (usize, Option<usize>) {
        let mut head = self.blocks[block].cte_head;
        i += 1;
        let recursive = self.is(i, "recursive");
        if recursive {
            i += 1;
        }
        while i < hi {
            if self.toks[i].kind == Kind::Cursor {
                self.set_found(block, Want::Nothing);
                i += 1;
            }
            let Some(name) = (i < hi).then(|| self.ident(i)).flatten() else {
                break;
            };
            i += 1;
            let mut columns = Vec::new();
            if self.kind(i) == Some(Kind::LParen) {
                let end = self.close[i].min(hi);
                for j in i + 1..end {
                    if self.toks[j].kind == Kind::Cursor {
                        self.set_found(block, Want::Nothing);
                    } else if let Some(column) = self.ident(j) {
                        columns.push(column);
                    }
                }
                i = end + 1;
            }
            if !self.is(i, "as") {
                if self.kind(i) == Some(Kind::Cursor) {
                    self.keywords(block, Keywords::As);
                    i += 1;
                }
                break;
            }
            i += 1;
            while is_any(self.word(i), &["not", "materialized"]) {
                i += 1;
            }
            if self.kind(i) == Some(Kind::Cursor) {
                self.set_found(block, Want::Nothing);
                i += 1;
            }
            if self.kind(i) != Some(Kind::LParen) || i >= hi {
                break;
            }
            let end = self.close[i].min(hi);
            let id = self.ctes.len();
            self.ctes.push(Cte {
                name,
                columns,
                body: None,
                prev: head,
            });
            // A recursive CTE sees itself; otherwise the same name inside is the real table.
            let inner = if recursive || self.dialect.is_mssql() {
                Some(id)
            } else {
                head
            };
            if depth < MAX_DEPTH {
                let parent = self.blocks[block].parent;
                let body = self.query(i + 1, end, parent, usize::MAX, inner, depth + 1);
                self.ctes[id].body = Some(body);
            }
            head = Some(id);
            i = end + 1;
            if self.kind(i) != Some(Kind::Comma) {
                break;
            }
            i += 1;
        }
        (i, head)
    }

    fn finish_item(&mut self, st: &mut State, end: usize) {
        if let Some(start) = st.item_start.take() {
            if start < end {
                self.blocks[st.block].items.push((start, end));
            }
        }
    }

    fn enter(&mut self, st: &mut State, i: usize, clause: Clause) {
        self.finish_item(st, i);
        st.clause = clause;
        st.rel = Rel::Expect;
    }

    /// Starts an unrelated statement or set-operation branch in the same token range.
    fn restart(&mut self, st: &mut State, i: usize, cte_head: Option<usize>) {
        self.finish_item(st, i);
        let old = &self.blocks[st.block];
        let (parent, limit) = (old.parent, old.parent_limit);
        let head = cte_head.or(old.cte_head);
        st.block = self.new_block(parent, limit, head);
        st.clause = Clause::Start;
        st.rel = Rel::Expect;
        st.set_lhs = false;
        st.joined = false;
        st.lateral = false;
        st.insert = false;
        st.insert_columns = false;
        st.update = false;
        st.merge = false;
    }

    fn clause_place(clause: Clause) -> Place {
        match clause {
            Clause::SelectList => Place::SelectList,
            Clause::On => Place::On,
            Clause::GroupBy => Place::GroupBy,
            Clause::Having => Place::Having,
            Clause::OrderBy => Place::OrderBy,
            Clause::Set => Place::SetValue,
            Clause::Returning => Place::Returning,
            Clause::Values => Place::Values,
            _ => Place::Where,
        }
    }

    fn cursor_in_clause(&mut self, i: usize, lo: usize, st: &State) {
        let block = st.block;
        let prev = i.checked_sub(1).filter(|&p| p >= lo);
        let prev_word = prev.map_or("", |p| self.word(p));
        match st.clause {
            Clause::Start => match prev {
                None => self.keywords(block, Keywords::Statement),
                Some(p) if self.toks[p].kind == Kind::RParen => {
                    self.keywords(block, Keywords::AfterCte)
                }
                _ if is_any(prev_word, &["explain", "analyze", "verbose", "as", "begin"]) => {
                    self.keywords(block, Keywords::Statement)
                }
                Some(p)
                    if is_any(prev_word, &["all", "distinct"])
                        && p > lo
                        && is_any(self.word(p - 1), SET_OPERATORS) =>
                {
                    self.keywords(block, Keywords::SetOperand(SetOperand::Quantified))
                }
                _ if prev_word.eq_ignore_ascii_case("union") => {
                    self.keywords(block, Keywords::SetOperand(SetOperand::Union))
                }
                _ if is_any(prev_word, SET_OPERATORS) => {
                    self.keywords(block, Keywords::SetOperand(SetOperand::Intersect))
                }
                _ => self.set_found(block, Want::Nothing),
            },
            Clause::From | Clause::Object | Clause::Alter => {
                let after = if st.insert {
                    Keywords::AfterInsertTarget
                } else if st.update {
                    Keywords::AfterUpdateTarget
                } else {
                    Keywords::AfterRelation
                };
                let want = match st.rel {
                    Rel::Expect => Want::Relation {
                        start_of_group: prev_word.is_empty()
                            && prev.is_some_and(|p| self.toks[p].kind == Kind::LParen),
                    },
                    Rel::AsAlias => Want::Nothing,
                    _ if st.clause == Clause::Alter => {
                        if prev_word.eq_ignore_ascii_case("column") {
                            Want::TargetColumns {
                                exclude: Vec::new(),
                            }
                        } else {
                            Want::Nothing
                        }
                    }
                    _ if st.clause == Clause::Object => Want::Nothing,
                    Rel::JoinWords => Want::Keywords {
                        set: Keywords::Join,
                        alias_slot: false,
                        joined: st.joined,
                    },
                    rel => Want::Keywords {
                        set: after,
                        alias_slot: matches!(rel, Rel::Named | Rel::Derived),
                        joined: st.joined,
                    },
                };
                self.set_found(block, want);
            }
            Clause::SelectList
            | Clause::On
            | Clause::Where
            | Clause::GroupBy
            | Clause::Having
            | Clause::OrderBy
            | Clause::Returning => {
                if prev_word.eq_ignore_ascii_case("into") {
                    self.set_found(block, Want::Nothing);
                } else {
                    self.cursor_in_expression(i, lo, block, Self::clause_place(st.clause), false);
                }
            }
            Clause::Values => self.set_found(block, Want::Nothing),
            Clause::Set => {
                if !st.set_lhs {
                    self.cursor_in_expression(i, lo, block, Place::SetValue, false);
                } else if is_any(prev_word, &["set", "update"])
                    || prev.is_some_and(|p| self.toks[p].kind == Kind::Comma)
                {
                    let exclude = self.assigned_columns(lo, i);
                    self.set_found(block, Want::TargetColumns { exclude });
                } else {
                    self.set_found(block, Want::Nothing);
                }
            }
            Clause::Limit => {
                if prev.is_some_and(|p| matches!(self.toks[p].kind, Kind::Num | Kind::Var)) {
                    self.keywords(block, Keywords::Limit);
                } else {
                    self.set_found(block, Want::Nothing);
                }
            }
            Clause::Delete => self.keywords(block, Keywords::Delete),
            Clause::Conflict => self.keywords(block, Keywords::Conflict),
            Clause::MergeWhen => {
                if prev_word.eq_ignore_ascii_case("then") {
                    self.keywords(block, Keywords::MergeThen);
                } else if prev_word.eq_ignore_ascii_case("and") || !self.operand_expected(i, lo) {
                    if self.operand_expected(i, lo) {
                        self.cursor_in_expression(i, lo, block, Place::On, false);
                    } else {
                        self.keywords(block, Keywords::MergeWhen);
                    }
                } else {
                    self.cursor_in_expression(i, lo, block, Place::On, false);
                }
            }
            Clause::Use => self.set_found(block, Want::Databases),
            Clause::IntoName | Clause::Create | Clause::Other => {
                self.set_found(block, Want::Nothing)
            }
        }
    }

    /// Column names already on the left of `=` in a SET list.
    fn assigned_columns(&self, lo: usize, hi: usize) -> Vec<String> {
        let from = (lo..hi).rev().find(|&j| self.is(j, "set")).unwrap_or(lo);
        (from..hi)
            .filter(|&j| self.kind(j + 1) == Some(Kind::Op) && self.text(j + 1) == "=")
            .filter_map(|j| self.ident(j))
            .map(|ident| ident.name)
            .collect()
    }

    /// Reads `a.b.c` (and SQL Server's `db..t`) starting at `i`.
    fn name_path(&self, i: usize, hi: usize) -> (Vec<Ident>, usize) {
        let mut path = Vec::new();
        let Some(first) = self.ident(i) else {
            return (path, i + 1);
        };
        path.push(first);
        let mut j = i + 1;
        while j < hi && self.toks[j].kind == Kind::Dot {
            // A clause word here means the name before the dot was left unfinished.
            let part = (j + 1 < hi && self.word(j + 1).is_empty())
                .then(|| self.ident(j + 1))
                .flatten();
            if let Some(part) = part {
                path.push(part);
                j += 2;
            } else if self.kind(j + 1) == Some(Kind::Dot) {
                path.push(Ident {
                    name: String::new(),
                    quoted: false,
                });
                j += 1;
            } else {
                j += 1;
                break;
            }
        }
        (path, j)
    }

    /// Handles parentheses at clause level and returns the closing token's index.
    fn group(&mut self, i: usize, hi: usize, st: &mut State, depth: usize) -> usize {
        let end = self.close[i].min(hi);
        let has_cursor = |p: &Self| p.toks[i..end].iter().any(|t| t.kind == Kind::Cursor);
        if depth >= MAX_DEPTH {
            if has_cursor(self) {
                self.set_found(st.block, Want::Nothing);
            }
            return end;
        }
        let block = st.block;
        let head = self.blocks[block].cte_head;
        let in_from = st.clause == Clause::From;
        if self.opens_query(i + 1) {
            if in_from && st.rel == Rel::Expect {
                let (parent, limit) = if st.lateral {
                    (Some(block), self.blocks[block].sources.len())
                } else {
                    (self.blocks[block].parent, self.blocks[block].parent_limit)
                };
                let child = self.query(i + 1, end, parent, limit, head, depth + 1);
                self.blocks[block].sources.push(Source {
                    path: Vec::new(),
                    alias: None,
                    column_aliases: Vec::new(),
                    kind: SourceKind::Derived(child),
                });
                st.rel = Rel::Derived;
                st.lateral = false;
            } else if st.clause == Clause::Start || st.insert {
                // A parenthesised query branch, or `INSERT INTO t (SELECT ...)`.
                let (parent, limit) = (self.blocks[block].parent, self.blocks[block].parent_limit);
                let child = self.query(i + 1, end, parent, limit, head, depth + 1);
                if st.clause == Clause::Start && !self.blocks[block].has_select {
                    self.blocks[block].items = self.blocks[child].items.clone();
                }
            } else {
                self.query(i + 1, end, Some(block), usize::MAX, head, depth + 1);
            }
            return end;
        }
        let after_set = i > 0 && {
            let word = self.word(i - 1);
            is_any(word, SET_OPERATORS) || is_any(word, &["all", "distinct"])
        };
        if st.clause == Clause::Start && after_set && has_cursor(self) {
            self.keywords(block, Keywords::SetOperand(SetOperand::Quantified));
            return end;
        }
        match st.clause {
            // Parenthesised joins are walked as part of the same FROM list.
            Clause::From if st.rel == Rel::Expect && !st.insert => return i,
            Clause::From if st.insert && !st.insert_columns && st.rel != Rel::Expect => {
                st.insert_columns = true;
                if has_cursor(self) {
                    let exclude = (i + 1..end)
                        .filter_map(|j| self.ident(j))
                        .map(|c| c.name)
                        .collect();
                    self.set_found(block, Want::TargetColumns { exclude });
                }
            }
            Clause::From if st.rel == Rel::Aliased && !self.is_hint_group(i) => {
                // Column aliases: `AS t(a, b)`. A hint such as `USE INDEX (..)` lands here too.
                if has_cursor(self) {
                    self.set_found(block, Want::Nothing);
                } else if i > 0
                    && !is_any(
                        self.word(i - 1),
                        &["index", "key", "tablesample", "bernoulli", "system"],
                    )
                {
                    let names: Vec<Ident> = (i + 1..end).filter_map(|j| self.ident(j)).collect();
                    if let Some(source) = self.blocks[block].sources.last_mut() {
                        source.column_aliases = names;
                    }
                }
            }
            Clause::Conflict => {
                if has_cursor(self) {
                    let exclude = (i + 1..end)
                        .filter_map(|j| self.ident(j))
                        .map(|c| c.name)
                        .collect();
                    self.set_found(block, Want::TargetColumns { exclude });
                }
            }
            Clause::Create => {
                // Column definitions invent names; an index column list names existing ones.
                if has_cursor(self) {
                    let indexed = !self.blocks[block].sources.is_empty();
                    self.set_found(
                        block,
                        if indexed {
                            Want::TargetColumns {
                                exclude: Vec::new(),
                            }
                        } else {
                            Want::Nothing
                        },
                    );
                }
            }
            clause => self.expression(i + 1, end, block, Self::clause_place(clause), depth + 1),
        }
        end
    }

    /// Handles a clause keyword or relation name at `i`; returns the last token consumed.
    fn word_token(
        &mut self,
        i: usize,
        lo: usize,
        hi: usize,
        st: &mut State,
        depth: usize,
    ) -> usize {
        let word = self.word(i);
        let lower = if word.len() <= 16 {
            word.to_ascii_lowercase()
        } else {
            String::new()
        };
        // `GRANT SELECT, UPDATE ON t` lists privileges, not statements.
        if matches!(
            lower.as_str(),
            "select" | "insert" | "update" | "delete" | "references"
        ) && (self.is(lo, "grant") || self.is(lo, "revoke"))
        {
            return i;
        }
        match lower.as_str() {
            "apply" if !self.prev_is(i, &["cross", "outer"]) => {
                return self.name_token(i, hi, st, depth)
            }
            "select" => {
                if self.blocks[st.block].has_select || (st.insert && st.clause != Clause::Start) {
                    self.restart(st, i, None);
                }
                self.blocks[st.block].has_select = true;
                st.clause = Clause::SelectList;
                st.item_start = Some(i + 1);
            }
            "from" => {
                // `IS [NOT] DISTINCT FROM`
                if !(self.prev_is(i, &["distinct"]) && i > 1 && self.prev_is(i - 1, &["is", "not"]))
                {
                    self.enter(st, i, Clause::From);
                    self.blocks[st.block].has_from = true;
                }
            }
            "where" => self.enter(st, i, Clause::Where),
            "having" => self.enter(st, i, Clause::Having),
            "group" if self.is(i + 1, "by") => {
                self.enter(st, i, Clause::GroupBy);
                return i + 1;
            }
            "order" if self.is(i + 1, "by") => {
                self.enter(st, i, Clause::OrderBy);
                return i + 1;
            }
            // Where an operand is due these are column names (`SELECT offset, limit`).
            "limit" | "offset" | "fetch" if i == lo || !self.operand_expected(i, lo) => {
                self.enter(st, i, Clause::Limit)
            }
            "window" | "for" | "qualify" => {
                let clause = if lower == "qualify" {
                    Clause::Where
                } else {
                    Clause::Other
                };
                self.enter(st, i, clause);
                // `FOR UPDATE [OF t]` locks rows; it starts no statement.
                if lower == "for" && self.is(i + 1, "update") {
                    return i + 1;
                }
            }
            "join" | "apply" | "straight_join" => {
                st.lateral = lower == "apply";
                st.joined = true;
                self.enter(st, i, Clause::From);
            }
            "left" | "right" | "full" | "inner" | "cross" | "natural" | "outer" => {
                if self.kind(i + 1) != Some(Kind::LParen)
                    && matches!(st.clause, Clause::From | Clause::On)
                {
                    st.clause = Clause::From;
                    st.rel = Rel::JoinWords;
                }
            }
            "on" => {
                // `INSERT ... SELECT ... ON CONFLICT` goes back to writing the insert target.
                if is_any(self.word(i + 1), &["conflict", "duplicate"])
                    && !self.blocks[st.block].dml
                {
                    let parent = self.blocks[st.block].parent;
                    let insert = (st.first..st.block)
                        .rev()
                        .find(|&b| self.blocks[b].dml && self.blocks[b].parent == parent);
                    if let Some(insert) = insert {
                        self.finish_item(st, i);
                        st.block = insert;
                    }
                }
                if self.is(i + 1, "conflict") {
                    self.enter(st, i, Clause::Conflict);
                    return i + 1;
                }
                match st.clause {
                    _ if self.is(i + 1, "duplicate") => self.enter(st, i, Clause::Other),
                    Clause::From | Clause::On => self.enter(st, i, Clause::On),
                    Clause::Create | Clause::Object | Clause::Other => {
                        self.enter(
                            st,
                            i,
                            if st.clause == Clause::Create {
                                Clause::Create
                            } else {
                                Clause::Object
                            },
                        );
                        // `CREATE INDEX i ON t (|)` indexes columns of `t`.
                        if st.clause == Clause::Create {
                            if let Some((path, end)) = (i + 1 < hi
                                && self.kind(i + 1) != Some(Kind::Cursor))
                            .then(|| self.name_path(i + 1, hi))
                            {
                                if !path.is_empty() {
                                    self.push_source(st.block, path, SourceKind::Table);
                                    return end - 1;
                                }
                            }
                            st.clause = Clause::Object;
                        }
                    }
                    // `ON DELETE CASCADE` and friends.
                    _ => {}
                }
            }
            "using" => {
                if self.kind(i + 1) == Some(Kind::LParen) && !self.opens_query(i + 2) && !st.merge {
                    let end = self.close[i + 1].min(hi);
                    if self.toks[i + 1..end].iter().any(|t| t.kind == Kind::Cursor) {
                        self.set_found(st.block, Want::UsingColumns);
                    }
                    return end;
                }
                self.enter(st, i, Clause::From);
            }
            "set" => {
                let target = self.blocks[st.block].dml;
                self.enter(st, i, if target { Clause::Set } else { Clause::Other });
                st.set_lhs = true;
            }
            // MySQL's `VALUES(column)` inside `ON DUPLICATE KEY UPDATE`.
            "values" if st.clause == Clause::Set => {}
            "values" => self.enter(st, i, Clause::Values),
            "returning" => self.enter(st, i, Clause::Returning),
            "output" if self.dialect.is_mssql() && self.blocks[st.block].dml => {
                self.enter(st, i, Clause::Returning)
            }
            "union" | "intersect" | "except" | "minus"
                if lower != "minus" || !self.operand_expected(i, lo) =>
            {
                let first = st.first;
                self.restart(st, i, None);
                self.blocks[st.block].compound_of = Some(first);
                if is_any(self.word(i + 1), &["all", "distinct"]) {
                    return i + 1;
                }
            }
            "with" => {
                let cte = st.clause == Clause::Start
                    || (is_any(self.word(i + 1), &["recursive"]))
                    || (matches!(self.kind(i + 1), Some(Kind::Word | Kind::Quoted))
                        && !is_any(
                            self.word(i + 1),
                            &["ordinality", "rollup", "ties", "check", "time"],
                        )
                        && (self.is(i + 2, "as") || self.kind(i + 2) == Some(Kind::LParen)));
                if cte {
                    let (next, head) = self.with_clause(i, hi, st.block, depth);
                    self.blocks[st.block].cte_head = head;
                    return next - 1;
                }
                // Table hint: `WITH (NOLOCK)`.
                if self.kind(i + 1) == Some(Kind::LParen) {
                    return self.close[i + 1].min(hi);
                }
            }
            "update" => {
                if self.prev_is(i, &["key"]) {
                    self.enter(st, i, Clause::Set);
                    st.set_lhs = true;
                } else if !self.prev_is(i, &["then", "do", "for", "on", "before", "after", "grant"])
                {
                    if i > lo && (self.blocks[st.block].has_select || self.blocks[st.block].dml) {
                        self.restart(st, i, None);
                    }
                    self.enter(st, i, Clause::From);
                    st.update = true;
                    self.blocks[st.block].dml = true;
                }
            }
            "insert" | "replace" | "upsert" => {
                if st.merge && self.prev_is(i, &["then"]) {
                    st.insert = true;
                    st.insert_columns = false;
                    st.clause = Clause::From;
                    st.rel = Rel::Done;
                } else if (i == lo || lower == "insert" || self.prev_is(i, &["or"]))
                    && self.kind(i + 1) != Some(Kind::LParen)
                    && !self.prev_is(i, &["grant", "after", "before"])
                {
                    if i > lo && (self.blocks[st.block].has_select || self.blocks[st.block].dml) {
                        self.restart(st, i, None);
                    }
                    self.enter(st, i, Clause::From);
                    st.insert = true;
                    self.blocks[st.block].dml = true;
                }
            }
            "delete" => {
                if st.merge {
                    st.clause = Clause::MergeWhen;
                } else if !self.prev_is(i, &["on", "for", "grant", "after", "before"]) {
                    if i > lo && (self.blocks[st.block].has_select || self.blocks[st.block].dml) {
                        self.restart(st, i, None);
                    }
                    self.enter(st, i, Clause::Delete);
                    self.blocks[st.block].dml = true;
                }
            }
            "merge" if i == lo || st.clause == Clause::Start => {
                self.enter(st, i, Clause::From);
                st.merge = true;
                self.blocks[st.block].dml = true;
            }
            "when" if st.merge => self.enter(st, i, Clause::MergeWhen),
            "into" => {
                if st.clause == Clause::SelectList {
                    self.enter(st, i, Clause::IntoName);
                }
            }
            "drop" if st.clause == Clause::Start => self.enter(st, i, Clause::Object),
            "truncate" | "describe" | "lock" if i == lo => self.enter(st, i, Clause::Object),
            "desc" if i == lo => self.enter(st, i, Clause::Object),
            "alter" if st.clause == Clause::Start => self.enter(st, i, Clause::Alter),
            "create" if i == lo => self.enter(st, i, Clause::Create),
            "use" if i == lo => self.enter(st, i, Clause::Use),
            "show" | "grant" | "revoke" | "comment" if i == lo => self.enter(st, i, Clause::Other),
            "references" => self.enter(st, i, Clause::Object),
            "add" if st.clause == Clause::Alter => st.clause = Clause::Create,
            _ => return self.name_token(i, hi, st, depth),
        }
        i
    }

    fn push_source(&mut self, block: usize, path: Vec<Ident>, kind: SourceKind) {
        self.blocks[block].sources.push(Source {
            path,
            alias: None,
            column_aliases: Vec::new(),
            kind,
        });
    }

    /// A word or quoted identifier that is not a clause keyword.
    fn name_token(&mut self, i: usize, hi: usize, st: &mut State, depth: usize) -> usize {
        if st.clause == Clause::Delete {
            if !is_any(
                self.word(i),
                &["top", "low_priority", "quick", "ignore", "only"],
            ) {
                self.blocks[st.block].target_name = self.ident(i);
            }
            return i;
        }
        if !matches!(st.clause, Clause::From | Clause::Object | Clause::Alter) {
            return i;
        }
        match st.rel {
            Rel::Expect => {
                let word = self.word(i);
                if word.eq_ignore_ascii_case("lateral") {
                    st.lateral = true;
                    return i;
                }
                if is_any(
                    word,
                    &[
                        "only",
                        "table",
                        "view",
                        "if",
                        "not",
                        "exists",
                        "ignore",
                        "low_priority",
                        "quick",
                        "delayed",
                        "concurrently",
                        "temporary",
                        "into",
                        "index",
                        "schema",
                        "materialized",
                    ],
                ) {
                    return i;
                }
                let (path, end) = self.name_path(i, hi);
                let function = !st.insert
                    && st.clause == Clause::From
                    && end < hi
                    && self.kind(end) == Some(Kind::LParen)
                    && !self.is_hint_group(end);
                let block = st.block;
                if function {
                    let close = self.close[end].min(hi);
                    self.expression(end + 1, close, block, Place::Where, depth + 1);
                    self.push_source(block, path, SourceKind::Function);
                    st.rel = Rel::Named;
                    st.lateral = false;
                    return close;
                }
                // `x.` followed by the cursor is handled as one chain, so `end` is past the name.
                let kind = match path.as_slice() {
                    [one] => self
                        .find_cte(block, &one.name)
                        .map_or(SourceKind::Table, SourceKind::Cte),
                    _ => SourceKind::Table,
                };
                self.push_source(block, path, kind);
                st.rel = Rel::Named;
                st.lateral = false;
                end - 1
            }
            Rel::AsAlias | Rel::Named | Rel::Derived | Rel::Aliased => {
                let word = self.word(i);
                // MySQL index hints: `USE INDEX (..)`.
                if is_any(word, &["use", "force", "ignore"])
                    && is_any(self.word(i + 1), &["index", "key"])
                {
                    let open = (i + 2..hi.min(i + 6)).find(|&j| self.toks[j].kind == Kind::LParen);
                    return open.map_or(i, |j| self.close[j].min(hi));
                }
                if st.rel == Rel::Aliased {
                    return i;
                }
                if st.rel != Rel::AsAlias && word.eq_ignore_ascii_case("as") {
                    st.rel = Rel::AsAlias;
                } else if !is_any(word, NOT_ALIAS) {
                    let alias = self.ident(i);
                    if let Some(source) = self.blocks[st.block].sources.last_mut() {
                        source.alias = alias;
                    }
                    st.rel = Rel::Aliased;
                }
                i
            }
            _ => i,
        }
    }

    fn is_hint_group(&self, open: usize) -> bool {
        self.dialect.is_mssql()
            && is_any(
                self.word(open + 1),
                &[
                    "nolock",
                    "readuncommitted",
                    "updlock",
                    "rowlock",
                    "tablock",
                    "holdlock",
                    "readpast",
                ],
            )
    }

    /// Parses the tokens `lo..hi` as a statement or subquery and returns its first block.
    fn query(
        &mut self,
        lo: usize,
        hi: usize,
        parent: Option<usize>,
        parent_limit: usize,
        cte_head: Option<usize>,
        depth: usize,
    ) -> usize {
        let first = self.new_block(parent, parent_limit, cte_head);
        let mut st = State {
            clause: Clause::Start,
            rel: Rel::Expect,
            block: first,
            first,
            item_start: None,
            set_lhs: false,
            joined: false,
            lateral: false,
            insert: false,
            insert_columns: false,
            update: false,
            merge: false,
        };
        let mut i = lo;
        while i < hi {
            match self.toks[i].kind {
                Kind::Cursor => {
                    self.cursor_in_clause(i, lo, &st);
                    if st.rel == Rel::Expect
                        && matches!(st.clause, Clause::From | Clause::Object | Clause::Alter)
                    {
                        st.rel = Rel::Done;
                    }
                }
                Kind::LParen => i = self.group(i, hi, &mut st, depth),
                Kind::Comma => match st.clause {
                    Clause::SelectList => {
                        self.finish_item(&mut st, i);
                        st.item_start = Some(i + 1);
                    }
                    Clause::From | Clause::On => {
                        st.clause = Clause::From;
                        st.rel = Rel::Expect;
                    }
                    Clause::Set => st.set_lhs = true,
                    Clause::Object => st.rel = Rel::Expect,
                    _ => {}
                },
                Kind::Op if st.clause == Clause::Set && self.text(i) == "=" => st.set_lhs = false,
                Kind::Word => i = self.word_token(i, lo, hi, &mut st, depth),
                Kind::Quoted => i = self.name_token(i, hi, &mut st, depth),
                _ => {}
            }
            i += 1;
        }
        self.finish_item(&mut st, hi);
        first
    }
}
