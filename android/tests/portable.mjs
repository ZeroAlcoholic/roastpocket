// Developer fallback when the JDK is unavailable. This checks only the restricted
// arithmetic and state subset. The APK build always runs the actual JVM test.
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const src=name=>readFileSync(new URL(name,import.meta.url),'utf8');
let source=src('../src/coffee/el600/Core.java')+src('CoreTest.java');
const parts=source.replace('return elapsed/1000L;', 'return Math.trunc(elapsed/1000);').replace(/package coffee.el600;/g,'')
 .replace(/public interface Port[^}]+}/,'')
 .replace(/public (?:static )?final class (\w+)(?: implements Core.Port)?/g,'class $1')
 .replace(/new (?:byte|int)\[\]\{([^}]+)\}/g,'[$1]')
 .replace(/new (byte|long|int)\[(\d+)\]/g,(_,t,n)=>t==='byte'?'new Uint8Array('+n+')':'new Array('+n+').fill(0)')
 .replace(/\(byte\)([\w.]+|\([^()]*\))/g,'($1&255)')
 .replace(/\(int\)\(\(raw-v\[j\]\)\*60000L\/dt\)/g,'Math.trunc((raw-v[j])*60000/dt)')
 .replace(/(\d+)L/g,'$1')
 .replace(/public (static )?(?:byte\[\]|int|void|boolean|long) (\w+)\(([^)]*)\)/g,
  (_,s,n,args)=>(s||'')+n+'('+args.replace(/(?:int|byte\[\]|long|boolean|Port|String\[\]) /g,'')+')')
 .replace(/(?:public|private) (static )?(?:final )?(?:boolean|byte\[\]|int\[\]|long\[\]|int|long) ([^;]+);/g,
  (_,s,fields)=>fields.split(',').map(f=>(s||'')+f.trim()+';').join(' '))
 .replace(/\b(?:int|long|byte\[\]|int\[\]|Core.Reader|Core.Trend|Core.Roast|Fake) (\w+)=/g,'let $1=')
 .replace(/System.out.println/g,'console.log').replace(/IllegalStateException/g,'Error');
const names='OK TIMEOUT CRC EXCEPTION DISCONNECT MISSED INVALID SUSPECT CHARGE YELLOW CRACK DROP UNDO END HOLD UNDO_WINDOW crc inspect value'.split(' ');
let js=parts.replace(/(?<![.\w])([A-Za-z_]+)\b/g,(m,w,i,s)=>{
 if(/static\s+$/.test(s.slice(0,i)))return w;
 if(names.includes(w))return 'Core.'+w;
 return w
});
// Qualify instance fields inside methods only.
let depth=0,scope='';
js=js.split('\n').map(line=>{
 const declaration=line.match(/class (\w+)/);
 if(declaration)scope=declaration[1];
 const fields={Reader:'data uncertain raw',Trend:'t v pos count',Roast:'live ended batch flags start lastAt last',Fake:'mode closed temp'}[scope];
 if(fields && (depth>=3 || line.includes("close(){")))line=line.replace(/(?<![.\w])\w+/g,w=>fields.split(' ').includes(w)?'this.'+w:w);
 depth+=(line.match(/{/g)||[]).length-(line.match(/}/g)||[]).length;
 return line
}).join('\n').replace(/    class (Reader|Trend|Roast|Fake)/g,'    static $1=class $1')
 .replace('return NONE;','return Core.Trend.NONE;').replace('return NONE;','return Core.Trend.NONE;')
 .replace('new Fake()','new CoreTest.Fake()').replace(/(?<!static )\bcheck\(/g,'CoreTest.check(')
 .replace(/(?<!static )\bchecks\b/g,'CoreTest.checks')
.replace('PASS core CoreTest.checks=', 'PASS portable checks=').replace(' Core.crc=1000',' crc=1000');
vm.runInNewContext(js+'\nCoreTest.main([])',{console},{timeout:8000});
