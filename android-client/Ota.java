package com.koramkoin.cyberslots;

import android.content.*;
import android.util.Log;
import java.io.*;
import java.net.*;
import java.security.*;
import java.security.spec.X509EncodedKeySpec;
import java.util.*;
import java.util.zip.*;
import org.json.JSONObject;

final class Ota {
    static final String BASE="https://forge.koramkoin.com/cyberslots/ota/";
    static final String TAG="CyberOTA";
    static final Timer timer=new Timer(true);
    static boolean scheduled;
    final Context context;
    final SharedPreferences prefs;
    final File dir;
    final long active;
    ZipFile archive;

    Ota(Context c) {
        context=c.getApplicationContext();
        prefs=context.getSharedPreferences("ota3",0);
        dir=context.getDir("ota3",0);
        active=prefs.getLong("active",0);
        if(active!=0) {
            try {
                archive=new ZipFile(file(active));
                Log.i(TAG,"Loaded "+active);
            } catch(IOException e){ reject(); }
        }
    }

    File file(long id){return new File(dir,id+".zip");}
    InputStream open(String path)throws IOException {
        if(archive==null)return context.getAssets().open(path);
        ZipEntry entry=archive.getEntry(path);
        if(entry==null)throw new FileNotFoundException();
        return archive.getInputStream(entry);
    }
    void reject(){
        if(prefs.getLong("active",0)==active)
            prefs.edit().putLong("active",prefs.getLong("good",0)==active?0:prefs.getLong("good",0)).commit();
        Log.w(TAG,"Fallback from "+active);
    }
    void ready(){
        prefs.edit().putLong("good",active).apply();
        Log.i(TAG,"Ready "+active);
    }

    static void read(InputStream in,OutputStream out,int limit)throws IOException {
        try(InputStream stream=in){
            byte[] buf=new byte[16384];
            for(int n;(n=stream.read(buf))!=-1;){
                if((limit-=n)<0)throw new IOException("Size limit");
                out.write(buf,0,n);
            }
        }
    }
    static void fetch(String name,OutputStream out,int limit)throws IOException{
        HttpURLConnection connection=(HttpURLConnection)new URL(BASE+name).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(10000);
        connection.setReadTimeout(20000);
        connection.setUseCaches(false);
        try{
            if(connection.getResponseCode()!=200)throw new IOException("HTTP "+connection.getResponseCode());
            read(connection.getInputStream(),out,limit);
        }finally{connection.disconnect();}
    }
    static java.lang.ref.WeakReference<MainActivity> foreground = new java.lang.ref.WeakReference<>(null);
    static boolean busy, report;
    static void start(MainActivity activity){
        foreground = new java.lang.ref.WeakReference<>(activity);
        if(!scheduled){
            scheduled=true;
            timer.schedule(new TimerTask(){
                public void run(){ request(app,false); }
            },1800000,1800000);
        }
        request(activity.getApplicationContext(),false);
    }
    static Context app;
    static synchronized void request(Context context,boolean manual){
        app=context.getApplicationContext();
        report |= manual;
        if(busy)return;
        busy=true;
        timer.schedule(new TimerTask(){
            public void run(){
                Ota check=new Ota(app);
                boolean failed=false;
                try{ check.check(); }
                catch(Exception e){ failed=true; Log.w(TAG,"Update deferred",e); }
                final boolean error=failed;
                new android.os.Handler(android.os.Looper.getMainLooper()).post(()->complete(error));
            }
        },0);
    }
    static synchronized void complete(boolean failed){
        busy=false;
        MainActivity current=foreground.get();
        boolean manual=report;
        report=false;
        if(current!=null)current.showUpdate(manual,failed);
    }
    void check()throws Exception{
        if(archive!=null)archive.close();
        ByteArrayOutputStream data=new ByteArrayOutputStream();
        fetch("current.json",data,8192);
        JSONObject envelope=new JSONObject(data.toString("UTF-8"));
        byte[] body=Base64.getDecoder().decode(envelope.getString("payload"));
        ByteArrayOutputStream key=new ByteArrayOutputStream();
        int res=context.getResources().getIdentifier("ota_public","raw",context.getPackageName());
        read(context.getResources().openRawResource(res),key,2048);
        Signature verifier=Signature.getInstance("SHA256withRSA");
        verifier.initVerify(KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(key.toByteArray())));
        verifier.update(body);
        if(!verifier.verify(Base64.getDecoder().decode(envelope.getString("signature"))))
            throw new SignatureException();
        JSONObject info=new JSONObject(new String(body,"UTF-8"));
        long build=info.getLong("build");
        if(info.getInt("shell")!=3 || build<=prefs.getLong("highest",0))return;
        int size=info.getInt("size");
        String hash=info.getString("sha256");
        if(size<=0 || size>32*1024*1024 || !hash.matches("[a-f0-9]{64}"))throw new IOException();
        File tmp=new File(dir,"download.tmp");
        MessageDigest digest=MessageDigest.getInstance("SHA-256");
        try(OutputStream out=new DigestOutputStream(new FileOutputStream(tmp),digest)){
            fetch(hash+".zip",out,size);
        }
        if(tmp.length()!=size || !hash.equals(String.format("%064x",new java.math.BigInteger(1,digest.digest()))))
            throw new IOException("Digest mismatch");
        try(ZipFile z=new ZipFile(tmp)){
            if(z.getEntry("index.html")==null)throw new IOException("Missing entry point");
        }
        if(!tmp.renameTo(file(build)))throw new IOException("Could not stage");
        if(!prefs.edit().putLong("highest",build).putLong("active",build).commit())throw new IOException("Update storage");
        Log.i(TAG,"Staged "+build);
        File[] files=dir.listFiles();
        if(files!=null)for(File f:files)
            if(!f.equals(file(build))&&!f.equals(file(active))&&!f.equals(file(prefs.getLong("good",0))))f.delete();
    }
}
