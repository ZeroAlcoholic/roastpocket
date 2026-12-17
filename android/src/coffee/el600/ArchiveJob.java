package coffee.el600;

import android.app.job.*;
import android.content.*;
import android.database.Cursor;
import android.net.Uri;
import android.os.*;
import android.provider.DocumentsContract;
import java.io.*;
import java.security.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.zip.*;

// Closed runs are the durable outbox. Network/file-provider latency must never
// hold the recorder's writer or a database transaction.
public final class ArchiveJob extends JobService {
    private static final int JOB=602;
    private static final ExecutorService work=Executors.newSingleThreadExecutor();
    private volatile JobParameters current;
    static SharedPreferences prefs(Context c){
        return c.getSharedPreferences("archive",MODE_PRIVATE);
    }
    static String status(Context c){
        return prefs(c).getString("status","紀錄保存在手機");
    }
    static void schedule(Context c){
        try{
            JobScheduler jobs=c.getSystemService(JobScheduler.class);
            JobInfo job=new JobInfo.Builder(JOB,new ComponentName(c,ArchiveJob.class))
                .setMinimumLatency(1500).setPersisted(true)
                .setBackoffCriteria(60000,JobInfo.BACKOFF_POLICY_EXPONENTIAL).build();
            if(jobs.schedule(job)!=JobScheduler.RESULT_SUCCESS)throw new IllegalStateException();
        }catch(RuntimeException e){prefs(c).edit().putString("status","本機已存 · 稍後重試備份").apply();}
    }
    @Override public boolean onStartJob(JobParameters job){
        current=job;
        work.execute(()->{
            boolean retry=true;
            try{retry=archive(job);}
            catch(SecurityException e){note(job,"僅存手機 · 備份資料夾授權失效");}
            catch(Exception e){note(job,"紀錄在手機 · 備份待重試");}
            final boolean again=retry;
            new Handler(Looper.getMainLooper()).post(()->{
                if(current==job){current=null;jobFinished(job,again);}
            });
        });
        return true;
    }
    @Override public boolean onStopJob(JobParameters job){
        if(current==job)current=null;
        return true;
    }
    private void note(JobParameters job,String msg){
        if(current==job)prefs(this).edit().putString("status",msg).apply();
    }
    private boolean archive(JobParameters job)throws Exception{
        if(Recorder.recording)return true;
        SharedPreferences p=prefs(this);
        String folder=p.getString("tree","");
        String scope=p.getString("scope","");
        File dir=getExternalFilesDir(null);
        if(dir==null)throw new IOException();
        List<Long> ids=new ArrayList<>();
        try(Ledger ledger=new Ledger(this)){
            try(Cursor c=ledger.getReadableDatabase().rawQuery("SELECT id FROM runs WHERE finish IS NOT NULL ORDER BY id",null)){
                while(c.moveToNext())ids.add(c.getLong(0));
            }
            if(ids.isEmpty())return false;
            for(long id:ids){
                if(current!=job||Recorder.recording)return true;
                String k="local."+id;
                File f=new File(dir,"EL600-run-"+id+".zip");
                if(f.isFile()&&p.contains(k))continue;
                if(!f.isFile())f=ledger.export(id);
                // Covers interruption after rename but before receipt commit.
                verifyZip(f,id);
                String sha=hash(new FileInputStream(f));
                if(p.contains(k)&&!sha.equals(p.getString(k,"")))throw new IOException("本機摘要不同");
                if(!p.edit().putString(k,sha).commit())throw new IOException();
            }
        }
        if(folder.isEmpty()){note(job,"本機已封存 · 僅存手機");return false;}
        Uri tree=Uri.parse(folder);
        for(long id:ids){
            if(current!=job||Recorder.recording)return true;
            String sha=p.getString("local."+id,"");
            String receipt="sent."+id;
            if((scope+sha).equals(p.getString(receipt,"")))continue;
            File f=new File(dir,"EL600-run-"+id+".zip");
            if(!sha.equals(hash(new FileInputStream(f))))throw new IOException("本機封存已變更");
            note(job,"本機已存 · 正在備份");
            send(tree,f,sha,job);
            if(current!=job||!scope.equals(p.getString("scope","")))return true;
            if(!p.edit().putString(receipt,scope+sha).commit())throw new IOException();
        }
        note(job,"已回讀核對 "+ids.size()+" 場 · 指定資料夾");
        return false;
    }
    private static void verifyZip(File f,long id)throws IOException{
        byte[] buf=new byte[16384];
        Set<String> expected=new HashSet<>(Arrays.asList(id+"/session.csv",id+"/events.csv",id+"/samples.csv"));
        try(ZipInputStream z=new ZipInputStream(new BufferedInputStream(new FileInputStream(f)))){
            ZipEntry e;
            while((e=z.getNextEntry())!=null){
                if(!expected.remove(e.getName()))throw new IOException();
                while(z.read(buf)!=-1){} // verifies entry CRC
            }
        }
        if(!expected.isEmpty())throw new IOException();
    }
    private static String hash(InputStream stream)throws Exception{
        if(stream==null)throw new IOException();
        MessageDigest md=MessageDigest.getInstance("SHA-256");
        byte[] buf=new byte[32768];
        try(InputStream in=stream){
            int n;while((n=in.read(buf))!=-1)md.update(buf,0,n);
        }
        StringBuilder s=new StringBuilder();
        for(byte b:md.digest())s.append(String.format(Locale.ROOT,"%02x",b&255));
        return s.toString();
    }
    private Uri find(Uri tree,String name)throws IOException{
        Uri children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));
        String[] cols={DocumentsContract.Document.COLUMN_DOCUMENT_ID,DocumentsContract.Document.COLUMN_DISPLAY_NAME};
        try(Cursor c=getContentResolver().query(children,cols,null,null,null)){
            if(c==null||c.getExtras().getBoolean(DocumentsContract.EXTRA_LOADING))throw new IOException();
            while(c.moveToNext()){
                if(name.equals(c.getString(1)))return DocumentsContract.buildDocumentUriUsingTree(tree,c.getString(0));
            }
        }
        return null;
    }
    private void send(Uri tree,File src,String sha,JobParameters job)throws Exception{
        ContentResolver cr=getContentResolver();
        Uri root=DocumentsContract.buildDocumentUriUsingTree(tree,DocumentsContract.getTreeDocumentId(tree));
        String name="EL600-"+sha+".zip";
        Uri target=find(tree,name);
        if(target==null){
            Uri tmp=DocumentsContract.createDocument(cr,root,"application/octet-stream",
                "EL600-"+UUID.randomUUID()+".partial");
            if(tmp==null)throw new IOException();
            boolean published=false;
            try{
                try(InputStream in=new FileInputStream(src);OutputStream out=cr.openOutputStream(tmp,"w")){
                    if(out==null)throw new IOException();
                    byte[] buf=new byte[32768];
                    int n;while((n=in.read(buf))!=-1){
                        if(current!=job||Recorder.recording)throw new IOException();
                        out.write(buf,0,n);
                    }
                }
                if(!sha.equals(hash(cr.openInputStream(tmp))))throw new IOException();
                if(current!=job||find(tree,name)!=null)throw new IOException();
                target=DocumentsContract.renameDocument(cr,tmp,name);
                if(target==null)throw new IOException();
                published=true;
            }finally{
                if(!published)try{DocumentsContract.deleteDocument(cr,tmp);}catch(Exception ignored){}
            }
        }
        if(!target.equals(find(tree,name))||!sha.equals(hash(cr.openInputStream(target))))throw new IOException("備份摘要不符");
    }
}
