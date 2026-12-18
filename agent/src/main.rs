// clipdrop-agent: the "thing on your computer" for pi-clipdrop, one binary.
//
//   clipdrop-agent run                    serve loopback + keep tunnels up (default)
//   clipdrop-agent add <user@host>        register a server to tunnel to
//   clipdrop-agent remove <user@host>     forget it
//   clipdrop-agent selftest               can this box see a clipboard image right now?
//   clipdrop-agent install | uninstall    start at login (schtasks / launchd)
//
// Protocol on 127.0.0.1:7798 (one request per connection, then binary body):
//   PING -> "OK 0\n"; PNG/FILE <path> -> "OK <len>\n<bytes>" or "ERR <reason>".
// The remote pi reaches this through the agent's own `ssh -N -R 7799:127.0.0.1:7798`
// tunnels, so no sshd config or ssh_config edits are needed anywhere.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::{fs, thread, time};

const DEFAULT_LISTEN: &str = "127.0.0.1:7798";
const DEFAULT_REMOTE: &str = "7799";
const MAX_FILE: u64 = 100 * 1024 * 1024;

fn home() -> PathBuf {
    dirs_os(std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")))
}
fn dirs_os(v: Option<std::ffi::OsString>) -> PathBuf {
    v.map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}
fn cfg_path() -> PathBuf {
    home().join(".pi-clipdrop")
}
fn targets_path() -> PathBuf {
    cfg_path().join("tunnels.txt")
}

fn load_targets() -> Vec<String> {
    fs::read_to_string(targets_path())
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(str::to_string)
        .collect()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let sub = args.get(1).map(String::as_str).unwrap_or("run");
    match sub {
        "add" if args.len() == 3 => {
            let t = &args[2];
            let mut list = load_targets();
            if !list.iter().any(|x| x == t) {
                list.push(t.clone());
                fs::create_dir_all(cfg_path()).unwrap();
                fs::write(targets_path(), list.join("\n") + "\n").unwrap();
            }
            println!("tunnel target added: {t} (a running `clipdrop-agent run` picks it up on its next start)");
        }
        "remove" if args.len() == 3 => {
            let list: Vec<String> = load_targets().into_iter().filter(|x| x != &args[2]).collect();
            let _ = fs::write(targets_path(), if list.is_empty() { String::new() } else { list.join("\n") + "\n" });
            println!("removed: {}", args[2]);
        }
        "selftest" => match clipboard_png() {
            Ok(b) => println!("clipboard image OK, {} PNG bytes", b.len()),
            Err(e) => println!("clipboard image: {e}"),
        },
        "install" => install(),
        "uninstall" => uninstall(),
        _ => run(),
    }
}

fn env_or(key: &str, fallback: &str) -> String {
    std::env::var(key).unwrap_or_else(|_| fallback.to_string())
}

fn run() {
    let listen = env_or("CLIPDROP_LISTEN", DEFAULT_LISTEN);
    let remote = env_or("CLIPDROP_REMOTE_PORT", DEFAULT_REMOTE);
    eprintln!("clipdrop-agent: serving {listen}, tunneling 127.0.0.1:{remote} in");

    // One supervisor thread per configured server: respawn ssh -R if it dies.
    for target in load_targets() {
        let remote = remote.clone();
        let listen = listen.clone();
        thread::spawn(move || loop {
            match Command::new("ssh")
                .args([
                    "-N",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ExitOnForwardFailure=yes",
                    "-o",
                    "ServerAliveInterval=30",
                    "-o",
                    "StrictHostKeyChecking=accept-new",
                    "-R",
                ])
                .arg(format!("127.0.0.1:{remote}:127.0.0.1:{}", listen.rsplit(':').next().unwrap_or("7798")))
                .arg(target.as_str())
                .stderr(Stdio::null())
                .spawn()
            {
                Ok(mut child) => {
                    let _ = child.wait();
                    eprintln!("clipdrop-agent: tunnel to {target} dropped, retry in 5s");
                }
                Err(e) => eprintln!("clipdrop-agent: cannot spawn ssh for {target}: {e} (retry in 30s)"),
            }
            thread::sleep(time::Duration::from_secs(5));
        });
    }

    let l = match TcpListener::bind(&listen) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("clipdrop-agent: cannot listen on {listen}: {e} — already running?");
            std::process::exit(1);
        }
    };
    for conn in l.incoming() {
        if let Ok(sock) = conn {
            thread::spawn(|| handle(sock));
        }
    }
}

fn handle(mut sock: TcpStream) {
    let mut reader = BufReader::new(sock.try_clone().unwrap());
    let mut line = String::new();
    if reader.read_line(&mut line).unwrap_or(0) == 0 {
        return;
    }
    let cmd = line.trim().to_string();
    let mut out = Vec::new();
    if cmd == "PING" {
        out.extend(b"OK 0\n");
    } else if cmd == "PNG" {
        match clipboard_png() {
            Ok(b) => write_payload(&mut out, &b),
            Err(e) => out.extend(format!("ERR {e}\n").as_bytes()),
        }
    } else if let Some(path) = cmd.strip_prefix("FILE ") {
        let path = path.trim().trim_matches('"').trim_matches('\'');
        match fs::metadata(path) {
            Ok(md) if !md.is_file() => out.extend(format!("ERR not a file: {path}\n").as_bytes()),
            Ok(md) if md.len() > MAX_FILE => out.extend(b"ERR too large\n"),
            Ok(_) => match fs::read(path) {
                Ok(b) => write_payload(&mut out, &b),
                Err(e) => out.extend(format!("ERR read failed: {e}\n").as_bytes()),
            },
            Err(_) => out.extend(format!("ERR not found: {path}\n").as_bytes()),
        }
    } else if cmd == "WHO" {
        write_payload(&mut out, who().as_bytes());
    } else {
        out.extend(b"ERR unknown command\n");
    }
    let _ = sock.write_all(&out);
    let _ = sock.flush();
}

/// Which machine is this agent (and therefore the tunnel) actually serving?
fn who() -> String {
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| {
            Command::new("hostname")
                .output()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .unwrap_or_else(|_| "unknown-host".into())
        });
    let user = std::env::var("USERNAME").or_else(|_| std::env::var("USER")).unwrap_or_else(|_| "?".into());
    format!("{user}@{host}")
}

fn write_payload(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend(format!("OK {}\n", bytes.len()).as_bytes());
    out.extend(bytes);
}

/// RGBA8 from the system clipboard encoded as PNG.
fn clipboard_png() -> Result<Vec<u8>, String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("clipboard unavailable: {e}"))?;
    let img = cb.get_image().map_err(|_| "no image in clipboard")?;
    let mut buf = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut buf, img.width as u32, img.height as u32);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut w = enc.write_header().map_err(|e| e.to_string())?;
        w.write_image_data(&img.bytes).map_err(|e| e.to_string())?;
    }
    Ok(buf)
}

/// Register the agent to start at login, using the platform's own mechanism.
fn install() {
    let exe = std::env::current_exe().expect("cannot locate this binary");
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = &exe;
    #[cfg(windows)]
    {
        let ok = Command::new("schtasks")
            .args(["/create", "/f", "/tn", "pi-clipdrop", "/sc", "onlogon", "/tr", &format!("\"{}\" run", exe.display())])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if ok {
            println!("installed: schtasks pi-clipdrop (runs at logon), starting now…");
            let _ = Command::new("schtasks").args(["/run", "/tn", "pi-clipdrop"]).status();
        } else {
            // Creating logon tasks needs elevation; the per-user Run key does not.
            let status = Command::new("reg")
                .args([
                    "add",
                    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
                    "/v",
                    "pi-clipdrop",
                    "/t",
                    "REG_SZ",
                    "/d",
                    &format!("\"{}\" run", exe.display()),
                    "/f",
                ])
                .stdout(Stdio::null())
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            println!("{}", if status { "installed: HKCU Run key (starts at logon), launching now…" } else { "install failed (schtasks denied and reg add failed)" });
            if status {
                let _ = Command::new("cmd")
                    .args(["/c", "start", "/min", "\"clipdrop\"", &format!("\"{}\" run", exe.display())])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let dir = dirs_os(std::env::var_os("HOME")).join("Library/LaunchAgents");
        fs::create_dir_all(&dir).unwrap();
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.pi.clipdrop-agent</string>
  <key>ProgramArguments</key><array><string>{}</string><string>run</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>"#,
            exe.display()
        );
        let path = dir.join("dev.pi.clipdrop-agent.plist");
        fs::write(&path, plist).unwrap();
        let _ = Command::new("launchctl").args(["load", path.to_str().unwrap()]).status();
        println!("installed: {path:?} loaded via launchd");
    }
    #[cfg(target_os = "linux")]
    println!("linux: run `clipdrop-agent run` yourself (or wrap it in a systemd user unit)");
}

fn uninstall() {
    #[cfg(windows)]
    {
        let _ = Command::new("schtasks").args(["/delete", "/f", "/tn", "pi-clipdrop"]).stdout(Stdio::null()).status();
        let _ = Command::new("reg").args(["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "pi-clipdrop", "/f"]).stdout(Stdio::null()).status();
        println!("removed scheduled task / run key");
    }
    #[cfg(target_os = "macos")]
    {
        let path = dirs_os(std::env::var_os("HOME")).join("Library/LaunchAgents/dev.pi.clipdrop-agent.plist");
        let _ = Command::new("launchctl").args(["unload", path.to_str().unwrap()]).status();
        let _ = fs::remove_file(&path);
        println!("removed launchagent");
    }
    #[cfg(target_os = "linux")]
    println!("linux: nothing registered");
}
