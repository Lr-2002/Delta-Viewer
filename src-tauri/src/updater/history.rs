//! Explicit installer downloads from the existing company mirror. Never install
//! or mutate the selected/latest application update as a side effect.
use super::*;
use futures_util::StreamExt;
use reqwest::{header, StatusCode};
use ring::digest;
use serde::Serialize;
use tokio::sync::watch;

const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;
const PLATFORMS: [(&str, &str, &str); 3] = [
    ("windows-x64", "Windows x64", "windows-x64-setup.exe"),
    ("macos-arm64", "macOS arm64", "macos-arm64.dmg"),
    ("ubuntu-deb-x64", "Ubuntu x64", "ubuntu-22.04+-x64.deb"),
];

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Installer {
    pub key: String,
    pub label: String,
    pub file_name: String,
    pub size: u64,
    pub sha256: String,
}

fn name(version: &str, key: &str) -> AppResult<String> {
    canonical_version(&format!("v{version}"))?;
    let suffix = PLATFORMS
        .iter()
        .find(|item| item.0 == key)
        .ok_or_else(|| update_manifest_error("没有此平台的安装包"))?
        .2;
    let brand = if semver::Version::parse(version).map_err(update_check_error)?
        < semver::Version::new(1, 0, 32)
    {
        "DOHC"
    } else {
        "Delta"
    };
    Ok(format!("{brand}-Viewer_{version}_UNSIGNED_{suffix}"))
}

fn url(version: &str, file: &str) -> AppResult<Url> {
    Url::parse(&format!(
        "{}/releases/v{version}/{}",
        lan::BASE_URL,
        file.replace('+', "%2B")
    ))
    .map_err(update_check_error)
}

fn parse(version: &str, value: serde_json::Value) -> AppResult<Vec<Installer>> {
    if value["schemaVersion"] != 1 || value["version"] != version {
        return Err(update_manifest_error("历史版本安装包清单不一致"));
    }
    let entries = value["installers"]
        .as_array()
        .ok_or_else(|| update_manifest_error("没有历史版本安装包清单"))?;
    // Explicit manual preview downloads can ship as soon as one platform is
    // ready. Official releases retain their complete three-platform contract.
    let preview = value["channel"] == "preview";
    if (!value["channel"].is_null() && !preview && value["channel"] != "stable")
        || entries.is_empty()
        || entries.len() > PLATFORMS.len()
        || (!preview && entries.len() != PLATFORMS.len())
        || entries
            .iter()
            .any(|entry| !PLATFORMS.iter().any(|(key, _, _)| entry["key"] == *key))
    {
        return Err(update_manifest_error("安装包平台清单不完整或无效"));
    }
    PLATFORMS
        .iter()
        .filter(|(key, _, _)| !preview || entries.iter().any(|entry| entry["key"] == *key))
        .map(|(key, label, _)| {
            let matched: Vec<_> = entries
                .iter()
                .filter(|entry| entry["key"] == *key)
                .collect();
            if matched.len() != 1 {
                return Err(update_manifest_error("历史版本平台清单不一致"));
            }
            let entry = matched[0];
            let expected = name(version, key)?;
            let size = entry["size"]
                .as_u64()
                .filter(|n| (MIN_UPDATE_BYTES..=MAX_INSTALLER_BYTES).contains(n))
                .ok_or_else(|| update_manifest_error("历史安装包大小未提供"))?;
            let hash = entry["sha256"]
                .as_str()
                .filter(|v| v.len() == 64 && v.bytes().all(|c| c.is_ascii_hexdigit()))
                .ok_or_else(|| update_manifest_error("历史安装包摘要未提供"))?;
            if entry["fileName"] != expected || entry["url"] != url(version, &expected)?.as_str() {
                return Err(update_manifest_error("历史安装包身份不一致"));
            }
            Ok(Installer {
                key: (*key).into(),
                label: (*label).into(),
                file_name: expected,
                size,
                sha256: hash.into(),
            })
        })
        .collect()
}

pub async fn list(version: &str) -> AppResult<Vec<Installer>> {
    canonical_version(&format!("v{version}"))?;
    let bytes = tokio::time::timeout(
        Duration::from_secs(45),
        bounded_get(
            &lan::DownloadRoute::Lan.client(CHECK_TIMEOUT)?,
            url(version, "release.json")?,
            MAX_METADATA_BYTES,
        ),
    )
    .await
    .map_err(|_| update_check_error("内网历史版本查询超时，请稍后重试"))?
    .map_err(|_| update_check_error("此版本尚未在内网缓存，或内网服务不可达"))?;
    parse(
        version,
        serde_json::from_slice(&bytes).map_err(update_check_error)?,
    )
}

struct Partial(PathBuf);
impl Drop for Partial {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

const DOWNLOADING: &str = "下载历史版本安装包";
const PAUSED: &str = "下载已暂停";
const SAVING: &str = "保存安装包到磁盘";
const VERIFYING: &str = "校验安装包";

async fn wait_for_cancellation(cancelled: &AtomicBool) {
    while !cancelled.load(Ordering::Acquire) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn transfer(
    client: &Client,
    url: Url,
    file: &mut impl Write,
    size: u64,
    mut pause: watch::Receiver<bool>,
    cancelled: &AtomicBool,
    report: impl Fn(&str, u64),
) -> AppResult<digest::Digest> {
    let mut received = 0;
    let mut hash = digest::Context::new(&digest::SHA256);
    loop {
        check_cancelled(cancelled)?;
        if *pause.borrow_and_update() {
            report(PAUSED, received);
            tokio::select! {
                _ = wait_for_cancellation(cancelled) => return Err(AppError::Cancelled),
                changed = pause.changed() => changed.map_err(|_| AppError::Cancelled)?,
            }
            continue;
        }
        report(DOWNLOADING, received);
        let read = async {
            let mut request = client.get(url.clone());
            if received > 0 && received < size {
                request = request.header(header::RANGE, format!("bytes={received}-"));
            }
            let response = request.send().await.map_err(update_download_error)?;
            let mut skip = match response.status() {
                // Uncached historical packages can be served as a full stream.
                // Consume the existing prefix without writing or hashing it again.
                StatusCode::OK => received,
                StatusCode::PARTIAL_CONTENT if received > 0 => {
                    let expected = format!("bytes {received}-{}/{size}", size - 1);
                    if response
                        .headers()
                        .get(header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        != Some(expected.as_str())
                    {
                        return Err(update_download_error("安装包续传范围与清单不符"));
                    }
                    0
                }
                _ => return Err(update_download_error("历史安装包不可用或大小与清单不符")),
            };
            if response
                .content_length()
                .is_some_and(|n| n != size - received + skip)
            {
                return Err(update_download_error("历史安装包不可用或大小与清单不符"));
            }
            let mut chunks = response.bytes_stream();
            let mut last = Instant::now();
            while let Some(chunk) = chunks.next().await {
                let chunk = chunk.map_err(update_download_error)?;
                if chunk.len() as u64 > size - received + skip {
                    return Err(update_download_error("历史安装包超出清单大小"));
                }
                let prefix = skip.min(chunk.len() as u64);
                skip -= prefix;
                let bytes = &chunk[prefix as usize..];
                if !bytes.is_empty() {
                    file.write_all(bytes)?;
                    hash.update(bytes);
                    received += bytes.len() as u64;
                    if last.elapsed() >= Duration::from_millis(150) || received == size {
                        report(DOWNLOADING, received);
                        last = Instant::now();
                    }
                }
                // Awaiting a hot stream may return immediately for consecutive chunks.
                // Yield to the outer select so control changes are handled promptly.
                if received < size {
                    tokio::task::yield_now().await;
                }
            }
            if received != size || skip != 0 {
                return Err(update_download_error("历史安装包未完整收到或摘要不符"));
            }
            Ok(())
        };
        tokio::select! {
            biased;
            _ = wait_for_cancellation(cancelled) => return Err(AppError::Cancelled),
            changed = pause.changed() => changed.map_err(|_| AppError::Cancelled)?,
            result = read => {
                result?;
                return Ok(hash.finish());
            }
        }
    }
}

fn digest_hex(value: digest::Digest) -> String {
    value
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub async fn download(
    app: &AppHandle,
    version: &str,
    key: &str,
    destination: &Path,
    operation_id: u64,
    cancelled: &AtomicBool,
    pause: watch::Receiver<bool>,
) -> AppResult<String> {
    check_cancelled(cancelled)?;
    let installers = tokio::select! {
        _ = wait_for_cancellation(cancelled) => return Err(AppError::Cancelled),
        installers = list(version) => installers?,
    };
    let entry = installers
        .into_iter()
        .find(|entry| entry.key == key)
        .ok_or_else(|| update_manifest_error("没有所选平台的安装包"))?;
    let directory = fs::canonicalize(destination)?;
    if !directory.is_dir() {
        return Err(update_download_error("请选择有效的保存目录"));
    }
    let output = directory.join(&entry.file_name);
    if output.exists() {
        return Err(update_download_error(
            "同名安装包已存在，请选择其他目录；不会覆盖原文件",
        ));
    }
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|_| update_download_error("系统随机源不可用，请重试"))?;
    let nonce: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
    let partial = Partial(directory.join(format!(".{}.{}.partial", entry.file_name, nonce)));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&partial.0)?;
    let started = Instant::now();
    let report = |phase: &str, bytes| {
        source::emit_progress_for_operation(
            Some(app),
            operation_id,
            ProgressPayload {
                task: "update-history".into(),
                phase: phase.into(),
                current: bytes,
                total: entry.size,
                bytes_done: bytes,
                total_bytes: entry.size,
                current_path: entry.file_name.clone(),
                elapsed_ms: started.elapsed().as_millis(),
            },
        );
    };
    let client = lan::DownloadRoute::Lan.client(DOWNLOAD_TIMEOUT)?;
    let received = transfer(
        &client,
        url(version, &entry.file_name)?,
        &mut file,
        entry.size,
        pause,
        cancelled,
        report,
    )
    .await?;
    if !digest_hex(received).eq_ignore_ascii_case(&entry.sha256) {
        return Err(update_download_error("历史安装包未完整收到或摘要不符"));
    }
    check_cancelled(cancelled)?;
    report(SAVING, entry.size);
    file.sync_all()?;
    drop(file);
    report(VERIFYING, 0);
    let mut input = File::open(&partial.0)?;
    let mut readback = digest::Context::new(&digest::SHA256);
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut verified = 0;
    let mut last = Instant::now();
    loop {
        check_cancelled(cancelled)?;
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        verified += count as u64;
        if verified > entry.size {
            return Err(update_download_error("安装包回读校验未通过"));
        }
        readback.update(&buffer[..count]);
        if last.elapsed() >= Duration::from_millis(150) || verified == entry.size {
            report(VERIFYING, verified);
            last = Instant::now();
        }
    }
    drop(input);
    if verified != entry.size || !digest_hex(readback.finish()).eq_ignore_ascii_case(&entry.sha256)
    {
        return Err(update_download_error("安装包回读校验未通过"));
    }
    check_cancelled(cancelled)?;
    storage::publish_noreplace(&partial.0, &output)?;
    Ok(output.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn historical_installer_names_cover_brand_and_three_platforms() {
        assert_eq!(
            name("1.0.31", "windows-x64").unwrap(),
            "DOHC-Viewer_1.0.31_UNSIGNED_windows-x64-setup.exe"
        );
        for (key, _, suffix) in PLATFORMS {
            assert_eq!(
                name("1.9.4", key).unwrap(),
                format!("Delta-Viewer_1.9.4_UNSIGNED_{suffix}")
            );
        }
    }
    #[test]
    fn historical_manifest_keeps_exact_version_and_complete_platforms() {
        let entries:Vec<_>=PLATFORMS.iter().map(|(key,_,_)| {let file=name("1.9.4",key).unwrap();serde_json::json!({"key":key,"fileName":file,"url":url("1.9.4",&file).unwrap().as_str(),"size":MIN_UPDATE_BYTES,"sha256":"a".repeat(64)})}).collect();
        let value = serde_json::json!({"schemaVersion":1,"version":"1.9.4","installers":entries});
        assert_eq!(parse("1.9.4", value.clone()).unwrap().len(), 3);
        assert!(parse("1.9.3", value).is_err());
    }
    #[test]
    fn manual_preview_download_accepts_only_the_platforms_actually_built() {
        let file = name("1.13.1", "windows-x64").unwrap();
        let entry = serde_json::json!({"key":"windows-x64","fileName":file,
            "url":url("1.13.1",&file).unwrap().as_str(),
            "size":MIN_UPDATE_BYTES,"sha256":"a".repeat(64)});
        let preview = serde_json::json!({"schemaVersion":1,"channel":"preview",
            "version":"1.13.1","installers":[entry.clone()]});
        let installers = parse("1.13.1", preview.clone()).unwrap();
        assert_eq!(installers.len(), 1);
        assert_eq!(installers[0].key, "windows-x64");
        for change in ["stable", "candidate", "unknown"] {
            let mut invalid = preview.clone();
            invalid["channel"] = change.into();
            assert!(parse("1.13.1", invalid).is_err());
        }
        let mut missing = preview.clone();
        missing.as_object_mut().unwrap().remove("channel");
        assert!(parse("1.13.1", missing).is_err());
        for entries in [
            serde_json::json!([]),
            serde_json::json!([entry.clone(), entry.clone()]),
        ] {
            let mut invalid = preview.clone();
            invalid["installers"] = entries;
            assert!(parse("1.13.1", invalid).is_err());
        }
        for (key, bad) in [
            ("key", serde_json::json!("linux-other")),
            ("fileName", serde_json::json!("../setup.exe")),
            (
                "url",
                serde_json::json!("https://example.invalid/setup.exe"),
            ),
            ("size", serde_json::json!(0)),
            ("sha256", serde_json::json!("bad")),
        ] {
            let mut invalid = preview.clone();
            invalid["installers"][0][key] = bad;
            assert!(parse("1.13.1", invalid).is_err());
        }
        assert!(parse("1.13.2", preview).is_err());
    }

    #[tokio::test]
    async fn paused_download_resumes_by_range_or_consumes_a_full_response_safely() {
        for (reply, succeeds) in [
            ("206 Partial Content\r\nContent-Length: 4\r\nContent-Range: bytes 4-7/8\r\n\r\nefgh", true),
            ("200 OK\r\nContent-Length: 8\r\n\r\nabcdefgh", true),
            ("206 Partial Content\r\nContent-Length: 4\r\nContent-Range: bytes 3-6/8\r\n\r\ndefg", false),
        ] {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = Url::parse(&format!("http://{}/package", server.local_addr().unwrap())).unwrap();
            let task = tokio::spawn(async move {
                for (request_number, body) in [
                    "200 OK\r\nContent-Length: 8\r\n\r\nabcd",
                    reply,
                ].into_iter().enumerate() {
                    let (mut socket, _) = server.accept().await.unwrap();
                    let mut request = Vec::new();
                    while !request.ends_with(b"\r\n\r\n") {
                        request.push(socket.read_u8().await.unwrap());
                    }
                    let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
                    assert_eq!(request.contains("\r\nrange: bytes=4-\r\n"), request_number == 1);
                    socket.write_all(format!("HTTP/1.1 {body}").as_bytes()).await.unwrap();
                    if request_number == 0 {
                        // Pausing must drop the first HTTP connection before resuming.
                        match socket.read(&mut [0]).await {
                            Ok(0) => (),
                            Err(error) if error.kind() == std::io::ErrorKind::ConnectionReset => (),
                            result => panic!("expected paused connection to close, got {result:?}"),
                        }
                    }
                }
            });
            struct PauseAfterFirstWrite {
                bytes: Vec<u8>,
                pause: watch::Sender<bool>,
            }
            impl Write for PauseAfterFirstWrite {
                fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                    self.bytes.extend_from_slice(bytes);
                    if self.bytes == b"abcd" {
                        self.pause.send(true).unwrap();
                    }
                    Ok(bytes.len())
                }
                fn flush(&mut self) -> std::io::Result<()> { Ok(()) }
            }
            let (pause, receiver) = watch::channel(false);
            let mut file = PauseAfterFirstWrite { bytes: Vec::new(), pause: pause.clone() };
            let cancelled = AtomicBool::new(false);
            let result = tokio::time::timeout(Duration::from_secs(5), transfer(
                &lan::DownloadRoute::Lan.client(Duration::from_secs(4)).unwrap(),
                url,
                &mut file,
                8,
                receiver,
                &cancelled,
                |phase, bytes| if phase == PAUSED {
                    assert_eq!(bytes, 4);
                    pause.send(false).unwrap();
                },
            )).await.unwrap();
            if succeeds {
                assert_eq!(file.bytes, b"abcdefgh");
                assert_eq!(result.unwrap().as_ref(), digest::digest(&digest::SHA256, b"abcdefgh").as_ref());
            } else {
                assert!(result.unwrap_err().to_string().contains("续传范围"));
                assert_eq!(file.bytes, b"abcd");
            }
            tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
        }
    }

    #[tokio::test]
    async fn cancellation_releases_a_paused_transfer_without_connecting() {
        let (_pause, receiver) = watch::channel(true);
        let cancelled = AtomicBool::new(false);
        let mut output = Vec::new();
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            transfer(
                &lan::DownloadRoute::Lan
                    .client(Duration::from_secs(1))
                    .unwrap(),
                Url::parse("http://127.0.0.1:1/package").unwrap(),
                &mut output,
                8,
                receiver,
                &cancelled,
                |phase, _| {
                    assert_eq!(phase, PAUSED);
                    cancelled.store(true, Ordering::Release);
                },
            ),
        )
        .await
        .unwrap();
        assert!(matches!(result, Err(AppError::Cancelled)));
        assert!(output.is_empty());
    }
}
