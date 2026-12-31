// 一次性迁移。导出结果含私人群消息，只通过 SSH 管道传给未接入飞书的新实例。
import {readFileSync, writeFileSync, existsSync, renameSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {strict as assert} from 'node:assert';

const [mode, dir] = process.argv.slice(2);
assert(dir && ['export','import'].includes(mode), '需要指定 export/import 和数据目录');
const read = name => JSON.parse(readFileSync(join(dir, name + '.json'),'utf8'));
if (mode === 'export') {
  const {board,addrs,traders}=read('state');
  const {kinds,recent,seen}=read('eagle-alerts');
  const eagle=read('eagle');
  assert(Array.isArray(board) && Array.isArray(eagle) && Array.isArray(kinds));
  const record={state:{board,addrs,traders}, eagle, alerts:{kinds,recent,seen}};
  assert(!process.stdout.isTTY, '不能将群消息输出到终端');
  process.stdout.write(JSON.stringify(record));
} else {
  const incoming=JSON.parse(readFileSync(0,'utf8'));
  const {state,eagle,alerts}=incoming;
  const dest=read('eagle-alerts');
  assert(!Object.keys(dest.devices).length && !dest.queue.length && !dest.recent.length && !dest.seen.length,
    '只允许首次导入，目标已有订阅或提醒');
  assert(!existsSync(join(dir,'state.json')), '目标看板已有数据');
  assert(!existsSync(join(dir,'eagle.json')) || read('eagle').length===0, '目标已有熬鹰记录');
  assert(Array.isArray(eagle) && Array.isArray(state.board) && Array.isArray(alerts.kinds) &&
    alerts.kinds.every(k=>['open','close','reduce','add','leverage'].includes(k)));
  assert(Array.isArray(alerts.recent) && Array.isArray(alerts.seen));
  const before=join(dir,'before-import');
  mkdirSync(before,{mode:0o700});
  for(const key of ['eagle-alerts','eagle']) {
    if(existsSync(join(dir,key+'.json'))) writeFileSync(join(before,key+'.json'),JSON.stringify(read(key)),{mode:0o600,flag:'wx'});
  }
  // 使用 VPS 自己的推送密钥，保留设置和去重记录，不复用 Mac 的手机订阅。
  const next={...dest,since:Date.now(),kinds:alerts.kinds,seen:alerts.seen,recent:alerts.recent};
  for(const [key,value] of Object.entries({state,eagle,'eagle-alerts':next})) {
    const file=join(dir,key+'.json');
    writeFileSync(file+'.incoming',JSON.stringify(value),{mode:0o600,flag:'wx'});
    renameSync(file+'.incoming',file);
  }
  console.log('Imported groups:',state.board.length,'archive entries:',eagle.length,'rules:',next.kinds.length);
}
