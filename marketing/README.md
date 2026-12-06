# VeraLM Video & Post Generation Workspace

Automated pipeline for generating platform-ready vertical videos (`1080×1920`, `9:16`) and ready-to-paste social posts for **YouTube Shorts**, **TikTok**, and **Facebook Reels**.

## Folder Structure
- `day-XX/youtube-shorts/` — `1080×1920` MP4 + `post.txt` (Title, Description, Pinned Comment)
- `day-XX/tiktok/` — `1080×1920` MP4 + `post.txt` (On-screen Hook, Caption, First Comment)
- `day-XX/facebook-reels/` — `1080×1920` MP4 + `post.txt` (Link-free Caption + First Comment with links)
- `day-XX/raw/` — Raw browser recordings and TTS voiceover audio

## Regenerate Day 1 Video
```bash
python3 marketing/generate_day1.py
```
Requires `google-chrome`, `playwright`, `edge-tts`, and `ffmpeg`.
