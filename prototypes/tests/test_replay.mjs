import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync(new URL('../EL600-replay.html',import.meta.url),'utf8');
const script=html.split('<script>')[1].split('</script>')[0];
const ctx=new Proxy({}, {get:()=>()=>{}});
const elements=Object.fromEntries([...html.matchAll(/ id="(\w+)"/g)].map(([,id])=>[id,{}]));
Object.assign(elements.plot,{clientWidth:300,clientHeight:235,getContext:()=>ctx});
for(const [,id,label] of html.matchAll(/<button id="(\w+)">([^<]+)/g))elements[id].textContent=label;
elements.span.value=30;
elements.run.selectedIndex=0;
vm.runInNewContext(script,{window:{addEventListener(){}},devicePixelRatio:1,document:{getElementById:id=>elements[id]}});
for(const [index,end,final] of [[0,713,'65.8'],[1,110,'33.3']]){
  elements.run.selectedIndex=index;
  elements.gap.checked=false;
  elements.run.onchange();
  assert.equal(elements.cursor.max,end);
  elements.cursor.value=end;elements.cursor.oninput();assert.equal(elements.bt.textContent,final);
  for(const span of [15,30]){
    elements.span.value=span;
    elements.gap.checked=true;
    elements.gap.onchange();
    assert.equal(elements.bt.textContent,'—');
    let first,ready;
    for(let i=Math.floor(end/2)+10;i<=end;i++){
      elements.cursor.value=i;
      elements.cursor.oninput();
      if(elements.bt.textContent!=='—') first??=i;
      if(elements.rate.textContent!=='—'){ready=i;break}
    }
    assert.ok(ready-first>=span && ready-first<=span+1);
  }
}
const {calculate}=vm.runInNewContext(script.split('const logs=')[0]+';({calculate})');
const points=Array.from({length:17},(_,i)=>[i,200+i]).filter(([t])=>t!==1);
assert.equal(calculate(points,15,null).at(-1).rate,6);
assert.equal(calculate(points,15,null).at(-1).dt,16);
assert.equal(calculate(points,15,5).at(-1).rate,null);
elements.gap.onchange();
elements.charge.onclick();
assert.match(elements.events.innerHTML,/無測溫/);
assert.ok(elements.crack.disabled);
elements.cursor.value=75;elements.cursor.oninput();
elements.crack.onclick();elements.crack.onclick();
assert.equal(elements.events.innerHTML.match(/一爆開始/g).length,1);
elements.cursor.value=110;elements.cursor.oninput();
elements.drop.onclick();
assert.match(elements.events.innerHTML,/下豆/);
elements.undo.onclick();
assert.doesNotMatch(elements.events.innerHTML,/下豆/);
elements.run.selectedIndex=0;elements.run.onchange();
assert.equal(elements.events.innerHTML,'');
console.log('Replay OK');


