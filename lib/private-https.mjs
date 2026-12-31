import { createServer } from "node:https";
import { networkInterfaces } from "node:os";
import { isIPv4 } from "node:net";
import { createSecureContext } from "node:tls";
import { X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export function privateHttps(data, mobile, serve) {
  const host = mobile?.httpsHost;
  if (!/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(host) || !isIPv4(mobile?.address) ||
      !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(mobile.address) || !Array.isArray(mobile.devices)) return () => null;
  // Linux 可由独立的特权任务签发和轮换证书，看板进程只读这个目录。
  const externalDir = process.env.FEISHU_BOARD_TLS_DIR;
  const dir = externalDir || join(data,"https");
  if (!externalDir) mkdirSync(dir,{recursive:true,mode:0o700});
  const cli = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  // macOS 版 Tailscale 在没有 TERM 的 launchd 作业里默认尝试启动 GUI。
  const exec = promisify(execFile);
  const run = (file,args,options) => exec(file,args,{...options,env:{...process.env,TERM:"xterm-256color"}});
  const certPath = join(dir,"board.crt"), keyPath = join(dir,"board.key");
  let server, current, busy=false, retryAt=0, lastMessage="";
  function logOnce(message) {
    if (message !== lastMessage) console.log(message);
    lastMessage = message;
  }
  function readPair(previous) {
    const cert=readFileSync(certPath), key=readFileSync(keyPath);
    const now=Date.now();
    if (previous && previous.from<=now && now<previous.until &&
        previous.cert.equals(cert) && previous.key.equals(key)) return previous;
    const leaf=new X509Certificate(cert);
    const from=Date.parse(leaf.validFrom), until=Date.parse(leaf.validTo);
    if (!leaf.checkHost(host) || !(from<=now && now<until)) throw Error("证书无效");
    createSecureContext({cert,key});
    return {cert,key,from,until};
  }
  function stop() {
    if (server) { server.close(); server.closeAllConnections(); server=null; }
  }
  async function reconcile() {
    if (busy) return;
    if (!Object.values(networkInterfaces()).some(list=>list?.some(x=>x.address===mobile.address))) { stop(); return; }
    busy=true;
    try {
      if (externalDir) {
        try {
          const pair=readPair(current);
          if (server && pair!==current) {
            server.setSecureContext({cert:pair.cert,key:pair.key,minVersion:"TLSv1.2"});
            logOnce("手机 HTTPS 已更新外部证书");
          }
          current=pair;
        } catch {
          current=null;
          stop();
          logOnce("手机 HTTPS 等待有效的外部证书和私钥，将自动重试");
          return;
        }
      } else if (!current && existsSync(certPath) && existsSync(keyPath)) {
        try { current=readPair(); } catch { /* 下面重新签发 */ }
      }
      if (current?.until<=Date.now()) { current=null; stop(); }
      if (!externalDir && (!current || current.until-Date.now()<14*86400_000) && Date.now()>=retryAt) {
        retryAt=Date.now()+(current?6*3600_000:60_000);
        try {
          const {stdout}=await run(cli,["status","--json"],{timeout:12000});
          const status=JSON.parse(stdout);
          if (status.CertDomains?.includes(host)) {
            await run(cli,["cert","--min-validity=336h","--cert-file="+certPath,"--key-file="+keyPath,host],{timeout:90000});
            current=readPair();
            server?.setSecureContext({cert:current.cert,key:current.key});
          } else if (!current) logOnce("手机 HTTPS 等待 Tailscale 管理员启用证书");
        } catch { logOnce("手机 HTTPS 证书暂不可用，将自动重试"); }
      }
      if (!current || server) return;
      const listener=createServer({cert:current.cert,key:current.key,minVersion:"TLSv1.2"},serve);
      server=listener;
      listener.on("error",()=>{
        if (server===listener) { stop(); logOnce("手机 HTTPS 监听失败，将自动重试"); }
      });
      listener.listen(8443,mobile.address,()=>logOnce(`手机 HTTPS 已就绪 https://${host}:8443/`));
    } catch { logOnce("手机 HTTPS 初始化失败，将自动重试"); }
    finally { busy=false; }
  }
  void reconcile();
  setInterval(reconcile,10000).unref();
  return ()=>server?.listening && current?.until>Date.now() ? `https://${host}:8443/` : null;
}
