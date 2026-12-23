package com.koramkoin.cyberslots;

import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.*;
import java.io.*;

public class MainActivity extends Activity {
    static final String LOCAL="https://appassets.androidplatform.net/";
    WebView w;

    PermissionRequest camera;
    ValueCallback<Uri[]> files;
    public void onCreate(Bundle state){
        super.onCreate(state);
        Ota ota=new Ota(this);
        w=new WebView(this);
        w.getSettings().setCacheMode(WebSettings.LOAD_NO_CACHE);
        setContentView(w);

        WebSettings s=w.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        w.setWebViewClient(new WebViewClient(){
            public boolean shouldOverrideUrlLoading(WebView v,WebResourceRequest req){
                String url=req.getUrl().toString();
                if(url.startsWith(LOCAL))return false;
                if(req.isForMainFrame() && req.hasGesture() && url.startsWith("https://")){
                    try{startActivity(new Intent(Intent.ACTION_VIEW,req.getUrl()));}catch(ActivityNotFoundException ignored){}
                }
                return true;
            }
            public WebResourceResponse shouldInterceptRequest(WebView v,WebResourceRequest req){
                if(!req.getUrl().toString().startsWith(LOCAL))return null;
                String path=req.getUrl().getPath().substring(1);
                if(path.isEmpty())path="index.html";
                String ext=path.substring(path.lastIndexOf('.')+1);
                String mime=ext.equals("js")?"application/javascript":ext.equals("css")?"text/css":MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
                try{
                    if(path.contains(".."))throw new IOException();
                    return new WebResourceResponse(mime,"utf-8",ota.open(path));
                }catch(IOException ex){return new WebResourceResponse("text/plain","utf-8",404,"Missing",null,null);}
            }
        });
        w.setWebChromeClient(new WebChromeClient(){

            public void onPermissionRequest(PermissionRequest r){
                if(!LOCAL.equals(r.getOrigin().toString())||camera!=null||
                   !java.util.Arrays.asList(r.getResources()).contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)){r.deny();return;}
                camera=r;
                if(checkSelfPermission(android.Manifest.permission.CAMERA)==PackageManager.PERMISSION_GRANTED)finishCamera(true);
                else requestPermissions(new String[]{android.Manifest.permission.CAMERA},12);
            }
            public void onPermissionRequestCanceled(PermissionRequest r){if(camera==r)camera=null;}
            public boolean onShowFileChooser(WebView v,ValueCallback<Uri[]> cb,FileChooserParams p){
                if(files!=null)return false;
                try{startActivityForResult(p.createIntent(),13);files=cb;return true;}
                catch(ActivityNotFoundException e){return false;}
            }
        });
        w.loadUrl(LOCAL);
        if(ota.archive!=null) w.postDelayed(()->{
            if(isDestroyed())return;
            w.evaluateJavascript("!!document.querySelector('#root > *')",result->{
                if(isDestroyed())return;
                if("true".equals(result))ota.ready();
                else {ota.reject();recreate();}
            });
        },12000);
        Ota.start(this);
    }
    void finishCamera(boolean ok){
        if(camera==null)return;
        if(ok)camera.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});else camera.deny();
        camera=null;
    }
    public void onRequestPermissionsResult(int code,String[] names,int[] result){
        if(code==12)finishCamera(result.length>0&&result[0]==0);
    }
    protected void onActivityResult(int code,int result,Intent data){
        if(code==13&&files!=null){files.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result,data));files=null;}
    }
    public void onBackPressed(){if(w.canGoBack())w.goBack();else super.onBackPressed();}
    protected void onDestroy(){w.destroy();super.onDestroy();}
}
