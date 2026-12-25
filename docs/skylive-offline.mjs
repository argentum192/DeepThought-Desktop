// 在全新解压的便携包根目录运行。仅为人工验收提供合成扫描件和固定模型应答。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.cwd();
const base = path.resolve(root, '..', 'SkyLive 试测数据');
const dataDir = path.join(base, 'data');
const fixture = JSON.parse(fs.readFileSync(new URL('daily-decisions-cases.json', import.meta.url), 'utf8'));
const flag = path.join(base, '.skylive-synthetic-v1');
if (!fs.existsSync(path.join(root, 'release-manifest.json'))) throw Error('请在解压包根目录执行');
const { createDesktopServer } = await import(pathToFileURL(path.join(root, 'desktop/server.mjs')));
if (!fs.existsSync(base)) {
  fs.mkdirSync(base);
  fs.writeFileSync(flag, 'synthetic-only', {flag:'wx'});
}
if (!fs.existsSync(flag) || fs.readFileSync(flag, 'utf8') !== 'synthetic-only') throw Error('同名目录已存在，换一个全新测试目录');
fs.mkdirSync(dataDir, {recursive:true});
const rules = fixture.request.rulesText;
const two = '1 | 2 | 酸性\n2 | 1 | B';
const write = (name, front, back) => {
  const file = path.join(base, name + '.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({firstSide:'front',front,back}, null, 2), {flag:'wx'});
};
write('双面两空',two,two);
write('七空对照',rules,two);
for (const [folder, pages] of Object.entries({'整卷 A':[1,2,10],'整卷 B':[1,2],'逐空':[1,2,10,11],'快判':[1,2]})) {
  const dir = path.join(base,folder);
  if (fs.existsSync(dir)) continue;
  fs.mkdirSync(dir);
  pages.forEach((n,i) => fs.copyFileSync(path.join(root,'desktop/samples', ['handwritten-1','handwritten-2','chemistry-page','handwritten-2'][i]+'.png'),path.join(dir,'scan_'+n+'.png'),fs.constants.COPYFILE_EXCL));
}
console.log('合成材料目录',base);
if (process.argv.includes('--prepare')) process.exit(0);
let next = '';
let calls = 0;
const grade = {type:'choice',choice:'score_3',confidence:0.96,probabilities:{score_0:0.01,score_1:0.01,score_2:0.01,score_3:0.96,review:0.01}};
const model = payload => Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(payload)}]}}]});
async function mock(url, init) {
  const body = JSON.parse(init.body);
  const q = body.questions;
  const props = body.generationConfig?.responseSchema?.properties;
  const ids = props?.blanks ? JSON.parse(body.contents[0].parts[0].text).map(r=>r.id) : [];
  console.log(++calls, q?.layout ? '逐空快判' : ids.length ? '逐空视觉 '+ids.join(',') : '整卷 '+Object.keys(q||props||{}).join(','));
  const fault = next;
  next = '';
  await delay(1800);
  if (fault==='429') return Response.json({error:{message:'SIMULATED_LIMIT'}},{status:429});
  if (q?.layout) {
    if (Object.keys(q).length !== 8 || !q.b003?.criteria?.s2) throw Error('请导入七空对照并选正面');
    const result = structuredClone(fixture.decisionResponse);
    if (fault==='layout') Object.assign(result.answers.layout,{choice:'mismatch',confidence:0.996,probabilities:{match:0.001,mismatch:0.996,unknown:0.003}});
    return Response.json(result);
  }
  if (props?.blanks) {
    if (ids.join(',')==='2(2),3,4,5') return model(fixture.reviewPayload);
    if (ids.join(',')!=='1,2') throw Error('精细模式请导入双面两空');
    return model({blanks:ids.map((id,i)=>({id,score:i?0:2,transcription:i?'C':'酸性',reason:'离线固定应答',x:350,y:260+i*330}))});
  }
  if (q?.grade) return Response.json({answers:{grade}});
  if (props?.grade || String(url).includes(':generateContent') && !props) return model({grade:'score_3',legible:true,answerAreaComplete:true,cropAffectsScore:false,cropReason:'',zeroBasis:'none',confidence:0.96,transcription:'酸性',reason:'离线固定应答'});
  throw Error('离线样例仅支持指定题型，未发送外部请求');
}
const app = createDesktopServer({dataDir,fetcher:mock});
await app.listen(4318,'127.0.0.1');
try {
  const cfg = await app.store.loadConfig();
  await app.store.saveConfig({...cfg, provider:{...cfg.provider,active:'google',googleApiKey:'SYNTHETIC_ONLY_SKYLIVE_OFFLINE_00000'}});
} catch (err) { await app.close(); throw err; }
console.log('READY http://127.0.0.1:4318  模拟评分，输入 layout 或 429 后回车使下一次快判异常，exit 退出。');
process.stdin.setEncoding('utf8');
process.stdin.on('data',async s=>{
  const cmd = s.trim();
  if (cmd==='exit') { await app.close(); process.exit(0); }
  if (['layout','429','reset'].includes(cmd)) {
    next = cmd==='reset' ? '' : cmd;
    console.log('下一次请求',next||'正常');
  }
});
