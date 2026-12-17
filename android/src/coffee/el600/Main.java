package coffee.el600;

import android.app.*;
import android.content.*;
import android.graphics.*;
import android.hardware.usb.*;
import android.media.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.util.Locale;

public final class Main extends Activity {
    private static final int BG=0xff071413, GREEN=0xff90f6cc, GOLD=0xffffca79;
    private final Handler main=new Handler(Looper.getMainLooper());
    private Recorder service;
    private TextView info,time,bt,rate,message;
    private Button open,mode,permit,export,charge,drop,yellow,crack,undo,finish;
    private Trace graph;
    private Button settings;
    private LinearLayout extras;
    private boolean expanded,attach;
    private static final int CHOOSE_FOLDER=28;
    private void attached(Intent i){
        if(!UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(i.getAction()))return;
        UsbManager manager=getSystemService(UsbManager.class);
        try{
            UsbDevice identified=UsbProbe.find(manager);
            attach=identified!=null&&manager.hasPermission(identified);
        }catch(RuntimeException ignored){attach=false;}
    }
    @Override protected void onNewIntent(Intent i){
        super.onNewIntent(i);attached(i);paint();
    }
    @Override protected void onActivityResult(int code,int result,Intent data){
        super.onActivityResult(code,result,data);
        if(code!=CHOOSE_FOLDER||result!=RESULT_OK||data==null||data.getData()==null)return;
        android.net.Uri tree=data.getData();
        try{
            int flags=Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
            getContentResolver().takePersistableUriPermission(tree,flags);
            SharedPreferences p=ArchiveJob.prefs(this);
            String old=p.getString("tree","");
            if(!old.equals(tree.toString())){
                p.edit().putString("tree",tree.toString()).putString("scope",java.util.UUID.randomUUID().toString())
                    .putString("status","已選備份資料夾").apply();
                if(!old.isEmpty())try{getContentResolver().releasePersistableUriPermission(android.net.Uri.parse(old),flags);}
                catch(SecurityException ignored){}
            }
            ArchiveJob.schedule(this);
        }catch(SecurityException e){
            Toast.makeText(this,"無法保留權限，仍保留本機紀錄",Toast.LENGTH_LONG).show();
        }
    }
    private ToneGenerator tone;
    private int period=1;
    private boolean bound;
    private long down=-1,lastSignal=-1,lastPoint=-1;
    private int hwCode=-1;
    private String lastFailure="";
    private final ServiceConnection binding=new ServiceConnection(){
        public void onServiceConnected(ComponentName c,IBinder b){
            service=((Recorder.Link)b).service();
            lastSignal=service.feedbackAt;
            paint();
        }
        public void onServiceDisconnected(ComponentName c){service=null;info.setText("服務中斷，等待復原");}
    };
    private int dp(int size){return Math.round(size*getResources().getDisplayMetrics().density);}
    private LinearLayout row(LinearLayout parent){
        LinearLayout r=new LinearLayout(this);
        r.setOrientation(LinearLayout.HORIZONTAL);r.setGravity(Gravity.CENTER);
        parent.addView(r,new LinearLayout.LayoutParams(-1,-2));return r;
    }
    private TextView label(LinearLayout parent,int size,int color){
        TextView v=new TextView(this);v.setTextColor(color);v.setTextSize(size);
        v.setGravity(Gravity.CENTER);v.setTypeface(Typeface.DEFAULT_BOLD);
        parent.addView(v,new LinearLayout.LayoutParams(-1,-2));return v;
    }
    private Button button(LinearLayout parent,String caption,int bg){
        Button b=new Button(this);b.setText(caption);b.setTextSize(16);b.setAllCaps(false);
        b.setPadding(2,0,2,0);b.setTextColor(Color.WHITE);b.setBackgroundColor(bg);
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(0,dp(55),1);
        lp.setMargins(dp(3),dp(3),dp(3),dp(3));parent.addView(b,lp);return b;
    }
    private void feedback(int kind){
        Vibrator v=getSystemService(Vibrator.class);
        if(v!=null&&v.hasVibrator())v.vibrate(VibrationEffect.createOneShot(kind==2?110:kind==1?50:22,VibrationEffect.DEFAULT_AMPLITUDE));
        if(tone!=null)tone.startTone(kind==2?ToneGenerator.TONE_PROP_NACK:kind==1?ToneGenerator.TONE_PROP_ACK:ToneGenerator.TONE_PROP_BEEP,kind==0?45:130);
    }
    private void send(int op,long held){
        Recorder r=service;
        if(r==null||!r.active)return;
        long now=SystemClock.elapsedRealtime();
        if((op==Core.CHARGE||op==Core.DROP||op==Core.END)&&held<Core.HOLD){
            message.setText("請按住 0.9 秒再放開");feedback(2);return;
        }
        r.event(op,held,now,System.currentTimeMillis());
        feedback(0);message.setText("已收到 · 等待寫入");
        main.postDelayed(this::paint,100);
    }
    private void protect(Button b,int op){
        String text=b.getText().toString();
        b.setOnTouchListener((v,e)->{
            int action=e.getActionMasked();
            if(action==MotionEvent.ACTION_DOWN){
                down=SystemClock.elapsedRealtime();b.setPressed(true);
                b.setText("按住 …");
                v.getParent().requestDisallowInterceptTouchEvent(true);
                long token=down;
                v.postDelayed(()->{if(token==down&&b.isPressed()){b.setText("放開記錄");feedback(0);}},Core.HOLD);
            }else if(action==MotionEvent.ACTION_CANCEL||action==MotionEvent.ACTION_POINTER_DOWN||
                e.getX()<0||e.getY()<0||e.getX()>v.getWidth()||e.getY()>v.getHeight()){
                down=-1;b.setText(text);b.setPressed(false);
            }else if(action==MotionEvent.ACTION_UP){
                if(down>=0)send(op,SystemClock.elapsedRealtime()-down);
                down=-1;b.setText(text);b.setPressed(false);
            }
            return true;
        });
    }
    @Override public void onCreate(Bundle state){
        super.onCreate(state);
        if(state==null)attached(getIntent());
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        try{tone=new ToneGenerator(AudioManager.STREAM_MUSIC,35);}catch(RuntimeException ignored){}
        ScrollView scroll=new ScrollView(this);scroll.setBackgroundColor(BG);
        LinearLayout root=new LinearLayout(this);root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(9),dp(6),dp(9),dp(14));scroll.addView(root);
        info=label(root,15,GREEN);info.setText("EL600  ·  啟動中");
        time=label(root,40,Color.WHITE);time.setTypeface(Typeface.MONOSPACE,Typeface.BOLD);
        bt=label(root,56,GREEN);
        rate=label(root,20,GOLD);
        graph=new Trace(this);root.addView(graph,new LinearLayout.LayoutParams(-1,dp(85)));
        message=label(root,15,Color.WHITE);message.setMinHeight(dp(46));
        LinearLayout a=row(root),b=row(root),c=row(root),d=row(root);
        int teal=0xff16604c,slate=0xff27413f,red=0xff853917;
        yellow=button(a,"轉黃  −",slate);crack=button(a,"一爆  ＋",teal);
        yellow.setOnClickListener(v->send(Core.YELLOW,0));crack.setOnClickListener(v->send(Core.CRACK,0));
        charge=button(b,"已入豆 · 長按",teal);drop=button(b,"已下豆 · 長按",red);
        protect(charge,Core.CHARGE);protect(drop,Core.DROP);
        undo=button(c,"撤回",slate);undo.setOnClickListener(v->send(Core.UNDO,0));
        finish=button(c,"結束場次 · 長按",red);protect(finish,Core.END);
        
        open=button(d,"開始記錄",teal);
        open.setOnClickListener(v->{
            permit();
            startForegroundService(new Intent(this,Recorder.class).putExtra("period",period));
        });
        settings=button(d,"設定與備份",slate);
        settings.setOnClickListener(v->{expanded=!expanded;paint();});
        extras=new LinearLayout(this);extras.setOrientation(LinearLayout.VERTICAL);
        root.addView(extras,new LinearLayout.LayoutParams(-1,-2));
        Button folder=button(row(extras),"指定私人備份資料夾",slate);
        folder.setOnClickListener(v->{
            try{startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                .addFlags(Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION|Intent.FLAG_GRANT_READ_URI_PERMISSION|
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION|Intent.FLAG_GRANT_PREFIX_URI_PERMISSION),CHOOSE_FOLDER);}
            catch(ActivityNotFoundException e){Toast.makeText(this,"系統無資料夾選擇器，仍保留本機紀錄",Toast.LENGTH_LONG).show();}
        });
        label(extras,13,GOLD).setText("僅選私人資料夾，將備份全部已收場紀錄。請勿選雲端。");
        LinearLayout f=row(extras);
        mode=button(f,"A · 1 秒",slate);
        mode.setOnClickListener(v->{period=period==1?5:1;mode.setText(period==1?"A · 1 秒":"B · 5 秒");});
        permit=button(row(root),"允許 USB 讀溫",slate);permit.setOnClickListener(v->permit());
        export=button(f,"匯出歷史 ZIP",slate);export.setOnClickListener(v->{if(service!=null)service.export();});
        label(root,13,0xffafc5be).setText("人手操作機器，按鍵只記時間。音量鍵可記轉黃及一爆。\n長按 0.9 秒後放開，滑出取消。");
        setContentView(scroll);paint();
    }
    private void permit(){
        UsbManager m=getSystemService(UsbManager.class);
        try{
            UsbDevice dev=UsbProbe.find(m);
            if(dev!=null&&!m.hasPermission(dev)){
                Intent intent=new Intent("coffee.el600.PERMISSION").setPackage(getPackageName());
                m.requestPermission(dev,PendingIntent.getBroadcast(this,7,intent,PendingIntent.FLAG_IMMUTABLE));
            }
        }catch(RuntimeException e){Toast.makeText(this,"請檢查 USB 權限",Toast.LENGTH_LONG).show();}
    }
    private static void show(View v,boolean yes){v.setVisibility(yes?View.VISIBLE:View.GONE);}
    private static void enabled(Button b,boolean yes){b.setEnabled(yes);b.setAlpha(yes?1f:0.35f);}
    private static String decimal(int tenths){return String.format(Locale.US,"%.1f",tenths/10.0);}
    private void paint(){
        Recorder r=service;
        boolean on=r!=null&&r.active,live=on&&r.live,ready=r!=null&&r.ready&&!r.busy;
        show(open,!on);show(settings,!on);show(extras,!on&&expanded);enabled(open,ready);enabled(export,ready);
        show(permit,on&&"請按 USB 授權".equals(r.connection));
        if(attach&&ready){
            attach=false;
            if(!on)startForegroundService(new Intent(this,Recorder.class).putExtra("period",period));
        }
        show(yellow,on);show(crack,on);show(charge,on);show(drop,on);show(undo,on);show(finish,on);
        if(r==null)return;
        long now=SystemClock.elapsedRealtime();
        enabled(yellow,live&&(r.flags&(1<<Core.YELLOW))==0);
        enabled(crack,live&&(r.flags&(1<<Core.CRACK))==0);
        enabled(charge,on&&!live);enabled(drop,live);enabled(finish,on&&!live&&(r.last!=Core.DROP||now-r.lastMark>Core.UNDO_WINDOW));
        long left=Core.UNDO_WINDOW-(now-r.lastMark);
        enabled(undo,on&&r.last!=0&&left>=0);
        undo.setText(on&&r.last!=0&&left>=0?"撤回"+Recorder.labels[r.last]+" "+(left/1000+1)+"s":"撤回");
        long sec=on?Math.max(0,(now-(live?r.since:r.origin))/1000):0;
        time.setText(String.format(Locale.US,"%02d:%02d",sec/60,sec%60));
        int raw=r.raw,rise=r.rise;
        boolean valid=on&&raw>=0&&now-r.received<1800;
        info.setText(on?(live?"第 "+r.number+" 鍋":"場次計時")+" · "+r.connection:"EL600　手動紀錄");
        bt.setText(valid?decimal(raw)+" °C":"— °C");
        rate.setText("RoR  "+(valid&&rise!=Core.Trend.NONE?decimal(rise):"—")+" °C/min");
        if(on&&lastPoint!=r.received){lastPoint=r.received;graph.add(valid?raw:-1);}
        if(!on)graph.reset();
        message.setTextColor(r.storageFault?0xffff9954:Color.WHITE);
        message.setText(r.status+"\n"+(on?r.mark:ArchiveJob.status(this)));
        if(r.feedbackAt!=lastSignal){lastSignal=r.feedbackAt;feedback(lastSignal<0?2:1);}
        if(r.storageFault&&!lastFailure.equals(r.status)){feedback(2);lastFailure=r.status;}
        if(!r.storageFault)lastFailure="";
    }
    private final Runnable refresh=new Runnable(){public void run(){paint();main.postDelayed(this,500);}};
    @Override protected void onStart(){
        super.onStart();bound=bindService(new Intent(this,Recorder.class),binding,BIND_AUTO_CREATE);
        main.post(refresh);
    }
    @Override protected void onStop(){
        main.removeCallbacksAndMessages(null);down=-1;hwCode=-1;
        if(bound)unbindService(binding);bound=false;service=null;super.onStop();
    }
    @Override protected void onDestroy(){if(tone!=null){tone.release();tone=null;}super.onDestroy();}
    @Override public boolean dispatchKeyEvent(KeyEvent e){
        int k=e.getKeyCode();
        if(service!=null&&service.active&&service.live&&(k==KeyEvent.KEYCODE_VOLUME_UP||k==KeyEvent.KEYCODE_VOLUME_DOWN)){
            if(e.getAction()==KeyEvent.ACTION_DOWN&&e.getRepeatCount()==0&&hwCode<0){
                hwCode=k;send(k==KeyEvent.KEYCODE_VOLUME_UP?Core.CRACK:Core.YELLOW,0);
            }else if(e.getAction()==KeyEvent.ACTION_UP)hwCode=-1;
            return true;
        }
        return super.dispatchKeyEvent(e);
    }
    private static final class Trace extends View {
        private final int[] points=new int[600];
        private final Paint pen=new Paint(Paint.ANTI_ALIAS_FLAG);
        private int head,count;
        Trace(Context c){super(c);pen.setColor(GREEN);pen.setStrokeWidth(3);}
        void add(int v){points[head]=v;head=(head+1)%600;count=Math.min(count+1,600);invalidate();}
        void reset(){if(count>0){count=head=0;invalidate();}}
        @Override protected void onDraw(Canvas canvas){
            float dx=getWidth()/(float)Math.max(60,count),x=0,y=0;boolean prev=false;
            for(int i=0;i<count;i++){
                int v=points[(head-count+i+600)%600];float next=getHeight()*(1-v/2600f);
                if(prev&&v>=0)canvas.drawLine(x,y,i*dx,next,pen);
                prev=v>=0;x=i*dx;y=next;
            }
        }
    }
}
