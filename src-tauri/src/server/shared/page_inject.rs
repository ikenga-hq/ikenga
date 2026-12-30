//! Where the viewers add their own scripts to a page they show: the desktop's
//! `viewer_server` and `ikenga-server`'s `server::viewer`.

/// The byte offset for scripts that have to run before the page's own: right
/// after `<head>`, or where a browser would put one that isn't written down.
///
/// Reads only what may come before that. Looking through the whole page for
/// `<head` or `<body` finds them in scripts too, first of all in the script
/// that the viewer has just added; one more put there cuts that one short and
/// shows the rest of it as text.
pub fn place_for_scripts(html: &str) -> usize {
    // After the last thing that has to stay in front. Not after a comment:
    // the viewers start theirs with one, and the next goes before it.
    let mut place = 0;
    let mut at = 0;
    loop {
        let rest = &html[at..];
        at += rest.len() - rest.trim_start_matches('\u{feff}').trim_start().len();
        let rest = &html[at..];
        let len = if let Some(comment) = rest.strip_prefix("<!--") {
            // `<!-->` and `<!--->` are whole ones.
            match comment {
                c if c.starts_with('>') => 5,
                c if c.starts_with("->") => 6,
                c => match c.find("-->") {
                    Some(end) => 4 + end + 3,
                    None => return place,
                },
            }
        } else if rest.starts_with("<!") || rest.starts_with("<?") {
            let Some(end) = rest.find('>') else {
                return place;
            };
            place = at + end + 1;
            end + 1
        } else if let Some(len) = tag(rest, "html") {
            place = at + len;
            len
        } else if let Some(len) = tag(rest, "head") {
            return at + len;
        } else {
            return place;
        };
        at += len;
    }
}

/// Whether `html` was made to be shown in Ikenga, and so gets its colours and
/// fonts: it has a manifest, uses what the host offers, or uses a colour that
/// only Ikenga has without saying what it is.
///
/// Any other page is shown as a browser shows it. The tokens have names that
/// pages use themselves (`--primary`, `--border`, `--fg`), and win over theirs.
pub fn made_for_ikenga(html: &str) -> bool {
    html.contains("ikenga-manifest")
        || html.contains("__ikenga")
        || (html.contains("var(--bg-base") && !html.contains("--bg-base:"))
}

/// The length of the opening tag `name` that `html` starts with.
fn tag(html: &str, name: &str) -> Option<usize> {
    let bytes = html.as_bytes();
    let after = 1 + name.len();
    let is_it = bytes.first() == Some(&b'<')
        && bytes.get(1..after)?.eq_ignore_ascii_case(name.as_bytes())
        && matches!(
            bytes.get(after)?,
            b'>' | b'/' | b' ' | b'\t' | b'\n' | b'\r' | 0x0c
        );
    if !is_it {
        return None;
    }
    let mut quote = None;
    for (i, b) in bytes.iter().enumerate().skip(after) {
        match (quote, b) {
            (None, b'>') => return Some(i + 1),
            (None, b'"' | b'\'') => quote = Some(b),
            (Some(q), b) if q == b => quote = None,
            _ => {}
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::{made_for_ikenga, place_for_scripts};

    #[test]
    fn only_pages_made_for_ikenga_get_its_looks() {
        for yes in [
            "<script type=\"application/json\" id='ikenga-manifest'>{}</script>",
            "<script>window.__ikenga_bridge_polyfill__</script>",
            "<style>body{background:var(--bg-base, #000)}</style>",
        ] {
            assert!(made_for_ikenga(yes), "{yes}");
        }
        for no in [
            "<p>Hi</p>",
            "<style>:root{--primary:red;--border:#eee}a{color:var(--primary)}</style>",
            "<style>:root{--bg-base:#fff}body{background:var(--bg-base)}</style>",
        ] {
            assert!(!made_for_ikenga(no), "{no}");
        }
    }

    #[test]
    fn scripts_go_first_in_the_head_written_down_or_not() {
        // `|` is where.
        for page in [
            "<!doctype html><html lang=\"en\"><head>|<title>T</title></head>",
            "\u{feff}<!DOCTYPE html>\n<HTML>\n<HEAD class='a>b'>|<title>",
            "<!-- <head> --><html data-x=\"a>b\"><!-- c --><head\n>|",
            // E-mail templates, for Outlook.
            "<!doctype html><!--[if mso]><html><head><![endif]--><!--[if !mso]><!--><html><head>|",
            "<?xml version=\"1.0\"?><html><head/>|",
            // No head.
            "|",
            "|<h1>Your account</h1><script>'<head><body>'</script>",
            "|<body><p>Hi</p>",
            "<!doctype html>|<body>",
            "<!doctype html><html>|<header>Hi</header>",
            "|<!-- a part --><p>",
            "|{{> header}}<p>Hi {{name}}</p>",
            "|<headline>",
            "|<!-- never closed <head>",
            "|<head never closed",
        ] {
            let html = page.replacen('|', "", 1);
            assert_eq!(place_for_scripts(&html), page.find('|').unwrap(), "{page}");
        }
    }
}
