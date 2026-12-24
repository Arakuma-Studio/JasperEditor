// Where a line of text may end, as Chromium decides it: a table for pairs of ASCII characters, the Unicode algorithm
// (UAX #14) for the rest. The ASCII rules are Chromium's (`licenses/ported/chromium-line-break.md`).

/// Between two printable ASCII characters. `before`: the character in front of `a`.
fn ascii(before: Option<char>, a: char, b: char) -> bool {
    if a == '-' && b.is_ascii_digit() {
        // A minus sign stays with its number; the hyphen of `ABCD-1234` does not.
        return before.is_some_and(|c| c.is_ascii_alphanumeric());
    }
    if a.is_ascii_alphanumeric() || "$'(/<@[^_`{\x7f".contains(a) || "!),./:;?]}".contains(b) {
        return false;
    }
    match (a, b) {
        ('?', '"' | '\'') | ('-', '$') => false,
        (_, '(' | '<' | '[' | '{') | ('-' | '?', _) => true,
        _ => false,
    }
}

/// Byte offsets of `text` (one paragraph) where a new line may begin.
pub fn opportunities(text: &str) -> Vec<usize> {
    let mut unicode = unicode_linebreak::linebreaks(text).map(|b| b.0).peekable();
    let mut out = Vec::new();
    let (mut before, mut last) = (None, None);
    for (i, c) in text.char_indices() {
        while unicode.next_if(|o| *o < i).is_some() {}
        if let Some(a) = last {
            let may = match (a, c) {
                (_, ' ') => false,
                (' ', _) => true,
                ('!'..='\x7f', '!'..='\x7f') => ascii(before, a, c),
                // An apostrophe inside a word.
                ('\u{2019}', '!'..='\u{ff}') | ('!'..='\u{ff}', '\u{2019}') => false,
                _ => unicode.peek() == Some(&i),
            };
            if may {
                out.push(i);
            }
        }
        (before, last) = (last, Some(c));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::opportunities;

    #[test]
    fn lines_break_where_chromium_breaks_them() {
        let cut = |s: &str| {
            let at = opportunities(s);
            let mut from = 0;
            let mut out: Vec<String> = at.iter().map(|i| s[std::mem::replace(&mut from, *i)..*i].to_string()).collect();
            out.push(s[from..].to_string());
            out.join("|")
        };
        assert_eq!(cut("and/or  co-op -5 A-5"), "and/or  |co-|op |-5 |A-|5");
        assert_eq!(cut("http://a.b/c?d=e&f"), "http://a.b/c?|d=e&f");
        assert_eq!(cut("don’t 世界 a—b"), "don’t |世|界 |a|—|b");
    }
}
