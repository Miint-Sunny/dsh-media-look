#!/bin/sh
# 在临时目录里搭一套只给卡片和配置页检查用的 DSH：网页模板的 profile、链接本仓库、脚本模型和预设结果。
# 不碰 ~/.dsh 和 ~/.media-look；没有 DEEPSEEK_API_KEY 也能跑，不调用真模型；联网只有对云端地址的连通探测。
# 用法：sh scripts/ui-check.sh [目录]，默认 .local/ui-env；最后打印启动命令。
set -eu
REPO=$(cd "$(dirname "$0")/.." && pwd)
V=${1:-"$REPO/.local/ui-env"}
mkdir -p "$V"; V=$(cd "$V" && pwd)
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
rm -rf "$V/home" "$V/look-home" "$V/samples" "$V/work"
mkdir -p "$V/look-home/private" "$V/samples" "$V/work"
# 云端开关全关、没有密钥文件，脚本里的调用都不会出网。
printf '{\n  "allowedRoots": ["%s"],\n  "router": { "power": "ac", "pluggedCloudWhenSlow": false, "batteryCloudFirst": false },\n  "ocr": { "pluggedCloudWhenSlow": false, "batteryCloudFirst": false }\n}\n' "$V/samples" > "$V/look-home/config.json"
python3 -I - "$V/samples/photo.png" <<'PY'
import struct, zlib, sys
W, H = 1200, 800; rows = bytearray()
for y in range(H):
    rows.append(0)
    for x in range(W): rows += bytes((x * 255 // W, y * 255 // H, 150 if (x // 100 + y // 100) % 2 else 90))
def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
open(sys.argv[1], 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(bytes(rows), 9)) + chunk(b'IEND', b''))
PY
python3 -I - "$V/work/report.txt" <<'PY'
import sys
pages = []
for n in range(1, 5):
    body = [f'第 {n} 页  合同条款'] + [f'第 {n}.{i} 条 双方应按约定履行义务。' for i in range(1, 30)]
    if n in (2, 4): body.insert(5, f'第 {n}.5 条 任何一方违约的，应向守约方支付合同总额百分之二十的违约金。')
    pages.append('\n'.join(body))
open(sys.argv[1], 'w', encoding='utf-8').write('\f'.join(pages))
PY
/usr/sbin/cupsfilter "$V/work/report.txt" > "$V/samples/report.pdf" 2>/dev/null
/usr/bin/say -v Tingting -o "$V/work/speech.aiff" "这是一段测试录音。会议决定把预算推迟到下个月再讨论，请大家先准备材料。"
/usr/bin/afconvert -f m4af -d aac "$V/work/speech.aiff" "$V/samples/speech.m4a"
python3 -I -c "import sys; open(sys.argv[1], 'w', encoding='utf-8').write('这是一段较长的测试录音，用来检查转写时卡片上的进度和停止按钮。' * 30)" "$V/work/long.txt"
/usr/bin/say -v Tingting -f "$V/work/long.txt" -o "$V/work/long.aiff"
/usr/bin/afconvert -f m4af -d aac "$V/work/long.aiff" "$V/samples/long.m4a"
dsh_() { env -u DEEPSEEK_API_KEY DSH_HOME="$V/home" DSH_TELEMETRY_MODE=DISABLED MEDIA_LOOK_HOME="$V/look-home" npm_config_update_notifier=false "$DSH" "$@" </dev/null; }
cd "$V/work"
dsh_ --profile lookui --from-default-profile web --dump-config > /dev/null
npm_config_offline=true npm_config_ignore_scripts=true dsh_ plugin --profile lookui link "$REPO"
cp "$REPO/test/ui/look-fixture.mjs" "$REPO/test/ui/look-stub.mjs" "$REPO/test/ui/fixture.patch.yml" "$V/home/profiles/lookui/"
echo "启动（打印的 dsh web 地址带一次性令牌，在浏览器里打开）："
echo "cd '$V/work' && env -u DEEPSEEK_API_KEY DSH_HOME='$V/home' MEDIA_LOOK_HOME='$V/look-home' LOOK_FIXTURE_DIR='$V/samples' MEDIA_LOOK_REPO='$REPO' DSH_TELEMETRY_MODE=DISABLED '$DSH' --profile lookui --patch '$V/home/profiles/lookui/fixture.patch.yml' --port 3091 --no-open"
echo "新会话里发 [[real]]、[[stub]]、[[audio]]、[[slow]] 或 [[sub]]，分别跑真实样本、预设状态、长录音进度、停止和子智能体。"
