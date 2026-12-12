#!/usr/bin/env bash
#
# 上传链缓存命中实验：同一文件传两次，冷缓存 / 热缓存各一次。
#
# 观测点：FileUploadService 的 event=upload_done 汇总行
#   冷缓存（Redis 无 key） → cacheHits=0，avgMissMs 接近 Ollama 单次延迟
#   热缓存（key 已存在）   → cacheHits=chunks，avgMissMs=0.00
#
# 用法：
#   TOKEN=<登录返回的 token> ./scripts/upload-cache-experiment.sh sample.txt
#   TOKEN=<token> KB_ID=1 BASE_URL=http://localhost:8080 LOG_FILE=logs/app.log \
#       ./scripts/upload-cache-experiment.sh sample.txt
#
# 拿 TOKEN：
#   curl -s -X POST http://localhost:8080/api/auth/login \
#     -H 'Content-Type: application/json' \
#     -d '{"username":"<user>","password":"<pass>"}'
#
# 注意：只删除 embedding:* 前缀的 key，不会 FLUSHDB，避免清掉同库其它数据。

set -euo pipefail

BASE_URL=${BASE_URL:-http://localhost:8080}
KB_ID=${KB_ID:-1}
LOG_FILE=${LOG_FILE:-logs/app.log}
FILE=${1:-}
TOKEN=${TOKEN:-}
REDIS_CONTAINER=${REDIS_CONTAINER:-ai-kb-redis}

fail() { printf 'ERROR: %s\n' "$1" >&2; exit 1; }

[ -n "$FILE" ] || fail "缺少参数：脚本第一个参数应为待上传文件路径"
[ -f "$FILE" ] || fail "文件不存在：$FILE"
[ -n "$TOKEN" ] || fail "缺少 TOKEN 环境变量（登录 /api/auth/login 后取 token）"
[ -f "$LOG_FILE" ] || fail "找不到日志文件 $LOG_FILE（确认应用已启动，且工作目录为项目根）"

FILE_ABS=$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")
FILE_SIZE=$(wc -c < "$FILE_ABS" | tr -d ' ')

# ---- Redis 访问方式：本机 redis-cli 优先，否则借 docker 容器 ----
if command -v redis-cli >/dev/null 2>&1; then
    REDIS=(redis-cli)
elif docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$REDIS_CONTAINER"; then
    REDIS=(docker exec -i "$REDIS_CONTAINER" redis-cli)
else
    fail "既没有本机 redis-cli，也找不到运行中的容器 $REDIS_CONTAINER"
fi

cache_key_count() { "${REDIS[@]}" --scan --pattern 'embedding:*' | wc -l | tr -d ' '; }

purge_cache() {
    local before
    before=$(cache_key_count)
    if [ "$before" -gt 0 ]; then
        "${REDIS[@]}" --scan --pattern 'embedding:*' \
            | xargs -r -n 200 "${REDIS[@]}" DEL >/dev/null
    fi
    printf 'cache: embedding:* keys %s -> %s\n' "$before" "$(cache_key_count)"
}

# 从汇总行里取 "key=value" 的 value
field() {
    printf '%s\n' "$1" | grep -o "$2=[^ ]*" | head -1 | cut -d= -f2
}

upload() {
    curl -sS -X POST "$BASE_URL/api/files/upload?knowledgeBaseId=$KB_ID" \
        -H "Authorization: Bearer $TOKEN" \
        -F "file=@$FILE_ABS" \
        -w '\nHTTP=%{http_code} total=%{time_total}s'
}

# 上传并从日志里取回本次的汇总行（按 fileId 精确配对，避免读到上一次的行）
run_once() {
    local label=$1 resp body file_id line
    resp=$(upload)
    body=$(printf '%s\n' "$resp" | sed '$d')
    printf '%s\n' "$resp" | tail -1

    file_id=$(printf '%s' "$body" | sed -n 's/.*"fileId":\([0-9]*\).*/\1/p')
    if [ -z "$file_id" ]; then
        fail "上传失败，响应：$body"
    fi

    line=$(grep "event=upload_done fileId=$file_id " "$LOG_FILE" | tail -1 || true)
    if [ -z "$line" ]; then
        fail "日志里没有 fileId=$file_id 的汇总行（检查 $LOG_FILE 与 root 级别）"
    fi

    printf '%s fileId=%s chunks=%s embedCalls=%s cacheHits=%s embedMs=%s avgEmbedMs=%s avgMissMs=%s totalMs=%s\n' \
        "$label" "$file_id" \
        "$(field "$line" chunks)" \
        "$(field "$line" embedCalls)" \
        "$(field "$line" cacheHits)" \
        "$(field "$line" embedMs)" \
        "$(field "$line" avgEmbedMs)" \
        "$(field "$line" avgMissMs)" \
        "$(field "$line" totalMs)"
}

printf 'file=%s size=%sB base=%s kb=%s\n' "$FILE_ABS" "$FILE_SIZE" "$BASE_URL" "$KB_ID"

purge_cache
COLD=$(run_once 'run=COLD')
printf '%s\n' "$COLD"
HOT=$(run_once 'run=HOT ')
printf '%s\n' "$HOT"

# ---- 判定 ----
cold_hits=$(printf '%s\n' "$COLD" | sed -n 's/.* cacheHits=\([0-9]*\).*/\1/p')
cold_calls=$(printf '%s\n' "$COLD" | sed -n 's/.* embedCalls=\([0-9]*\).*/\1/p')
hot_hits=$(printf '%s\n' "$HOT" | sed -n 's/.* cacheHits=\([0-9]*\).*/\1/p')
hot_calls=$(printf '%s\n' "$HOT" | sed -n 's/.* embedCalls=\([0-9]*\).*/\1/p')

printf '\n-- verdict --\n'
if [ "${cold_hits:-0}" -eq 0 ]; then
    printf 'cold: PASS (cacheHits=0，全部回源)\n'
else
    printf 'cold: CHECK (cacheHits=%s，文件内部存在重复 chunk 时属正常去重)\n' "$cold_hits"
fi
if [ "${hot_hits:-0}" -eq "${hot_calls:-0}" ] && [ "${hot_calls:-0}" -gt 0 ]; then
    printf 'hot : PASS (%s/%s 全部命中)\n' "$hot_hits" "$hot_calls"
else
    printf 'hot : CHECK (cacheHits=%s / embedCalls=%s，未全命中：确认两次文件内容完全一致)\n' \
        "$hot_hits" "$hot_calls"
fi
