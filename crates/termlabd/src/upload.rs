//! Files a browser pastes or drops into a remote session's terminal.
//!
//! The browser's clipboard isn't the computer's, so an agent can't read a pasted image the way
//! it does locally. The browser sends the file in chunks instead; it's saved in a temp folder
//! here and the browser pastes its path into the terminal, the way a file dropped on a local
//! terminal types its path (Claude Code, Codex and others attach images pasted that way).

use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// The largest file a browser can send.
pub const MAX_BYTES: u64 = 25 * 1024 * 1024;
/// An upload that stops sending (the page closed) is dropped after this long.
const STALE: Duration = Duration::from_secs(10 * 60);
/// Saved files are removed after this long: the agent has read them by then.
const KEEP: Duration = Duration::from_secs(3 * 24 * 60 * 60);

struct Partial {
    file: File,
    path: PathBuf,
    size: u64,
    next: u64,
    touched: Instant,
}

/// Uploads in progress, by the browser's upload id.
pub struct Uploads {
    root: PathBuf,
    open: HashMap<String, Partial>,
}

/// What a chunk did: nothing to say yet, the file is complete, or the upload failed.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    More,
    Saved(PathBuf),
    Failed(String),
}

impl Uploads {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            open: HashMap::new(),
        }
    }

    /// In the user's temp folder on macOS and Windows: no spaces in most paths, and the system
    /// cleans it too. Linux's is shared by every account, so there it's Termlab's data folder.
    pub fn for_user(data_dir: &Path) -> Self {
        if cfg!(any(target_os = "macos", windows)) {
            Self::new(std::env::temp_dir().join("termlab-uploads"))
        } else {
            Self::new(data_dir.join("uploads"))
        }
    }

    /// Takes chunk `seq` (from 0) of upload `id`; `last` completes it.
    pub fn chunk(&mut self, id: &str, name: &str, seq: u64, bytes: &[u8], last: bool) -> Outcome {
        if !valid_id(id) {
            return Outcome::Failed("Invalid upload.".into());
        }
        if seq == 0 {
            self.prune();
            self.discard(id);
            match self.create(id, name) {
                Ok(p) => {
                    self.open.insert(id.to_string(), p);
                }
                Err(e) => return Outcome::Failed(format!("Couldn't save the file: {e}")),
            }
        }
        let Some(p) = self.open.get_mut(id) else {
            return Outcome::Failed("The upload was interrupted. Try again.".into());
        };
        if p.next != seq {
            self.discard(id);
            return Outcome::Failed("Part of the file went missing. Try again.".into());
        }
        p.size += bytes.len() as u64;
        if p.size > MAX_BYTES {
            self.discard(id);
            return Outcome::Failed(format!(
                "The file is larger than {} MB.",
                MAX_BYTES / 1024 / 1024
            ));
        }
        if let Err(e) = p.file.write_all(bytes) {
            self.discard(id);
            return Outcome::Failed(format!("Couldn't save the file: {e}"));
        }
        p.next += 1;
        p.touched = Instant::now();
        if !last {
            return Outcome::More;
        }
        let p = self.open.remove(id).expect("open upload");
        match p.file.sync_all() {
            Ok(()) => Outcome::Saved(p.path),
            Err(e) => {
                let _ = std::fs::remove_dir_all(p.path.parent().unwrap_or(&p.path));
                Outcome::Failed(format!("Couldn't save the file: {e}"))
            }
        }
    }

    /// Each upload gets its own folder, so the file keeps its name.
    fn create(&self, id: &str, name: &str) -> std::io::Result<Partial> {
        let dir = self.root.join(id);
        create_private_dir(&dir)?;
        let path = dir.join(file_name(name));
        Ok(Partial {
            file: File::create(&path)?,
            path,
            size: 0,
            next: 0,
            touched: Instant::now(),
        })
    }

    fn discard(&mut self, id: &str) {
        if let Some(p) = self.open.remove(id) {
            drop(p.file);
            let _ = std::fs::remove_dir_all(self.root.join(id));
        }
    }

    /// Drops uploads that stopped and files old enough to be done with.
    fn prune(&mut self) {
        let stale: Vec<String> = self
            .open
            .iter()
            .filter(|(_, p)| p.touched.elapsed() > STALE)
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            self.discard(&id);
        }
        let Ok(entries) = std::fs::read_dir(&self.root) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if self.open.contains_key(&name) {
                continue;
            }
            let old = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| SystemTime::now().duration_since(t).ok())
                .is_some_and(|age| age > KEEP);
            if old {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
    }
}

/// Pasted screenshots are nobody else's business: only this account can open the folder.
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

/// The browser's id names a folder: letters, digits and dashes only.
fn valid_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// A safe file name from the browser's: no folders, no odd characters, its extension kept.
fn file_name(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let mut out: String = base
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    out = out.trim_start_matches(['.', '-']).to_string();
    if out.chars().count() > 80 {
        // Keep the end, where the extension is.
        out = out.chars().skip(out.chars().count() - 80).collect();
        out = out.trim_start_matches(['.', '-']).to_string();
    }
    if out.is_empty() || out.trim_matches('.').is_empty() {
        "file".into()
    } else {
        out
    }
}

/// The path as the computer's shell reads it back, with a trailing space, like a file dropped
/// on Terminal.app (or Windows Terminal).
pub fn paste_text(path: &Path) -> String {
    let s = path.to_string_lossy();
    if cfg!(windows) {
        if s.chars()
            .any(|c| c.is_whitespace() || "&()^;,=!'+[]{}%`~".contains(c))
        {
            format!("\"{s}\" ")
        } else {
            format!("{s} ")
        }
    } else {
        let mut out = String::with_capacity(s.len() + 1);
        for c in s.chars() {
            if !(c.is_ascii_alphanumeric() || "_-.,:/@+%=".contains(c) || !c.is_ascii()) {
                out.push('\\');
            }
            out.push(c);
        }
        out.push(' ');
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0f6e1c2a-aaaa-bbbb-cccc-123456789abc";

    #[test]
    fn saves_chunks_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let mut up = Uploads::new(dir.path().to_path_buf());
        assert_eq!(
            up.chunk(ID, "Screenshot 1.png", 0, b"ab", false),
            Outcome::More
        );
        let Outcome::Saved(path) = up.chunk(ID, "ignored", 1, b"cd", true) else {
            panic!("not saved")
        };
        assert_eq!(std::fs::read(&path).unwrap(), b"abcd");
        assert_eq!(path.file_name().unwrap(), "Screenshot-1.png");
        assert!(path.starts_with(dir.path().join(ID)));
    }

    #[test]
    #[cfg(unix)]
    fn folders_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("uploads");
        let mut up = Uploads::new(root.clone());
        up.chunk(ID, "a.png", 0, b"x", true);
        for d in [root.clone(), root.join(ID)] {
            let mode = std::fs::metadata(d).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
    }

    #[test]
    fn refuses_gaps_and_unknown_uploads() {
        let dir = tempfile::tempdir().unwrap();
        let mut up = Uploads::new(dir.path().to_path_buf());
        assert!(matches!(
            up.chunk(ID, "a.png", 1, b"x", true),
            Outcome::Failed(_)
        ));
        up.chunk(ID, "a.png", 0, b"x", false);
        assert!(matches!(
            up.chunk(ID, "a.png", 2, b"x", true),
            Outcome::Failed(_)
        ));
        assert!(!dir.path().join(ID).exists());
        assert!(matches!(
            up.chunk("../../etc", "a", 0, b"x", true),
            Outcome::Failed(_)
        ));
    }

    #[test]
    fn names_stay_inside_their_folder() {
        assert_eq!(file_name("../../.ssh/authorized_keys"), "authorized_keys");
        assert_eq!(file_name("C:\\x\\..\\evil.png"), "evil.png");
        assert_eq!(file_name(".."), "file");
        assert_eq!(file_name(""), "file");
        assert_eq!(file_name("my photo (1).jpg"), "my-photo--1-.jpg");
        assert!(file_name(&format!("{}.png", "a".repeat(200))).ends_with(".png"));
    }

    #[test]
    #[cfg(unix)]
    fn quotes_for_the_shell() {
        assert_eq!(paste_text(Path::new("/tmp/a b/c.png")), "/tmp/a\\ b/c.png ");
        assert_eq!(paste_text(Path::new("/tmp/x.png")), "/tmp/x.png ");
    }
}
