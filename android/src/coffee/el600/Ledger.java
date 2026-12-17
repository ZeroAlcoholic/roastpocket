package coffee.el600;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.*;
import android.os.SystemClock;
import android.provider.Settings;
import java.io.*;
import java.util.zip.*;
import java.util.ArrayList;

// A single writer owns the connection. CSV is a projection, not the journal.
final class Ledger extends SQLiteOpenHelper {
    static final String[] quality={"ok","timeout","crc","exception","disconnect","missed","invalid","suspect"};
    static final String[] names={"","charge","yellow","crack","drop","undo","end"};
    final Context context;
    final int boot;
    long id,origin;
    int interval;
    final Core.Roast roast=new Core.Roast();
    static final class Row {
        final long seq,at;
        final int status,raw,pct,plug,temperature;
        final long pss,heap;
        Row(long seq,long at,int status,int raw,int pct,int plug,int temperature){
            this.seq=seq;this.at=at;this.status=status;this.raw=raw;
            this.pct=pct;this.plug=plug;this.temperature=temperature;
            pss=seq%60==0?android.os.Debug.getPss():-1;
            heap=seq%60==0?(Runtime.getRuntime().totalMemory()-Runtime.getRuntime().freeMemory())/1024:-1;
        }
    }
    Ledger(Context c){
        super(c,"el600.db",null,1);
        context=c;
        boot=Settings.Global.getInt(c.getContentResolver(),"boot_count",-1);
    }
    @Override public void onCreate(SQLiteDatabase db){
        db.execSQL("CREATE TABLE runs(id INTEGER PRIMARY KEY,boot INTEGER,origin INTEGER,utc INTEGER,period INTEGER,finish INTEGER)");
        db.execSQL("CREATE TABLE samples(run INTEGER,seq INTEGER,ms INTEGER,status INTEGER,raw INTEGER,pct INTEGER,plug INTEGER,temp INTEGER,pss INTEGER,heap INTEGER,pid INTEGER,PRIMARY KEY(run,seq))");
        db.execSQL("CREATE TABLE marks(id INTEGER PRIMARY KEY,run INTEGER,ms INTEGER,utc INTEGER,batch INTEGER,op INTEGER,held INTEGER)");
    }
    @Override public void onUpgrade(SQLiteDatabase db,int old,int next){
        throw new IllegalStateException("需要無損遷移");
    }
    @Override public void onOpen(SQLiteDatabase db){db.execSQL("PRAGMA synchronous=FULL");}
    boolean resume() {
        SQLiteDatabase db=getWritableDatabase();
        try(Cursor r=db.rawQuery("SELECT id,boot,origin,period FROM runs WHERE finish IS NULL ORDER BY id DESC LIMIT 1",null)){
            if(!r.moveToFirst())return false;
            id=r.getLong(0);origin=r.getLong(2);interval=r.getInt(3);
            if(boot<0||r.getInt(1)!=boot||origin>SystemClock.elapsedRealtime()){
                db.execSQL("UPDATE runs SET finish=-1 WHERE id=?",new Object[]{id});
                return false;
            }
        }
        try(Cursor e=db.rawQuery("SELECT op,ms FROM marks WHERE run=? ORDER BY id",args())){
            while(e.moveToNext())roast.apply(e.getInt(0),origin+e.getLong(1));
        }
        return true;
    }
    private String[] args(){return new String[]{Long.toString(id)};}
    void begin(int step){
        interval=step==5?5:1;
        origin=SystemClock.elapsedRealtime();
        try(SQLiteStatement q=getWritableDatabase().compileStatement("INSERT INTO runs(boot,origin,utc,period) VALUES(?,?,?,?)")){
            q.bindLong(1,boot);q.bindLong(2,origin);q.bindLong(3,System.currentTimeMillis());q.bindLong(4,interval);
            id=q.executeInsert();
        }
    }
    long next(){
        try(Cursor r=getReadableDatabase().rawQuery("SELECT coalesce(max(seq),-1)+1 FROM samples WHERE run=?",args())){
            r.moveToFirst();return r.getLong(0);
        }
    }
    void write(ArrayList<Row> rows,int op,long when,long utc,long held){
        SQLiteDatabase db=getWritableDatabase();
        db.beginTransaction();
        try{
            for(Row x:rows)db.execSQL("INSERT INTO samples VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                new Object[]{id,x.seq,x.at-origin,x.status,x.raw<0?null:x.raw,x.pct,x.plug,x.temperature,x.pss,x.heap,android.os.Process.myPid()});
            if(op!=0){
                int batch=roast.batch+(op==Core.CHARGE?1:0);
                db.execSQL("INSERT INTO marks(run,ms,utc,batch,op,held) VALUES(?,?,?,?,?,?)",
                    new Object[]{id,when-origin,utc,batch,op,held});
                if(op==Core.END)db.execSQL("UPDATE runs SET finish=? WHERE id=?",new Object[]{when-origin,id});
            }
            db.setTransactionSuccessful();
        }finally{db.endTransaction();}
        rows.clear();
        if(op!=0)roast.apply(op,when);
    }
    // An interrupted run is always available in full. Strict test exports use
    // only the first N seconds, and require a real observation after that boundary.
    static void line(ZipOutputStream z,String s)throws IOException{z.write((s+"\n").getBytes("UTF-8"));}
    static void entry(ZipOutputStream z,String name,String header)throws IOException{
        ZipEntry e=new ZipEntry(name);e.setTime(946684800000L);z.putNextEntry(e);line(z,header);
    }
    void trace(ZipOutputStream z,long run,int seconds)throws IOException{
        String[] a={Long.toString(run)};
        String suffix=seconds==0?"samples":("test-"+seconds);
        try(Cursor c=getReadableDatabase().rawQuery("SELECT seq,ms,status,raw,pct,plug,temp,pss,heap,pid FROM samples WHERE run=? ORDER BY seq",a)){
            if(seconds>0&&(!c.moveToLast()||c.getLong(0)<seconds))return;
            c.moveToPosition(-1);
            entry(z,run+"/"+suffix+".csv","seq,elapsed_ms,status,raw257,battery_pct,powered"+(seconds==0?",battery_tenths_c,pss_kb,heap_kb,pid":""));
            while(c.moveToNext()){
                long seq=c.getLong(0);
                boolean end=seconds>0&&seq>=seconds;
                if(end&&seq!=seconds)break;
                line(z,seq+","+c.getLong(1)+","+(end?"end":quality[c.getInt(2)])+","+
                    (end||c.isNull(3)?"":c.getString(3))+","+c.getInt(4)+","+c.getInt(5)+(seconds==0?","+c.getInt(6)+","+c.getLong(7)+","+c.getLong(8)+","+c.getInt(9):""));
                if(end)break;
            }
            z.closeEntry();
        }
    }
    File export()throws IOException{return export(-1);}
    File export(long only)throws IOException{
        File dir=context.getExternalFilesDir(null);
        if(dir==null)throw new IOException("無本機匯出目錄");
        File temp=File.createTempFile("EL600-", ".tmp",dir);
        File dest=new File(dir,only<0?temp.getName()+".zip":"EL600-run-"+only+".zip");
        boolean complete=false;
        try{
            try(FileOutputStream file=new FileOutputStream(temp);ZipOutputStream z=new ZipOutputStream(file)){
                SQLiteDatabase db=getReadableDatabase();
                String sql="SELECT id,boot,origin,utc,period,finish FROM runs";
                try(Cursor c=db.rawQuery(sql+(only<0?" ORDER BY id":" WHERE id=? AND finish IS NOT NULL"),
                        only<0?null:new String[]{Long.toString(only)})){
                    if(c.getCount()==0)throw new IOException("尚無已結束的場次");
                    while(c.moveToNext()){
                        long run=c.getLong(0);
                        entry(z,run+"/session.csv","run,boot,origin_ms,utc_ms,commit_s,finish_ms");
                        line(z,run+","+c.getInt(1)+","+c.getLong(2)+","+c.getLong(3)+","+c.getInt(4)+","+(c.isNull(5)?"":c.getString(5)));
                        entry(z,run+"/events.csv","id,elapsed_ms,utc_ms,batch,event,hold_ms");
                        try(Cursor e=db.rawQuery("SELECT id,ms,utc,batch,op,held FROM marks WHERE run=? ORDER BY id",new String[]{Long.toString(run)})){
                            while(e.moveToNext())line(z,e.getLong(0)+","+e.getLong(1)+","+e.getLong(2)+","+e.getInt(3)+","+names[e.getInt(4)]+","+e.getLong(5));
                        }
                        trace(z,run,0);if(only<0){trace(z,run,600);trace(z,run,10800);}
                    }
                }
                z.finish();z.flush();file.getFD().sync();
            }
            if(dest.exists()||!temp.renameTo(dest))throw new IOException("匯出未完成");
            complete=true;
            return dest;
        }finally{if(!complete)temp.delete();}
    }
}
