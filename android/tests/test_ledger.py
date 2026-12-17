"""Host-side contract tests. Query texts come directly from Ledger.java."""
import csv,io,re,sqlite3,sys,tempfile,unittest,zipfile
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'tools'))
from field import report
src=(root/'src/coffee/el600/Ledger.java').read_text(encoding='utf8')
statements=re.findall(r'"((?:CREATE TABLE|INSERT INTO|UPDATE runs|SELECT )[^"]+)"',src)
def sql(prefix):
    return next(s for s in statements if s.startswith(prefix))
class TestLedger(unittest.TestCase):
    def test_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'log.db'
            db=sqlite3.connect(path)
            for s in statements:
                if s.startswith('CREATE TABLE'):db.execute(s)
            db.execute(sql('INSERT INTO runs'),(1,10,2000,5));db.commit()
            row=(1,0,42,0,224,100,0,300,23000,4000,100)
            with self.assertRaises(sqlite3.IntegrityError),db:
                db.execute(sql('INSERT INTO samples'),row)
                db.execute(sql('INSERT INTO marks'),(1,42,2042,1,1,900))
                db.execute(sql('INSERT INTO samples'),row)
            self.assertEqual(db.execute('SELECT count(*) FROM marks').fetchone()[0],0)
            self.assertEqual(db.execute('SELECT count(*) FROM samples').fetchone()[0],0)
            with db:
                db.execute(sql('INSERT INTO samples'),row)
                db.execute(sql('INSERT INTO marks'),(1,42,2042,1,1,900))
            db.close()
            db=sqlite3.connect(path)
            self.assertEqual(db.execute(sql('SELECT op,ms'),(1,)).fetchall(),[(1,42)])
            self.assertEqual(db.execute(sql('SELECT coalesce'),(1,)).fetchone()[0],1)
            self.assertEqual(db.execute(sql('SELECT seq,ms'),(1,)).fetchone()[3],224)
            db.close()
    def test_synthetic_zip(self):
        with tempfile.TemporaryDirectory() as tmp:
            zpath=Path(tmp)/'test.zip'
            for bad in (False,True):
                data=io.StringIO()
                out=csv.writer(data)
                out.writerow('seq,elapsed_ms,status,raw257,battery_pct,powered,battery_tenths_c,pss_kb,heap_kb,pid'.split(','))
                for i in range(10801):
                    fail=bad and 200<=i<204
                    out.writerow([i,i*1000+24,'timeout' if fail else 'ok','' if fail else 224,100-i//180,0,330,40000 if i%60==0 else -1,1234,42])
                with zipfile.ZipFile(zpath,'w') as z:z.writestr('1/samples.csv',data.getvalue())
                rec=report(zpath)['sessions']['1']
                self.assertEqual(rec['pss_samples'],181)
                self.assertEqual(rec['10800']['trace_gate'],not bad)
                self.assertEqual(rec['10800']['valid'],10796 if bad else 10800)
    def test_read_only(self):
        path=root/'src/coffee/el600'
        s=(path/'UsbProbe.java').read_text(encoding='utf8')
        self.assertEqual(s.count('bulkTransfer(out,'),1)
        self.assertIn('bulkTransfer(out,query,query.length,100)',s)
        self.assertNotIn('INTERNET',(root/'AndroidManifest.xml').read_text(encoding='utf8'))
        self.assertNotIn('db.roast.apply',(path/'Recorder.java').read_text(encoding='utf8'))
if __name__=='__main__':unittest.main()
