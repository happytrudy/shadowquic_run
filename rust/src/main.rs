use std::env;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus};

#[cfg(target_os = "linux")]
use std::os::fd::{AsRawFd, FromRawFd};
#[cfg(target_os = "linux")]
use std::os::raw::{c_char, c_int, c_uint};

const RELEASE_VERSION: &str = "v0.3.3";
const DOWNLOAD_BASE_URL: &str = "https://github.com/spongebob888/shadowquic/releases/download";

#[cfg(target_os = "linux")]
extern "C" {
    fn memfd_create(name: *const c_char, flags: c_uint) -> c_int;
    fn fchmod(fd: c_int, mode: c_uint) -> c_int;
}

fn fail(message: impl AsRef<str>) -> ! {
    eprintln!("[ERROR] {}", message.as_ref());
    std::process::exit(1);
}

fn release_asset() -> &'static str {
    let asset = match (env::consts::OS, env::consts::ARCH) {
        ("linux", "x86_64") => "x86_64-linux",
        ("linux", "x86") => "i686-linux",
        ("linux", "aarch64") => "aarch64-linux",
        ("linux", "arm") => "armv7-linux",
        ("linux", "riscv64") => "riscv64gc-linux",
        ("macos", "x86_64") => "x86_64-darwin",
        ("macos", "aarch64") => "aarch64-darwin",
        ("windows", "x86_64") => "x86_64-windows.exe",
        ("windows", "x86") => "i686-windows.exe",
        ("windows", "aarch64") => "aarch64-windows.exe",
        _ => fail(format!(
            "unsupported platform/architecture: {}/{}",
            env::consts::OS,
            env::consts::ARCH
        )),
    };
    println!(
        "[INFO] Platform: {}, architecture: {}, release asset: {}",
        env::consts::OS,
        env::consts::ARCH,
        asset
    );
    asset
}

fn default_root() -> PathBuf {
    let current = env::current_dir().unwrap_or_else(|error| fail(error.to_string()));
    if current.join("sq.yaml").is_file() {
        current
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
    }
}

fn parse_args(root: &Path) -> (PathBuf, Option<PathBuf>, bool, bool, String) {
    let mut config = root.join("sq.yaml");
    let mut binary = None;
    let mut force_download = false;
    let mut no_download = false;
    let mut binary_url = String::new();
    let args: Vec<String> = env::args().skip(1).collect();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--config" => {
                index += 1;
                config = PathBuf::from(
                    args.get(index)
                        .unwrap_or_else(|| fail("--config needs a path")),
                );
            }
            "--binary" => {
                index += 1;
                binary = Some(PathBuf::from(
                    args.get(index)
                        .unwrap_or_else(|| fail("--binary needs a path")),
                ));
            }
            "--binary-url" => {
                index += 1;
                binary_url = args
                    .get(index)
                    .unwrap_or_else(|| fail("--binary-url needs a URL"))
                    .clone();
            }
            "--force-download" => force_download = true,
            "--no-download" => no_download = true,
            "--help" | "-h" => {
                println!(
                    "Usage: shadowquic-run [--config PATH] [--binary PATH] [--binary-url URL]"
                );
                println!("                     [--force-download] [--no-download]");
                std::process::exit(0);
            }
            option => fail(format!("unknown option: {option}")),
        }
        index += 1;
    }
    if !config.is_absolute() {
        config = root.join(config);
    }
    if let Some(path) = binary.as_mut() {
        if !path.is_absolute() {
            *path = root.join(&*path);
        }
    }
    (config, binary, force_download, no_download, binary_url)
}

#[cfg(target_os = "linux")]
fn open_memfd(name: &str, data: &[u8], mode: u32) -> Result<File, String> {
    let mut name_bytes = name.as_bytes().to_vec();
    name_bytes.push(0);
    let fd = unsafe { memfd_create(name_bytes.as_ptr() as *const c_char, 0) };
    if fd < 0 {
        return Err(format!(
            "memfd_create failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    let mut file = unsafe { File::from_raw_fd(fd) };
    if let Err(error) = file.write_all(data) {
        return Err(format!("writing {name} to memory failed: {error}"));
    }
    if unsafe { fchmod(file.as_raw_fd(), mode) } != 0 {
        return Err(format!(
            "fchmod failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(file)
}

#[cfg(not(target_os = "linux"))]
fn open_memfd(_name: &str, _data: &[u8], _mode: u32) -> Result<File, String> {
    Err("in-memory execution requires Linux memfd_create".to_owned())
}

fn load_binary(
    asset: &str,
    source: Option<&Path>,
    force_download: bool,
    no_download: bool,
    binary_url: &str,
) -> File {
    let data = if let Some(path) = source.filter(|path| path.is_file() && !force_download) {
        println!(
            "[INFO] Loading existing ShadowQUIC binary into memory: {}",
            path.display()
        );
        fs::read(path).unwrap_or_else(|error| fail(format!("failed to read binary: {error}")))
    } else {
        if no_download && !force_download {
            fail(format!(
                "ShadowQUIC binary not found: {}",
                source
                    .map(|path| path.display().to_string())
                    .unwrap_or_else(|| "release download".to_owned())
            ));
        }
        let url = if binary_url.is_empty() {
            format!(
                "{}/{}/shadowquic-{}",
                DOWNLOAD_BASE_URL, RELEASE_VERSION, asset
            )
        } else {
            binary_url.to_owned()
        };
        println!("[INFO] Downloading ShadowQUIC into memory from {url}");
        let output = Command::new("curl")
            .args([
                "--fail",
                "--location",
                "--silent",
                "--show-error",
                "--connect-timeout",
                "30",
                "--max-time",
                "300",
            ])
            .arg(&url)
            .output()
            .unwrap_or_else(|error| fail(format!("failed to start curl: {error}")));
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr);
            fail(format!("download failed: {}{detail}", output.status));
        }
        output.stdout
    };
    open_memfd("shadowquic", &data, 0o755).unwrap_or_else(|error| fail(error))
}

fn run_shadowquic(binary: &File, config: &File) -> ExitStatus {
    let binary_path = format!("/proc/self/fd/{}", binary.as_raw_fd());
    let config_path = format!("/proc/self/fd/{}", config.as_raw_fd());
    println!("[INFO] Starting ShadowQUIC server from memory");
    Command::new(binary_path)
        .args(["-c"])
        .arg(config_path)
        .status()
        .unwrap_or_else(|error| fail(format!("failed to start ShadowQUIC: {error}")))
}

fn main() {
    let root = default_root();
    let (config_path, binary_path, force_download, no_download, binary_url) = parse_args(&root);
    if !config_path.is_file() {
        fail(format!(
            "ShadowQUIC config not found: {}",
            config_path.display()
        ));
    }
    let asset = release_asset();
    let binary = load_binary(
        asset,
        binary_path.as_deref(),
        force_download,
        no_download,
        &binary_url,
    );
    let config_data = fs::read(&config_path)
        .unwrap_or_else(|error| fail(format!("failed to read config: {error}")));
    let config =
        open_memfd("shadowquic-config", &config_data, 0o400).unwrap_or_else(|error| fail(error));
    let status = run_shadowquic(&binary, &config);
    let code = status.code().unwrap_or(1);
    println!("[INFO] ShadowQUIC exited with code={code}");
    std::process::exit(code);
}
