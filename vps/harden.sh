#!/usr/bin/env bash
# تقوية السيرفر: جدار ناري + fail2ban + تحديثات أمنية تلقائية + صلاحيات الملفات + SSH بالمفتاح فقط (إذا فيه مفتاح مسجّل).
# يُشغَّل تلقائيًا من setup.sh، وآمن لو تكرر تشغيله.
set -u
[ "$(id -u)" -eq 0 ] || { echo "شغّله كـ root"; exit 1; }
cd "$(dirname "$0")/.."
export DEBIAN_FRONTEND=noninteractive

apt-get install -y ufw fail2ban unattended-upgrades >/dev/null 2>&1 || echo "⚠️ ما قدرت أثبّت بعض أدوات الحماية"

# 1) جدار ناري: كل شي داخل ممنوع إلا SSH. (النفق يتصل للخارج فما يحتاج منفذ مفتوح)
if command -v ufw >/dev/null 2>&1; then
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw limit 22/tcp >/dev/null
  ufw deny out to 169.254.169.254 >/dev/null 2>&1   # يمنع قراءة أسرار cloud-init (metadata) من أي برنامج على السيرفر
  ufw --force enable >/dev/null && echo "✅ الجدار الناري شغّال (SSH فقط)"
fi

# 2) fail2ban لحماية SSH من التخمين
if command -v fail2ban-client >/dev/null 2>&1; then
  mkdir -p /etc/fail2ban/jail.d
  cat > /etc/fail2ban/jail.d/zb.local <<'J'
[sshd]
enabled = true
maxretry = 4
findtime = 10m
bantime = 12h
J
  systemctl enable --now fail2ban >/dev/null 2>&1; systemctl restart fail2ban >/dev/null 2>&1 && echo "✅ fail2ban شغّال"
fi

# 3) تحديثات أمنية تلقائية
if [ -d /etc/apt/apt.conf.d ] && command -v unattended-upgrade >/dev/null 2>&1; then
  printf 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n' > /etc/apt/apt.conf.d/20auto-upgrades
  echo "✅ التحديثات الأمنية تلقائية"
fi

# 4) صلاحيات الملفات الحساسة
chmod 600 .env 2>/dev/null; chmod 700 logs 2>/dev/null; chmod 700 .git 2>/dev/null
# توكن قديم ممكن يكون مخزّن في إعداد git من نسخة سابقة: ننظّفه
if [ -d .git ]; then
  CUR="$(git remote get-url origin 2>/dev/null || true)"
  case "$CUR" in https://*@github.com/*) git remote set-url origin "https://github.com/${CUR#*@github.com/}" && echo "✅ نظّفت التوكن من إعداد git";; esac
fi

# 5) SSH: ممنوع كلمة السر فقط إذا فيه مفتاح SSH مسجّل (عشان ما تقفل على نفسك)
if [ -s /root/.ssh/authorized_keys ] && [ -d /etc/ssh/sshd_config.d ]; then
  cat > /etc/ssh/sshd_config.d/99-zb-hardening.conf <<'S'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
MaxAuthTries 3
LoginGraceTime 20
S
  if sshd -t 2>/dev/null; then systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null; echo "✅ SSH بالمفتاح فقط"; else rm -f /etc/ssh/sshd_config.d/99-zb-hardening.conf; echo "⚠️ إعداد SSH فيه مشكلة، تركته كما هو"; fi
else
  echo "ℹ️ ما فيه مفتاح SSH مسجّل — تركت دخول كلمة السر (استخدم: bash vultr.sh sshkey ثم أعد البناء)"
fi

# 6) تنبيه تليجرام عند دخول SSH ناجح
if [ -f .env ]; then
  cat > /etc/profile.d/zb-ssh-alert.sh <<A
if [ -n "\${SSH_CONNECTION:-}" ] && [ -z "\${ZB_ALERTED:-}" ]; then
  export ZB_ALERTED=1
  T=\$(grep -E '^TELEGRAM_BOT_TOKEN=' $(pwd)/.env | cut -d= -f2- | tr -d "\\"'"); C=\$(grep -E '^TELEGRAM_CHAT_ID=' $(pwd)/.env | cut -d= -f2- | tr -d "\\"'")
  [ -n "\$T" ] && [ -n "\$C" ] && curl -s -m 8 -X POST "https://api.telegram.org/bot\$T/sendMessage" -d chat_id="\$C" --data-urlencode "text=🔐 دخول SSH على سيرفر Zone-BarMi من \${SSH_CONNECTION%% *}" >/dev/null 2>&1 &
fi
A
  chmod 644 /etc/profile.d/zb-ssh-alert.sh
fi
echo "== انتهت التقوية =="
