"""Render the v1.1 reading edition and verify its offline package."""
from pathlib import Path
import html, os, hashlib, zipfile, re, posixpath
from urllib.parse import urlsplit, unquote
from html.parser import HTMLParser
os.chdir(Path(__file__).resolve().parents[1])
def read(p):return Path(p).read_text(encoding='utf8')
def write(p,t):Path(p).write_text(t.rstrip()+'\n',encoding='utf8')
spec='EL600-spec-v1.1.md'
p=Path('EL600-手機直連烘焙紀錄-規劃書.html')
s=read(p).splitlines()
assert s[23]=='</style></head><body><main>'
parts=read(spec).strip().split('\n\n')
out=s[:24]+['<h1>'+parts[0][2:]+'</h1>','<div class="box key">'+parts[1]+'</div>',f'<p><a href="{p.name}">規劃書與操作演練</a>　<a href="EL600-X-architecture.html#check">CSV 驗收</a>　<a href="el600-diagnostics/acceptance-template.md">測試表</a></p>']
out[2]='<title>EL600｜需求與交付規格 v1.1</title>'
out[23]='@media print{body,main,p,h1,h2,b,a,div{background:white!important;color:black!important}h2{break-after:avoid}p{break-inside:avoid}}</style></head><body><main>'
out+=['<nav class="box info">'+''.join(f'<a href="#s{x[3:5]}">{x[3:]}</a><br>' for x in parts if x.startswith('## '))+'</nav>']
for x in parts[2:]:
 x=html.escape(x)
 if x.startswith('## '):out.append(f'<h2 id="s{x[3:5]}">{x[3:]}</h2>')
 else:
  k,_,v=x.partition('　')
  out.append('<p>'+(f'<b>{k}</b>　{v}' if v else x)+'</p>')
write('EL600-spec-v1.1.html','\n'.join(out+['</main></body></html>']))

class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids=set()
        self.urls=[]
    def handle_starttag(self, tag, attrs):
        a=dict(attrs)
        if 'id' in a:
            self.ids.add(a['id'])
        for key in ('href','src'):
            if a.get(key):
                self.urls.append(a[key])

docs=['README.md',spec,'EL600-spec-v1.1.html',p.name,'EL600-X-architecture.html',
      'EL600-handlog.html','EL600-planner.html','EL600-replay.html','archive/README.md','android/README.md']
docs+=['el600-diagnostics/'+n for n in ('acceptance-template.md','EL600-USB規格與診斷紀錄.md',
       'EL600-檢測報告.html','watch-20261214-214210.csv','watch-20261214-214346.csv',
       'fullscan-valid-registers.csv','timeseries.csv')]
pages={}
for name in docs:
    page=pages[name]=Links()
    if name.endswith('.html'):
        page.feed(read(name))
    elif name.endswith('.md'):
        page.urls=re.findall(r'\[[^\]]+\]\(([^)]+)\)',read(name))
checked=0
for name,page in pages.items():
    for ref in page.urls:
        u=urlsplit(ref)
        if u.scheme or u.netloc:
            continue
        dest=posixpath.normpath(posixpath.join(posixpath.dirname(name),unquote(u.path))) if u.path else name
        assert dest in pages,(name,ref)
        assert not u.fragment or unquote(u.fragment) in pages[dest].ids,(name,ref)
        checked+=1
data={n:Path(n).read_bytes() for n in docs}
digest=lambda b: hashlib.sha256(b).hexdigest()
data['SHA256SUMS.txt']=''.join(f'{digest(b)}  {n}\n' for n,b in data.items()).encode()
target=Path('EL600-plan-v1.1.zip')
with zipfile.ZipFile(target,'w',zipfile.ZIP_DEFLATED) as z:
    for n,b in data.items():
        z.writestr(n,b)
with zipfile.ZipFile(target) as z:
    assert z.testzip() is None
    assert all(z.read(n)==b for n,b in data.items())
print('PASS',checked,'internal links,',len(data),'archive entries,',target.stat().st_size,'bytes',digest(target.read_bytes()))
