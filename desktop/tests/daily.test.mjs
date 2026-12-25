import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scanOrder} from '../public/scan-order.js';
import {parseRules,verdict} from '../public/daily-rules.js';
import {createMaskPdf} from '../public/print-mask.js';
import {gradeDailyPage,normalizeDailyResult,prepareDailyRules} from '../lib/daily-grade.mjs';
import {buildMergedScoreReport} from '../lib/score-export.mjs';

const rulesText='1(1) | 2 | A\n1(2) | 3 | B';
const image='data:image/jpeg;base64,YQ==';
const providerConfig={active:'google',googleApiKey:'mock'};
const blank={id:'1(1)',score:2,transcription:'A',reason:'一致',x:250,y:300};
const other={...blank,id:'1(2)',score:-1,x:-1,y:-1};

function googleResult(result) {
  return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(result)}]}}]});
}

test('natural scan order pairs before filtering and omits stale files and scores',()=>{
 const files=[{name:'卷10.jpg'},{name:'卷2.jpg',mtimeMs:3},{name:'卷1.jpg'}];
 const records={'卷2.jpg':{mtimeMs:1,questions:[{question:'1',maxScore:2,score:2}]},'old.jpg':{questions:[]}};
 const report=buildMergedScoreReport({files,gradeRecords:records,firstSide:'back'});
 assert.deepEqual(report.pages.map(p=>p.fileName),['卷1.jpg','卷2.jpg','卷10.jpg']);
 assert.equal(report.papers[0].frontFile,'卷2.jpg');
 assert.equal(report.papers[0].backFile,'卷1.jpg');
 assert.equal(report.papers[0].totalScore,null);
 assert.equal(report.papers[1].completeness,'仅背面(缺正)');
 assert.deepEqual(scanOrder(files).map(p=>p.side),['front','back','front']);
});

test('daily grading calls a single model once and resolves IDs in teacher order',async()=>{
 let calls=0;
 const blanks=await gradeDailyPage({image,rulesText,providerConfig,fetcher:async (url,init)=>{
   calls++;
   assert.match(url,/:generateContent$/);
   assert.equal(JSON.parse(init.body).contents[0].parts.length,2);
   return googleResult({blanks:[other,blank]});
 }});
 assert.equal(calls,1);
 assert.deepEqual(blanks.map(b=>b.id),['1(1)','1(2)']);
 assert.deepEqual(blanks.map(b=>[b.x,b.y,b.score]),[[0.25,0.3,2],[null,null,null]]);
 assert.deepEqual([null,0,1,2].map(s=>verdict(s,2)),['待核','错误','部分得分','正确']);
});

test('fixed coordinates avoid model localization with custom provider and no escalation on failure',async()=>{
 const base='https://example.test/v1';
 const profile={base,name:'test',models:{decision:'first',review:'vision',carbon:'last'}};
 const config={active:base,customProfiles:[profile],customKeys:{[base]:'mock'}};
 let calls=0;
 const fetcher=async(url,init)=>{
    calls++;
    const payload=JSON.parse(init.body);
    assert.equal(payload.model,'vision');
    assert.equal(url,base+'/chat/completions');
    if(calls>1) return new Response('',{status:503});
    const content=JSON.stringify({blanks:[blank,other].map(({id,score,reason,transcription})=>({id,score,reason,transcription}))});
    return Response.json({choices:[{message:{content}}]});
 };
 const options={image,providerConfig:config,fetcher,rulesText,fixedPositions:true};
 const result=await gradeDailyPage(options);
 assert.equal(result[0].score,2);
 assert.equal(result[1].x,null);
 await assert.rejects(gradeDailyPage(options),/503/);
 assert.equal(calls,2);
});

test('prepare a two-sided answer sheet from a PDF in one request',async()=>{
 const result=await prepareDailyRules({front:image,back:image,reference:{name:'key.pdf',dataUrl:'data:application/pdf;base64,JVBERi0='},providerConfig,
 fetcher:async(url,init)=>{
   const parts=JSON.parse(init.body).contents[0].parts;
   assert.deepEqual(parts.slice(1).map(p=>p.inlineData.mimeType),['image/jpeg','image/jpeg','application/pdf']);
   return googleResult({front:rulesText,back:rulesText});
 }});
 assert.equal(result.front,rulesText);
});

test('rejects missing, duplicate, unknown and out-of-range blank results',()=>{
 assert.throws(()=>parseRules('A|1|a\nA|2|b'));
 for(const blanks of [[blank],[blank,blank],[blank,{...other,id:'unknown'}],[blank,{...other,score:4}],[blank,{...other,x:1001}]]){
   assert.throws(()=>normalizeDailyResult({blanks},parseRules(rulesText)));
 }
});

test('mask has one vector-only page per scan, respects offsets and rejects incomplete print jobs',()=>{
 const options={width:254,height:254,backX:25.4,backY:-25.4};
 const b={id:'1',score:2,max:2,x:0.5,y:0.5};
 const page={name:'a.jpg',blanks:[b],side:'back'};
 const pdf=new TextDecoder().decode(createMaskPdf([page,{...page,side:'front'}],options));
 assert.equal(pdf.match(/\/Type \/Page\b/g).length,2);
 assert.doesNotMatch(pdf,/\/Image|a\.jpg/);
 assert.match(pdf,/422\.000 432\.000 m[^]*350\.000 360\.000 m/);
 const xref=Number(pdf.match(/startxref\n(\d+)/)[1]);
 assert.equal(pdf.slice(xref,xref+4),'xref');
 for(const invalid of [[],[{...b,x:null}],[{...b,score:null}],[{...b,x:1}]]){
   assert.throws(()=>createMaskPdf([page,{...page,blanks:invalid}],options));
 }
});

