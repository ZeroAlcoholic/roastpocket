import hashlib,json,tempfile,unittest,zipfile
from pathlib import Path
from unittest.mock import patch
import el600_archive as tool

class ArchiveTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root=Path(tmp.name)
        self.src=self.root/'手記.json'
        doc='{"format":"el600-handlog-v1","events":[{"type":"review","note":"豆子","output":255.7}]}'
        body='{"doc":'+doc+',"sha256":"'+hashlib.sha256(doc.encode()).hexdigest()+'"}'
        self.src.write_bytes(body.encode())
        self.target=self.root/'share'
        self.target.mkdir()

    def test_repeat_and_restore(self):
        tool.process('archive',self.src,self.target)
        self.assertIn('已存在',tool.process('archive',self.src,self.target))
        files=list(self.target.rglob('*.json'))
        self.assertEqual(len(files),1)
        tool.process('verify',files[0])
        tool.process('restore',files[0],self.root)
        self.assertEqual((self.root/files[0].name).read_bytes(),self.src.read_bytes())

    def test_bad_input(self):
        self.src.write_bytes(self.src.read_bytes().replace(b'255.7',b'256.7'))
        with self.assertRaises(ValueError):
            tool.process('archive',self.src,self.target)
        self.assertFalse(list(self.target.rglob('*.json')))

    def test_corrupt_destination(self):
        tool.process('archive',self.src,self.target)
        dest=next(self.target.rglob('*.json'))
        dest.write_bytes(b'conflict')
        with self.assertRaises(ValueError):
            tool.process('archive',self.src,self.target)
        self.assertEqual(dest.read_bytes(),b'conflict')

    def test_failed_flush(self):
        with patch.object(tool.os,'fsync',side_effect=OSError('offline')):
            with self.assertRaises(OSError):
                tool.process('archive',self.src,self.target)
        self.assertFalse(list(self.target.rglob('*.json')))
        self.assertTrue(self.src.exists())
        tool.process('archive',self.src,self.target)

    def test_zip(self):
        z=self.root/'demo.zip'
        with zipfile.ZipFile(z,'w') as out:
            for name in ['session','samples','events']:
                out.writestr('1/'+name+'.csv','header\n')
        tool.process('archive',z,self.target)
        tool.process('verify',next(self.target.rglob('*.zip')))
        with zipfile.ZipFile(z,'w') as out:
            out.writestr('1/events.csv','header\n')
        with self.assertRaises(ValueError):tool.process('archive',z,self.target)

if __name__=='__main__':unittest.main()
