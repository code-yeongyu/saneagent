use super::corpus::{Corpus, PREFIX};
use crate::GrepMode;

#[test]
fn large_files_are_searched_in_full_and_binary_anywhere_skips() {
    let c = Corpus::new();
    c.put("bin.dat", b"needle\n\0needle\n");
    let mut late = b"needle\n".to_vec();
    late.extend(vec![b'a'; 70_000]);
    late.extend(b"\n\0\nneedle\n");
    c.put("late-nul.bin", late);
    // senpi#8025: a match after byte 4 MiB used to be silently dropped.
    let mut large = vec![b'x'; 9 * 1024 * 1024];
    large[100..107].copy_from_slice(b"needle\n");
    large[PREFIX + 100..PREFIX + 107].copy_from_slice(b"needle\n");
    large[8 * 1024 * 1024..8 * 1024 * 1024 + 7].copy_from_slice(b"needle\n");
    c.put("big.txt", &large);
    let mut late_nul = large.clone();
    late_nul[8 * 1024 * 1024 + 500] = 0;
    c.put("big-late-nul.txt", &late_nul);
    let mut boundary = vec![b'x'; PREFIX + 100];
    boundary[PREFIX - 6..PREFIX + 1].copy_from_slice(b"needle\n");
    c.put("boundary.txt", boundary);
    c.put("no-line.txt", vec![b'x'; PREFIX + 1]);
    for mode in [GrepMode::Content, GrepMode::Count, GrepMode::Files] {
        let mut o = c.options();
        o.mode = Some(mode);
        o.paths = vec![
            c.path("bin.dat"),
            c.path("late-nul.bin"),
            c.path("big-late-nul.txt"),
        ];
        let r = c.search(&o);
        assert_eq!(
            r.skipped_binary, 3,
            "a NUL anywhere skips the whole file in {mode:?}"
        );
        assert!(r.matches.is_empty());
        assert!(r.file_counts.is_empty());
        assert_eq!(r.counts.files, 0);
        o.paths = vec![c.path("big.txt"), c.path("boundary.txt"), c.path("no-line.txt")];
        let r = c.search(&o);
        assert_eq!(r.skipped_binary, 0);
        assert_eq!(r.counts.files, 2);
        let expected = if mode == GrepMode::Files { None } else { Some(4) };
        assert_eq!(r.counts.matches, expected, "matches past 4 MiB count in {mode:?}");
        if mode == GrepMode::Content {
            let lines: Vec<_> = r.matches.iter().map(|m| (m.path.as_str(), m.line)).collect();
            assert_eq!(
                lines,
                [
                    ("big.txt", 1),
                    ("big.txt", 2),
                    ("big.txt", 3),
                    ("boundary.txt", 1)
                ]
            );
        }
    }
}

#[test]
fn lossy_utf8_text() {
    let c = Corpus::new();
    c.put("latin1.txt", b"\xe9 needle  \n");
    let r = c.search(&c.options());
    assert_eq!(r.matches.len(), 1, "non-UTF-8 is text, not binary");
    assert_eq!(r.matches[0].text, "\u{fffd} needle  ");
    assert_eq!(r.matches[0].column, Some(3));
    assert_eq!(r.skipped_binary, 0);
}
