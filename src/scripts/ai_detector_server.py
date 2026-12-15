#!/usr/bin/env python3
"""
Lightweight local neural AI-text detector microservice (ONNX RoBERTa).
Listens on 127.0.0.1:8090:
  GET  /health -> {"ok": true}
  POST /score  -> {"ai_pct": 0..100, "chunks": int}
"""
import json
import math
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

CACHE_DIR = os.path.expanduser("~/.cache/veralm-ai-detector")
MODEL_PATH = os.path.join(CACHE_DIR, "model_quantized.onnx")
TOKENIZER_PATH = os.path.join(CACHE_DIR, "tokenizer.json")
PORT = int(os.environ.get("AI_DETECTOR_PORT", "8090"))

tokenizer = Tokenizer.from_file(TOKENIZER_PATH)
tokenizer.enable_truncation(max_length=510)

sess_opts = ort.SessionOptions()
sess_opts.intra_op_num_threads = 2
sess_opts.inter_op_num_threads = 1
session = ort.InferenceSession(MODEL_PATH, sess_options=sess_opts, providers=["CPUExecutionProvider"])
INPUT_NAMES = {inp.name for inp in session.get_inputs()}


def score_text(text: str):
    text = (text or "").strip()
    if len(text) < 40:
        return {"ai_pct": 50.0, "chunks": 0}

    # Chunk into ~1600-char windows (up to 4 chunks across the document)
    step = 1600
    windows = [text[i : i + step] for i in range(0, len(text), step)][:4]
    probs = []

    cls_id = tokenizer.token_to_id("<s>") or 0
    sep_id = tokenizer.token_to_id("</s>") or 2

    for w in windows:
        enc = tokenizer.encode(w, add_special_tokens=False)
        ids = [cls_id] + enc.ids[:510] + [sep_id]
        mask = [1] * len(ids)
        feed = {
            "input_ids": np.array([ids], dtype=np.int64),
            "attention_mask": np.array([mask], dtype=np.int64),
        }
        if "token_type_ids" in INPUT_NAMES:
            feed["token_type_ids"] = np.zeros_like(feed["input_ids"], dtype=np.int64)

        logits = session.run(None, feed)[0][0]
        # id2label: 0 = Human, 1 = ChatGPT (AI)
        m = float(max(logits[0], logits[1]))
        e0 = math.exp(float(logits[0]) - m)
        e1 = math.exp(float(logits[1]) - m)
        fake_prob = e1 / (e0 + e1)
        probs.append(fake_prob * 100.0)

    avg_pct = sum(probs) / len(probs)
    return {"ai_pct": round(avg_pct, 2), "chunks": len(probs)}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._send(200, {"ok": True})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/score":
            self._send(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0:
                self._send(400, {"error": "invalid content-length"})
                return
            if length > 256_000:
                self._send(413, {"error": "payload too large"})
                return
            raw = self.rfile.read(length)
            data = json.loads(raw.decode("utf-8"))
            res = score_text(data.get("text", ""))
            self._send(200, res)
        except Exception as e:
            self._send(500, {"error": str(e)})


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[AI-Detector] Listening on http://127.0.0.1:{PORT}")
    server.serve_forever()
