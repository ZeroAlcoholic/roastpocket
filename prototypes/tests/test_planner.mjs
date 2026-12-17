import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const html=readFileSync(new URL('../EL600-planner.html',import.meta.url),'utf8');
const script=html.split('<script>')[1].split('</script>')[0];
const dom=new Map();
function getElementById(id){
 if(!dom.has(id))dom.set(id,{value:'',setAttribute(){},getBoundingClientRect(){return {top:900}},firstElementChild:{}});
 return dom.get(id)
}
getElementById('default').value='300';
getElementById('sort').value='old';
Object.defineProperty(getElementById('queue'),'innerHTML',{set(markup){
 for(const [,id,value] of markup.matchAll(/id="(w\d+)" value="(\d+)"/g))getElementById(id).value=value
}});
const store=new Map();
const ctx=vm.createContext({window:{addEventListener(){},scrollTo(){}},document:{getElementById},location:{hash:''},innerHeight:800,confirm:()=>true,localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)},clearTimeout(){},setTimeout(){}});
vm.runInContext(script,ctx);
function run(js){return vm.runInContext(js,ctx)}
function snapshot(){return JSON.parse(run("JSON.stringify(stock(state,'E01'))"))}
function click(id,data){getElementById(id).onclick({target:{dataset:data}})}
getElementById('gE01').value=300;
click('lots',{add:'E01'});
click('queue',{op:'copy',i:'0'});
assert.deepEqual(snapshot(),{real:900,held:600,free:300});
click('queue',{op:'down',i:'0'});
assert.equal(run('state.queue[0].bag'),2);
getElementById('w0').value=290;
click('queue',{op:'charge',i:'0'});
assert.deepEqual(snapshot(),{real:610,held:300,free:310});
assert.equal(run("stock(state,'E04').free"),1200);
run('const saved=draft(state)');
assert.ok(run("JSON.stringify(receive(state,saved))===JSON.stringify(state)"));
click('queue',{op:'remove',i:'0'});
assert.deepEqual(snapshot(),{real:610,held:0,free:610});
getElementById('undo').onclick();
assert.deepEqual(snapshot(),{real:610,held:300,free:310});
assert.throws(()=>run("change(state,'add','E01',311)"),/短少/);
assert.throws(()=>run("change(state,'add','B02',199)"),/200/);
assert.throws(()=>run("receive(state,{...saved,queue:[...saved.queue,...saved.queue]})"),/重複/);
assert.throws(()=>run("receive(state,{...saved,queue:[{bag:7,id:'invalid',g:300}]})"),/有效/);
assert.throws(()=>run("receive(state,{...saved,queue:[{bag:2,id:'E01',g:300}]})"),/重複/);
click('lots',{fill:'G03'});
assert.equal(run("stock(state,'G03').free"),0);
assert.equal(run("state.queue[1].g"),365);
getElementById('search').value='果丁丁';
getElementById('search').oninput();
assert.match(getElementById('count').textContent,/^2 /);
getElementById('sort').value='finish';
getElementById('sort').onchange();
assert.match(getElementById('count').textContent,/^1 /);
run("location.hash='#guide';tab()");
assert.equal(getElementById('planner').hidden,true);
assert.equal(getElementById('guide').hidden,false);
assert.equal(JSON.parse([...store.values()][0]).done[0].g,290);
getElementById('w1').value=360;
getElementById('w2').value=370;
getElementById('queue').oninput();
assert.match(getElementById('dirty').textContent,/1030/);
click('queue',{op:'down',i:'1'});
assert.equal(run("state.queue[2].g"),360);
assert.equal(run("state.queue[1].g"),370);
getElementById('w2').value=500;
click('queue',{op:'up',i:'2'});
assert.equal(run("state.queue[2].g"),360);
assert.equal(getElementById('w2').value,500);
getElementById('w2').value=360;
store.set('el600-demo-v1','other-tab');
click('queue',{op:'remove',i:'0'});
assert.equal(run('state.queue.length'),3);
assert.equal(store.get('el600-demo-v1'),'other-tab');
console.log('Planner OK');

