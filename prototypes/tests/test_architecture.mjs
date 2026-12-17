import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html=readFileSync(new URL('../EL600-X-architecture.html',import.meta.url),'utf8');
const dom=Object.fromEntries([...html.matchAll(/ id="([\w-]+)"/g)].map(([,id])=>[id,{}]));
const {check,demo}=vm.runInNewContext(html.split('<script>')[1].split('</script>')[0]+';({check,demo})',{document:{getElementById:id=>dom[id]}});
for(const n of [600,10800]){
 dom.mode.value=n;
 dom.good.onclick();assert.match(dom.result.textContent,/符合此檔指標/);
 dom.sample.onclick();assert.match(dom.result.textContent,/尚未符合/);
 const good=demo(n,false),bad=check(demo(n,true),n);
 assert.equal(bad.worst,4);assert.equal(bad.valid,n-4);assert.equal(bad.pass,false);
 assert.equal(check(good,n).p95,25);
 const a=good.split('\n');
 assert.throws(()=>check(a.slice(0,-1).join('\n'),n));
 assert.throws(()=>check(good.replace('0,25,ok','0,25,crc'),n));
 assert.throws(()=>check(good.replace('1,1025,ok','0,1025,ok'),n));
 assert.throws(()=>check(good.replace('1,1025,ok','1,999,ok'),n));
 assert.equal(check(good.replace(a[8]+'\n',''),n).pass,false);
 assert.equal(check(good.replace('1,1025,ok','1,2001,ok'),n).valid,n-1);
 if(n===10800){
  assert.equal(check(good.replace('end,,45,0','end,,29,0'),n).pass,false);
  assert.equal(check(good.replace('224,100,0','224,100,1'),n).pass,false);
  for(const failures of [10,11]){
   const rows=a.slice();
   for(let i=1;i<=failures;i++)rows[i*10]=rows[i*10].replace('ok,224','crc,');
   assert.equal(check(rows.join('\n'),n).pass,failures===10)
  }
 }
}
console.log('Xperia X trace checks OK (synthetic)');
