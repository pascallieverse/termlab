//! The picture behind the terminals (Settings › Terminal).
//!
//! The app keeps its own copy in Termlab's data folder, so the picture stays when the
//! original is moved or deleted, and macOS doesn't ask for access to its folder again. How it
//! shows (visibility, size) is a preference of the window, see `src/prefs.ts`.

use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use tauri::State;
use tauri::ipc::Response;

use crate::AppState;

const FILE: &str = "background-image";
const MAX_BYTES: u64 = 30 * 1024 * 1024;

/// The picture's bytes; empty when there is none.
#[tauri::command]
pub async fn background_image(state: State<'_, AppState>) -> Result<Response, String> {
    let dir = state.data_dir.clone();
    blocking(move || read(&dir)).await.map(Response::new)
}

/// Makes a copy of the file at `path` the picture, and returns its bytes.
#[tauri::command]
pub async fn set_background_image(
    state: State<'_, AppState>,
    path: PathBuf,
) -> Result<Response, String> {
    let dir = state.data_dir.clone();
    blocking(move || set(&dir, &path)).await.map(Response::new)
}

#[tauri::command]
pub async fn remove_background_image(state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.data_dir.clone();
    blocking(move || remove(&dir)).await
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

fn read(dir: &Path) -> Result<Vec<u8>, String> {
    match std::fs::read(dir.join(FILE)) {
        Ok(bytes) => Ok(bytes),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("Couldn't read the background image: {e}")),
    }
}

fn set(dir: &Path, path: &Path) -> Result<Vec<u8>, String> {
    let unreadable = |e: std::io::Error| format!("Couldn't read that image: {e}");
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .and_then(|f| f.take(MAX_BYTES + 1).read_to_end(&mut bytes))
        .map_err(unreadable)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("That image is larger than 30 MB. Choose a smaller one.".into());
    }
    if !is_supported(&bytes) {
        return Err("That file isn't a PNG, JPEG, WebP or GIF image.".into());
    }
    // Written alongside, then swapped in: a failed save leaves the previous picture.
    let save = || -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let mut temp = tempfile::NamedTempFile::new_in(dir)?;
        temp.write_all(&bytes)?;
        temp.as_file().sync_all()?;
        temp.persist(dir.join(FILE))?;
        Ok(())
    };
    save().map_err(|e| format!("Couldn't save the background image: {e}"))?;
    Ok(bytes)
}

fn remove(dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(dir.join(FILE)) {
        Err(e) if e.kind() != ErrorKind::NotFound => {
            Err(format!("Couldn't remove the background image: {e}"))
        }
        _ => Ok(()),
    }
}

/// Formats every platform's web view can draw, told by their first bytes, not their name.
fn is_supported(bytes: &[u8]) -> bool {
    bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        || bytes.starts_with(b"\xff\xd8\xff")
        || bytes.starts_with(b"GIF8")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";

    #[test]
    fn keeps_its_own_copy_until_removed() {
        let (data, pictures) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let source = pictures.path().join("picture.png");
        assert!(read(data.path()).unwrap().is_empty());
        std::fs::write(&source, PNG).unwrap();
        assert_eq!(set(data.path(), &source).unwrap(), PNG);
        std::fs::remove_file(&source).unwrap();
        assert_eq!(read(data.path()).unwrap(), PNG);
        // No temp files are left behind.
        assert_eq!(std::fs::read_dir(data.path()).unwrap().count(), 1);
        remove(data.path()).unwrap();
        assert!(read(data.path()).unwrap().is_empty());
        remove(data.path()).unwrap();
    }

    #[test]
    fn a_file_it_cant_use_leaves_the_previous_picture() {
        let (data, pictures) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let source = pictures.path().join("picture.png");
        std::fs::write(&source, PNG).unwrap();
        set(data.path(), &source).unwrap();

        std::fs::write(&source, "not a picture").unwrap();
        assert!(set(data.path(), &source).is_err());
        let mut large = PNG.to_vec();
        large.resize(MAX_BYTES as usize + 1, 0);
        std::fs::write(&source, large).unwrap();
        assert!(set(data.path(), &source).unwrap_err().contains("30 MB"));
        assert!(set(data.path(), &pictures.path().join("missing.png")).is_err());
        assert!(set(data.path(), pictures.path()).is_err());

        assert_eq!(read(data.path()).unwrap(), PNG);
    }

    #[test]
    fn knows_images_by_their_content() {
        assert!(is_supported(b"\xff\xd8\xff\xe0"));
        assert!(is_supported(b"GIF89a"));
        assert!(is_supported(b"RIFF\0\0\0\0WEBPVP8 "));
        assert!(!is_supported(b"RIFF\0\0\0\0WAVEfmt "));
        assert!(!is_supported(
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"
        ));
        assert!(!is_supported(b""));
    }
}
