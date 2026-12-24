use std::process::ExitCode;

/// Pictures are drawn on this many threads at most: beyond it they wait for memory, not for a core.
const MAX_THREADS: usize = 12;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") => {
            println!(
                "{}",
                serde_json::json!({"name": "jasper-raster", "version": env!("CARGO_PKG_VERSION"), "rasterVersion": jasper_raster::RASTER_VERSION})
            );
            ExitCode::SUCCESS
        }
        Some("serve") => {
            let cores = std::thread::available_parallelism().map_or(4, |n| n.get());
            let threads = args.get(1).and_then(|v| v.parse().ok()).unwrap_or(cores.min(MAX_THREADS));
            match jasper_raster::protocol::serve(threads) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("jasper-raster: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        _ => {
            eprintln!("usage: jasper-raster serve [threads] | --version");
            ExitCode::FAILURE
        }
    }
}
