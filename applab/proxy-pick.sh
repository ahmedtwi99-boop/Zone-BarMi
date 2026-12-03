#!/usr/bin/env bash
# يجيب بروكسيات HTTP مجانية لدولة معيّنة من قوائم عامة محدّثة، يفحصها كلها، ويطبع أسرع واحد شغال (ip:port).
# الاستخدام: proxy-pick.sh SA     أو  proxy-pick.sh WORLD
set -u
CC=$(echo "${1:-}" | tr '[:lower:]' '[:upper:]')
[[ "$CC" =~ ^([A-Z]{2}|WORLD)$ ]] || { echo "رمز دولة غير صحيح" >&2; exit 2; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
lc=$(echo "$CC" | tr '[:upper:]' '[:lower:]')
API="https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=protocolipport&format=text"
if [ "$CC" = WORLD ]; then
  URLS=("$API" "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt")
else
  URLS=("$API&country=$lc"
        "https://cdn.jsdelivr.net/gh/proxyscrape/free-proxy-list@main/proxies/countries/$lc/http/data.txt"
        "https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/countries/$CC/data.txt")
fi
for u in "${URLS[@]}"; do curl -sf -m 20 "$u" >> "$T/raw" || true; echo >> "$T/raw"; done
# سطور http فقط (أو ip:port بدون بروتوكول)، ونستبعد العناوين الداخلية
tr -d '\r' < "$T/raw" | grep -E '^(https?://)?([0-9]{1,3}\.){3}[0-9]{1,3}:[0-9]{1,5}$' | sed -E 's#^https?://##' \
  | grep -Ev '^(0|10|127)\.|^192\.168\.|^169\.254\.|^172\.(1[6-9]|2[0-9]|3[01])\.' | awk '!s[$0]++' | head -n 300 > "$T/list"
N=$(wc -l < "$T/list")
echo "مرشحين $CC: $N" >&2
[ "$N" -gt 0 ] || exit 1
# فحص HTTPS مع التحقق من الشهادة (اللي يعبث بالتشفير ينرفض)
xargs -P 40 -I{} sh -c 'r=$(curl -s -o /dev/null -m 10 -w "%{http_code} %{time_total}" -x "http://$1" https://api.ipify.org); case "$r" in 200\ *) echo "${r#200 } $1";; esac' _ {} < "$T/list" | sort -n > "$T/ok"
echo "الشغالة: $(wc -l < "$T/ok")" >&2
[ -s "$T/ok" ] || exit 1
head -n 5 "$T/ok" >&2
head -n 1 "$T/ok" | awk '{print $2}'
