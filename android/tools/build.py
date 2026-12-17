"""Offline SDK build, no Gradle, no dependency resolution, no device operations."""
import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import zipfile

root=Path(__file__).resolve().parents[1]
out=root/'build'
parser=argparse.ArgumentParser()
parser.add_argument('--jdk',default=os.getenv('JAVA_HOME'))
parser.add_argument('--sdk',default=os.getenv('ANDROID_HOME') or os.getenv('ANDROID_SDK_ROOT'))
parser.add_argument('--platform',default='android-35')
parser.add_argument('--tools',default='35.0.0')
parser.add_argument('--key',help='Path to a dedicated local signing keystore outside this project')
parser.add_argument('--alias',default='el600')
parser.add_argument('--new-key',action='store_true')
args=parser.parse_args()
if not args.jdk or not args.sdk:
    raise SystemExit('FAIL offline build: supply --jdk and --sdk (or JAVA_HOME and ANDROID_HOME)')
jdk=Path(args.jdk).resolve()
sdk=Path(args.sdk).resolve()
os.environ['JAVA_HOME']=str(jdk)
os.environ['PATH']=str(jdk/'bin')+os.pathsep+os.environ['PATH']
bt=sdk/'build-tools'/args.tools
jar=sdk/'platforms'/args.platform/'android.jar'
java,javac,keytool=[jdk/'bin'/(name+'.exe') for name in ('java','javac','keytool')]
aapt,d8,align,sign=[bt/name for name in ('aapt2.exe','lib/d8.jar','zipalign.exe','lib/apksigner.jar')]
for path in (java,javac,keytool,aapt,d8,align,sign,jar):
    if not path.is_file(): raise SystemExit('FAIL missing '+str(path))
def run(*cmd):
    subprocess.run(list(map(str,cmd)),check=True,cwd=root)
out.mkdir(exist_ok=True)
src=root/'src/coffee/el600'
with tempfile.TemporaryDirectory(dir=out) as tmp:
    tmp=Path(tmp)
    classes=tmp/'classes'
    test=tmp/'test'
    classes.mkdir();test.mkdir()
    run(javac,'-encoding','UTF-8','--release','8','-d',test,src/'Core.java',root/'tests/CoreTest.java')
    run(java,'-cp',test,'coffee.el600.CoreTest')
    run(javac,'-encoding','UTF-8','-source','8','-target','8','-bootclasspath',jar,'-d',classes,*sorted(src.glob('*.java')))
    run(java,'-cp',d8,'com.android.tools.r8.D8','--min-api','26','--lib',jar,'--output',tmp,*sorted(classes.rglob('*.class')))
    unsigned=tmp/'unsigned.apk'
    resources=tmp/'resources.zip'
    run(aapt,'compile','--dir',root/'res','-o',resources)
    run(aapt,'link','-o',unsigned,'-I',jar,'--manifest',root/'AndroidManifest.xml',resources)
    with zipfile.ZipFile(unsigned,'a') as z:
        z.write(tmp/'classes.dex','classes.dex',compress_type=zipfile.ZIP_DEFLATED)
    aligned=tmp/'aligned.apk'
    run(align,'-f','4',unsigned,aligned)
    if not args.key: raise SystemExit('Unsigned build OK. Supply --key to sign.')
    key=Path(args.key).resolve()
    if key.is_relative_to(root.parent): raise SystemExit('Keep the private key outside the project')
    if args.new_key:
        if key.exists(): raise SystemExit('Refusing to overwrite signing key')
        run(keytool,'-genkeypair','-storetype','PKCS12','-keystore',key,'-alias',args.alias,
            '-keyalg','RSA','-keysize','3072','-validity','7300','-dname','CN=Offline EL600')
    signed=tmp/'el600.apk'
    run(java,'-jar',sign,'sign','--ks',key,'--ks-key-alias',args.alias,'--out',signed,aligned)
    run(java,'-jar',sign,'verify','--verbose','--print-certs',signed)
    dest=out/'el600.apk'
    signed.replace(dest)
    print('PASS APK',dest,hashlib.sha256(dest.read_bytes()).hexdigest())
