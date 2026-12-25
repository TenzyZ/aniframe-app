//! The editor, not MCP, owns the Save As dialog. Stream one flat frame at a
//! time; FFmpeg timestamps the input by exposure, never by render wall time.
use crate::{native_docs, save_dialog, timelapse};
use ink_engine::FlattenOptions;
use serde::Deserialize;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::ipc::Channel;

/// An agent's unfinished movie is written under this prefix, so it never looks like a finished export and
/// what a closed app left behind can be told apart from the artist's files.
pub(crate) const PART_PREFIX: &str = ".aniframe-export-";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    Mp4,
    Webm,
}

impl Format {
    fn extension(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Webm => "webm",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Video {
    format: Format,
    width: u32,
    height: u32,
    source_fps: u32,
    fps: u32,
    // The drawings shown on each source frame, one per visible track, including holds and empty
    // exposures.
    cels: Vec<Vec<String>>,
    // Every drawing of the animation. One that no frame shows, such as on a hidden track, stays out.
    #[serde(default)]
    drawings: Vec<String>,
}

impl Video {
    pub(crate) fn extension(&self) -> &'static str {
        self.format.extension()
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if !(1..=480).contains(&self.cels.len())
            || !(1..=60).contains(&self.source_fps)
            || !(1..=60).contains(&self.fps)
            || [self.width, self.height]
                .iter()
                .any(|&n| !(2..=3840).contains(&n) || n % 2 != 0)
        {
            return Err("Invalid animation dimensions or timing".into());
        }
        Ok(())
    }

    /// The frames that need a new picture.
    fn changes(&self) -> impl Iterator<Item = usize> + '_ {
        (1..self.cels.len()).filter(|&i| self.cels[i] != self.cels[i - 1])
    }

    fn options(&self, frame: usize) -> FlattenOptions {
        let mut visibility = HashMap::new();
        for layer in self.drawings.iter().chain(self.cels.iter().flatten()) {
            visibility.insert(layer.clone(), self.cels[frame].contains(layer));
        }
        FlattenOptions {
            max_dim: Some(self.width.max(self.height)),
            fill_white_background: true,
            cel_visibility_overrides: visibility,
            ..Default::default()
        }
    }
}

#[tauri::command]
pub(crate) async fn export_animation_video(
    app: tauri::AppHandle,
    doc_id: String,
    video: Video,
    title: String,
    initial_dir: Option<String>,
    progress: Channel<usize>,
) -> Result<Option<String>, String> {
    video.validate()?;
    native_docs::require_active_document(&doc_id)?;
    let ext = video.format.extension();
    let pick = save_dialog::pick_save_path_with_dialog(
        &app,
        format!("animation_{}fps.{ext}", video.fps),
        vec![save_dialog::SaveFilterSpec {
            name: ext.to_uppercase(),
            extensions: vec![ext.to_string()],
        }],
        0,
        Some(title),
        initial_dir,
    )
    .await?;
    if pick.canceled {
        return Ok(None);
    }
    let dest = pick.path.ok_or("No video destination")?;
    render_movie(doc_id.clone(), video, dest.into(), progress, move || {
        native_docs::require_active_document(&doc_id)
    })
    .await?;
    Ok(Some(pick.directory.unwrap_or_default()))
}

/// Encodes `doc_id` into the movie at `dest`. `proceed` is asked before every frame.
pub(crate) async fn render_movie(
    doc_id: String,
    video: Video,
    dest: PathBuf,
    progress: Channel<usize>,
    proceed: impl Fn() -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        encode(
            &video,
            &dest,
            |frame| {
                proceed()?;
                let _ = progress.send(frame + 1);
                Ok(())
            },
            |frame| native_docs::flatten_document_rgba(Some(doc_id.clone()), video.options(frame)),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

fn encode(
    video: &Video,
    dest: &Path,
    mut advance: impl FnMut(usize) -> Result<(), String>,
    mut render: impl FnMut(usize) -> Result<(u32, u32, Vec<u8>), String>,
) -> Result<(), String> {
    let ext = video.format.extension();
    if !crate::has_allowed_extension(dest, &[ext]) || dest.is_symlink() {
        return Err("Invalid video destination".into());
    }
    advance(0)?;
    let (w, h, mut rgba) = render(0)?;
    let mut nonce = [0; 16];
    getrandom::getrandom(&mut nonce).map_err(|e| e.to_string())?;
    // Only an agent's export carries the prefix it cleans up by, never the artist's running one.
    let ours = dest.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(PART_PREFIX));
    let prefix = if ours { PART_PREFIX } else { ".aniframe-" };
    let tmp = dest.with_file_name(format!("{prefix}{}.{ext}", hex::encode(nonce)));
    let mut cmd = Command::new("ffmpeg");
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x08000000);
    cmd.args([
        "-nostdin",
        "-n",
        "-loglevel",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
    ])
    .arg("-video_size")
    .arg(format!("{w}x{h}"))
    .arg("-framerate")
    .arg(video.source_fps.to_string())
    .args(["-i", "pipe:0", "-an", "-vf"])
    .arg(format!(
        "fps={}:round=up,scale={}:{}:flags=lanczos,setsar=1,format=yuv420p",
        video.fps, video.width, video.height
    ));
    match video.format {
        Format::Mp4 => {
            cmd.args(timelapse::video_encoder_args(
                timelapse::VideoEncoder::Libx264,
                "high",
                video.width,
                video.height,
                video.fps,
            ))
            .args(["-movflags", "+faststart"]);
        }
        Format::Webm => {
            cmd.args([
                "-c:v",
                "libvpx-vp9",
                "-crf",
                "24",
                "-b:v",
                "0",
                "-row-mt",
                "1",
                "-cpu-used",
                "4",
            ]);
        }
    }
    let mut child = cmd
        .arg(&tmp)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .map_err(|e| format!("FFmpeg: {e}"))?;
    let written = (|| -> Result<(), String> {
        let mut input = child.stdin.take().ok_or("Missing video input")?;
        let mut changes = video.changes().peekable();
        for i in 0..video.cels.len() {
            if i > 0 {
                advance(i)?;
            }
            if changes.next_if_eq(&i).is_some() {
                let (next_w, next_h, next) = render(i)?;
                if (next_w, next_h) != (w, h) {
                    return Err("Canvas changed during export".into());
                }
                rgba = next;
            }
            if rgba.len() != w as usize * h as usize * 4 {
                return Err("Invalid frame data".into());
            }
            input.write_all(&rgba).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if written.is_err() {
        let _ = child.kill();
    }
    let status = child.wait();
    // Never replace a previous export with an incomplete movie.
    let result = written.and_then(|()| {
        if !status.map_err(|e| e.to_string())?.success() {
            return Err("FFmpeg encoding failed".into());
        }
        std::fs::rename(&tmp, dest).map_err(|e| e.to_string())
    });
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(format: Format, fps: u32) -> Video {
        Video {
            format,
            width: 1920,
            height: 1080,
            source_fps: 12,
            fps,
            cels: (0..24)
                .map(|i| vec![if i < 12 { "red" } else { "blue" }.to_owned()])
                .collect(),
            drawings: vec![],
        }
    }

    #[test]
    fn selects_cels_including_empty_exposures_and_bounds_the_job() {
        let mut video = clip(Format::Mp4, 60);
        video.cels[3] = vec![];
        assert!(video.options(0).cel_visibility_overrides["red"]);
        assert!(!video.options(12).cel_visibility_overrides["red"]);
        assert!(video.options(12).cel_visibility_overrides["blue"]);
        assert!(video
            .options(3)
            .cel_visibility_overrides
            .values()
            .all(|v| !v));
        assert!(video.validate().is_ok());
        video.fps = 61;
        assert!(video.validate().is_err());
        video.fps = 30;
        video.width = 1921;
        assert!(video.validate().is_err());
    }

    #[test]
    fn shows_the_drawing_of_every_track_and_renders_again_when_any_of_them_changes() {
        let mut video = clip(Format::Mp4, 12);
        // A face held throughout; the mouth is the clip's own change at frame 12, and one at 18.
        for (i, frame) in video.cels.iter_mut().enumerate() {
            frame.insert(0, "face".into());
            if i >= 18 {
                frame[1] = "open".into();
            }
        }
        let shown = video.options(20).cel_visibility_overrides;
        assert!(shown["face"] && shown["open"] && !shown["red"] && !shown["blue"]);
        assert!(video.validate().is_ok());
        assert_eq!(video.changes().collect::<Vec<_>>(), [12, 18]);
        video.drawings = vec!["face".into(), "on a hidden track".into()];
        let overrides = video.options(0).cel_visibility_overrides;
        assert!(overrides["face"] && !overrides["on a hidden track"]);
    }

    #[test]
    #[ignore = "requires ffmpeg with libx264 and libvpx-vp9, and ffprobe"]
    fn encode_and_decode_hd_movies() {
        for (format, fps, codec) in [(Format::Mp4, 60, "h264"), (Format::Webm, 30, "vp9")] {
            let video = clip(format, fps);
            let dest = std::env::temp_dir().join(format!(
                "aniframe-video-test-{}-{}.{}",
                std::process::id(),
                ink_engine::history::unix_now_ms(),
                format.extension()
            ));
            assert!(!dest.exists());
            let mut renders = vec![];
            encode(
                &video,
                &dest,
                |_| Ok(()),
                |i| {
                    renders.push(i);
                    let pixel = if i < 12 {
                        [255, 0, 0, 255]
                    } else {
                        [0, 0, 255, 255]
                    };
                    Ok((1280, 720, pixel.repeat(1280 * 720)))
                },
            )
            .unwrap();
            assert_eq!(renders, vec![0, 12]);
            let info = Command::new("ffprobe")
                .args([
                    "-v",
                    "error",
                    "-count_frames",
                    "-show_streams",
                    "-show_format",
                    "-of",
                    "json",
                ])
                .arg(&dest)
                .output()
                .unwrap();
            let probe: serde_json::Value = serde_json::from_slice(&info.stdout).unwrap();
            let stream = &probe["streams"][0];
            assert_eq!(stream["codec_name"], codec);
            assert_eq!(stream["width"], 1920);
            assert_eq!(stream["height"], 1080);
            assert_eq!(stream["avg_frame_rate"], format!("{fps}/1"));
            assert_eq!(stream["nb_read_frames"], (2 * fps).to_string());
            assert_eq!(probe["format"]["duration"], "2.000000");
            let decoded = Command::new("ffmpeg")
                .args(["-v", "error", "-i"])
                .arg(&dest)
                .args([
                    "-vf",
                    "scale=1:1",
                    "-pix_fmt",
                    "rgb24",
                    "-f",
                    "rawvideo",
                    "pipe:1",
                ])
                .output()
                .unwrap();
            assert_eq!(decoded.stdout.len(), 6 * fps as usize);
            for (i, pixel) in decoded.stdout.chunks_exact(3).enumerate() {
                assert!(pixel[if i < fps as usize { 0 } else { 2 }] > 220);
            }
            // A subsequent failed render must leave the successful movie intact.
            let original = std::fs::read(&dest).unwrap();
            assert!(encode(
                &video,
                &dest,
                |_| Ok(()),
                |i| {
                    if i == 0 {
                        Ok((16, 16, vec![0; 1024]))
                    } else {
                        Err("renderer stopped".into())
                    }
                }
            )
            .is_err());
            assert_eq!(std::fs::read(&dest).unwrap(), original);
            std::fs::remove_file(dest).unwrap();
        }
    }
}
