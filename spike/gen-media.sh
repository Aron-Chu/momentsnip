#!/usr/bin/env bash
# Regenerates the spike test media (ffmpeg on PATH). 120 s testsrc2 + sine, 640x360 H.264 + AAC, keyframe every 2 s.
set -euo pipefail
cd "$(dirname "$0")" && mkdir -p media && cd media
Q="-hide_banner -loglevel error -y"
ffmpeg $Q -f lavfi -i testsrc2=size=640x360:rate=30 -f lavfi -i "sine=frequency=440:sample_rate=48000" -t 120 \
  -c:v libx264 -preset veryfast -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 -force_key_frames "expr:gte(t,n_forced*2)" \
  -c:a aac -b:a 128k -ac 2 master.mkv
ffmpeg $Q -i master.mkv -c copy moov-end.mp4                       # moov at END (ffmpeg default)
ffmpeg $Q -i master.mkv -c copy -movflags +faststart faststart.mp4  # moov at START
mkdir -p hls-ts hls-fmp4 hls-master/v360 hls-master/v240 hls-aes hls-altaudio/video hls-altaudio/audio hls-live
ffmpeg $Q -i master.mkv -c copy -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_filename hls-ts/seg%03d.ts hls-ts/index.m3u8
ffmpeg $Q -i master.mkv -c copy -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_type fmp4 -hls_fmp4_init_filename init.mp4 \
  -hls_segment_filename hls-fmp4/seg%03d.m4s hls-fmp4/index.m3u8
cp hls-ts/*.ts hls-ts/index.m3u8 hls-master/v360/
ffmpeg $Q -i master.mkv -vf scale=426:240 -c:v libx264 -preset veryfast -g 60 -keyint_min 60 -sc_threshold 0 \
  -force_key_frames "expr:gte(t,n_forced*2)" -c:a aac -b:a 96k -f hls -hls_time 4 -hls_playlist_type vod \
  -hls_segment_filename hls-master/v240/seg%03d.ts hls-master/v240/index.m3u8
cat > hls-master/master.m3u8 <<'M3U'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=426x240,CODECS="avc1.64001e,mp4a.40.2"
v240/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"
v360/index.m3u8
M3U
node -e "require('fs').writeFileSync('hls-aes/key.bin', require('crypto').randomBytes(16))"
printf 'key.bin\nhls-aes/key.bin\n' > hls-aes/keyinfo.txt
ffmpeg $Q -i master.mkv -c copy -f hls -hls_time 4 -hls_playlist_type vod -hls_key_info_file hls-aes/keyinfo.txt \
  -hls_segment_filename hls-aes/seg%03d.ts hls-aes/index.m3u8
rm hls-aes/keyinfo.txt
ffmpeg $Q -i master.mkv -map 0:v -c copy -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_filename hls-altaudio/video/seg%03d.ts hls-altaudio/video/index.m3u8
ffmpeg $Q -i master.mkv -map 0:a -c copy -f hls -hls_time 4 -hls_playlist_type vod -hls_segment_filename hls-altaudio/audio/seg%03d.ts hls-altaudio/audio/index.m3u8
cat > hls-altaudio/master.m3u8 <<'M3U'
#EXTM3U
#EXT-X-VERSION:4
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/index.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aud"
video/index.m3u8
M3U
# "live" = same media playlist without #EXT-X-ENDLIST / PLAYLIST-TYPE
grep -v -E "ENDLIST|PLAYLIST-TYPE" hls-ts/index.m3u8 | sed 's#seg#../hls-ts/seg#' > hls-live/index.m3u8
