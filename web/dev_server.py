"""Minimal zero-dependency static server for local PC / LAN Xperia X testing.

Usage:
    python -B web/dev_server.py 8600
"""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import sys

ROOT = Path(__file__).resolve().parent


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


def lan_ip():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(('8.8.8.8', 80))
            return s.getsockname()[0]
    except OSError:
        return '127.0.0.1'


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8600
    ip = lan_ip()
    print(f'EL600 Web PWA server running:')
    print(f'  PC   : http://127.0.0.1:{port}/app.html')
    print(f'  Phone: http://{ip}:{port}/app.html')
    ThreadingHTTPServer(('0.0.0.0', port), Handler).serve_forever()
