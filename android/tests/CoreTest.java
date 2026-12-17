package coffee.el600;

public final class CoreTest {
    public static int checks=0;
    public static void check(boolean ok){
        if(!ok) throw new IllegalStateException("check "+checks);
        checks++;
    }
    public static final class Fake implements Core.Port {
        public int mode=0,closed=0,temp=224;
        public int read(byte[] a) {
            if(mode==Core.TIMEOUT)return 0;
            if(mode==Core.DISCONNECT)return -1;
            a[0]=1;a[1]=3;a[2]=2;a[3]=(byte)(temp>>8);a[4]=(byte)temp;
            int n=7;
            if(mode==Core.EXCEPTION){a[1]=(byte)131;n=5;}
            if(mode==Core.INVALID)a[0]=2;
            int checksum=Core.crc(a,n-2);
            a[n-2]=(byte)checksum;a[n-1]=(byte)(checksum>>8);
            if(mode==Core.CRC)a[3]^=1;
            return n;
        }
        public void close(){closed++;}
    }
    public static void main(String[] args) {
        byte[] p=Core.request();
        check(p.length==8 && Core.crc(p,8)==0 && p[0]==1 && p[1]==3 && p[2]==1 &&
            p[3]==1 && p[4]==0 && p[5]==1);
        byte[] a=new byte[]{1,3,2,0,(byte)224,(byte)185,(byte)204};
        check(Core.inspect(a,7)==Core.OK && Core.value(a)==224);
        for(int n=0;n<7;n++)check(Core.inspect(a,n)!=Core.OK);
        for(int i=0;i<56;i++){
            byte[] f=new byte[7];
            for(int j=0;j<7;j++)f[j]=a[j];
            f[i>>3]^=1<<(i%8);
            check(Core.inspect(f,7)!=Core.OK);
        }
        Core.Reader reader=new Core.Reader();
        Core.Roast r=new Core.Roast();
        Fake fake=new Fake();
        check(!r.allowed(Core.CHARGE,0,899));
        check(r.allowed(Core.CHARGE,0,900));r.apply(Core.CHARGE,0);
        check(!r.allowed(Core.CHARGE,1100,1500) && !r.allowed(Core.END,2000,1500));
        int[] failures=new int[]{1,2,3,4,6};
        for(int k=0;k<5;k++){
            fake.mode=failures[k];
            check(reader.poll(fake)==failures[k] && reader.raw==-1);
            fake.mode=0;
            check(reader.poll(fake)==Core.SUSPECT && reader.raw==-1);
            check(reader.poll(fake)==Core.OK && reader.raw==224 && r.live && r.batch==1);
        }
        check(fake.closed==2);
        check(r.allowed(Core.CRACK,2000,0));r.apply(Core.CRACK,2000);
        check(!r.allowed(Core.CRACK,3000,0) && r.allowed(Core.UNDO,3000,0));
        r.apply(Core.UNDO,3000);
        check(r.allowed(Core.CRACK,4000,0) && !r.allowed(Core.UNDO,4000,0));
        check(!r.allowed(Core.DROP,8000,0) && r.allowed(Core.DROP,8000,900));
        r.apply(Core.DROP,8000);r.apply(Core.UNDO,9000);
        check(r.live && r.batch==1 && r.start==0);
        r.apply(Core.DROP,10000);
        check(!r.allowed(Core.UNDO,20001,0) && r.allowed(Core.END,20001,1000));
        r.apply(Core.END,20001);check(!r.allowed(Core.CHARGE,22000,2000));
        Core.Trend trend=new Core.Trend();
        for(int i=0;i<31;i++)check(trend.push(1000L*i,224+i)==(i==30?60:Core.Trend.NONE));
        check(trend.push(31000,-1)==Core.Trend.NONE && trend.push(32000,260)==Core.Trend.NONE);
        check(Core.flush(5,1,true) && !Core.flush(5,4,false));
        for(int interval=1;interval<=5;interval+=4){
            int count=0,writes=0;
            for(int i=0;i<10800;i++){
                check(Core.slot(1000L*i+50)==i);
                fake.temp=250+(i%1700);
                check(reader.poll(fake)==Core.OK && reader.raw==fake.temp);
                if(Core.flush(interval,++count,false)){writes++;count=0;}
            }
            check(writes==10800/interval && count==0);
        }
        int lost=0;
        for(int i=0;i<100000;i++){
            fake.mode=i%100==0?Core.CRC:0;
            if(reader.poll(fake)!=Core.OK)lost++;
        }
        check(lost==2000);
        System.out.println("PASS core checks="+checks+" A=10800 B=2160 stress=100000 crc=1000 suspect=1000");
    }
}
