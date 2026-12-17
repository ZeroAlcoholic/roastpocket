"""EL600 offline archive. Windows uses the logged-in user's normal file shares."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import zipfile


def digest(path):
    sha = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            sha.update(chunk)
    return sha.hexdigest()


def check_payload(path, suffix):
    if suffix == '.json':
        if path.stat().st_size > 20_000_000:
            raise ValueError('手記超過目前匯入上限')
        text = path.read_text(encoding='utf-8-sig')
        packet = json.loads(text)
        # Preserve JavaScript number formatting and key order in the exported doc.
        if not text.startswith('{"doc":') or not isinstance(packet, dict):
            raise ValueError('請使用手記直接下載的完整備份，勿重排格式')
        doc, end = json.JSONDecoder().raw_decode(text, 7)
        if not isinstance(doc, dict) or doc.get('format') != 'el600-handlog-v1' or not isinstance(doc.get('events'), list):
            raise ValueError('檔案不屬於 EL600 手記')
        checksum = hashlib.sha256(text[7:end].encode('utf8')).hexdigest()
        if packet.get('sha256') != checksum or text[end:].strip() != ',"sha256":"' + checksum + '"}':
            raise ValueError('手記內容和 SHA-256 不符')
        return 'handlog'
    if suffix == '.zip':
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
            if not names or len(names) != len(set(names)) or not all(
                re.fullmatch(r'[0-9]+/(session|events|samples|test-600|test-10800)\.csv', n)
                for n in names
            ):
                raise ValueError('請選原生採集器匯出的 ZIP')
            files = set(names)
            for run in {n.split('/')[0] for n in names}:
                for table in ('session', 'events', 'samples'):
                    if f'{run}/{table}.csv' not in files:
                        raise ValueError('場次缺少 ' + table)
            if z.testzip():
                raise ValueError('ZIP CRC 錯誤')
        return 'recorder'
    raise ValueError('只接受手記 JSON 或原生紀錄 ZIP')


def publish(src, dest, expected):
    if dest.exists():
        if digest(dest) != expected:
            raise ValueError('同名檔案內容不符，保留雙方，請另行核對')
        return '已存在，核對一致'
    # Put the temporary file on the same share for a same-directory rename.
    with tempfile.NamedTemporaryFile(dir=dest.parent, suffix='.partial', delete=False) as output:
        tmp = Path(output.name)
        with src.open('rb') as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b''):
                output.write(chunk)
        output.flush()
        os.fsync(output.fileno())
    if digest(tmp) != expected:
        raise ValueError('暫存回讀失敗，未發布')
    if os.name == 'nt':
        tmp.rename(dest)  # Windows refuses to replace an existing destination
    else:
        os.link(tmp, dest)
        tmp.unlink()
    if digest(dest) != expected:
        raise ValueError('發布後回讀失敗，請保留原機檔案')
    return '已寫入並回讀一致'


def process(action, source, folder=None):
    src = Path(source)
    ext = src.suffix.lower()
    sha = digest(src)
    kind = check_payload(src, ext)
    if digest(src) != sha:
        raise ValueError('驗證期間來源已變更，請重新選檔')
    name = 'EL600-' + sha + ext
    if action in ('verify', 'restore'):
        if src.name != name or src.parent.name != kind:
            raise ValueError('請選歸檔目錄內以完整 SHA-256 命名的檔案')
        if action == 'verify':
            return '摘要與格式一致 · ' + name
    if not folder or not Path(folder).is_dir():
        raise ValueError('請選已連線的既有資料夾')
    dest = Path(folder)
    if action == 'archive':
        dest = dest / 'EL600' / kind
        dest.mkdir(parents=True, exist_ok=True)
    result = publish(src, dest / name, sha)
    return result + ' · ' + str(dest / name)


def gui():
    import tkinter as tk
    from tkinter import filedialog, messagebox
    from concurrent.futures import ThreadPoolExecutor
    root = tk.Tk()
    root.title('EL600  離線歸檔')
    root.geometry('640x400')
    pool = ThreadPoolExecutor(max_workers=1)
    tk.Label(root, text='先選檔案，再選資料夾。來源保留，重複匯入會核對內容。',
             wraplength=580, pady=15).pack()
    bar = tk.Frame(root)
    bar.pack()
    log = tk.Text(root, wrap='char', padx=12, pady=10)
    log.pack(fill='both', expand=True, padx=12, pady=12)
    def run(action):
        sources = filedialog.askopenfilenames(title='選擇完整備份' if action=='archive' else '選擇已歸檔檔案',
                                             filetypes=[('EL600', '*.json *.zip')])
        if not sources:
            return
        folder = None
        if action != 'verify':
            folder = filedialog.askdirectory(mustexist=True, title='選擇 NAS 共用資料夾' if action=='archive' else '選擇還原位置')
            if not folder:
                return
        for b in bar.winfo_children():
            b.configure(state='disabled')
        todo = list(sources)
        def pump(future=None):
            if future is not None:
                if not future.done():
                    root.after(120, pump, future)
                    return
                try:
                    line = 'PASS  ' + future.result()
                except Exception as e:
                    line = 'FAIL  ' + str(e)
                log.insert('end', line+'\n')
                log.see('end')
            if todo:
                src = todo.pop(0)
                log.insert('end', Path(src).name+'\n')
                root.after(120, pump, pool.submit(process, action, src, folder))
            else:
                for b in bar.winfo_children():
                    b.configure(state='normal')
        pump()
    for action,label in [('archive','歸檔到 NAS'),('verify','重新核對'),('restore','還原到電腦')]:
        tk.Button(bar, text=label, command=lambda a=action: run(a), padx=12,pady=8).pack(side='left',padx=5)
    def close():
        if any(str(b['state'])=='disabled' for b in bar.winfo_children()):
            messagebox.showinfo('正在處理','請等本批檔案完成再關閉。')
        else:
            root.destroy()
    root.protocol('WM_DELETE_WINDOW',close)
    root.mainloop()
    pool.shutdown()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', nargs='?', choices=['archive','verify','restore'])
    parser.add_argument('source', nargs='?')
    parser.add_argument('folder', nargs='?')
    args=parser.parse_args()
    if args.action is None:
        gui()
    elif not args.source:
        parser.error('source required')
    else:
        try:
            print('PASS',process(args.action,args.source,args.folder))
        except Exception as err:
            raise SystemExit('FAIL '+str(err))
