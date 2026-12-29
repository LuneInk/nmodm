//! Inert Windows process fixture. Compiled into a private test directory only.
//! It doesn't open a config, launch a game, or load a plugin.
use std::{
    env, fs,
    io::Write,
    process, thread,
    time::{Duration, Instant},
};

fn main() {
    let exe = env::current_exe().unwrap();
    let dir = exe.parent().unwrap();
    if !dir.join("nmodm-fixture").is_file() {
        process::exit(2)
    }
    assert_eq!(env::var("NO_COLOR").as_deref(), Ok("1"));
    for key in [
        "YAFSML_CONFIG",
        "YAFSML_HEAP_MAPPING_FILE",
        "YAFSML_HEAP_MAPPING_NAME",
    ] {
        assert!(env::var_os(key).is_none());
    }
    let mut received = vec![env::current_dir().unwrap().to_str().unwrap().to_owned()];
    received.extend(env::args().skip(1));
    let target = dir.join("output.tmp");
    fs::write(&target, received.join("\0")).unwrap();
    fs::rename(target, dir.join("observed")).unwrap();
    println!("\x1b[32mprobe stdout 正常\x1b[0m");
    eprintln!("probe stderr");
    std::io::stdout().flush().unwrap();
    let began = Instant::now();
    while !dir.join("release").is_file() {
        if began.elapsed() > Duration::from_secs(10) {
            process::exit(111)
        }
        thread::sleep(Duration::from_millis(10));
    }
    if dir.join("fail").is_file() {
        process::exit(21)
    }
}
