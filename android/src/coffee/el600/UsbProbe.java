package coffee.el600;

import android.hardware.usb.*;
import android.os.SystemClock;
import java.io.IOException;

// The only serial payload is the fixed FC03 read. Vendor requests below
// configure the USB adapter, never an EL600 register.
final class UsbProbe implements Core.Port {
    private final UsbManager manager;
    private UsbDeviceConnection connection;
    private UsbEndpoint in,out;
    private final byte[] packet=new byte[64];
    private final byte[] query=Core.request();
    volatile String state="等待 OTG";
    volatile boolean detached;
    private long retryAt;

    UsbProbe(UsbManager m){manager=m;}

    static UsbDevice find(UsbManager m) {
        UsbDevice found=null;
        for(UsbDevice d:m.getDeviceList().values()){
            if(d.getVendorId()!=0x1a86 || d.getProductId()!=0x7523)continue;
            if(found!=null)return null;
            found=d;
        }
        return found;
    }
    private void setup(int cmd,int value,int index)throws IOException {
        if(connection.controlTransfer(0x40,cmd,value,index,null,0,300)!=0)
            throw new IOException("CH340 初始化失敗");
    }
    private void open()throws IOException {
        UsbDevice dev=find(manager);
        if(dev==null)throw new IOException("請只接一台 CH340");
        if(!manager.hasPermission(dev))throw new IOException("請按 USB 授權");
        UsbInterface selected=null;
        for(int n=0;n<dev.getInterfaceCount();n++){
            UsbInterface f=dev.getInterface(n);
            if(f.getInterfaceClass()!=255)continue;
            in=null;out=null;
            for(int k=0;k<f.getEndpointCount();k++){
                UsbEndpoint ep=f.getEndpoint(k);
                if(ep.getType()!=UsbConstants.USB_ENDPOINT_XFER_BULK)continue;
                if(ep.getDirection()==UsbConstants.USB_DIR_IN)in=ep;
                else out=ep;
            }
            if(in!=null&&out!=null){selected=f;break;}
        }
        if(selected==null)throw new IOException("找不到串列介面");
        connection=manager.openDevice(dev);
        if(connection==null||!connection.claimInterface(selected,true))throw new IOException("無法開啟 CH340");
        setup(0xa1,0,0);
        // CH340 19200 baud: factor=1532620800/19200/8, divisor=2.
        int factor=65536-1532620800/19200/8;
        setup(0x9a,0x1312,(factor&0xff00)|0x82);
        setup(0x9a,0x0f2c,factor&255);
        setup(0x9a,0x2518,0x00c3); // RX/TX enabled, 8N1
        setup(0xa4,0xff9f,0);
        state="等待有效回覆";
    }
    @Override public int read(byte[] dst) {
        try{
            if(detached){close();detached=false;state="USB 已拔除";return -1;}
            if(connection==null){
                if(SystemClock.elapsedRealtime()<retryAt)return -1;
                open();
            }
            // Discard a late packet and mark the slot invalid instead of relabelling it.
            if(connection.bulkTransfer(in,packet,packet.length,5)>0){
                close();state="殘留封包";return -1;
            }
            long deadline=SystemClock.elapsedRealtime()+400;
            if(connection.bulkTransfer(out,query,query.length,100)!=query.length)
                throw new IOException("查詢未送達");
            int used=0;
            while(!detached){
                long left=deadline-SystemClock.elapsedRealtime();
                if(left<=0)break;
                int n=connection.bulkTransfer(in,packet,packet.length,(int)left);
                if(n<=0)break;
                if(used+n>dst.length)return dst.length;
                System.arraycopy(packet,0,dst,used,n);used+=n;
                if(used>=2 && used>=((dst[1]&255)==131?5:7))break;
            }
            if(detached){state="USB 已拔除";return -1;}
            if(used==0)state="等待重新連線";
            return used;
        }catch(IOException|RuntimeException e){
            state=e instanceof IOException?e.getMessage():"USB 無法使用";
            retryAt=SystemClock.elapsedRealtime()+1500;
            return -1;
        }
    }
    @Override public void close(){
        if(connection!=null){connection.close();connection=null;}
    }
}
