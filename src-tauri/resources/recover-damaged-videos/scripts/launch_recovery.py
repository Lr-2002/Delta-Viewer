#!/usr/bin/env python3
"""Optional desktop entry for the same batch recovery CLI on all three systems."""

from collections import deque
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Thread
import os
import re
import subprocess
import sys

from recover_videos import DEFAULT_OUTPUT, RecoveryError, open_results


def run_batch(folder, messages):
    script = Path(__file__).with_name('recover_videos.py')
    try:
        with subprocess.Popen(
            [sys.executable, '-X', 'utf8', '-u', str(script), folder],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding='utf-8',
            errors='replace', creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
        ) as child:
            for line in child.stdout:
                messages.put(line.rstrip())
            messages.put(child.wait())
    except OSError as exc:
        messages.put(str(exc))
        messages.put(1)


def main():
    if sys.version_info < (3, 11):
        print('Python 3.11 or later is required.', file=sys.stderr)
        return 1
    try:
        import tkinter as tk
        from tkinter import filedialog, messagebox, ttk
    except ImportError:
        print('Tk is required for the folder picker. For command line use, run recover_videos.py.', file=sys.stderr)
        return 1
    try:
        window = tk.Tk()
    except tk.TclError as exc:
        print(f'Cannot open the folder picker: {exc}', file=sys.stderr)
        return 1

    window.title('一键恢复损坏视频')
    window.minsize(540, 200)
    panel = ttk.Frame(window, padding=20)
    panel.pack(fill='both', expand=True)
    status = tk.StringVar(value='选择录制文件夹，自动检查并恢复其中的视频。')
    ttk.Label(panel, textvariable=status, wraplength=500, justify='left').pack(anchor='w', pady=(0, 12))
    progress = ttk.Progressbar(panel, mode='determinate')
    progress.pack(fill='x', pady=(0, 16))
    buttons = ttk.Frame(panel)
    buttons.pack(fill='x')
    result_folder = None

    def show_results():
        try:
            open_results(result_folder)
        except (OSError, RecoveryError) as exc:
            messagebox.showerror('打开结果文件夹失败', str(exc), parent=window)

    def choose_folder():
        nonlocal result_folder
        folder = filedialog.askdirectory(parent=window, title='选择录制文件夹', mustexist=True)
        if not folder:
            return
        result_folder = Path(folder) / DEFAULT_OUTPUT
        start.state(['disabled'])
        results.state(['disabled'])
        progress.configure(value=0)
        status.set('正在扫描所选文件夹…')
        messages = SimpleQueue()
        log_tail = deque(maxlen=4)
        summary = ''
        # A closed window should not interrupt an active batch.
        Thread(target=run_batch, args=(folder, messages)).start()

        def poll():
            nonlocal summary
            for _ in range(100):
                try:
                    item = messages.get_nowait()
                except Empty:
                    break
                if isinstance(item, int):
                    start.state(['!disabled'])
                    if item == 0:
                        progress.configure(value=progress['maximum'])
                        status.set(summary or '处理完成')
                        results.state(['!disabled'])
                    else:
                        status.set('处理未完成')
                        messagebox.showerror('视频恢复失败', '\n'.join(log_tail), parent=window)
                    return
                log_tail.append(item)
                match = re.match(r'^# (\d+)/(\d+)：(.+)', item)
                if match:
                    index, total, detail = match.groups()
                    finished = int(index) - int(detail.startswith('正在检查 '))
                    progress.configure(maximum=int(total), value=finished)
                    status.set(f'{index}/{total}  {detail}')
                elif item.startswith('处理 '):
                    summary = item
            window.after(80, poll)

        poll()

    start = ttk.Button(buttons, text='选择文件夹并开始', command=choose_folder)
    start.pack(side='left')
    results = ttk.Button(buttons, text='打开结果文件夹', command=show_results)
    results.pack(side='right')
    results.state(['disabled'])
    window.mainloop()
    return 0


if __name__ == '__main__':
    sys.exit(main())
