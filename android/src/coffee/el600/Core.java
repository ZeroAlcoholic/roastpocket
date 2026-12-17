package coffee.el600;

// No Android types. Used by the foreground service and the fault harness.
public final class Core {
    public static final int OK=0, TIMEOUT=1, CRC=2, EXCEPTION=3, DISCONNECT=4,
        MISSED=5, INVALID=6, SUSPECT=7;
    public static final int CHARGE=1, YELLOW=2, CRACK=3, DROP=4, UNDO=5, END=6;
    public static final int HOLD=900, UNDO_WINDOW=10000;

    public static byte[] request() {
        return new byte[]{1,3,1,1,0,1,(byte)0xd4,0x36};
    }

    public static int crc(byte[] a,int count) {
        int c=65535;
        for(int i=0;i<count;i++){
            c^=a[i]&255;
            for(int k=0;k<8;k++) c=(c&1)==1 ? (c>>1)^0xa001 : c>>1;
        }
        return c;
    }

    public static int inspect(byte[] a,int n) {
        if(n==0) return TIMEOUT;
        if((n!=7 && n!=5) || n>a.length || a[0]!=1) return INVALID;
        if(crc(a,n)!=0) return CRC;
        if(n==5 && (a[1]&255)==131) return EXCEPTION;
        return n==7 && a[1]==3 && a[2]==2 ? OK : INVALID;
    }

    public static int value(byte[] a) { return (a[3]&255)*256+(a[4]&255); }

    public interface Port {
        int read(byte[] reply);
        void close();
    }

    public static final class Reader {
        private byte[] data=new byte[64];
        private boolean uncertain=false;
        public int raw=-1;
        public void reset(){
            uncertain=false;raw=-1;
        }
        public int poll(Port port) {
            int n=port.read(data);
            int code=n<0 ? DISCONNECT : inspect(data,n);
            raw=-1;
            if(code!=OK) {
                uncertain=true;
                if(code==DISCONNECT || code==TIMEOUT) port.close();
                return code;
            }
            if(uncertain){uncertain=false;return SUSPECT;}
            raw=value(data);
            return OK;
        }
    }

    // A discontinuity clears the whole rise window. Repeated values are valid.
    public static final class Trend {
        private long[] t=new long[64];
        private int[] v=new int[64];
        private int pos=0,count=0;
        public static final int NONE=-999999;
        public int push(long now,int raw) {
            int last=(pos+63)%64;
            if(raw<0 || (count>0 && (now<=t[last] || now-t[last]>2000))) count=0;
            if(raw<0)return NONE;
            t[pos]=now;v[pos]=raw;pos=(pos+1)%64;
            if(count<64)count++;
            for(int i=1;i<count;i++){
                int j=(pos+63-i)%64;
                long dt=now-t[j];
                if(dt>=30000)return (int)((raw-v[j])*60000L/dt);
            }
            return NONE;
        }
    }

    public static final class Roast {
        public boolean live=false,ended=false;
        public int batch=0,flags=0,last=0;
        public long start=0,lastAt=-1;
        public boolean allowed(int op,long when,long held) {
            if(ended || when<lastAt || op<CHARGE || op>END)return false;
            if((op==CHARGE || op==DROP || op==END) && held<HOLD)return false;
            if(op==UNDO)return last>0 && when-lastAt<=UNDO_WINDOW;
            if(lastAt>=0 && when-lastAt<450)return false;
            if(op==END || op==CHARGE)return !live;
            if(op==DROP)return live;
            return live && (flags&(1<<op))==0;
        }
        // Records are appended to the journal. No temperature input is accepted.
        public void apply(int op,long when) {
            if(op==UNDO) {
                if(last==CHARGE){live=false;batch--;}
                else if(last==DROP)live=true;
                else flags&=~(1<<last);
                last=0;
            }else{
                if(op==CHARGE){live=true;batch++;flags=0;start=when;}
                else if(op==DROP)live=false;
                else if(op==END)ended=true;
                else flags|=1<<op;
                last=op;
            }
            lastAt=when;
        }
    }

    public static boolean flush(int interval,int count,boolean urgent) {
        return urgent || count>=interval;
    }
    public static long slot(long elapsed) { return elapsed/1000L; }
}
