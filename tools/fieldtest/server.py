"""測試用區網伺服器：提供 webtest 頁面，並接收手機上傳的測試紀錄。

上傳只接受 POST /upload?name=<檔名>，檔名只留英數與 .-_，存到專案 .tmp/uploads/。
"""
import re
import sys
from datetime import datetime
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
UPLOAD_DIR = HERE.parents[1] / ".tmp" / "uploads"  # repo root .tmp/ (gitignored)
MAX_BYTES = 20 * 1024 * 1024


class Handler(SimpleHTTPRequestHandler):
    def do_POST(self):
        url = urlparse(self.path)
        if url.path != "/upload":
            self.send_error(404, "只接受 /upload")
            return
        name = parse_qs(url.query).get("name", [""])[0]
        name = re.sub(r"[^A-Za-z0-9._-]", "_", name)[:80]
        if not name:
            self.send_error(400, "缺少檔名 name")
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self.send_error(400, "Content-Length 不是數字")
            return
        if length <= 0 or length > MAX_BYTES:
            self.send_error(413, f"大小不符：{length} 位元組")
            return
        data = self.rfile.read(length)
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        dest = UPLOAD_DIR / f"{stamp}-{name}"
        dest.write_bytes(data)
        print(f"已收到 {dest} ({len(data)} bytes)", flush=True)
        body = f"OK {dest.name}".encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8600
    server = ThreadingHTTPServer(("0.0.0.0", port), partial(Handler, directory=str(HERE)))
    print(f"serving {HERE} on :{port}, uploads -> {UPLOAD_DIR}", flush=True)
    server.serve_forever()
