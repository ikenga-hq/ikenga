//! Runs of changed lines: read from `git diff -U0`, matched between the disk
//! and the index, and applied.

use sha2::{Digest, Sha256};

use super::hex;

/// The id of a file's mode as a part.
pub const MODE: &str = "mode";

/// One run of changed lines. Lines keep their ending; the last one of a file
/// may have none.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hunk {
    /// 1-based. With no old lines: the line it comes after (0 = the top).
    pub old_start: u32,
    pub old: Vec<Vec<u8>>,
    pub new_start: u32,
    pub new: Vec<Vec<u8>>,
}

impl Hunk {
    pub fn id(&self) -> String {
        let mut h = Sha256::new();
        h.update(format!(
            "{},{},{},{};",
            self.old_start,
            self.old.len(),
            self.new_start,
            self.new.len()
        ));
        for l in self.old.iter().chain(&self.new) {
            h.update((l.len() as u64).to_le_bytes());
            h.update(l);
        }
        hex(&h.finalize()[..8])
    }

    /// The same edit of the last commit, wherever it lands in the new file.
    pub fn same_edit(&self, other: &Hunk) -> bool {
        self.old_start == other.old_start && self.old == other.old && self.new == other.new
    }

    /// 0-based index of the first old line.
    fn old_at(&self) -> usize {
        self.old_start as usize - (!self.old.is_empty()) as usize
    }

    /// 0-based index of the first new line.
    pub fn new_at(&self) -> usize {
        self.new_start as usize - (!self.new.is_empty()) as usize
    }
}

/// One file's section of a patch.
#[derive(Debug, Default)]
pub struct Section {
    pub binary: bool,
    pub hunks: Vec<Hunk>,
    /// Mark, line number and text of every line, context included, in order.
    pub rows: Vec<(u8, u32, Vec<u8>)>,
}

/// One record of `--raw -z`.
#[derive(Debug, PartialEq, Eq)]
pub struct Raw {
    pub old_mode: u32,
    pub new_mode: u32,
    pub status: u8,
    pub path: Vec<u8>,
}

/// Lines with their endings.
pub fn lines(bytes: &[u8]) -> Vec<&[u8]> {
    bytes.split_inclusive(|b| *b == b'\n').collect()
}

/// Parse `git diff --patch-with-raw -z`. The raw records name the files; the
/// patch's own headers are never read for a path, since a name can look like
/// anything.
pub fn parse(out: &[u8]) -> Result<Vec<(Raw, Section)>, String> {
    let bad = || "git's diff could not be read".to_string();
    let mut raws = Vec::new();
    let mut at = 0;
    while out.get(at) == Some(&b':') {
        let end = at + out[at..].iter().position(|b| *b == 0).ok_or_else(bad)?;
        let head = std::str::from_utf8(&out[at + 1..end]).map_err(|_| bad())?;
        let f: Vec<&str> = head.split(' ').collect();
        let [old_mode, new_mode, _, _, status] = f[..] else {
            return Err(bad());
        };
        let from = end + 1;
        let to = from + out[from..].iter().position(|b| *b == 0).ok_or_else(bad)?;
        raws.push(Raw {
            old_mode: u32::from_str_radix(old_mode, 8).map_err(|_| bad())?,
            new_mode: u32::from_str_radix(new_mode, 8).map_err(|_| bad())?,
            status: *status.as_bytes().first().ok_or_else(bad)?,
            path: out[from..to].to_vec(),
        });
        at = to + 1;
    }
    // Git separates the two with one more NUL.
    if out.get(at) == Some(&0) {
        at += 1;
    }
    let mut sections = Vec::new();
    let mut hunk_left = (0u32, 0u32);
    let mut next = (0u32, 0u32);
    for l in lines(&out[at..]) {
        // Inside a hunk the counts say how many lines belong to it, whatever
        // they start with.
        if hunk_left != (0, 0) {
            let s: &mut Section = sections.last_mut().ok_or_else(bad)?;
            let h = s.hunks.last_mut().ok_or_else(bad)?;
            let mut row = |mark, n: &mut u32| {
                s.rows.push((mark, *n, l[1..].to_vec()));
                *n += 1;
            };
            match l.first() {
                Some(b'-') if hunk_left.0 > 0 => {
                    row(b'-', &mut next.0);
                    h.old.push(l[1..].to_vec());
                    hunk_left.0 -= 1;
                }
                Some(b'+') if hunk_left.1 > 0 => {
                    row(b'+', &mut next.1);
                    h.new.push(l[1..].to_vec());
                    hunk_left.1 -= 1;
                }
                // Only with context asked for (`show`), where hunks aren't applied.
                Some(b' ') if hunk_left.0 > 0 && hunk_left.1 > 0 => {
                    next.0 += 1;
                    row(b' ', &mut next.1);
                    hunk_left = (hunk_left.0 - 1, hunk_left.1 - 1);
                }
                Some(b'\\') => no_newline(h),
                _ => return Err(bad()),
            }
            continue;
        }
        if l.starts_with(b"diff --git ") {
            sections.push(Section::default());
        } else if l.starts_with(b"\\") {
            let h = sections.last_mut().and_then(|s| s.hunks.last_mut());
            no_newline(h.ok_or_else(bad)?);
        } else if l.starts_with(b"Binary files ") {
            sections.last_mut().ok_or_else(bad)?.binary = true;
        } else if l.starts_with(b"@@ -") {
            let (old, new) = ranges(l).ok_or_else(bad)?;
            sections.last_mut().ok_or_else(bad)?.hunks.push(Hunk {
                old_start: old.0,
                old: Vec::new(),
                new_start: new.0,
                new: Vec::new(),
            });
            hunk_left = (old.1, new.1);
            next = (old.0, new.0);
        }
    }
    if hunk_left != (0, 0) {
        return Err(bad());
    }
    let mut rest = sections.into_iter();
    let mut all = Vec::with_capacity(raws.len());
    for r in raws {
        let s = match r.status {
            b'U' => Section::default(),
            // A type change is a removal and an addition: two sections.
            b'T' => {
                rest.next().ok_or_else(bad)?;
                rest.next().ok_or_else(bad)?;
                Section::default()
            }
            _ => rest.next().ok_or_else(bad)?,
        };
        all.push((r, s));
    }
    if rest.next().is_some() {
        return Err(bad());
    }
    Ok(all)
}

/// `\ No newline at end of file`: the line before it has none.
fn no_newline(h: &mut Hunk) {
    let l = if h.new.is_empty() {
        h.old.last_mut()
    } else {
        h.new.last_mut()
    };
    if let Some(l) = l {
        if l.last() == Some(&b'\n') {
            l.pop();
        }
    }
}

type Range = (u32, u32);

fn ranges(l: &[u8]) -> Option<(Range, Range)> {
    let s = std::str::from_utf8(&l[..l.len().min(80)])
        .or_else(|e| std::str::from_utf8(&l[..e.valid_up_to()]))
        .ok()?;
    let mut f = s.split(' ').skip(1);
    let one = |s: &str| -> Option<Range> {
        Some(match s.split_once(',') {
            Some((a, b)) => (a.parse().ok()?, b.parse().ok()?),
            None => (s.parse().ok()?, 1),
        })
    };
    Some((
        one(f.next()?.strip_prefix('-')?)?,
        one(f.next()?.strip_prefix('+')?)?,
    ))
}

/// `base` with `hunks` (in order) applied. An error when they don't fit it.
pub fn apply(base: &[u8], hunks: &[&Hunk]) -> Result<Vec<u8>, String> {
    let src = lines(base);
    let mut out = Vec::with_capacity(base.len());
    let mut at = 0;
    for h in hunks {
        let from = h.old_at();
        let to = from + h.old.len();
        if from < at || to > src.len() || src[from..to].iter().zip(&h.old).any(|(a, b)| a != b) {
            return Err("the change no longer fits the file".into());
        }
        src[at..from].iter().for_each(|l| out.extend_from_slice(l));
        h.new.iter().for_each(|l| out.extend_from_slice(l));
        at = to;
    }
    src[at..].iter().for_each(|l| out.extend_from_slice(l));
    Ok(out)
}

/// The file on disk (`raw`) with some of its `all` parts taken back out.
///
/// `base` is the last commit's text. The disk may hold the same lines with
/// CRLF endings (Git converts them); any other difference between it and what
/// the parts describe is refused rather than guessed at.
pub fn take_out(base: &[u8], raw: &[u8], all: &[Hunk], out: &[bool]) -> Result<Vec<u8>, String> {
    let clean = apply(base, &all.iter().collect::<Vec<_>>())?;
    let (clean, raw) = (lines(&clean), lines(raw));
    let crlf = |l: &[u8]| -> Vec<u8> {
        match l.strip_suffix(b"\n") {
            Some(t) if !t.ends_with(b"\r") => [t, b"\r\n"].concat(),
            _ => l.to_vec(),
        }
    };
    let mut converted = false;
    let fits = clean.len() == raw.len()
        && clean.iter().zip(&raw).all(|(c, r)| {
            c == r || {
                converted = true;
                crlf(c) == *r
            }
        });
    if !fits {
        return Err("its line endings are mixed, so only the whole file can be reverted".into());
    }
    let mut res = Vec::new();
    let mut at = 0;
    for (h, _) in all.iter().zip(out).filter(|(_, o)| **o) {
        let from = h.new_at();
        raw[at..from].iter().for_each(|l| res.extend_from_slice(l));
        for l in &h.old {
            res.extend_from_slice(&if converted { crlf(l) } else { l.clone() });
        }
        at = from + h.new.len();
    }
    raw[at..].iter().for_each(|l| res.extend_from_slice(l));
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEAD: &[u8] = b":100644 100644 aaaa 0000 M\0a.txt\0\0diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n";

    fn patch(body: &str) -> Vec<Hunk> {
        let out = [HEAD, body.as_bytes()].concat();
        parse(&out).unwrap().remove(0).1.hunks
    }

    #[test]
    fn reads_and_applies_edits_insertions_and_removals() {
        let h = patch("@@ -0,0 +1 @@\n+top\n@@ -2 +3,2 @@ b\n-b\n+B\n+B2\n@@ -4 +5,0 @@\n-d\n");
        assert_eq!(h.len(), 3);
        let base = b"a\nb\nc\nd\n";
        let all: Vec<&Hunk> = h.iter().collect();
        assert_eq!(apply(base, &all).unwrap(), b"top\na\nB\nB2\nc\n");
        assert_eq!(apply(base, &[&h[1]]).unwrap(), b"a\nB\nB2\nc\nd\n");
        assert!(apply(b"a\nX\nc\nd\n", &all).is_err());
    }

    #[test]
    fn a_changed_line_that_looks_like_a_header_stays_a_line() {
        let h = patch("@@ -1,2 +1,2 @@\n--- a/x\n-@@ -1 +1 @@\n+diff --git a/x b/x\n+++ b/x\n");
        assert_eq!(h[0].old, [b"-- a/x\n".to_vec(), b"@@ -1 +1 @@\n".to_vec()]);
        assert_eq!(
            h[0].new,
            [b"diff --git a/x b/x\n".to_vec(), b"++ b/x\n".to_vec()]
        );
    }

    #[test]
    fn a_missing_last_newline_is_kept_on_either_side() {
        let h = patch(
            "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n",
        );
        assert_eq!(h[0].old, [b"a".to_vec()]);
        assert_eq!(h[0].new, [b"b".to_vec()]);
        assert_eq!(apply(b"a", &[&h[0]]).unwrap(), b"b");
        let h = patch("@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n");
        assert_eq!(apply(b"a", &[&h[0]]).unwrap(), b"a\n");
    }

    #[test]
    fn taking_a_part_out_keeps_the_others_and_the_line_endings() {
        let h = patch("@@ -1 +1 @@\n-a\n+A\n@@ -3 +3 @@\n-c\n+C\n");
        let base = b"a\nb\nc\n";
        assert_eq!(
            take_out(base, b"A\nb\nC\n", &h, &[true, false]).unwrap(),
            b"a\nb\nC\n"
        );
        assert_eq!(
            take_out(base, b"A\r\nb\r\nC\r\n", &h, &[true, false]).unwrap(),
            b"a\r\nb\r\nC\r\n"
        );
        assert!(take_out(base, b"A\nb\nother\n", &h, &[true, false]).is_err());
    }

    #[test]
    fn refuses_a_patch_whose_files_and_sections_disagree() {
        let mut out = HEAD.to_vec();
        out.extend_from_slice(b"@@ -1 +1 @@\n-a\n+b\ndiff --git a/z b/z\n");
        assert!(parse(&out).is_err());
        assert!(parse(b":100644 100644 aaaa 0000 M\0a.txt\0\0").is_err());
        assert!(parse(b"").unwrap().is_empty());
    }
}
