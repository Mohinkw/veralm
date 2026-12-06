#!/usr/bin/env python3
"""
Automated Day 1 Video Generator for VeraLM (YouTube Shorts, TikTok, Facebook Reels).
Records a live 9:16 mobile walkthrough of veralm.com, generates neural TTS voiceover,
applies timed text overlays & crops to 1080x1920 H.264 MP4s.
"""

import json
import shutil
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

BASE_DIR = Path(__file__).resolve().parent
DAY_DIR = BASE_DIR / "day-01"
RAW_DIR = DAY_DIR / "raw"
RAW_DIR.mkdir(parents=True, exist_ok=True)

FONT_PATH = "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"
VOICE = "en-US-AriaNeural"
SCRIPT_TEXT = (
    "Ask a normal AI a question, and you have no idea if it is guessing. "
    "Now watch what happens on VeraLM. "
    "Every Knowledge Vault answer cites real, human-written articles with inline citation pills. "
    "One click shows the verified author, quality score, and the exact source passage. "
    "And human writers earn up to ninety percent of net royalties when their work is cited. "
    "Stop trusting unsourced AI slop. Try VeraLM free at veralm dot com."
)


def generate_voiceover(out_mp3: Path) -> None:
    try:
        subprocess.run(
            [
                "/home/mohin/.local/bin/uv",
                "tool",
                "run",
                "edge-tts",
                "--voice",
                VOICE,
                "--rate=+6%",
                "--text",
                SCRIPT_TEXT,
                "--write-media",
                str(out_mp3),
            ],
            check=True,
        )
    except subprocess.CalledProcessError:
        subprocess.run(
            [
                "/home/mohin/.local/bin/uv",
                "tool",
                "run",
                "--from",
                "gTTS",
                "gtts-cli",
                SCRIPT_TEXT,
                "--output",
                str(out_mp3),
            ],
            check=True,
        )


def get_duration(media_path: Path) -> float:
    out = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "json",
            str(media_path),
        ],
        text=True,
    )
    return float(json.loads(out)["format"]["duration"])


def record_veralm_walkthrough() -> Path:
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path="/usr/bin/google-chrome",
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage"],
        )
        context = browser.new_context(
            viewport={"width": 450, "height": 800},
            device_scale_factor=1,
            record_video_dir=str(RAW_DIR),
            record_video_size={"width": 450, "height": 800},
        )
        page = context.new_page()

        # 1. Load homepage cleanly
        page.goto("https://veralm.com", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(1800)

        # Dismiss cookie banner if visible so screen stays clean
        for label in ["Accept", "Reject", "Essential Only", "Save"]:
            btn = page.locator(f"button:has-text('{label}')").first
            if btn.count() > 0 and btn.is_visible():
                try:
                    btn.click(timeout=1500)
                    page.wait_for_timeout(400)
                    break
                except Exception:
                    pass

        page.wait_for_timeout(1200)

        # 2. Type a real query or click first suggestion chip
        textarea = page.locator("textarea").first
        textarea.click()
        query = "How does pgvector HNSW indexing improve vector search?"
        textarea.type(query, delay=35)
        page.wait_for_timeout(500)
        textarea.press("Enter")

        # Wait for streaming response + citation pill to appear (up to 18s)
        cit_btn = page.locator("button[aria-label^='Citation 1']").first
        try:
            cit_btn.wait_for(state="visible", timeout=9000)
            page.wait_for_timeout(1200)
            cit_btn.click()
            page.wait_for_timeout(3200)
        except Exception:
            page.wait_for_timeout(2000)
            page.mouse.wheel(0, 260)
            page.wait_for_timeout(1800)

        # 3. Show Creators royalty page
        page.goto("https://veralm.com/creators", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(2000)
        page.mouse.wheel(0, 420)
        page.wait_for_timeout(2500)

        # 4. Return to VeraLM home for CTA end frame
        page.goto("https://veralm.com", wait_until="domcontentloaded", timeout=30000)
        page.wait_for_timeout(2200)

        video_path = Path(page.video.path())
        context.close()
        browser.close()
        return video_path


def render_final_video(raw_video: Path, audio_mp3: Path, out_mp4: Path) -> None:
    vid_dur = get_duration(raw_video)
    aud_dur = get_duration(audio_mp3)
    target_dur = aud_dur + 0.6
    # Speed up or slow down video slightly so it matches voiceover cleanly
    pts_factor = target_dur / max(vid_dur, 1.0)

    t1 = 3.8
    t2 = 7.2
    t3 = 16.5
    t4 = target_dur

    vf = (
        f"setpts={pts_factor:.4f}*PTS,"
        f"scale=1080:1920:flags=lanczos,"
        f"fps=30,"
        f"drawtext=fontfile={FONT_PATH}:text='Normal AI just guesses.':fontcolor=white:fontsize=54:"
        f"box=1:boxcolor=#09090b@0.85:boxborderw=22:x=(w-text_w)/2:y=150:enable='between(t,0,{t1:.2f})',"
        f"drawtext=fontfile={FONT_PATH}:text='Now watch VeraLM.':fontcolor=#818cf8:fontsize=56:"
        f"box=1:boxcolor=#09090b@0.85:boxborderw=22:x=(w-text_w)/2:y=150:enable='between(t,{t1:.2f},{t2:.2f})',"
        f"drawtext=fontfile={FONT_PATH}:text='Real human sources. Clickable proof.':fontcolor=white:fontsize=46:"
        f"box=1:boxcolor=#09090b@0.85:boxborderw=20:x=(w-text_w)/2:y=h-420:enable='between(t,{t2:.2f},{t3:.2f})',"
        f"drawtext=fontfile={FONT_PATH}:text='Up to 90% royalties to writers':expansion=none:fontcolor=#34d399:fontsize=48:"
        f"box=1:boxcolor=#09090b@0.85:boxborderw=20:x=(w-text_w)/2:y=h-420:enable='between(t,{t3:.2f},{t4:.2f})',"
        f"drawtext=fontfile={FONT_PATH}:text='Try free -> veralm.com':fontcolor=white:fontsize=48:"
        f"box=1:boxcolor=#4f46e5@0.95:boxborderw=22:x=(w-text_w)/2:y=h-270:enable='between(t,{t3:.2f},{t4:.2f})'"
    )

    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-i",
            str(raw_video),
            "-i",
            str(audio_mp3),
            "-vf",
            vf,
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "20",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-shortest",
            "-movflags",
            "+faststart",
            str(out_mp4),
        ],
        check=True,
    )


def main() -> None:
    audio_mp3 = RAW_DIR / "day01_voiceover.mp3"
    print("[1/3] Generating neural voiceover...")
    generate_voiceover(audio_mp3)

    print("[2/3] Recording live VeraLM 9:16 walkthrough...")
    raw_video = record_veralm_walkthrough()

    master_mp4 = RAW_DIR / "day01_master_1080x1920.mp4"
    print("[3/3] Rendering 1080x1920 captioned video with ffmpeg...")
    render_final_video(raw_video, audio_mp3, master_mp4)

    targets = [
        DAY_DIR / "youtube-shorts" / "veralm-day01-youtube-shorts.mp4",
        DAY_DIR / "tiktok" / "veralm-day01-tiktok.mp4",
        DAY_DIR / "facebook-reels" / "veralm-day01-facebook-reels.mp4",
    ]
    for t in targets:
        shutil.copy2(master_mp4, t)
        print(f"Created: {t}")

    print(f"Done! Duration: {get_duration(master_mp4):.1f}s")


if __name__ == "__main__":
    main()
