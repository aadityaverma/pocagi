//! Folder jail for file tools and shell working directories.
//!
//! **This guards against mistakes, not against a hostile user.** A shell
//! session can `cd` anywhere the OS account can, and `run_command` runs
//! arbitrary programs. The jail only keeps the *structured* tools
//! (`read_file`, `write_file`, `list_dir`) and the *starting directory* of
//! shells and commands inside the folders the owner allowed. Do not treat it
//! as a sandbox.
//!
//! Rules: any `..` component is refused outright; the longest existing prefix
//! of the path is canonicalised (so symlinks are followed) and must sit under
//! an allowed root; absolute paths outside every root are refused. There is an
//! unavoidable check-then-use gap (TOCTOU) between resolving and opening.

use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Jail {
    roots: Vec<PathBuf>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum JailError {
    NoRoots,
    ParentDir,
    Outside,
    Io(String),
}

impl std::fmt::Display for JailError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            JailError::NoRoots => write!(f, "no allowed folders configured"),
            JailError::ParentDir => write!(f, "path contains '..'"),
            JailError::Outside => write!(f, "path is outside the allowed folders"),
            JailError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl Jail {
    /// Roots must exist; they are canonicalised once here.
    pub fn new<I: IntoIterator<Item = PathBuf>>(roots: I) -> std::io::Result<Jail> {
        let roots = roots
            .into_iter()
            .map(|r| r.canonicalize())
            .collect::<std::io::Result<Vec<_>>>()?;
        Ok(Jail { roots })
    }

    pub fn roots(&self) -> &[PathBuf] {
        &self.roots
    }

    /// Resolve `p` (relative paths are taken relative to the first root) to a
    /// canonical absolute path inside the jail. The path itself need not exist.
    pub fn resolve(&self, p: &str) -> Result<PathBuf, JailError> {
        let first = self.roots.first().ok_or(JailError::NoRoots)?;
        let path = Path::new(p);
        if path.components().any(|c| matches!(c, Component::ParentDir)) {
            return Err(JailError::ParentDir);
        }
        let full = if path.is_absolute() { path.to_path_buf() } else { first.join(path) };
        // Canonicalise the longest existing ancestor, then re-append the rest
        // (which contains no `..`, so it cannot climb out).
        let mut existing = full.as_path();
        let mut tail: Vec<&std::ffi::OsStr> = Vec::new();
        loop {
            match existing.canonicalize() {
                Ok(c) => {
                    let mut out = c;
                    for part in tail.iter().rev() {
                        out.push(part);
                    }
                    return if self.roots.iter().any(|r| out.starts_with(r)) {
                        Ok(out)
                    } else {
                        Err(JailError::Outside)
                    };
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    // A dangling symlink reports NotFound too; refuse it rather
                    // than let a write create its (possibly outside) target.
                    if std::fs::symlink_metadata(existing).is_ok() {
                        return Err(JailError::Outside);
                    }
                    match (existing.file_name(), existing.parent()) {
                        (Some(name), Some(parent)) => {
                            tail.push(name);
                            existing = parent;
                        }
                        _ => return Err(JailError::Outside),
                    }
                }
                Err(e) => return Err(JailError::Io(e.to_string())),
            }
        }
    }

    /// Resolve a working directory; it must exist and be a directory.
    pub fn resolve_dir(&self, p: Option<&str>) -> Result<PathBuf, JailError> {
        let r = match p {
            Some(p) if !p.is_empty() => self.resolve(p)?,
            _ => self.roots.first().cloned().ok_or(JailError::NoRoots)?,
        };
        if r.is_dir() {
            Ok(r)
        } else {
            Err(JailError::Io(format!("not a directory: {}", r.display())))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jail() -> (tempfile::TempDir, Jail) {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir(d.path().join("sub")).unwrap();
        let j = Jail::new([d.path().to_path_buf()]).unwrap();
        (d, j)
    }

    #[test]
    fn allows_inside_and_nonexistent_inside() {
        let (d, j) = jail();
        assert!(j.resolve("sub").is_ok());
        let p = j.resolve("sub/new/file.txt").unwrap();
        assert!(p.starts_with(d.path().canonicalize().unwrap()));
    }

    #[test]
    fn refuses_dotdot() {
        let (_d, j) = jail();
        assert_eq!(j.resolve("../x"), Err(JailError::ParentDir));
        assert_eq!(j.resolve("sub/../../x"), Err(JailError::ParentDir));
    }

    #[test]
    fn refuses_absolute_outside() {
        let (_d, j) = jail();
        let other = tempfile::tempdir().unwrap();
        assert_eq!(j.resolve(other.path().to_str().unwrap()), Err(JailError::Outside));
        assert_eq!(j.resolve("/"), Err(JailError::Outside));
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_out() {
        let (d, j) = jail();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret"), "x").unwrap();
        std::os::unix::fs::symlink(outside.path(), d.path().join("link")).unwrap();
        assert_eq!(j.resolve("link"), Err(JailError::Outside));
        assert_eq!(j.resolve("link/secret"), Err(JailError::Outside));
        assert_eq!(j.resolve("link/newfile"), Err(JailError::Outside));
        // dangling symlink pointing outside
        std::os::unix::fs::symlink(outside.path().join("nope"), d.path().join("dangle")).unwrap();
        assert_eq!(j.resolve("dangle"), Err(JailError::Outside));
    }

    #[cfg(unix)]
    #[test]
    fn allows_symlink_staying_inside() {
        let (d, j) = jail();
        std::os::unix::fs::symlink(d.path().join("sub"), d.path().join("ok")).unwrap();
        assert!(j.resolve("ok").is_ok());
    }
}
