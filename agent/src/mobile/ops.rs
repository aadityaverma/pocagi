//! The only things a command on the phone can be. Each touches files through
//! [`resolve`], so nothing outside the sandbox is reachable; none starts a
//! program.

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use crate::jail::Jail;
use crate::policy::hex_encode;
use crate::proto::CommandOutput;

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_OUTPUT: usize = 64 * 1024;

pub const HELP: &str = "help              this list
ls [path]         list a folder
cat <path>        print a file
sha256 <path>     hash a file
write <path> <text>  create or replace a file
mkdir <path>      make a folder
rm <path>         delete a file or an empty folder
Paths are inside the sandbox folder and cannot contain spaces.";

enum Fail {
    Stopped,
    TimedOut,
    Error(String),
}

impl<E: std::fmt::Display> From<E> for Fail {
    fn from(e: E) -> Fail {
        Fail::Error(e.to_string())
    }
}

/// `path` (relative to `cwd`) as a real path in the sandbox. `..`, anything
/// outside, and any symlink on the way are refused.
fn resolve(jail: &Jail, cwd: &Path, path: &str) -> Result<PathBuf, Fail> {
    let root = jail.roots().first().ok_or("no sandbox")?;
    let joined = cwd.join(path);
    let joined = joined.to_str().ok_or("path is not text")?;
    jail.resolve(joined)?;
    let inside = Path::new(joined).strip_prefix(root).map_err(|_| "path is outside the sandbox")?;
    let mut out = root.clone();
    for part in inside.components() {
        match part {
            Component::Normal(p) => out.push(p),
            Component::CurDir => continue,
            _ => return Err("path is outside the sandbox".into()),
        }
        if std::fs::symlink_metadata(&out).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err("symlinks are not followed".into());
        }
    }
    Ok(out)
}

/// A regular file, opened without following a link. Checked first: opening a
/// pipe would block.
fn open_file(path: &Path, options: &mut OpenOptions) -> Result<std::fs::File, Fail> {
    if std::fs::symlink_metadata(path).is_ok_and(|m| !m.is_file()) {
        return Err("not a file".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    Ok(options.open(path)?)
}

struct Run<'a> {
    jail: &'a Jail,
    cwd: &'a Path,
    stop: &'a dyn Fn() -> bool,
    deadline: Instant,
    out: String,
    truncated: bool,
}

impl Run<'_> {
    /// Asked between steps, so the kill switch ends a long command.
    fn check(&self) -> Result<(), Fail> {
        if (self.stop)() {
            Err(Fail::Stopped)
        } else if Instant::now() >= self.deadline {
            Err(Fail::TimedOut)
        } else {
            Ok(())
        }
    }

    fn print(&mut self, text: &str) {
        let mut n = text.len().min(MAX_OUTPUT - self.out.len());
        while !text.is_char_boundary(n) {
            n -= 1;
        }
        self.truncated |= n < text.len();
        self.out.push_str(&text[..n]);
    }

    fn command(&mut self, line: &str) -> Result<(), Fail> {
        let line = line.trim_start();
        let (verb, rest) = line.split_once(' ').unwrap_or((line, ""));
        // `write` keeps the rest of the line as it is; the others take one path.
        let (path, text) = match verb {
            "write" => rest.split_once(' ').unwrap_or((rest, "")),
            _ => (rest.trim(), ""),
        };
        let needs_path = || if path.is_empty() { Err(Fail::Error(format!("{verb} needs a path"))) } else { Ok(()) };
        if verb != "write" && path.contains(' ') {
            return Err("one path at a time".into());
        }
        let target = || {
            needs_path()?;
            resolve(self.jail, self.cwd, path)
        };
        match verb {
            "help" => self.print(HELP),
            "ls" => {
                let dir = resolve(self.jail, self.cwd, path)?;
                let mut names = Vec::new();
                for entry in std::fs::read_dir(dir)? {
                    self.check()?;
                    let entry = entry?;
                    let kind = entry.file_type()?;
                    let mark = if kind.is_dir() { "/" } else if kind.is_symlink() { "@" } else { "" };
                    names.push(format!("{}{mark}\n", entry.file_name().to_string_lossy()));
                }
                names.sort();
                names.iter().for_each(|n| self.print(n));
            }
            "cat" => {
                let file = open_file(&target()?, OpenOptions::new().read(true))?;
                let mut bytes = Vec::new();
                file.take(MAX_OUTPUT as u64 + 1).read_to_end(&mut bytes)?;
                self.truncated |= bytes.len() > MAX_OUTPUT;
                bytes.truncate(MAX_OUTPUT);
                self.print(&String::from_utf8_lossy(&bytes));
            }
            "sha256" => {
                let mut file = open_file(&target()?, OpenOptions::new().read(true))?;
                let mut hash = Sha256::new();
                let mut chunk = vec![0; 64 * 1024];
                loop {
                    self.check()?;
                    match file.read(&mut chunk)? {
                        0 => break,
                        n => hash.update(&chunk[..n]),
                    }
                }
                self.print(&format!("{}  {path}\n", hex_encode(&hash.finalize())));
            }
            "write" => {
                let file = target()?;
                open_file(&file, OpenOptions::new().write(true).create(true).truncate(true))?.write_all(text.as_bytes())?;
            }
            "mkdir" => std::fs::create_dir(target()?)?,
            "rm" => {
                let victim = target()?;
                if Some(&victim) == self.jail.roots().first() {
                    return Err("the sandbox folder itself stays".into());
                }
                if std::fs::symlink_metadata(&victim)?.is_dir() {
                    std::fs::remove_dir(victim)?;
                } else {
                    std::fs::remove_file(victim)?;
                }
            }
            _ => return Err(format!("no such command: {verb} (try help). There is no shell on the phone").into()),
        }
        Ok(())
    }
}

/// Run one approved command in `cwd`, a folder the jail already resolved.
pub fn run(jail: &Jail, cwd: &Path, line: &str, stop: &dyn Fn() -> bool) -> CommandOutput {
    let start = Instant::now();
    let mut run = Run { jail, cwd, stop, deadline: start + TIMEOUT, out: String::new(), truncated: false };
    let result = run.check().and_then(|()| run.command(line));
    let (exit_code, timed_out) = match result {
        Ok(()) => (Some(0), false),
        Err(Fail::TimedOut) => (None, true),
        Err(Fail::Stopped) => {
            run.print("stopped");
            (None, false)
        }
        Err(Fail::Error(e)) => {
            run.print(&e);
            (Some(1), false)
        }
    };
    CommandOutput {
        exit_code,
        timed_out,
        truncated: run.truncated,
        output: run.out,
        duration_ms: start.elapsed().as_millis() as u64,
    }
}
