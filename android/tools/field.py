"""Local USB ADB only. No server port forwarding, device settings or log clearing."""
import argparse,csv,hashlib,io,json,math,re,subprocess,time,zipfile
from pathlib import Path

ROOT=Path(__file__).resolve().parents[1]
PKG='coffee.el600'
REMOTE='/sdcard/Android/data/'+PKG+'/files/'
def report(file):
    results={}
    with zipfile.ZipFile(file) as z:
        if z.testzip(): raise ValueError('Bad ZIP CRC')
        for name in z.namelist():
            if not re.fullmatch(r'\d+/samples.csv',name):continue
            run=name.split('/')[0]
            with z.open(name) as f:
                rows=list(csv.DictReader(io.TextIOWrapper(f,encoding='utf8')))
            if not rows:continue
            slots=[int(r['seq']) for r in rows]
            if slots!=sorted(set(slots)):raise ValueError('Unordered or duplicate seq')
            pss=[int(r['pss_kb']) for r in rows if int(r['pss_kb'])>=0]
            pids=sorted(set(r['pid'] for r in rows))
            summary={'observed_rows':len(rows),'pss_samples':len(pss),'pid_count':len(pids),
                     'pss_first_last_max_kb':[pss[0],pss[-1],max(pss)] if pss else [],
                     'battery_first_last':[int(rows[0]['battery_pct']),int(rows[-1]['battery_pct'])],
                     'max_battery_tenths_c':max(int(r['battery_tenths_c']) for r in rows)}
            for n in (600,10800):
                if slots[-1]<n:continue
                data={int(r['seq']):r for r in rows if int(r['seq'])<=n}
                valid=worst=gap=0
                for i in range(n):
                    r=data.get(i)
                    if r and r['status']=='ok' and 0<=int(r['elapsed_ms'])-i*1000<1000 and r['raw257']!='':
                        valid+=1;gap=0
                    else:gap+=1;worst=max(worst,gap)
                good=(len(data)==n+1 and valid>=math.ceil(.999*n) and worst<=2 and
                      (n==600 or data[0]['battery_pct']=='100' and int(data[n]['battery_pct'])>=30
                       and all(r['powered']=='0' for r in data.values())))
                summary[str(n)]={'valid':valid,'worst_gap':worst,'trace_gate':good}
            results[run]=summary
    if not results:raise ValueError('No sample data')
    return {'sha256':hashlib.sha256(file.read_bytes()).hexdigest(),'sessions':results}

def main():
    p=argparse.ArgumentParser()
    p.add_argument('action',choices=['pre','install','post','inspect'])
    p.add_argument('--adb',default='adb')
    p.add_argument('--file',type=Path)
    p.add_argument('--serial')
    a=p.parse_args()
    if a.action=='inspect':
        print(json.dumps(report(a.file),indent=2));return
    if not a.serial or not re.fullmatch('[A-Za-z0-9_-]+',a.serial):
        p.error('Explicit USB serial required')
    def adb(*args):
        return subprocess.check_output([a.adb,'-s',a.serial,*args],timeout=120,encoding='utf8',errors='replace').strip()
    if adb('shell','getprop','ro.product.model')!='F5121' or adb('shell','getprop','ro.build.version.sdk')!='26':
        raise SystemExit('Expected Xperia X F5121 / Android 8.0')
    if a.action=='install':
        apk=ROOT/'build/el600.apk'
        if not apk.is_file():raise SystemExit('Build a signed APK first')
        print('APK SHA-256',hashlib.sha256(apk.read_bytes()).hexdigest())
        print(adb('install','-r',str(apk)));return
    folder=ROOT/'build'/time.strftime('%Y%m%d-%H%M%S')
    folder.mkdir(parents=True,exist_ok=False)
    # Retain only the recorder process metrics and battery values, never full system logs.
    data={'phase':a.action,'model':'F5121','host_utc':int(time.time())}
    data['battery']=re.findall(r'^\s*(level|temperature|voltage|USB powered):\s*(\S+)',adb('shell','dumpsys','battery'),re.M)
    data['process_pss_kb']=re.findall(r'^\s*TOTAL\s+(\d+)',adb('shell','dumpsys','meminfo',PKG),re.M)
    if a.action=='post':
        errors=adb('shell',"logcat -b crash -d -v brief AndroidRuntime:E '*:S' | grep -F 'Process: coffee.el600,' || true")
        data['retained_java_crash_mentions']=errors.count('Process: '+PKG+',')
        data['log_scope']='retained crash buffer only, not proof of zero crashes'
        names=adb('shell','ls','-1',REMOTE).splitlines()
        data['exports']={}
        for name in names:
            if not re.fullmatch(r'EL600-(?:\d+\.tmp|run-\d+)\.zip',name):continue
            dest=folder/name
            adb('pull',REMOTE+name,str(dest))
            data['exports'][name]=report(dest)
    (folder/'evidence.json').write_text(json.dumps(data,indent=2),encoding='utf8')
    print(json.dumps(data,indent=2))
if __name__=='__main__':main()
