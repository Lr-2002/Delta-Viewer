#!/usr/bin/env python3
"""Batch salvage of H.264 MP4/MOV files whose sample index is missing."""
from argparse import ArgumentParser
from collections import Counter
from fractions import Fraction
from pathlib import Path
from tempfile import TemporaryDirectory
import csv
import datetime as dt
import errno
import hashlib
import json
import mmap
import os
import re
import shutil
import struct
import subprocess
import sys

VIDEO_EXTENSIONS = {'.mp4', '.mov', '.m4v'}
DEFAULT_OUTPUT = '视频恢复结果'
FFMPEG = os.environ.get('DOHC_FFMPEG', 'ffmpeg')
FFPROBE = os.environ.get('DOHC_FFPROBE')
FF = [FFMPEG, '-nostdin', '-hide_banner']


class RecoveryError(Exception):
    pass


def command(args, *, cwd=None):
    return subprocess.run(
        args, cwd=cwd, capture_output=True, encoding='utf-8', errors='replace',
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
    )


def checked(args, *, cwd=None):
    p = command(args, cwd=cwd)
    if p.returncode:
        text = p.stderr.strip().splitlines()
        raise RecoveryError('；'.join(text[-3:])[:500] if text else '处理程序未能完成')
    return p.stdout


def properties(path):
    if FFPROBE and (shutil.which(FFPROBE) or Path(FFPROBE).is_file()):
        p = command([FFPROBE, '-v', 'error', '-select_streams', 'v:0', '-show_streams', '-of', 'json', str(path)])
        return json.loads(p.stdout or '{}').get('streams', []), p.stderr
    p = command(FF + ['-i', str(path)])
    line = next((row for row in p.stderr.splitlines() if 'Video:' in row), '')
    match = re.search(r'Video:\s+([^,]+),\s*([^,\s]+).*?(\d{2,5})x(\d{2,5})', line)
    if not match:
        return [], p.stderr
    return [{'codec_name': match.group(1).strip(), 'pix_fmt': match.group(2).strip(),
             'width': int(match.group(3)), 'height': int(match.group(4))}], p.stderr


def verify(path):
    with TemporaryDirectory(prefix='.video-recovery-verify-') as temp:
        output = Path(temp) / 'checked.mp4'
        p = command(FF + ['-v', 'error', '-xerror', '-err_detect', 'explode', '-threads', '8',
                          '-i', str(path), '-map', '0:v:0', '-an', '-c:v', 'mpeg4',
                          '-progress', 'pipe:1', '-movflags', '+faststart', '-y', str(output)])
        frames = re.findall(r'^frame=(\d+)$', p.stdout, re.M)
        count = int(frames[-1]) if frames else 0
        return not p.returncode and count > 0, count, p.stderr.strip()


def media_boxes(m):
    i = 0
    while i + 8 <= len(m):
        size, typ = struct.unpack_from('>I4s', m, i)
        header = 8
        if size == 1:
            if i + 16 > len(m):
                break
            size, = struct.unpack_from('>Q', m, i + 8)
            header = 16
        elif not size:
            size = len(m) - i
        if size < header:
            break
        end = min(i + size, len(m))
        yield typ, i + header, end
        i += size


def extract_segments(path, raw):
    """Return the output offsets of each candidate picture; no damaged bytes are invented."""
    if path.stat().st_size < 16:
        raise RecoveryError('文件为空或短到无法包含视频')
    with path.open('rb') as src, mmap.mmap(src.fileno(), 0, access=mmap.ACCESS_READ) as m:
        boxes = list(media_boxes(m))
        if any(typ == b'moov' for typ, _, _ in boxes):
            raise RecoveryError('MP4 有索引，但解码失败；不能安全地按缺索引方式恢复')
        parts = [(start, end) for typ,start,end in boxes if typ == b'mdat']
        if len(parts) != 1 or any(typ == b'moof' for typ, _, _ in boxes):
            raise RecoveryError('未找到可安全提取的单段 MP4 媒体数据')
        i, end = parts[0]
        pictures, types = [], Counter()
        with raw.open('wb') as out:
            while i + 4 < end:
                size, = struct.unpack_from('>I', m, i)
                last = i + 4 + size
                nal = m[i+4]
                typ = nal & 31
                if not size or last > end or nal & 128 or typ not in {1,5,6,7,8,9,10,11,12}:
                    break
                if typ in (1,5):
                    if not (types[7] and types[8]) or size < 2:
                        break
                    # Supported recorder layout has a single VCL slice per picture.
                    # first_mb_in_slice=0 is the leading one bit in Exp-Golomb.
                    if not m[i+5] & 128:
                        raise RecoveryError('检测到多切片 H.264，无法安全确定逐帧边界')
                    pictures.append(out.tell())
                types[typ] += 1
                out.write(b'\x00\x00\x00\x01')
                out.write(m[i+4:last])
                i = last
        if not pictures or not types[5]:
            raise RecoveryError('未找到带 SPS/PPS 和关键帧的连续 H.264 视频数据')
        return pictures, end-i


def fps_from_stream(raw):
    with TemporaryDirectory(prefix='.video-recovery-fps-') as temp:
        output = Path(temp) / 'probe.mp4'
        p = command(FF + ['-loglevel', 'info', '-f', 'h264', '-i', str(raw), '-map', '0:v:0',
                          '-frames:v', '1', '-c:v', 'copy', '-f', 'mp4', '-y', str(output)])
    line = next((row for row in p.stderr.splitlines() if 'Video:' in row), '')
    match = re.search(r'Video:.*?,\s*([0-9]+(?:\.[0-9]+)?)\s+fps\b', line)
    if not match:
        return None
    try:
        fps = Fraction(match.group(1))
    except (ValueError, ZeroDivisionError):
        return None
    return fps if 1 <= fps <= 240 else None


def bounded_frame_count(x):
    return x if type(x) is int and 0 < x <= 2_000_000 else None


def same_recording_count(path):
    """Read direct recorder metadata; never use another segment's or camera's count."""
    # Detached clips may carry a local receipt based on verified capture evidence.
    receipt = path.with_name(path.name+'.recovery.json')
    if receipt.is_file() and not receipt.is_symlink() and receipt.stat().st_size <= 16_384:
        try:
            value = json.loads(receipt.read_bytes())
            count = bounded_frame_count(value.get('expected_frames'))
            if (value.get('schema') == 'delta.video-recovery.reference.v1' and count
                    and value.get('source_bytes') == path.stat().st_size
                    and re.fullmatch(r'[0-9a-f]{64}',value.get('source_sha256',''))):
                with path.open('rb') as f:
                    if hashlib.file_digest(f,'sha256').hexdigest() == value['source_sha256']:
                        return count, '同名补帧依据文件（已匹配原视频）'
        except (OSError, ValueError, TypeError, AttributeError):
            pass
    directory = path.parent
    cam = directory.name if re.fullmatch(r'cam\d+|extension_(?:left|right)|t265_(?:left|right)', directory.name) else None
    if not cam or not re.fullmatch(re.escape(cam)+r'[-_]\d+\.(?:mp4|mov|m4v)', path.name, re.I):
        return None,None
    relative = f'{cam}/{path.name}'
    recording = directory.parent
    for manifest in (recording/'manifest.json', recording/'.session_meta'/'manifest.json'):
        if not manifest.is_file() or manifest.is_symlink() or manifest.stat().st_size > 8*1024**2:
            continue
        try:
            streams = json.loads(manifest.read_bytes()).get('streams', {})
            track = streams.get(cam, {})
            segments = track.get('segments', [])
            for segment in segments:
                if not isinstance(segment,dict) or segment.get('path') not in {relative,path.name}:
                    continue
                count = bounded_frame_count(segment.get('frame_count'))
                if not count and len(segments)==1:
                    count = bounded_frame_count(track.get('frame_count'))
                if count:
                    return count, str(manifest.relative_to(recording))
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    if not re.fullmatch(re.escape(cam)+r'[-_]0+\.(?:mp4|mov|m4v)', path.name, re.I):
        return None,None
    siblings = [p for p in directory.iterdir() if p.is_file() and p.suffix.lower() in VIDEO_EXTENSIONS]
    if siblings != [path]:
        return None,None
    states = recording/'states.jsonl'
    if not states.is_file() or states.is_symlink():
        return None,None
    seen=set()
    try:
        with states.open(encoding='utf-8') as f:
            for index,line in enumerate(f):
                if index >= 2_000_000:
                    return None,None
                row=json.loads(line)
                if (row.get('schema') != 'dohc.recording.h264-state.v1'
                        or row.get('session_id') != recording.name or row.get('persisted_index') != index):
                    return None,None
                seq = row.get('capture_sequences', {}).get(cam)
                if type(seq) is int and row.get('availability', {}).get(cam) is True:
                    seen.add(seq)
                elif seq is not None:
                    return None,None
    except (OSError, ValueError, TypeError, AttributeError):
        return None,None
    return (len(seen),'同录制 states.jsonl 中的有效相机序列') if seen else (None,None)


def remux(raw, fps, output):
    checked(FF + ['-v','error','-fflags','+genpts','-r',str(fps),'-f','h264','-i',str(raw),
                  '-map','0:v:0','-an','-c:v','copy','-movflags','+faststart','-y',str(output)])


def append_black(base, tmp, stream, fps, frames, pad):
    w,h = stream['width'],stream['height']
    fmt = stream.get('pix_fmt','yuv420p')
    if fmt not in {'yuv420p','yuvj420p'}:
        raise RecoveryError('可恢复画面，但此像素格式暂不支持无重编码补黑帧')
    fullrange = fmt == 'yuvj420p' or stream.get('color_range') == 'pc'
    src = f'color=c=black:s={w}x{h}:r={fps},format=yuv420p'
    if fullrange:
        src += ',scale=in_range=tv:out_range=pc,format=yuvj420p'
    black = tmp/'black.mp4'
    padded = tmp/'padded.mp4'
    concat = tmp/'pieces.ffconcat'
    checked(FF + ['-v','error','-f','lavfi','-i',src,'-an','-frames:v',str(pad),'-c:v','libx264',
                  '-threads','8','-preset','veryfast','-profile:v','high','-x264-params',
                  'bframes=0:fullrange='+('on' if fullrange else 'off'),'-y',str(black)])
    concat.write_text(
        f'ffconcat version 1.0\nfile {base.name}\nduration {float(frames/fps):.9f}\nfile {black.name}\n',
        encoding='ascii', newline='\n',
    )
    checked(FF + ['-v','error','-f','concat','-safe','1','-i',concat.name,'-map','0:v:0','-an',
                  '-c:v','copy','-tag:v','avc3','-movflags','+faststart','-y',padded.name], cwd=tmp)
    ok,n,err = verify(padded)
    if not ok or n != frames+pad:
        raise RecoveryError('补黑后的验证未通过：'+(err[:250] or f'实际 {n} 帧'))
    return padded


def publish(path, dest):
    unsupported_link_errors = {errno.EPERM, errno.EACCES, errno.ENOSYS, errno.ENOTSUP, errno.EXDEV}
    for i in range(10000):
        target = dest if not i else dest.with_stem(dest.stem+f'-{i+1}')
        try:
            if os.name == 'nt':
                # Windows rename fails if the destination already exists.
                path.rename(target)
            else:
                try:
                    os.link(path, target)
                except OSError as exc:
                    if exc.errno not in unsupported_link_errors:
                        raise
                    # Some mounted volumes cannot create hard links. Reserve the
                    # name before replacing it with the verified file.
                    with target.open('xb'):
                        pass
                    try:
                        path.replace(target)
                    except BaseException:
                        target.unlink(missing_ok=True)
                        raise
        except FileExistsError:
            continue
        return target
    raise RecoveryError('输出重名过多，请另选输出目录')


def open_results(folder):
    if os.name == 'nt':
        os.startfile(folder)
        return
    opener = 'open' if sys.platform == 'darwin' else 'xdg-open'
    if not shutil.which(opener):
        raise RecoveryError(f'无法打开文件管理器，请手动打开 {folder}')
    subprocess.Popen([opener, str(folder)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def process(src, dest, args):
    row={'文件':str(src)}
    streams, probe_err = properties(src)
    if streams:
        healthy,count,err=verify(src)
        if healthy:
            return {**row,'结果':'正常，已跳过','有效画面帧数':count}
        # An indexed file may sometimes be remuxed losslessly. Do not hide decode failures.
        return {**row,'结果':'未恢复','说明':'已有索引但视频解码异常；此模式不截取内部损坏。'+(err[:180] if err else '')}
    if 'moov atom not found' not in probe_err:
        raise RecoveryError('未识别为缺失 MP4 索引的 H.264 样本：'+probe_err.strip().split('\n')[0][:200])
    dest.parent.mkdir(parents=True,exist_ok=True)
    with TemporaryDirectory(prefix='.video-recovery-', dir=dest.parent) as temp:
        tmp=Path(temp)
        raw=tmp/'recovered.h264'
        offsets, remainder=extract_segments(src,raw)
        fps=args.fps or fps_from_stream(raw) or args.fallback_fps
        if not fps:
            raise RecoveryError('可提取画面，但无法验证原帧率；请提供帧率')
        candidate=tmp/'verified.mp4'
        last_error=''
        ok=False
        n=0
        for drop in (0,1,2,4,8,16,32):
            if drop >= len(offsets):
                break
            if drop:
                with raw.open('r+b') as f:
                    f.truncate(offsets[-drop])
            remux(raw,fps,candidate)
            ok,n,last_error=verify(candidate)
            if ok and n == len(offsets)-drop:
                break
        else:
            ok=False
        if not ok or n!=len(offsets)-drop:
            raise RecoveryError('提取后的连续画面未通过解码验证：'+last_error[:230])
        expected,note = ((args.expected_frames,'用户提供原始帧数') if args.expected_frames else same_recording_count(src))
        pad=0
        msg=['视频轨重新封装，原始逐帧时间戳不可恢复']
        if args.fps:
            msg.append('使用指定帧率')
        elif args.fallback_fps and args.fallback_fps == fps:
            msg.append('若码流未给出固定帧率则采用指定的备用帧率')
        if not expected:
            msg.append('没有同段原始帧数，仅恢复可解码画面')
        elif expected < n:
            msg.append(f'原帧数依据仅 {expected}，小于恢复的 {n} 帧，保留所有画面')
        elif expected > n and not args.no_pad:
            if (expected-n)/fps > args.max_pad_seconds:
                msg.append('预计补黑超过上限，保留可播放画面，请核对原始帧数后重跑')
            else:
                props=properties(candidate)[0][0]
                try:
                    candidate=append_black(candidate,tmp,props,fps,n,expected-n)
                    pad=expected-n
                except RecoveryError as e:
                    msg.append(str(e)+'；保留可播放画面')
        saved=publish(candidate,dest)
        return {**row,'结果':('已恢复并补黑' if pad else '已恢复可播放画面'),
                '有效画面帧数':n,'黑屏帧数':pad,'输出总帧数':n+pad,'原始帧数依据':expected,
                '帧数来源':note,'帧率':str(fps),'输出时长秒':f'{float((n+pad)/fps):.6f}',
                '丢弃的不可解析尾部字节':remainder,'移除的损坏候选帧数':drop,
                '输出':str(saved),'说明':'；'.join(msg)}


def gather(root,out):
    for path,dirs,files in os.walk(root,followlinks=False):
        base=Path(path)
        dirs[:]=sorted(x for x in dirs if x!=DEFAULT_OUTPUT and not x.startswith('.')
                       and base/x!=out and not (base/x).is_symlink())
        for filename in sorted(files):
            p=base/filename
            if not p.is_symlink() and p.is_file() and p.suffix.lower() in VIDEO_EXTENSIONS:
                yield p


def emit(text):
    print(text,flush=True)


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            stream.reconfigure(errors='backslashreplace')
    p=ArgumentParser(description=__doc__)
    p.add_argument('input',type=Path)
    p.add_argument('--output',type=Path)
    p.add_argument('--expected-frames',type=int,help='只在单文件模式指定该文件的已知原始帧数')
    p.add_argument('--fps',type=Fraction,help='明确指定整次运行的帧率')
    p.add_argument('--fallback-fps',type=Fraction,help='仅在无法从码流读取帧率时使用')
    p.add_argument('--no-pad',action='store_true')
    p.add_argument('--max-pad-seconds',type=int,default=600)
    p.add_argument('--open-report',action='store_true')
    args=p.parse_args()
    if not (shutil.which(FFMPEG) or Path(FFMPEG).is_file()):
        p.error('缺少 FFmpeg；请在 Manager 的视频恢复页检查运行环境')
    try:
        src=args.input.resolve(strict=True)
    except OSError as exc:
        p.error(f'无法读取输入：{exc}')
    root=src.parent if src.is_file() else src
    out=args.output.resolve() if args.output else (root/DEFAULT_OUTPUT).resolve()
    if not (src.is_file() or src.is_dir()) or out == root or root.is_relative_to(out):
        p.error('输入类型或输出位置不正确，请选择单独的输出目录')
    if args.expected_frames is not None and (not src.is_file() or not bounded_frame_count(args.expected_frames)):
        p.error('--expected-frames 只能用于单文件，且必须是可信的原始帧数')
    if any(x is not None and not 1<=x<=240 for x in (args.fps,args.fallback_fps)) or args.max_pad_seconds<1:
        p.error('帧率或补黑上限超出范围')
    files=[src] if src.is_file() else list(gather(src,out))
    out.mkdir(parents=True,exist_ok=True)
    cols=['文件','结果','有效画面帧数','黑屏帧数','输出总帧数','原始帧数依据','帧数来源','帧率',
          '输出时长秒','丢弃的不可解析尾部字节','移除的损坏候选帧数','输出','说明']
    stamp=dt.datetime.now().strftime('%Y%m%d-%H%M%S-%f')
    report=out/f'恢复报告-{stamp}.csv'
    counts=Counter()
    with report.open('x', newline='', encoding='utf-8-sig') as f:
        def safe_cell(v):
            return "'"+v if isinstance(v,str) and v[:1] in ('=','+','-','@','\t','\r','\n') else v
        wr=csv.DictWriter(f,fieldnames=cols); wr.writeheader()
        for idx,source in enumerate(files,1):
            rel=source.relative_to(root)
            safe_name=str(rel).replace('\n',' ').replace('\r',' ')
            emit(f'# {idx}/{len(files)}：正在检查 {safe_name}')
            name=out/rel.parent/(rel.stem+'-恢复.mp4')
            try:
                if not name.parent.resolve().is_relative_to(out):
                    raise RecoveryError('输出目录链接指向选定目录之外')
                row=process(source,name,args)
            except (RecoveryError,OSError,ValueError,KeyError,IndexError) as e:
                row={'文件':str(source),'结果':'未恢复','说明':str(e)}
            wr.writerow({k:safe_cell(v) for k,v in row.items()}); f.flush()
            counts[row['结果']]+=1
            emit(f'# {idx}/{len(files)}：{safe_name} · {row["结果"]}')
    total=dict(counts)
    emit(f'处理 {len(files)} 个视频：'+('，'.join(f'{k} {v}' for k,v in total.items()) if files else '未找到可扫描的 MP4/MOV/M4V'))
    emit(f'报告：{report}')
    if args.open_report:
        try:
            open_results(out)
        except (OSError, RecoveryError) as exc:
            emit(str(exc))
    return 0


if __name__ == '__main__':
    sys.exit(main())
