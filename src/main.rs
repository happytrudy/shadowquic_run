use std::process::Command;

fn main() {
    println!("Starting shell script via Cargo...");

    // 自动给 start.sh 赋予执行权限
    let _ = Command::new("chmod").args(["+x", "./start.sh"]).status();

    // 调用 bash 来执行 start.sh 脚本
    let status = Command::new("bash")
        .arg("./start.sh")
        .status()
        .expect("Failed to run start.sh");

    std::process::exit(status.code().unwrap_or(1));
}
