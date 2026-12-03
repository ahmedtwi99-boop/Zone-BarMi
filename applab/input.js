// تحكم بفأرة وكيبورد متصفح الحاسوب (xdotool على شاشة الحاسوب :98).
const { execFile } = require('child_process');
const DISPLAY = process.env.DESK_DISPLAY || ':98';
const KEYS = { enter: 'Return', backspace: 'BackSpace', tab: 'Tab', esc: 'Escape', up: 'Up', down: 'Down', left: 'Left', right: 'Right', selectall: 'ctrl+a', back: 'alt+Left', reload: 'F5', closetab: 'ctrl+w' };

function xdo(args) {
  return new Promise((resolve, reject) => {
    execFile('xdotool', args, { env: { ...process.env, DISPLAY, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' }, timeout: 15000 }, (e, _o, err) => (e ? reject(new Error((err || e.message).slice(0, 200))) : resolve()));
  });
}
const int = (v, max) => Math.max(-max, Math.min(max, Math.round(Number(v) || 0)));

async function run(b) {
  switch (b.type) {
    case 'move': return xdo(['mousemove_relative', '--', String(int(b.dx, 600)), String(int(b.dy, 600))]);
    case 'click': return xdo(['click', b.button === 3 ? '3' : '1']);
    case 'dblclick': return xdo(['click', '--repeat', '2', '--delay', '90', '1']);
    case 'down': return xdo(['mousedown', '1']);
    case 'up': return xdo(['mouseup', '1']);
    case 'scroll': return xdo(['click', '--repeat', '3', '--delay', '20', b.dir === 'up' ? '4' : '5']);
    case 'key':
      if (!Object.prototype.hasOwnProperty.call(KEYS, b.key)) throw new Error('زر غير معروف');
      return xdo(['key', '--clearmodifiers', KEYS[b.key]]);
    case 'text': {
      const back = Math.max(0, int(b.back, 500));
      const text = String(b.text || '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 1000);
      if (back) await xdo(['key', '--delay', '8', ...Array(back).fill('BackSpace')]);
      if (text) await xdo(['type', '--delay', '12', '--', text]);
      return;
    }
    default: throw new Error('أمر غير معروف');
  }
}
// بالترتيب، أمر بعد أمر، عشان الحروف ما تتلخبط
let chain = Promise.resolve();
module.exports = function input(b) { const p = chain.then(() => run(b)); chain = p.catch(() => {}); return p; };
