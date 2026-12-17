package coffee.el600;

import android.app.*;
import android.content.*;
import android.hardware.usb.*;
import android.os.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;

public final class Recorder extends Service {
    static volatile boolean recording;
    public final class Link extends Binder { Recorder service(){return Recorder.this;} }
    private final Link binder=new Link();
    private HandlerThread writerThread,usbThread;
    private Handler writer,usb;
    private Ledger db;
    private UsbProbe probe;
    private PowerManager.WakeLock wake;
    private final ArrayList<Ledger.Row> pending=new ArrayList<>();
    private final AtomicInteger queued=new AtomicInteger();
    private final Core.Reader reader=new Core.Reader();
    private final Core.Trend trend=new Core.Trend();
    private volatile int battery=-1,plug=1,temp=-1;
    volatile int raw=-1,rise=Core.Trend.NONE,period=1,number,flags,last;
    volatile long since,lastMark,origin,received=-1,saved=-1,markDelay;
    volatile boolean active,live,ready,busy,storageFault;
    volatile String status="準備本機資料庫",connection="等待 OTG",mark="";
    private volatile long generation;
    private long seq;
    volatile long feedbackAt;
    static final String[] labels={"","入豆","轉黃","一爆","下豆","撤回","結束場次"};
    private final BroadcastReceiver receiver=new BroadcastReceiver(){
        @Override public void onReceive(Context c,Intent i){
            if(Intent.ACTION_BATTERY_CHANGED.equals(i.getAction())){
                int level=i.getIntExtra("level",-1),scale=i.getIntExtra("scale",100);
                battery=scale>0?level*100/scale:-1;
                plug=i.getIntExtra("plugged",0)==0?0:1;
                temp=i.getIntExtra("temperature",-1);
            }else if(UsbManager.ACTION_USB_DEVICE_DETACHED.equals(i.getAction())){
                probe.detached=true;raw=-1;rise=Core.Trend.NONE;connection="USB 已拔除";
            }
        }
    };
    @Override public IBinder onBind(Intent i){return binder;}
    @Override public void onCreate(){
        super.onCreate();
        probe=new UsbProbe(getSystemService(UsbManager.class));
        writerThread=new HandlerThread("journal");writerThread.start();writer=new Handler(writerThread.getLooper());
        usbThread=new HandlerThread("probe");usbThread.start();usb=new Handler(usbThread.getLooper());
        wake=getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"coffee.el600:session");
        wake.setReferenceCounted(false);
        IntentFilter filter=new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
        filter.addAction(UsbManager.ACTION_USB_DEVICE_DETACHED);registerReceiver(receiver,filter);
        getSystemService(NotificationManager.class).createNotificationChannel(
            new NotificationChannel("session","烘焙紀錄",NotificationManager.IMPORTANCE_LOW));
        db=new Ledger(this);
        writer.post(()->{
            try{
                if(db.resume()){
                    foreground();startService(new Intent(this,Recorder.class));activate(true);
                }
                else {
                    status=db.id==0?"接上 EL600 或直接開場":"前段已保留 · 可另開場";
                    ArchiveJob.schedule(this);
                }
                ready=true;
            }catch(RuntimeException e){fail("資料庫無法開啟，請用手記");}
        });
    }
    private void foreground(){
        PendingIntent p=PendingIntent.getActivity(this,0,new Intent(this,Main.class),PendingIntent.FLAG_IMMUTABLE);
        startForeground(26,new Notification.Builder(this,"session")
            .setSmallIcon(android.R.drawable.ic_menu_recent_history).setContentTitle("EL600 手動紀錄")
            .setContentText("回到畫面檢查溫度與保存狀態").setOngoing(true).setContentIntent(p).build());
    }
    @Override public int onStartCommand(Intent i,int f,int id){
        if(i!=null&&i.hasExtra("period")){
            foreground();
            int requested=i.getIntExtra("period",1);
            writer.post(()->{
                if(active||!ready||busy)return;
                try{db.begin(requested);activate(false);}
                catch(RuntimeException e){fail("開場失敗，請使用手記");stopForeground(true);stopSelf();}
            });
        }
        return START_STICKY;
    }
    private void activate(boolean resume){
        if(!resume){
            db.roast.live=false;db.roast.ended=false;db.roast.batch=0;db.roast.last=0;
            db.roast.flags=0;db.roast.lastAt=-1;db.roast.start=0;
        }
        period=db.interval;origin=db.origin;syncState();
        long next=db.next();
        saved=next-1;received=-1;raw=-1;rise=Core.Trend.NONE;
        long token=++generation;
        status=resume?"已接續，請核對末筆事件":"場次 "+db.id+" 已開啟";
        storageFault=false;active=true;recording=true;mark="";
        wake.acquire();
        usb.post(()->{
            seq=Math.max(next,Core.slot(SystemClock.elapsedRealtime()-origin));
            reader.reset();
            trend.push(0,-1);
            poll(token);
        });
    }
    private void poll(long token){
        if(!active||token!=generation)return;
        long now=SystemClock.elapsedRealtime();
        long slot=Core.slot(now-origin);
        if(slot>=seq){
            // Preserve scheduler stalls as missing seq numbers. Never poll in a burst.
            if(slot>seq)trend.push(now,-1);
            seq=slot;
            int code=reader.poll(probe);
            now=SystemClock.elapsedRealtime();
            if(!active||token!=generation)return;
            if(now-origin>=1000L*(seq+1))code=Core.MISSED;
            int value=code==Core.OK?reader.raw:-1;
            raw=value;received=now;rise=trend.push(now,value);
            connection=code==Core.OK?"測溫中":code==Core.DISCONNECT?probe.state:"缺測 · 正在重連";
            Ledger.Row x=new Ledger.Row(seq++,now,code,value,battery,plug,temp);
            if(queued.incrementAndGet()<=60)writer.post(()->{
                queued.decrementAndGet();
                if(token!=generation||!active)return;
                if(pending.size()>=60){flush();if(pending.size()>=60){fail("待存已滿，缺口將保留");return;}}
                pending.add(x);
                if(Core.flush(period,pending.size(),false))flush();
            });
            else{queued.decrementAndGet();fail("寫入積壓，樣本缺口");}
        }
        usb.postDelayed(()->poll(token),Math.max(10,origin+seq*1000-SystemClock.elapsedRealtime()));
    }
    private void flush(){
        if(pending.isEmpty())return;
        long end=pending.get(pending.size()-1).seq;
        try{
            db.write(pending,0,0,0,0);saved=end;
            if(storageFault)status="樣本已恢復寫入，核對缺口與事件";
            storageFault=false;
        }catch(RuntimeException e){fail("樣本未存 "+pending.size()+" 筆");}
    }
    private void fail(String reason){storageFault=true;status=reason;}
    private static final int EVENT_LIMIT=16;
    private final AtomicInteger queuedEvents=new AtomicInteger();
    private void syncState(){
        Core.Roast r=db.roast;
        number=r.batch;since=r.start;flags=r.flags;last=r.last;lastMark=r.lastAt;live=r.live;
    }
    void event(int op,long held,long when,long utc){
        long token=generation;
        if(queuedEvents.incrementAndGet()>EVENT_LIMIT){queuedEvents.decrementAndGet();fail("事件未存，請用手記");return;}
        writer.post(()->{
            queuedEvents.decrementAndGet();
            if(token!=generation||!active||!db.roast.allowed(op,when,held)){
                mark="未記錄，請核對動作";return;
            }
            try{
                long end=pending.isEmpty()?saved:pending.get(pending.size()-1).seq;
                db.write(pending,op,when,utc,held);
                saved=end;syncState();storageFault=false;
                markDelay=SystemClock.elapsedRealtime()-when;feedbackAt=when;
                mark=labels[op]+" 已記錄";
                status="場次 "+db.id+" · "+(live?"烘焙中":"等待手動入豆");
                if(op==Core.END){
                    active=false;generation++;raw=-1;
                    usb.post(probe::close);
                    if(wake.isHeld())wake.release();
                    recording=false;
                    status="本場已存";
                    ArchiveJob.prefs(this).edit().putString("status","準備自動封存").apply();
                    ArchiveJob.schedule(this);
                    stopForeground(true);stopSelf();
                }
            }catch(RuntimeException e){
                feedbackAt=-when;mark=labels[op]+" 未保存，請另行記下時間";
                fail("事件寫入失敗 · "+utc);
            }
        });
    }
    void export(){
        if(active||busy||!ready)return;
        busy=true;status="正在匯出";
        writer.post(()->{
            try{status="已匯出 "+db.export().getName();}
            catch(Exception e){status="匯出失敗，保留本機資料";}
            finally{busy=false;}
        });
    }
    @Override public void onDestroy(){
        active=false;recording=false;generation++;
        unregisterReceiver(receiver);
        if(wake.isHeld())wake.release();
        usb.post(probe::close);usbThread.quitSafely();
        writer.post(()->{flush();db.close();});writerThread.quitSafely();
        super.onDestroy();
    }
}
