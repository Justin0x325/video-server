// SPDX-License-Identifier: GPL-3.0-only
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { localMediaEnv } = require('./child-env');
const { readMergeInfo } = require('./merge-plan');

function resolveFfmpeg(name) {
  const executable = process.platform === 'win32' ? name + '.exe' : name;
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    const file = path.join(directory.replace(/^"(.*)"$/, '$1'), executable);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch (_) { /* Try the next directory. */ }
  }
  return null;
}

function probeVideoInfo(ffprobePath, file, task, rejectToolErrors = false) {
  return new Promise((resolve, reject) => {
    const child = execFile(ffprobePath, ['-v', 'error', '-show_data_hash', 'sha256',
      '-show_entries', 'stream=codec_type,codec_name,codec_tag_string,profile,level,width,height,pix_fmt,sample_aspect_ratio,r_frame_rate,time_base,extradata_hash,sample_rate,channels,channel_layout,bit_rate,color_range,color_space,color_transfer,color_primaries,field_order:format=duration,bit_rate,size', '-of', 'json', file],
      { timeout: 30000, env: localMediaEnv() }, (err, stdout) => {
        if (task?.child === child) delete task.child;
        if (err) {
          if (rejectToolErrors && (typeof err.code === 'string' || err.killed)) {
            return reject(Object.assign(new Error('视频检查工具无法运行，请检查安装与权限后重试'), { code: 'LOCAL_MEDIA_TOOL_ERROR', cause: err }));
          }
          return resolve(null);
        }
        try { resolve(readMergeInfo(JSON.parse(stdout))); }
        catch (_) { resolve(null); }
      });
    if (task) task.child = child;
  });
}

async function probeDownloadedMedia(file) {
  const ffprobe = resolveFfmpeg('ffprobe');
  if (!ffprobe) return null;
  const info = await probeVideoInfo(ffprobe, file);
  if (!info || !(info.duration > 0 && info.w > 0 && info.h > 0)) return null;
  return {
    duration_seconds: info.duration, width: info.w, height: info.h, video_codec: info.codec || null,
    frame_rate: info.video.r_frame_rate || null, bitrate_bps: info.formatBitrate || null,
    size_bytes: info.fileSize || null, audio_codec: info.audioStream?.codec_name || null,
    audio_sample_rate: Number(info.audioStream?.sample_rate) || null, audio_channels: info.audioStream?.channels ?? null,
  };
}

module.exports = { resolveFfmpeg, probeVideoInfo, probeDownloadedMedia };
