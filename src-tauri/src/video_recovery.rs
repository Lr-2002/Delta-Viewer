use crate::error::{AppError, AppResult};
use crate::model::ProgressPayload;
use crate::source;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::Instant;
use tauri::{AppHandle, Manager};

const SCRIPT_RELATIVE_PATH: &str = "recover-damaged-videos/scripts/recover_videos.py";
const RECOVERY_EXECUTABLE: &str = "dohc-video-recovery";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryEnvironment {
    pub available: bool,
    pub portable: bool,
    pub ffmpeg_available: bool,
    pub black_padding_available: bool,
    pub message: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryResult {
    pub summary: String,
    pub report_path: Option<String>,
    pub output_directory: String,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryRequest {
    pub input: String,
    pub expected_frames: Option<u64>,
    pub fallback_fps: Option<String>,
}

struct RecoveryRunner {
    program: PathBuf,
    prefix_args: Vec<String>,
    portable: bool,
}

fn script_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .resource_dir()
        .ok()
        .map(|root| root.join(SCRIPT_RELATIVE_PATH))
        .filter(|path| path.is_file())
        .or_else(|| {
            Some(PathBuf::from(env!("CARGO_MANIFEST_DIR")))
                .map(|root| root.join("resources").join(SCRIPT_RELATIVE_PATH))
                .filter(|path| path.is_file())
        })
}

fn resource_binary(app: &AppHandle, file_name: &str) -> Option<PathBuf> {
    app.path()
        .resource_dir()
        .ok()
        .map(|root| root.join("bin").join(file_name))
        .filter(|path| path.is_file())
}

fn command_output(program: &str, args: &[&str]) -> Option<String> {
    Command::new(program)
        .args(args)
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn python_runner() -> Option<RecoveryRunner> {
    let candidates: Vec<(&str, &[&str])> = if cfg!(windows) {
        vec![("py", &["-3"]), ("python", &[]), ("python3", &[])]
    } else {
        vec![("python3", &[]), ("python", &[])]
    };
    for (program, prefix_args) in candidates {
        let mut command = Command::new(program);
        command.args(prefix_args).arg("--version");
        let Ok(output) = command.output() else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        let Some((major, minor)) = text.split_whitespace().nth(1).and_then(|value| {
            let mut parts = value.split('.');
            Some((
                parts.next()?.parse::<u32>().ok()?,
                parts.next()?.parse::<u32>().ok()?,
            ))
        }) else {
            continue;
        };
        if major > 3 || (major == 3 && minor >= 11) {
            return Some(RecoveryRunner {
                program: PathBuf::from(program),
                prefix_args: prefix_args
                    .iter()
                    .map(|value| (*value).to_owned())
                    .collect(),
                portable: false,
            });
        }
    }
    None
}

fn runner(app: &AppHandle) -> Option<RecoveryRunner> {
    let name = if cfg!(windows) {
        format!("{RECOVERY_EXECUTABLE}.exe")
    } else {
        RECOVERY_EXECUTABLE.to_owned()
    };
    resource_binary(app, &name)
        .map(|program| RecoveryRunner {
            program,
            prefix_args: Vec::new(),
            portable: true,
        })
        .or_else(|| cfg!(debug_assertions).then(python_runner).flatten())
}

fn ffmpeg_path(app: &AppHandle) -> Option<PathBuf> {
    let name = if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };
    resource_binary(app, name).or_else(|| {
        cfg!(debug_assertions)
            .then(|| {
                let output = if cfg!(windows) {
                    command_output("where", &[name])
                } else {
                    Command::new("sh")
                        .args(["-c", "command -v ffmpeg"])
                        .output()
                        .ok()
                        .filter(|result| result.status.success())
                        .map(|result| String::from_utf8_lossy(&result.stdout).trim().to_owned())
                }?;
                output.lines().next().map(PathBuf::from)
            })
            .flatten()
    })
}

fn encoder_available(ffmpeg: &Path, encoder: &str) -> bool {
    Command::new(ffmpeg)
        .args(["-hide_banner", "-encoders"])
        .output()
        .ok()
        .is_some_and(|output| {
            let listing = format!(
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            listing.lines().any(|line| {
                let mut fields = line.split_whitespace();
                fields.next().is_some_and(|flags| flags.len() == 6)
                    && fields.next() == Some(encoder)
            })
        })
}

pub fn environment(app: &AppHandle) -> RecoveryEnvironment {
    let runner_available = runner(app).is_some();
    let portable = runner(app).is_some_and(|value| value.portable);
    let ffmpeg = ffmpeg_path(app);
    let ffmpeg_available = ffmpeg.as_ref().is_some_and(|path| path.is_file());
    let black_padding_available = ffmpeg
        .as_deref()
        .is_some_and(|path| encoder_available(path, "libx264"));
    let available = runner_available && ffmpeg_available;
    let message = if !portable {
        if available {
            "当前开发环境可使用恢复功能；正式安装包会内置恢复组件和 FFmpeg。".into()
        } else if ffmpeg_available {
            "开发环境缺少 Python 3.11 或更高版本。安装包会内置恢复组件。".into()
        } else {
            "当前环境缺少恢复组件或 FFmpeg。请使用完整安装包或检查开发环境。".into()
        }
    } else if !portable && !runner_available {
        "恢复组件未随当前安装包提供，请重新安装 Manager。".into()
    } else if !ffmpeg_available {
        "当前安装包缺少 FFmpeg 运行组件，请重新安装 Manager。".into()
    } else {
        "可在本机恢复视频。原视频只读，恢复副本和 CSV 报告保存在所选目录下的“视频恢复结果”中。"
            .into()
    };
    RecoveryEnvironment {
        available,
        portable,
        ffmpeg_available,
        black_padding_available,
        message,
    }
}

fn emit(
    app: &AppHandle,
    operation_id: u64,
    phase: &str,
    current: u64,
    total: u64,
    path: &str,
    started: &Instant,
) {
    source::emit_progress_for_operation(
        Some(app),
        operation_id,
        ProgressPayload {
            task: "video-recovery".into(),
            phase: phase.into(),
            current,
            total,
            bytes_done: current,
            total_bytes: total,
            current_path: path.into(),
            elapsed_ms: started.elapsed().as_millis(),
        },
    );
}

fn stop_process_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill.exe")
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(unix)]
    {
        let process_group = -(child.id() as i32);
        unsafe {
            libc::kill(process_group, libc::SIGTERM);
        }
        thread::sleep(std::time::Duration::from_millis(200));
        unsafe {
            libc::kill(process_group, libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn process_path(input: &Path, detail: &str) -> String {
    let relative = detail
        .strip_prefix("正在检查 ")
        .or_else(|| detail.split_once(" · ").map(|(path, _)| path));
    match relative {
        Some(value) if input.is_dir() => input.join(value).to_string_lossy().into_owned(),
        Some(_) => input.to_string_lossy().into_owned(),
        None => input.to_string_lossy().into_owned(),
    }
}

pub fn run(
    app: &AppHandle,
    request: RecoveryRequest,
    operation_id: u64,
    cancelled: Arc<AtomicBool>,
) -> AppResult<RecoveryResult> {
    let environment = environment(app);
    if !environment.available {
        return Err(AppError::Message(environment.message));
    }
    let input = PathBuf::from(&request.input);
    if !input.is_file() && !input.is_dir() {
        return Err(AppError::MissingPath(request.input));
    }
    if request
        .expected_frames
        .is_some_and(|frames| frames == 0 || frames > 2_000_000)
    {
        return Err(AppError::Message(
            "原始帧数必须在 1 到 2,000,000 之间。".into(),
        ));
    }
    if request.expected_frames.is_some() && input.is_dir() {
        return Err(AppError::Message("原始帧数只适用于单个视频文件。".into()));
    }
    if request.fallback_fps.as_deref().is_some_and(|fps| {
        fps.parse::<f64>().map_or(true, |value| {
            !value.is_finite() || !(1.0..=240.0).contains(&value)
        })
    }) {
        return Err(AppError::Message("备用帧率必须在 1 到 240 之间。".into()));
    }
    let runner = runner(app)
        .ok_or_else(|| AppError::Message("恢复组件未随安装包提供，请重新安装 Manager。".into()))?;
    let ffmpeg = ffmpeg_path(app)
        .ok_or_else(|| AppError::Message("FFmpeg 运行组件不可用，请重新安装 Manager。".into()))?;
    let mut command = Command::new(runner.program);
    command.args(runner.prefix_args);
    if !runner.portable {
        command.arg("-X").arg("utf8").arg("-u");
        let script = script_path(app)
            .ok_or_else(|| AppError::Message("恢复脚本未随当前安装包提供。".into()))?;
        command.arg(script);
    }
    command.arg(&input);
    if let Some(frames) = request.expected_frames {
        let frame_count = frames.to_string();
        command.args(["--expected-frames", frame_count.as_str()]);
    }
    if let Some(fps) = request
        .fallback_fps
        .filter(|value| !value.trim().is_empty())
    {
        command.args(["--fallback-fps", &fps]);
    }
    command
        .env("DOHC_FFMPEG", ffmpeg)
        .env("DOHC_FFPROBE", "")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(AppError::Io)?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| AppError::Message("无法读取恢复进度。".into()))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| AppError::Message("无法读取恢复结果。".into()))?;
    let (sender, receiver) = mpsc::channel::<String>();
    let stdout_sender = sender.clone();
    let stderr_sender = sender.clone();
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = stdout_sender.send(line);
        }
    });
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = stderr_sender.send(line);
        }
    });
    drop(sender);

    let started = Instant::now();
    let mut summary = String::new();
    let mut report_path = None;
    loop {
        if cancelled.load(Ordering::Acquire) {
            stop_process_tree(&mut child);
            return Err(AppError::Cancelled);
        }
        while let Ok(line) = receiver.try_recv() {
            if let Some((left, detail)) = line
                .strip_prefix("# ")
                .and_then(|value| value.split_once('：'))
            {
                let mut parts = left.split('/');
                if let (Some(index), Some(total)) = (
                    parts.next().and_then(|value| value.parse::<u64>().ok()),
                    parts.next().and_then(|value| value.parse::<u64>().ok()),
                ) {
                    let complete = detail.contains(" · ");
                    emit(
                        app,
                        operation_id,
                        detail,
                        if complete {
                            index
                        } else {
                            index.saturating_sub(1)
                        },
                        total,
                        &process_path(&input, detail),
                        &started,
                    );
                }
            } else if let Some(value) = line.strip_prefix("处理 ") {
                summary = value.to_owned();
                emit(
                    app,
                    operation_id,
                    "已生成恢复报告",
                    1,
                    1,
                    request.input.as_str(),
                    &started,
                );
            } else if let Some(value) = line.strip_prefix("报告：") {
                report_path = Some(value.trim().to_owned());
            }
        }
        if let Some(status) = child.try_wait().map_err(AppError::Io)? {
            while let Ok(line) = receiver.try_recv() {
                if let Some(value) = line.strip_prefix("报告：") {
                    report_path = Some(value.trim().to_owned());
                }
            }
            if status.success() {
                let root = if input.is_dir() {
                    input.as_path()
                } else {
                    input.parent().unwrap_or(Path::new("."))
                };
                return Ok(RecoveryResult {
                    summary: if summary.is_empty() {
                        "处理完成".into()
                    } else {
                        summary
                    },
                    report_path,
                    output_directory: root.join("视频恢复结果").to_string_lossy().into_owned(),
                });
            }
            return Err(AppError::Message(if summary.is_empty() {
                "视频恢复未完成，请查看输出目录中的 CSV 报告。".into()
            } else {
                summary
            }));
        }
        thread::sleep(std::time::Duration::from_millis(80));
    }
}
